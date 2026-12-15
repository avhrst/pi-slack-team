import { createHash } from "node:crypto";
import type { WebClient } from "@slack/web-api";
import type { Registry, SlackFinalRow } from "../storage/registry.js";
import { confirmedRejection, type SlackDeliveryQueue } from "./delivery-queue.js";
import { deliverStreamFinal, SLACK_STREAM_START_CHARS } from "./stream-final.js";

const EVENT_TYPE = "pi_team_final";
const RETRY_MS = 30_000;
const PAGE_LIMIT = 25;
const SLACK_CLOCK_SKEW_MS = 5_000;
export type SlackFinalFormat = "text" | "markdown";

export class SlackFinalOutbox {
  readonly #active = new Map<string, Promise<void>>();
  readonly #staged = new Set<string>();
  #timer: NodeJS.Timeout | undefined;
  #sweep: Promise<void> | undefined;
  #closed = false;

  constructor(
    private readonly registry: Registry,
    private readonly client: Pick<WebClient, "chat" | "conversations">,
    private readonly queue: SlackDeliveryQueue,
    private readonly onError: (id: string) => void,
    private readonly scope: string,
    private readonly botUser: () => string | undefined,
    private readonly now = Date.now,
  ) {}

  stage(id: string, channel: string, thread: string, parts: string[], format: SlackFinalFormat = "text", nativeStream = false): () => Promise<void> {
    if (!parts.length) return async () => {};
    // Persist before handing the turn back to Pi or waiting for Slack.
    id = `${this.scope}:${id}`;
    const due = this.now() + RETRY_MS;
    const payload = format === "markdown" ? { format, parts } : parts;
    if (nativeStream && channel.startsWith("D") && format === "markdown" && parts.some(part => part.length > SLACK_STREAM_START_CHARS)) {
      this.registry.stageSlackStreamFinal(id, this.scope, channel, thread, parts, due);
    } else this.registry.stageSlackFinal(id, this.scope, channel, thread, payload, due);
    this.#staged.add(id);
    return () => {
      this.#staged.delete(id);
      return this.deliver(id).catch(error => { this.onError(id); throw error; });
    };
  }

  start(): void {
    const sweep = () => {
      if (this.#closed) return;
      this.#sweep ??= this.retryDue().catch(() => this.onError("outbox-sweep")).finally(() => { this.#sweep = undefined; });
    };
    sweep();
    this.#timer ??= setInterval(sweep, 5_000).unref();
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearInterval(this.#timer);
    await Promise.allSettled([...this.#active.values(), this.#sweep]);
  }

  async retryDue(): Promise<void> {
    const now = this.now();
    for (const id of [...this.registry.dueSlackFinals(now, this.scope), ...this.registry.dueSlackStreamFinals(now, this.scope)]) {
      if (this.#closed) break;
      if (this.#staged.has(id)) continue;
      await this.deliver(id).catch(() => this.onError(id));
    }
  }

  private deliver(id: string): Promise<void> {
    if (this.#closed) return Promise.reject(new Error("Slack final outbox closed"));
    const active = this.#active.get(id);
    if (active) return active;
    const delivery = this.#deliver(id).finally(() => this.#active.delete(id));
    this.#active.set(id, delivery);
    return delivery;
  }

  async #deliver(id: string): Promise<void> {
    if (this.registry.pendingSlackStreamFinal(id)) {
      await deliverStreamFinal(id, this.registry, this.client.chat, this.queue, this.now, () => this.#closed);
    }
    for (let row = this.registry.pendingSlackFinal(id); row; row = this.registry.pendingSlackFinal(id)) {
      const payload = JSON.parse(row.parts) as string[] | { format: "markdown"; parts: string[] };
      const markdown = !Array.isArray(payload) && payload.format === "markdown";
      const parts = Array.isArray(payload) ? payload : payload.parts;
      const text = parts[row.part];
      if (text === undefined) throw new Error("Invalid pending Slack final");
      const sendId = createHash("sha256").update(`${id}:${row.part}`).digest("hex");
      let knownRejected = false;
      try {
        if (row.attempted_at !== null && await this.#find(row, sendId, text, markdown)) {
          this.registry.advanceSlackFinal(id, row.part + 1 === parts.length, this.now());
          continue;
        }
        if (this.#closed) throw new Error("Slack final outbox closed");
        // Mark ambiguity *before* the network call. No SDK retry after an
        // ambiguous request; reconciliation is always the next step.
        const result = await this.queue.send("post", async () => {
          this.registry.markSlackFinalAttempt(id, this.now());
          try {
            return await this.client.chat.postMessage({
              channel: row!.channel, thread_ts: row!.thread,
              ...(markdown ? { markdown_text: text } : { text }),
              metadata: { event_type: EVENT_TYPE, event_payload: { send_id: sendId } },
              link_names: false, unfurl_links: false, unfurl_media: false,
            });
          } catch (error) {
            const value = error as { code?: string; statusCode?: number; data?: { error?: string } };
            knownRejected = confirmedRejection(error) ||
              (value?.code === "slack_webapi_platform_error" && ["not_in_channel", "channel_not_found", "invalid_auth", "missing_scope", "invalid_arguments", "msg_too_long", "thread_not_found", "is_archived"].includes(value.data?.error ?? ""));
            throw error;
          }
        }, undefined, true, "final", row.channel);
        if (!result.ts) throw new Error("Slack did not confirm final message timestamp");
        this.registry.advanceSlackFinal(id, row.part + 1 === parts.length, this.now());
      } catch {
        const retry = Math.min(15 * 60_000, RETRY_MS * 2 ** Math.min(row.attempts, 5));
        this.registry.deferSlackFinal(id, this.now() + retry, knownRejected);
        // Avoid exposing Slack request arguments in logs.
        throw new Error("Slack final queued for delivery recovery");
      }
    }
  }

  async #find(row: SlackFinalRow, sendId: string, text: string, markdown: boolean): Promise<boolean> {
    const oldest = ((row.attempted_at! - 60_000) / 1000).toFixed(6);
    let cursor: string | undefined;
    let unmarkedMatch = false;
    for (let page = 0; page < PAGE_LIMIT; page++) {
      if (this.#closed) throw new Error("Slack final outbox closed");
      const result = await this.client.conversations.replies({
        channel: row.channel, ts: row.thread, oldest, limit: 100, include_all_metadata: true,
        ...(cursor ? { cursor } : {}),
      });
      if (!result.ok || !Array.isArray(result.messages)) break;
      const botUser = this.botUser();
      if (!botUser) break;
      for (const message of result.messages) {
        const payload = message.metadata?.event_payload as { send_id?: string } | undefined;
        if (message.metadata?.event_type === EVENT_TYPE && payload?.send_id === sendId) {
          if (message.user === botUser) return true;
          if (!message.user) unmarkedMatch = true;
        }
        // Slack may render Markdown into different text and omit metadata.
        // A plausible bot reply near the send is not proof that we can repost.
        if (!payload?.send_id && message.ts !== row.thread && (!message.user || message.user === botUser) &&
            (message.text === text || (markdown && Number(message.ts) >= (row.attempted_at! - SLACK_CLOCK_SKEW_MS) / 1000))) unmarkedMatch = true;
      }
      cursor = result.response_metadata?.next_cursor?.trim();
      if (!cursor && !result.has_more && !unmarkedMatch) return false;
      if (!cursor) break;
    }
    throw new Error("Cannot reconcile Slack final safely");
  }
}
