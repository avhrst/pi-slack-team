import type { WebClient } from "@slack/web-api";
import { createHash } from "node:crypto";
import { compactProgressText, publicProgressEvent, toolActivity } from "../pi/activity-progress.js";
import type { PiEvent } from "../pi/events.js";
import { localChildProfiles } from "../tmux/subagents.js";
import { chunkSlackText } from "./chunk-text.js";
import { commandPreview } from "./command-preview.js";
import type { SlackDeliveryQueue } from "./delivery-queue.js";
import type { SlackFinalFormat } from "./final-outbox.js";
import { splitSlackMarkdown } from "./markdown-parts.js";
import { escapeSlackText } from "./mrkdwn.js";
import { deploymentSnapshot, type DeploymentSnapshot } from "./pi-progress.js";

export interface SlackWorkStep { kind: "step"; id: string; title: string; status: "in_progress" | "complete" | "error"; detail: string; code?: string }
export type SlackWorkProgressEntry = { kind: "note"; text: string } | SlackWorkStep;
const stepStatus = { in_progress: "⚙️ Виконується", complete: "✅ Завершено", error: "⚠️ Крок із помилкою або непідтвердженим результатом" } as const;

function stepTitle(name: unknown, args?: unknown): string {
  if (name === "subagent") {
    const input = args as { agent?: unknown; action?: unknown } | undefined;
    const profile = localChildProfiles.find(value => value === input?.agent);
    return profile ? `🔧 Локальний субагент · ${profile}`
      : input?.action === "list" || input?.action === "guide" ? "🔧 Переглядаю довідку про субагентів" : "🔧 Локальний субагент";
  }
  return `🔧 ${toolActivity(name)}`;
}

function publicNote(value: string): string {
  return compactProgressText(value
    .replace(/`([^`\n]+)`/gu, (_match, inline: string) => /^[\w.-]{1,64}$/u.test(inline) ? inline : "[технічний фрагмент приховано]")
    .replace(/\[([^\]\n]+)\]\(https?:\/\/[^)\s]+\)/gu, "$1")
    .replace(/https?:\/\/[^\s<>]+/giu, "[посилання]"));
}

export function renderSlackWorkProgress(entry: SlackWorkProgressEntry): string {
  if (entry.kind === "note") return escapeSlackText(entry.text);
  const heading = escapeSlackText(`${stepStatus[entry.status]} · ${entry.title}`);
  const code = entry.code ? `\n\`\`\`\n${escapeSlackText(entry.code)}\n\`\`\`` : "";
  return `${heading}${code}${entry.detail ? `\n${escapeSlackText(entry.detail)}` : ""}`;
}

