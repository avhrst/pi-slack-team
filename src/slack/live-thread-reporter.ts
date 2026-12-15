import type { WebClient } from "@slack/web-api";
import { publicProgressEvent, toolActivity } from "../pi/activity-progress.js";
import type { PiEvent } from "../pi/events.js";
import { localChildProfiles } from "../tmux/subagents.js";
import { commandPreview } from "./command-preview.js";
import { answerPreview } from "./answer-preview.js";
import type { SlackDeliveryQueue } from "./delivery-queue.js";
import type { SlackFinalFormat } from "./final-outbox.js";
import { splitSlackMarkdown } from "./markdown-parts.js";
import { escapeSlackText } from "./mrkdwn.js";
import { deploymentSnapshot, type DeploymentSnapshot } from "./pi-progress.js";
import type { ThreadStatus } from "./thread-status.js";

const CARD_DELAY_MS = 500;
const CARD_INTERVAL_MS = 1_050;
const STATUS_REFRESH_MS = 90_000;
const CARD_REFRESH_MS = 15_000;
const MAX_TRACKED_STEPS = 256;
const MAX_PREVIEWS = 3;
const PROGRESS_EVENT_TYPE = "pi_team_progress";
type Terminal = "complete" | "error" | "cancelled" | "pending";

interface Step {
  title: string; name: unknown; state: "running" | "complete" | "error"; code?: string;
  snapshot?: DeploymentSnapshot; codes: string[];
}

function stepTitle(name: unknown, args?: unknown): string {
  if (name === "subagent") {
    const input = args as { agent?: unknown; action?: unknown } | undefined;
    const profile = localChildProfiles.find(value => value === input?.agent);
    return profile ? `Локальний субагент · ${profile}`
      : input?.action === "list" || input?.action === "guide" ? "Переглядаю довідку про субагентів" : "Локальний субагент";
  }
  return toolActivity(name);
}

