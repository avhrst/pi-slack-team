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
import { parseAgentStopEvent, parseAppMentionEvent, parseChannelMessageEvent, parseMessageEvent, queueBody, turnCommand } from "./parse-event.js";
import { SlackUiBroker } from "./slack-ui.js";
import { SlackThreadCache } from "./thread-cache.js";
import { addSlackThreadContext } from "./thread-context.js";
import { SlackThreadStatuses } from "./thread-status.js";

interface ManagedTurn {
  user: string;
  channel: string;
  thread: string;
  ts: string;
  startedAt?: number;
  controller: AbortController;
  reporter: SlackLiveThreadReporter;
}

/** One Slack application, one Unix identity and one Pi process. */
export class SlackBridge {
  readonly #app: App;
  readonly #client: WebClient;
  readonly #connection: SlackConnectionMonitor;
  readonly #ui = new SlackUiBroker();
  readonly #delivery = new SlackDeliveryQueue();
  readonly #cache = new SlackThreadCache();
  readonly #reporters = new Set<SlackLiveThreadReporter>();
  readonly #turns = new Map<string, ManagedTurn>();
  readonly #finals: SlackFinalOutbox;
  readonly #statuses: SlackThreadStatuses;
  #botUserId: string | undefined;
  #stopWarningLogged = false;