function resultCodes(result: unknown): string[] {
  if (!result || typeof result !== "object" || !("content" in result) || !Array.isArray(result.content)) return [];
  const text = result.content.filter((part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string")
    .map(part => part.text).join("\n").slice(-64_000);
  return [...text.matchAll(/(?:^|\n)[ \t]*((?:ORA|PLS|TNS)-\d{5}|SP2-\d{4})\b/gu)].map(match => match[1]!);
}

interface WorkStepState { step: SlackWorkStep; name: unknown; snapshot?: DeploymentSnapshot; codes: string[] }

function stepDetail(state: WorkStepState): string {
  const parts: string[] = [];
  const status = state.snapshot;
  if (status) {
    parts.push(`${status.stage === "apex" ? "APEX" : "SQL"}: ${status.completed}/${status.planned} операцій, залишилося ${status.pending}`,
      `OK ${status.ok} · WARN ${status.warn} · FAIL ${status.fail} · SKIP ${status.skip}`);
    if (status.current) parts.push(`ТТ ${status.current}`);
  }
  if (state.codes.length) parts.push(`Коди: ${state.codes.join(", ")}`);
  return parts.join("\n");
}

/** Public, in-thread tool cards. Never relay arguments or raw stdout to Slack. */
export class SlackWorkProgress {
  readonly #steps = new Map<string, WorkStepState>();
  #lastNote: string | undefined;

  record(event: PiEvent): SlackWorkProgressEntry | undefined {
    if (event.type === "message_end") {
      const note = publicProgressEvent(event.message);
      return note ? this.record(note) : undefined;
    }
    if (["agent_progress", "public_notice"].includes(event.type) && typeof event.text === "string") {
      const text = publicNote(event.text);
      if (text) return this.#note(`${event.type === "public_notice" ? "ℹ️" : "💬"} ${text}`);
    }
    if (event.type === "agent_waiting") return this.#note("⏸️ Очікую на вашу відповідь у Slack.");
    if (event.type === "agent_resumed") return this.#note("▶️ Продовжую роботу.");
    if (event.type === "compaction_start") return this.#note("🗂️ Упорядковую накопичений контекст.");
    if (event.type === "auto_retry_start") return this.#note("🔄 Повторюю запит після тимчасової помилки.");
    if (!["tool_execution_start", "tool_execution_update", "tool_execution_end"].includes(event.type) || typeof event.toolCallId !== "string") return;

    const previous = this.#steps.get(event.toolCallId);
    if (previous && previous.step.status !== "in_progress") return;
    const command = event.toolName === "bash" && event.type === "tool_execution_start" ? commandPreview(event.args) : undefined;
    const state = previous ?? { name: event.toolName, codes: [], step: { kind: "step", id: createHash("sha256").update(event.toolCallId).digest("hex").slice(0, 32),
      title: command ? `🔧 ${command.title}` : stepTitle(event.toolName, event.args), status: "in_progress", detail: "",
      ...(command?.code ? { code: command.code } : {}) } };
    if (!previous) {
      if (this.#steps.size >= 256) {
        const removable = [...this.#steps].find(([, item]) => item.step.status !== "in_progress");
        if (!removable) return;
        this.#steps.delete(removable[0]);
      }
      this.#steps.set(event.toolCallId, state);
    }
    if (state.name === "bash" && event.type !== "tool_execution_start") {
      const payload = event.type === "tool_execution_update" ? event.partialResult : event.result;
      const snapshot = deploymentSnapshot(payload);
      if (snapshot) state.snapshot = snapshot;
      state.codes = [...new Set([...state.codes, ...resultCodes(payload)])].slice(-6);
    }
    const snapshot = state.snapshot;
    const warnings = snapshot && (snapshot.warn || snapshot.fail || snapshot.skip || snapshot.pending);
    const status = event.type === "tool_execution_end" ? (event.isError === true || warnings ? "error" : "complete") : state.step.status;
    const entry: SlackWorkStep = { ...state.step, status, detail: stepDetail(state) };
    if (previous && state.step.status === entry.status && state.step.detail === entry.detail) return;
    state.step = entry;
    return entry;
  }

  interrupt(): SlackWorkStep[] {
    return [...this.#steps.values()].filter(state => state.step.status === "in_progress").map(state => {
      state.step = { ...state.step, status: "error", detail: [state.step.detail, "Завершення кроку не підтверджено."].filter(Boolean).join("\n") };
      return state.step;
    });
  }

  #note(text: string): SlackWorkProgressEntry | undefined {
    if (this.#lastNote === text) return;
    this.#lastNote = text;
    return { kind: "note", text };
  }
}

interface ReporterOptions {
  client: { chat: Pick<WebClient["chat"], "postMessage" | "update"> };
  queue: SlackDeliveryQueue;
  channel: string;
  threadTs: string;
  onError: (error: unknown) => void;
  stageFinal: (parts: string[], format: SlackFinalFormat) => () => Promise<void>;
}

/** Progress is transient; only the final (or failure) is staged durably. */
export class SlackLiveThreadReporter {
  readonly #progress = new SlackWorkProgress();
  readonly #abort = new AbortController();
  readonly #pending = new Map<string, SlackWorkProgressEntry>();
  readonly #posted = new Map<string, { ts: string; text: string }>();
  readonly #uncertainCards = new Set<string>();
  #nativeCards = true;
  #accepting = true;
  #sequence = 0;
  #timer: NodeJS.Timeout | undefined;
  #draining: Promise<void> | undefined;
  #final: Promise<void> | undefined;

  constructor(private readonly options: ReporterOptions) {}

  record(event: PiEvent): void {
    if (!this.#accepting) return;
    const entry = this.#progress.record(event);
    if (!entry) return;
    this.#pending.set(entry.kind === "step" ? entry.id : `note-${++this.#sequence}`, entry);
    this.#timer ??= setTimeout(() => { this.#timer = undefined; void this.#flush(); }, 250).unref();
  }

  complete(text: string): Promise<void> {
    // Slack renders the existing Markdown; do not rewrite Pi's answer.
    if (!text.trim()) return this.#finish(["Агент завершив запит без текстової відповіді."], "text");
    return this.#finish(splitSlackMarkdown(text), "markdown");
  }

  fail(text: string): Promise<void> {
    return this.#finish([`🛑 ${escapeSlackText(publicNote(text) || "Запит перервано.")}`], "text");
  }

  async close(): Promise<void> {
    this.#accepting = false;
    clearTimeout(this.#timer);
    this.#abort.abort();
    this.#pending.clear();
    await this.#draining;
  }

  #finish(parts: string[], format: SlackFinalFormat): Promise<void> {
    this.#final ??= (async () => {
      const deliver = this.options.stageFinal(parts, format);
      this.#accepting = false;
      clearTimeout(this.#timer);
      for (const entry of this.#progress.interrupt()) this.#pending.set(entry.id, entry);
      await this.#flush();
      await deliver();
    })();
    return this.#final;
  }

  #flush(): Promise<void> {
    this.#draining ??= this.#deliver().finally(() => { this.#draining = undefined; });
    return this.#draining;
  }

  async #deliver(): Promise<void> {
    while (this.#pending.size && !this.#abort.signal.aborted) {
      const entries = [...this.#pending.values()];
      this.#pending.clear();
      let notes: string[] = [];
      for (const entry of entries) {
        if (this.#abort.signal.aborted) return;
        if (entry.kind === "note") { notes.push(renderSlackWorkProgress(entry)); continue; }
        await this.#sendNotes(notes);
        notes = [];
        await this.#writeCard(entry).catch(error => this.#error(error));
      }
      await this.#sendNotes(notes);
    }
  }

  async #sendNotes(notes: string[]): Promise<void> {
    if (!notes.length) return;
    for (const text of chunkSlackText(notes.join("\n\n"), 3_500)) {
      await this.#post(text).catch(error => this.#error(error));
    }
  }

  async #writeCard(step: SlackWorkStep): Promise<void> {
    if (this.#uncertainCards.has(step.id)) return;
    const text = renderSlackWorkProgress(step);
    const previous = this.#posted.get(step.id);
    if (previous?.text === text) return;
    try { await this.#sendCard(step, text, previous?.ts); }
    catch (error) {
      const code = (error as { data?: { error?: string } } | undefined)?.data?.error;
      if (this.#nativeCards && ["invalid_blocks", "invalid_block", "invalid_arguments"].includes(code ?? "")) {
        this.#nativeCards = false;
        await this.#sendCard(step, text, previous?.ts);
      } else {
        if (!previous) this.#uncertainCards.add(step.id);
        throw error;
      }
    }
  }

  async #sendCard(step: SlackWorkStep, text: string, ts?: string): Promise<void> {
    const { client, channel, queue } = this.options;
    const details = [stepStatus[step.status], step.detail].filter(Boolean).join("\n");
    const block = this.#nativeCards ? (step.code ? {
      type: "rich_text",
      elements: [
        { type: "rich_text_section", elements: [{ type: "text", text: `${stepStatus[step.status]} · ${step.title}`, style: { bold: true } }] },
        { type: "rich_text_preformatted", elements: [{ type: "text", text: step.code }] },
        ...(step.detail ? [{ type: "rich_text_section", elements: [{ type: "text", text: step.detail }] }] : []),
      ],
    } : { type: "task_card", task_id: step.id, title: step.title, status: step.status,
      details: { type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: details }] }] } }) : undefined;
    if (ts) {
      const existingTs = ts;
      await queue.send("update", () => client.chat.update({ channel, ts: existingTs, text, blocks: block ? [block] : [] }), this.#abort.signal);
    } else {
      const posted = await this.#post(text, block);
      if (!posted.ts) throw new Error("Slack did not confirm the task card timestamp");
      ts = posted.ts;
    }
    this.#posted.set(step.id, { ts, text });
  }

  #post(text: string, block?: { type: string }) {
    const { client, channel, queue, threadTs } = this.options;
    return queue.send("post", () => client.chat.postMessage({ channel, thread_ts: threadTs, text,
      ...(block ? { blocks: [block] } : {}), unfurl_links: false, unfurl_media: false }), this.#abort.signal, true);
  }

  #error(error: unknown): void {
    if (!this.#abort.signal.aborted) this.options.onError(error);
  }
}