function resultCodes(result: unknown): string[] {
  if (!result || typeof result !== "object" || !("content" in result) || !Array.isArray(result.content)) return [];
  const text = result.content.filter((part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string")
    .map(part => part.text).join("\n").slice(-8_000);
  return [...text.matchAll(/(?:^|\n)[ \t]*((?:ORA|PLS|TNS)-\d{5}|SP2-\d{4})\b/gu)].map(match => match[1]!);
}

function detail(step: Step): string {
  const status = step.snapshot;
  const parts = status ? [
    status.stage === "preflight"
      ? `Перевірка цілей: ${status.completed}/${status.planned} ТТ, залишилося ${status.pending}`
      : `${status.stage === "apex" ? "APEX" : "SQL"}: ${status.completed}/${status.planned} операцій, залишилося ${status.pending}`,
    `OK ${status.ok} · WARN ${status.warn} · FAIL ${status.fail} · SKIP ${status.skip}`,
    ...(status.current ? [`ТТ ${status.current}`] : []),
  ] : [];
  if (step.codes.length) parts.push(`Коди: ${step.codes.join(", ")}`);
  return parts.join("\n");
}

/** A bounded projection of observed tool facts. Never publishes tool output or unsafe arguments. */
export class SlackWorkProgress {
  readonly #steps = new Map<string, Step>();
  #completed = 0;
  #failed = 0;
  #clarifications = 0;
  #draft = "";
  phase = "Запит прийнято";
  observedAt: number | undefined;

  record(event: PiEvent, now: number): boolean {
    if (event.type === "agent_steered") {
      ++this.#clarifications;
      this.#draft = "";
      this.observedAt = now;
      return true;
    }
    if (event.type === "answer_preview" && typeof event.text === "string") {
      this.#draft = event.text.slice(0, 16_000);
      this.phase = "Пишу відповідь";
      this.observedAt = now;
      return true;
    }
    const signal: Record<string, string> = {
      agent_start: "Опрацьовую запит", preview_reset: "Продовжую роботу",
      agent_stopping: "Зупиняю роботу",
      agent_waiting: "Очікую на вашу відповідь у Slack", agent_resumed: "Продовжую роботу",
      compaction_start: "Упорядковую накопичений контекст", auto_retry_start: "Повторюю запит після тимчасової помилки",
    };
    if (Object.hasOwn(signal, event.type)) {
      this.#draft = "";
      this.phase = signal[event.type]!;
      this.observedAt = now;
      return true;
    }
    if (!["tool_execution_start", "tool_execution_update", "tool_execution_end"].includes(event.type) || typeof event.toolCallId !== "string") return false;
    const id = event.toolCallId;
    let step = this.#steps.get(id);
    if (step && step.state !== "running") return false;
    if (!step) {
      if (event.type !== "tool_execution_start") return false;
      if (this.#steps.size >= MAX_TRACKED_STEPS) {
        const removable = [...this.#steps].find(([, item]) => item.state !== "running");
        if (!removable) return false;
        this.#steps.delete(removable[0]);
      }
      const preview = event.toolName === "bash" ? commandPreview(event.args) : undefined;
      step = { title: preview?.title ?? stepTitle(event.toolName, event.args), name: event.toolName, state: "running", codes: [],
        ...(preview?.code ? { code: preview.code } : {}) };
      this.#steps.set(id, step);
    } else if (event.type === "tool_execution_start") return false;
    const oldDetail = detail(step);
    if (step.name === "bash" && event.type !== "tool_execution_start") {
      const payload = event.type === "tool_execution_update" ? event.partialResult : event.result;
      const snapshot = deploymentSnapshot(payload);
      if (snapshot) step.snapshot = snapshot;
      step.codes = [...new Set([...step.codes, ...resultCodes(payload)])].slice(-6);
    }
    if (event.type === "tool_execution_end") {
      const status = step.snapshot;
      const warnings = status && (status.warn || status.fail || status.skip || status.pending);
      step.state = event.isError === true || warnings ? "error" : "complete";
      if (step.state === "error") ++this.#failed;
      else ++this.#completed;
    }
    if (event.type === "tool_execution_update" && oldDetail === detail(step)) return false;
    const active = [...this.#steps.values()].findLast(item => item.state === "running");
    this.#draft = "";
    this.phase = active?.title ?? "Опрацьовую результати";
    this.observedAt = now;
    return true;
  }

  get summary(): string {
    return this.#steps.size ? ` · завершено ${this.#completed} · попереджень/помилок ${this.#failed}` : "";
  }

  get steeringNotice(): string {
    return this.#clarifications ? `Уточнення прийнято · ${this.#clarifications}` : "";
  }

  render(now: number, elapsed: number, terminal?: Terminal, mentionRequired = false) {
    const steps = [...this.#steps.values()];
    const active = steps.filter(item => item.state === "running").length;
    const unconfirmed = terminal && active ? ` · без підтвердження ${active}` : "";
    const draft = !terminal && this.#draft ? answerPreview(this.#draft) : "";
    const phase = terminal === "complete" ? "✅ Завершено" : terminal === "error" ? "🛑 Запит не завершено"
      : terminal === "cancelled" ? "⏹️ Зупинено" : terminal === "pending" ? "⏳ Результат збережено для доставки"
      : `${draft ? "✍️" : "⚙️"} ${this.phase}`;
    const header = `${phase} · ${elapsed} с`;
    const summary = steps.length ? `В роботі ${terminal ? 0 : active}${this.summary}${unconfirmed}` : "";
    const sinceLast = this.observedAt === undefined ? elapsed : Math.max(0, Math.floor((now - this.observedAt) / 1000));
    const quiet = terminal || sinceLast * 1000 < CARD_REFRESH_MS ? "" : this.observedAt === undefined
      ? "\nЩе немає подій від агента."
      : `\nОстання подія від агента — ${sinceLast} с тому.`;
    const previews = steps.filter(item => item.code).slice(-MAX_PREVIEWS);
    const lastDetail = steps.findLast(item => detail(item));
    const status = lastDetail ? detail(lastDetail) : "";
    const section = (text: string, bold = false) => ({ type: "rich_text_section" as const, elements: [
      { type: "text" as const, text, ...(bold ? { style: { bold: true } } : {}) },
    ] });
    const lines = previews.map(item => ({
      label: `${item.state === "complete" ? "✅" : item.state === "error" || terminal ? "⚠️" : "⚙️"} ${item.title}`,
      code: item.code!,
    }));
    const details = [this.steeringNotice, summary, quiet.trim(), draft].filter(Boolean).join("\n");
    const controls = terminal ? "" : `${mentionRequired ? "У треді зі згадкою агента" : "У треді"} · !статус · !стоп · !черга …`;
    return {
      preview: Boolean(draft),
      text: [escapeSlackText([header, details].filter(Boolean).join("\n")), ...lines.map(item =>
        `${escapeSlackText(item.label)}\n\`\`\`\n${escapeSlackText(item.code)}\n\`\`\``), escapeSlackText(status), controls].filter(Boolean).join("\n"),
      block: { type: "rich_text" as const, elements: [section(`${header}\n`, true), ...(details ? [section(`${details}\n`)] : []),
        ...lines.flatMap(item => [section(`${item.label}\n`), { type: "rich_text_preformatted" as const,
          elements: [{ type: "text" as const, text: item.code }] }]), ...(status ? [section(`\n${status}\n`)] : []),
        ...(controls ? [section(controls)] : [])] },
    };
  }
}

interface ReporterOptions {
  client: { chat: Pick<WebClient["chat"], "postMessage" | "update"> };
  queue: SlackDeliveryQueue;
  channel: string;
  threadTs: string;
  onError: (error: unknown) => void;
  stageFinal: (parts: string[], format: SlackFinalFormat) => () => Promise<void>;
  status?: ThreadStatus;
  mentionRequired?: boolean;
  now?: () => number;
}

/** One transient card, with a separate lossless commentary and durable final lane. */
export class SlackLiveThreadReporter {
  readonly #progress = new SlackWorkProgress();
  readonly #stop = new AbortController();
  readonly #stopLiveCard = new AbortController();
  readonly #now: () => number;
  #startedAt: number | undefined;
  #lastWriteAt = -Infinity;
  #lastText: string | undefined;
  #statusTimer: NodeJS.Timeout | undefined;
  #refreshTimer: NodeJS.Timeout | undefined;
  #cardTimer: NodeJS.Timeout | undefined;
  #cardWrite: Promise<void> | undefined;
  #cardTs: string | undefined;
  #cardUncertain = false;
  #nativeBlocks = true;
  #revision = 0;
  #renderedRevision = 0;
  #notes = Promise.resolve();
  #terminal: Terminal | undefined;
  #queued = false;
  #waiting = false;
  #stopping = false;
  #finishedAt: number | undefined;
  #final: Promise<void> | undefined;
  readonly #timing: { statusMs?: number; cardMs?: number; previewMs?: number; finalMs?: number } = {};

  constructor(private readonly options: ReporterOptions) { this.#now = options.now ?? Date.now; }

  /** API confirmations measured from admission, without prompt or response text. */
  get deliveryTiming() { return { ...this.#timing, outcome: this.#terminal }; }

  get status(): string {
    const elapsed = Math.max(0, Math.floor((this.#now() - (this.#startedAt ?? this.#now())) / 1000));
    return [`${this.#progress.phase}${this.#progress.summary} · ${elapsed} с`, this.#progress.steeringNotice].filter(Boolean).join(" · ");
  }

  start(queued = false): void {
    if (this.#startedAt !== undefined || this.#terminal || this.#stop.signal.aborted) return;
    this.#startedAt = this.#now();
    this.#queued = queued;
    if (queued) this.#progress.phase = "Запит у черзі";
    else void this.#showStatus();
    this.#scheduleCard();
    this.#refreshTimer = setInterval(() => {
      // Refresh one card even when a tool has no new output. Elapsed time is
      // not a deployment result; the last observed phase and counts stay put.
      ++this.#revision;
      this.#scheduleCard();
    }, CARD_REFRESH_MS).unref();
  }

  activate(): void {
    if (!this.#queued || this.#terminal || this.#stop.signal.aborted) return;
    this.#queued = false;
    this.#progress.phase = "Готую запит";
    ++this.#revision;
    this.#scheduleCard();
    void this.#showStatus();
  }

  record(event: PiEvent): void {
    if (this.#terminal || this.#stopping || this.#stop.signal.aborted) return;
    this.start();
    if (event.type === "agent_stopping") this.#stopping = true;
    if (event.type === "agent_waiting" || event.type === "agent_resumed") {
      this.#waiting = event.type === "agent_waiting";
      void this.#showStatus();
    }
    const note = event.type === "message_end" ? publicProgressEvent(event.message) : event;
    if (note?.type === "agent_progress" && typeof note.text === "string" && note.text.trim()) {
      const text = note.text;
      this.#notes = this.#notes.then(() => this.#sendNote(text)).catch(error => this.#error(error));
    } else if (this.#progress.record(event, this.#now())) {
      ++this.#revision;
      this.#scheduleCard();
    }
  }

  complete(text: string): Promise<void> {
    return text.trim() ? this.#finish(splitSlackMarkdown(text), "markdown", "complete") :
      this.#finish(["Агент завершив запит без текстової відповіді."], "text", "complete");
  }

  fail(text: string): Promise<void> {
    return this.#finish([`🛑 ${escapeSlackText(text || "Запит перервано.")}`], "text", "error");
  }

  cancelled(queued: boolean): Promise<void> {
    return this.#finish([queued ? "⏹️ Запит знято з черги. Pi його не запускав."
      : "⏹️ Запит зупинено. Уже виконані дії залишаються чинними."], "text", "cancelled");
  }

  async close(): Promise<void> {
    this.#stop.abort();
    this.#stopTimers();
    await Promise.allSettled([this.#notes, this.#cardWrite, this.#final, this.options.status?.clear()]);
  }

  #finish(parts: string[], format: SlackFinalFormat, terminal: Terminal): Promise<void> {
    if (this.#final) return this.#final;
    // Persist synchronously before allowing the next Pi turn to start.
    const deliver = this.options.stageFinal(parts, format);
    this.#terminal = terminal;
    this.#finishedAt = this.#now();
    this.#stopTimers();
    const final = this.#notes.then(deliver).then(() => { this.#timing.finalMs = this.#now() - (this.#startedAt ?? this.#finishedAt!); });
    const activeCard = this.#cardWrite;
    this.#final = (async () => {
      try {
        await final;
      } catch (error) {
        this.#terminal = "pending";
        throw error;
      } finally {
        // Slack can leave the spinner visible if active races the last post.
        // Set it after delivery and the final edit, including on rejected posts.
        await activeCard;
        if (this.#cardTs && !this.#stop.signal.aborted) await this.#writeCard(true).catch(error => this.#error(error));
        await this.options.status?.clear();
      }
    })();
    return this.#final;
  }

  #stopTimers(): void {
    this.#stopLiveCard.abort();
    clearTimeout(this.#cardTimer);
    clearTimeout(this.#statusTimer);
    clearInterval(this.#refreshTimer);
  }

  async #showStatus(): Promise<void> {
    if (this.#terminal || this.#stop.signal.aborted || !this.options.status) return;
    clearTimeout(this.#statusTimer);
    const shown = await this.options.status.show(this.#waiting);
    if (shown) this.#timing.statusMs ??= this.#now() - this.#startedAt!;
    if (shown && !this.#terminal && !this.#stop.signal.aborted) {
      clearTimeout(this.#statusTimer);
      this.#statusTimer = setTimeout(() => void this.#showStatus(), STATUS_REFRESH_MS).unref();
    }
  }

  #scheduleCard(): void {
    if (this.#terminal || this.#stop.signal.aborted || this.#cardUncertain || this.#cardWrite || this.#cardTimer) return;
    const due = Math.max(this.#startedAt! + (this.#queued ? 0 : CARD_DELAY_MS), this.#lastWriteAt + CARD_INTERVAL_MS);
    this.#cardTimer = setTimeout(() => {
      this.#cardTimer = undefined;
      this.#cardWrite = this.#writeCard(false).catch(error => this.#error(error)).finally(() => {
        this.#cardWrite = undefined;
        if (this.#revision !== this.#renderedRevision) this.#scheduleCard();
      });
    }, Math.max(0, due - this.#now())).unref();
  }

  async #sendNote(original: string): Promise<void> {
    const { client, channel, queue, threadTs } = this.options;
    for (const markdown_text of splitSlackMarkdown(original)) {
      await queue.send("post", () => client.chat.postMessage({ channel, thread_ts: threadTs, markdown_text,
        link_names: false, unfurl_links: false, unfurl_media: false }), this.#stop.signal, true, "normal", channel);
    }
  }

  async #writeCard(terminal: boolean): Promise<void> {
    const { client, channel, queue, threadTs } = this.options;
    const signal = terminal ? this.#stop.signal : this.#stopLiveCard.signal;
    const ts = this.#cardTs;
    const send = () => queue.send(ts ? "update" : "post", async () => {
      signal.throwIfAborted();
      const now = this.#now();
      const elapsed = Math.max(0, Math.floor(((terminal ? this.#finishedAt! : now) - this.#startedAt!) / 1000));
      const card = this.#progress.render(now, elapsed, terminal ? this.#terminal : undefined, this.options.mentionRequired);
      this.#renderedRevision = this.#revision;
      if (card.text === this.#lastText) return;
      this.#lastWriteAt = now;
      const message = { channel, text: card.text, link_names: false, blocks: this.#nativeBlocks ? [card.block] : [] };
      if (ts) await client.chat.update({ ...message, ts });
      else {
        const posted = await client.chat.postMessage({ ...message, thread_ts: threadTs, unfurl_links: false, unfurl_media: false,
          metadata: { event_type: PROGRESS_EVENT_TYPE, event_payload: {} } });
        if (!posted.ts) throw new Error("Slack did not confirm the progress card timestamp");
        this.#cardTs = posted.ts;
      }
      this.#timing.cardMs ??= this.#now() - this.#startedAt!;
      if (card.preview) this.#timing.previewMs ??= this.#now() - this.#startedAt!;
      this.#lastText = card.text;
    }, signal, !ts, "progress", channel);
    try { await send(); }
    catch (error) {
      if (signal.aborted) return;
      const code = (error as { data?: { error?: string } } | undefined)?.data?.error;
      if (this.#nativeBlocks && ["invalid_blocks", "invalid_block", "invalid_arguments"].includes(code ?? "")) {
        this.#nativeBlocks = false;
        try { await send(); } catch (fallbackError) { if (!ts) this.#cardUncertain = true; throw fallbackError; }
      } else {
        if (!ts) this.#cardUncertain = true;
        throw error;
      }
    }
  }

  #error(error: unknown): void {
    if (!this.#stop.signal.aborted) this.options.onError(error);
  }
}
