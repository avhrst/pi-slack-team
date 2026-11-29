import { App, LogLevel, SocketModeReceiver } from "@slack/bolt";
import { WebClient } from "@slack/web-api";
import type { SlackCredentials } from "../config/load-config.js";
import type { AgentConfig } from "../config/schema.js";
import type { Logger } from "../observability/logger.js";
import { EMPTY_TURN_TEXT } from "../pi/turn-text.js";
import type { PiUiRequestContext } from "../pi/turn-types.js";
import { matchAutomaticSelect } from "../pi/ui-policy.js";
import type { IncomingSlackMessage } from "../routing/chat-key.js";
import type { ChatService } from "../routing/chat-service.js";
import type { Registry } from "../storage/registry.js";
import { SlackConnectionMonitor } from "./connection-monitor.js";
import { SlackDeliveryQueue } from "./delivery-queue.js";
import { downloadSlackFiles } from "./file-download.js";
import { SlackFinalOutbox } from "./final-outbox.js";
import { SlackLiveThreadReporter } from "./live-thread-reporter.js";
import { parseAppMentionEvent, parseChannelMessageEvent, parseMessageEvent } from "./parse-event.js";
import { SlackUiBroker } from "./slack-ui.js";
import { SlackThreadCache } from "./thread-cache.js";
import { addSlackThreadContext } from "./thread-context.js";
import { SlackThreadStatuses } from "./thread-status.js";

/** One Slack application, one Unix identity and one Pi process. */
export class SlackBridge {
  readonly #app: App;
  readonly #client: WebClient;
  readonly #connection: SlackConnectionMonitor;
  readonly #ui = new SlackUiBroker();
  readonly #delivery = new SlackDeliveryQueue();
  readonly #cache = new SlackThreadCache();
  readonly #reporters = new Set<SlackLiveThreadReporter>();
  readonly #finals: SlackFinalOutbox;
  readonly #statuses: SlackThreadStatuses;
  #botUserId: string | undefined;