  constructor(private readonly config: AgentConfig, private readonly credentials: SlackCredentials,
    private readonly chat: ChatService, private readonly logger: Logger, onConnectionFailure: (error: Error) => void,
    registry: Registry) {
    this.#client = new WebClient(credentials.botToken, {
      logLevel: LogLevel.ERROR, timeout: 15_000, retryConfig: { retries: 0 }, rejectRateLimitedCalls: true,
    });
    this.#statuses = new SlackThreadStatuses(
      async (channel_id, thread_ts, status) => {
        const reply = await this.#client.apiCall("agents.sessions.setStatus", { channel_id, thread_ts, status });
        const missing = "missing_agent_session_stopped_event_subscription";
        if (!this.#stopWarningLogged && (("warning" in reply && reply.warning === missing) || reply.response_metadata?.warnings?.includes(missing))) {
          this.#stopWarningLogged = true;
          this.logger.warn("slack_native_stop_not_subscribed", { agentId: config.agentId });
        }
      },
      (channel_id, thread_ts, status) => this.#client.assistant.threads.setStatus({ channel_id, thread_ts, status }),
      () => this.logger.warn("slack_status_restore_failed", { agentId: config.agentId }),
    );
    const receiver = new SocketModeReceiver({ appToken: credentials.appToken, autoReconnectEnabled: true,
      clientPingTimeout: 5_000, serverPingTimeout: 30_000, logLevel: LogLevel.ERROR });
    this.#app = new App({ token: credentials.botToken, receiver, logLevel: LogLevel.ERROR });
    this.#connection = new SlackConnectionMonitor(receiver.client, config.agentId, logger, onConnectionFailure);
    this.#finals = new SlackFinalOutbox(registry, this.#client, this.#delivery, id => {
      logger.warn("slack_final_delivery_pending", { agentId: config.agentId, id });
    }, `${config.slack.teamId}:${config.slack.appId}`, () => this.#botUserId);

    this.#app.event("agent_session_stopped", async ({ body, event }) => {
      if (!this.#botUserId) return;
      const message = parseAgentStopEvent(body, event);
      if (message) await this.#receive(message, true);
    });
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
    this.#statuses.close();
    await this.#finals.close();
    await Promise.allSettled([...this.#reporters].map(reporter => reporter.close()));
    await this.#app.stop();
  }

  async handlePiUiRequest(context: PiUiRequestContext): Promise<Record<string, unknown>> {
    if (context.signal.aborted) return { cancelled: true };
    const automatic = matchAutomaticSelect(this.config.pi.autoSelect, context.request);
    if (automatic) return automatic.response;
    return this.#ui.request(context, text => this.#post(context.conversation.channelId, context.conversation.threadTs, text));
  }

  async #post(channel: string, thread: string, text: string): Promise<void> {
    await this.#delivery.send("post", () => this.#client.chat.postMessage({ channel, thread_ts: thread, text,
      unfurl_links: false, unfurl_media: false }), undefined, true, "normal", channel);
  }

  async #control(message: IncomingSlackMessage, command: "stop" | "status", native: boolean): Promise<void> {
    if (message.subtype || !/^\d+\.\d+$/u.test(message.ts)) return;
    if (!native && message.kind === "channel-message" &&
        (this.config.role !== "worker" || !message.threadTs || message.mentionedUserIds?.length)) return;
    if (!this.chat.claimEvent(message.eventId)) return;
    const own = [...this.#turns.values()].filter(turn =>
      turn.channel === message.channelId && turn.user === message.userId);
    // A standalone DM control is unambiguous only when one thread is open.
    const direct = message.kind === "direct-message" && !message.threadTs;
    const threads = new Set(own.map(turn => turn.thread));
    if (direct && threads.size > 1) {
      await this.#post(message.channelId, message.ts, "Є кілька активних тредів. Напишіть команду у потрібному треді.");
      return;
    }
    const thread = message.threadTs ?? (direct ? own[0]?.thread : undefined) ?? message.ts;
    const targets = own.filter(turn => turn.thread === thread);
    const target = targets[0];
    if (!target) {
      if (!native && message.kind !== "channel-message") await this.#post(message.channelId, thread, "У цьому треді немає вашого активного запиту.");
      return;
    }
    if (Number(message.ts) <= Number(target.ts)) return;
    // Native stops belong to a processing session, never to a queued successor.
    if (native && (!target.startedAt || Number(message.ts) * 1_000 < target.startedAt)) return;
    if (command === "stop") {
      target.reporter.record({ type: "agent_stopping" });
      target.controller.abort();
      return;
    }
    const queued = targets.filter(turn => turn.startedAt === undefined).length;
    await this.#post(message.channelId, thread, `ℹ️ ${target.reporter.status}${queued ? ` · у черзі ${queued}` : ""}`);
  }

  async #receive(message: IncomingSlackMessage, native = false): Promise<void> {
    const { teamId, appId, allowedUserIds } = this.config.slack;
    if (message.teamId !== teamId || message.appId !== appId || message.botId || message.senderAppId ||
        message.userId === this.#botUserId || !allowedUserIds.includes(message.userId)) return;
    const channel = message.channelId;
    const thread = message.threadTs ?? message.ts;
    const command = !message.files.length && turnCommand(message.text);
    if (command) return this.#control(message, command, native);
    if (native) return;
    if (message.kind === "channel-message" && message.mentionedUserIds?.length) return;
    // Only the requesting human may answer a pending dialog. Other untagged
    // messages still go through role-based routing and cannot wake a manager.
    const queuedTask = queueBody(message.text);
    if (queuedTask !== undefined) message = { ...message, text: queuedTask };
    else {
      const dialog = this.#ui.consume(message, id => this.chat.claimEvent(id));
      if (dialog.handled) {
        if (dialog.acknowledgement) await this.#post(channel, thread, dialog.acknowledgement);
        return;
      }
    }

    let live: SlackLiveThreadReporter | undefined;
    let delivery: Promise<void> | undefined;
    const controller = new AbortController();
    let turn: ManagedTurn | undefined;
    const nativeStream = this.config.slack.nativeDmStreaming && this.config.role === "worker" && message.kind === "direct-message";
    const report = () => this.logger.warn("slack_work_thread_delivery_failed", { agentId: this.config.agentId, eventId: message.eventId, threadTs: thread });
    const reporter = () => {
      if (!live) {
        live = new SlackLiveThreadReporter({ client: this.#client, queue: this.#delivery, channel, threadTs: thread, onError: report,
          mentionRequired: this.config.role === "manager" && message.kind !== "direct-message",
          status: this.#statuses.forThread(channel, thread),
          stageFinal: (parts, format) => this.#finals.stage(`turn:${message.eventId}`, channel, thread, parts, format, nativeStream) });
        this.#reporters.add(live);
      }
      return live;
    };
    try {
      const receivedAt = Date.now();
      const outcome = await this.chat.handleMessage(message, {
        signal: controller.signal,
        queueOnly: queuedTask !== undefined,
        // The active prompt already carries the thread. Send only this user's edit.
        prepareSteering: () => downloadSlackFiles(this.config, message, this.credentials.botToken),
        onQueued: ({ waiting }) => {
          turn = { channel, thread, user: message.userId, ts: message.ts, controller, reporter: reporter() };
          this.#turns.set(message.eventId, turn);
          turn.reporter.start(waiting);
        },
        onStarted: () => {
          if (turn) turn.startedAt = Date.now();
          reporter().activate();
        },
        preparePrompt: async ({ managerMention, afterTs }) => {
          const current = await downloadSlackFiles(this.config, message, this.credentials.botToken);
          if (!message.threadTs) return current;
          const botUserId = this.#botUserId;
          try {
            const text = await addSlackThreadContext(message, current, args => this.#client.conversations.replies(args),
              { ...(afterTs ? { afterTs } : {}), ...(botUserId ? { botUserId } : {}) });
            return { text, contextThroughTs: message.ts };
          } catch {
            this.logger.warn("slack_thread_context_failed", { agentId: this.config.agentId, eventId: message.eventId });
            const fallback = this.#cache.context(message, afterTs, botUserId);
            return (fallback || (managerMention ? "Earlier Slack history is unavailable. Do not guess what was said.\n" : "")) + current;
          }
        },
        onPiEvent: event => reporter().record(event),
        onCompleted: async result => {
          this.#turns.delete(message.eventId);
          delivery = reporter().complete(result.text || EMPTY_TURN_TEXT).catch(report);
        },
        onFailed: async (error) => {
          this.#turns.delete(message.eventId);
          if (controller.signal.aborted && error === controller.signal.reason) {
            delivery ??= reporter().cancelled(turn?.startedAt === undefined).catch(report);
            return;
          }
          const reason = controller.signal.aborted ? "Pi не підтвердив зупинку. Перевірте виконані дії." : "Pi не завершив запит.";
          delivery ??= reporter().fail(`${reason} Ідентифікатор Slack: ${message.eventId}`).catch(report);
        },
      });
      if (outcome.type === "queue-help") {
        await this.#post(channel, thread, "Вкажіть завдання після `!черга`, наприклад `!черга підготуй підсумок`.");
      } else if (outcome.type === "steering") {
        this.logger.info("slack_steering", { agentId: this.config.agentId, eventId: message.eventId,
          result: outcome.result, elapsedMs: Date.now() - receivedAt });
        if (outcome.result !== "accepted") {
          const reason = outcome.result === "closed" ? "Запит уже завершився. Уточнення не застосовано."
            : outcome.result === "failed" ? "Не вдалося передати уточнення до Pi."
            : "Pi не підтвердив отримання уточнення. Перевірте результат перед повтором.";
          await this.#post(channel, thread, reason);
        }
      }
    } catch (error) {
      if (!controller.signal.aborted || error !== controller.signal.reason)
        this.logger.warn("slack_message_failed", { agentId: this.config.agentId, eventId: message.eventId });
    } finally {
      if (turn && this.#turns.get(message.eventId) === turn) this.#turns.delete(message.eventId);
      // Pi is free for the next request once its final is staged, regardless of Slack latency.
      await delivery;
      if (live) {
        await live.close();
        this.#reporters.delete(live);
        this.logger.info("slack_turn_delivery", { agentId: this.config.agentId, eventId: message.eventId, ...live.deliveryTiming });
      }
    }
  }
}
