import type { AgentConfig } from "../config/schema.js";
import type { Logger } from "../observability/logger.js";
import type { PiEvent } from "../pi/events.js";
import type { PiTurnResult } from "../pi/turn-types.js";
import type { Registry } from "../storage/registry.js";
import { conversationKey, type IncomingSlackMessage } from "./chat-key.js";
import { KeyedSerialQueue } from "./queue.js";

export type MessageDisposition =
  | { type: "ignored"; reason: string }
  | { type: "duplicate" }
  | { type: "completed"; result: PiTurnResult };

export interface SlackTurnRoute { threadTs: string; review: boolean }

export interface MessageHooks {
  onQueued?: (context: SlackTurnRoute & { waiting: boolean }) => Promise<void>;
  onAccepted?: (context: SlackTurnRoute) => Promise<void>;
  preparePrompt?: (context: { review: boolean; afterTs?: string }) => Promise<string | { text: string; contextThroughTs?: string }>;
  onPiEvent?: (event: PiEvent) => void;
  onCompleted?: (result: PiTurnResult) => Promise<void>;
  onFailed?: (error: unknown) => Promise<void>;
}

export interface PiPromptRunner {
  prompt(key: ReturnType<typeof conversationKey>, ownerUserId: string, text: string,
    onEvent?: (event: PiEvent) => void, allowExistingOwner?: boolean, sourceUserId?: string): Promise<PiTurnResult>;
}

/** An app can call only its own runner. Roles affect channel routing, not transport. */
export class ChatService {
  readonly #allowedUsers: Set<string>;
  readonly #queue = new KeyedSerialQueue();

  constructor(readonly config: AgentConfig, readonly registry: Registry, readonly runner: PiPromptRunner, readonly logger: Logger) {
    this.#allowedUsers = new Set(config.slack.allowedUserIds);
  }

  async handleMessage(message: IncomingSlackMessage, hooks: MessageHooks = {}): Promise<MessageDisposition> {
    const key = conversationKey(message);
    const rejection = this.#rejectionReason(message);
    if (rejection) return { type: "ignored", reason: rejection };
    if (!this.claimEvent(message.eventId)) return { type: "duplicate" };

    const shared = message.kind !== "direct-message";
    const review = this.config.role === "manager" && shared;
    // Managers never take ownership of worker threads, even after being tagged.
    if (message.kind === "app-mention" && !review) this.registry.engageThread(key);
    const route = { threadTs: key.threadTs, review };
    const lane = this.config.agentId;
    const waiting = this.#queue.isPending(lane);
    const queued = Promise.resolve().then(() => hooks.onQueued?.({ ...route, waiting })).catch((error: unknown) => {
      this.logger.warn("slack_queue_ack_failed", { agentId: this.config.agentId, eventId: message.eventId, error });
    });
    return this.#queue.run(lane, async () => {
      await queued;
      const existing = this.registry.getConversation(key);
      if (!shared && existing && existing.ownerUserId !== message.userId) return { type: "ignored", reason: "conversation-owner-mismatch" };
      try {
        await hooks.onAccepted?.(route);
        const afterTs = review ? undefined : this.registry.threadState(key).contextTs;
        const prepared = await hooks.preparePrompt?.({ review, ...(afterTs ? { afterTs } : {}) }) ?? message.text;
        const result = await this.runner.prompt(key, existing?.ownerUserId ?? message.userId,
          typeof prepared === "string" ? prepared : prepared.text, hooks.onPiEvent, shared, message.userId);
        if (!review && typeof prepared !== "string" && prepared.contextThroughTs) {
          this.registry.advanceThreadContext(key, prepared.contextThroughTs);
        }
        await hooks.onCompleted?.(result);
        return { type: "completed", result };
      } catch (error) {
        await hooks.onFailed?.(error);
        throw error;
      }
    });
  }

  claimEvent(eventId: string): boolean {
    return this.registry.claimEvent(eventId);
  }

  #rejectionReason(message: IncomingSlackMessage): string | undefined {
    if (message.teamId !== this.config.slack.teamId) return "wrong-team";
    if (message.appId !== this.config.slack.appId) return "wrong-app";
    if (message.botId || message.senderAppId || message.subtype === "bot_message") return "bot-message";
    if (!this.#allowedUsers.has(message.userId)) return "unauthorized-user";
    if (message.subtype && !["file_share", "thread_broadcast"].includes(message.subtype)) return "unsupported-subtype";
    if (!message.text.trim() && !message.files.length) return "empty-message";
    if (message.kind === "direct-message" && message.channelType === "im" && message.channelId.startsWith("D")) return;
    const channel = ["channel", "group"].includes(message.channelType) && /^[CG]/u.test(message.channelId);
    if (channel && message.kind === "app-mention") return;
    // An untagged reply can continue an engaged worker thread. A message that
    // tags someone else is not an implicit request to the worker.
    if (channel && this.config.role === "worker" && message.kind === "channel-message" && message.threadTs &&
        !message.mentionedUserIds?.length && this.registry.threadState(conversationKey(message)).engaged) return;
    return "unsupported-conversation";
  }
}