  constructor(private readonly config: AgentConfig, private readonly credentials: SlackCredentials,
    private readonly chat: ChatService, private readonly logger: Logger, onConnectionFailure: (error: Error) => void,
    registry: Registry) {
    this.#client = new WebClient(credentials.botToken, {
      logLevel: LogLevel.ERROR, timeout: 15_000, retryConfig: { retries: 0 }, rejectRateLimitedCalls: true,
    });
    this.#statuses = new SlackThreadStatuses((channel_id, thread_ts, status) =>
      this.#client.assistant.threads.setStatus({ channel_id, thread_ts, status }));
    const receiver = new SocketModeReceiver({ appToken: credentials.appToken, autoReconnectEnabled: true,
      clientPingTimeout: 5_000, serverPingTimeout: 30_000, logLevel: LogLevel.ERROR });
    this.#app = new App({ token: credentials.botToken, receiver, logLevel: LogLevel.ERROR });
    this.#connection = new SlackConnectionMonitor(receiver.client, config.agentId, logger, onConnectionFailure);
    this.#finals = new SlackFinalOutbox(registry, this.#client, this.#delivery, id => {
      logger.warn("slack_final_delivery_pending", { agentId: config.agentId, id });
    }, `${config.slack.teamId}:${config.slack.appId}`, () => this.#botUserId);

    this.#app.event("message", async ({ body, event }) => {
      if (!this.#botUserId) return;
      const direct = parseMessageEvent(body, event);
      if (direct) { await this.#receive(direct); return; }
      const channel = parseChannelMessageEvent(body, event);
      if (!channel || channel.teamId !== config.slack.teamId || channel.appId !== config.slack.appId) return;
      this.#cache.remember(channel);
      // Slack also emits app_mention for this message. Only that path starts a turn.
      if (!channel.mentionedUserIds?.includes(this.#botUserId)) await this.#receive(channel);
    });
    this.#app.event("app_mention", async ({ body, event }) => {
      if (!this.#botUserId) return;
      const message = parseAppMentionEvent(body, event, this.#botUserId);
      if (message) await this.#receive(message);
    });
    this.#app.event("app_home_opened", async () => { /* presence only */ });
    this.#app.event("assistant_thread_started", async () => { /* presence only */ });
    this.#app.error(async () => logger.error("slack_runtime_error", { agentId: config.agentId }));
  }

  async start(): Promise<void> {
    const identity = await this.#app.client.auth.test();
    if (identity.team_id !== this.config.slack.teamId || !identity.user_id) throw new Error("Slack token workspace or bot identity mismatch");
    this.#botUserId = identity.user_id;
    this.#connection.start();
    try { await this.#app.start(); } catch (error) { this.#connection.stop(); throw error; }
    this.logger.info("slack_connected", { agentId: this.config.agentId, role: this.config.role, teamId: identity.team_id, botUserId: identity.user_id });
    this.#finals.start();
  }

  async stop(): Promise<void> {
    this.#connection.stop();
    this.#ui.cancelAll();
    this.#delivery.close();
    await this.#finals.close();
    await Promise.allSettled([...this.#reporters].map(reporter => reporter.close()));
    await this.#app.stop();
  }

  async handlePiUiRequest(context: PiUiRequestContext): Promise<Record<string, unknown>> {
    if (context.signal.aborted || (this.config.role === "manager" && !context.conversation.channelId.startsWith("D"))) return { cancelled: true };
    const automatic = matchAutomaticSelect(this.config.pi.autoSelect, context.request);
    if (automatic) return automatic.response;
    return this.#ui.request(context, text => this.#post(context.conversation.channelId, context.conversation.threadTs, text));
  }

  async #post(channel: string, thread: string, text: string): Promise<void> {
    await this.#delivery.send("post", () => this.#client.chat.postMessage({ channel, thread_ts: thread, text,
      unfurl_links: false, unfurl_media: false }), undefined, true);
  }

  async #receive(message: IncomingSlackMessage): Promise<void> {
    const { teamId, appId, allowedUserIds } = this.config.slack;
    if (message.teamId !== teamId || message.appId !== appId || message.botId || message.senderAppId ||
        message.userId === this.#botUserId || !allowedUserIds.includes(message.userId)) return;
    const channel = message.channelId;
    const thread = message.threadTs ?? message.ts;
    // Channel managers do not participate in unattended followups or dialogs.
    if (this.config.role === "manager" && message.kind === "channel-message") return;
    const dialog = this.#ui.consume(message, id => this.chat.claimEvent(id));
    if (dialog.handled) {
      if (dialog.acknowledgement) await this.#post(channel, thread, dialog.acknowledgement);
      return;
    }

    let live: SlackLiveThreadReporter | undefined;
    let delivery: Promise<void> | undefined;
    const statusEnabled = this.config.role !== "manager" || message.kind !== "app-mention";
    const nativeStream = this.config.slack.nativeDmStreaming && this.config.role === "worker" && message.kind === "direct-message";
    const report = () => this.logger.warn("slack_work_thread_delivery_failed", { agentId: this.config.agentId, eventId: message.eventId, threadTs: thread });
    const reporter = () => {
      if (!live) {
        live = new SlackLiveThreadReporter({ client: this.#client, queue: this.#delivery, channel, threadTs: thread, onError: report,
          ...(statusEnabled ? { status: this.#statuses.forThread(channel, thread) } : {}),
          stageFinal: (parts, format) => this.#finals.stage(`turn:${message.eventId}`, channel, thread, parts, format, nativeStream) });
        this.#reporters.add(live);
      }
      return live;
    };
    try {
      await this.chat.handleMessage(message, {
        onStarted: ({ review }) => { if (!review) reporter().start(); },
        preparePrompt: async ({ review, afterTs }) => {
          const current = review
            ? `Review only the history of this Slack thread. Do not run tools, change anything, or ask another agent to act. If thread history is incomplete, say so.\nCurrent user question: ${message.text}`
            : await downloadSlackFiles(this.config, message, this.credentials.botToken);
          if (!message.threadTs) return review ? `No earlier thread messages identified. Tag the manager inside the relevant worker thread to request its history.\n${current}` : current;
          const botUserId = this.#botUserId;
          try {
            const text = await addSlackThreadContext(message, current, args => this.#client.conversations.replies(args),
              { ...(afterTs ? { afterTs } : {}), ...(botUserId ? { botUserId } : {}) });
            return { text, contextThroughTs: message.ts };
          } catch {
            this.logger.warn("slack_thread_context_failed", { agentId: this.config.agentId, eventId: message.eventId });
            const fallback = this.#cache.context(message, afterTs, botUserId);
            return (fallback || (review ? "Earlier Slack history is unavailable. Do not guess what was said.\n" : "")) + current;
          }
        },
        onPiEvent: event => {
          if (statusEnabled) reporter().record(event);
        },
        onCompleted: async result => { delivery = reporter().complete(result.text || EMPTY_TURN_TEXT).catch(report); },
        onFailed: async () => {
          delivery ??= reporter().fail(`Pi не завершив запит. Ідентифікатор Slack: ${message.eventId}`).catch(report);
        },
      });
    } catch {
      this.logger.warn("slack_message_failed", { agentId: this.config.agentId, eventId: message.eventId });
    } finally {
      // Pi is free for the next request once its final is staged, regardless of Slack latency.
      await delivery;
      if (live) { await live.close(); this.#reporters.delete(live); }
    }
  }
}
