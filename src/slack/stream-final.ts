import { createHash } from "node:crypto";
import type { WebClient } from "@slack/web-api";
import type { Registry, SlackStreamFinalRow, SlackStreamIntent } from "../storage/registry.js";
import { confirmedRejection, type SlackDeliveryQueue } from "./delivery-queue.js";

export const SLACK_STREAM_START_CHARS = 1_200;
const APPEND_CHARS = 3_000;
const RETRY_MS = 30_000;
const writeMethod = { start: "startStream", append: "appendStream", stop: "stopStream" } as const;
const unavailable = new Set(["unknown_method", "not_allowed_token_type", "missing_scope", "invalid_arguments", "invalid_arg_name",
  "feature_not_enabled", "unsupported_channel_type", "streaming_not_enabled"]);
const errorCode = (error: unknown) => (error as { data?: { error?: string } } | undefined)?.data?.error;

function splitAt(text: string, from: number, limit: number): number {
  let end = Math.min(from + limit, text.length);
  // Preserve complete Unicode characters and CRLF across stream API calls.
  if (end < text.length && ((text[end - 1] === "\r" && text[end] === "\n") ||
      (text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff && text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff))) --end;
  return end;
}

/** `start` and `append` are non-idempotent: save intent and confirmed offset
 * around each call. An uncertain text write is kept for manual reconciliation,
 * never played again or handed to ordinary postMessage. Textless stop can retry. */
export async function deliverStreamFinal(
  id: string, registry: Registry, chat: Pick<WebClient["chat"], "startStream" | "appendStream" | "stopStream">,
  queue: SlackDeliveryQueue, now: () => number, closed: () => boolean,
): Promise<void> {
  for (let row = registry.pendingSlackStreamFinal(id); row; row = registry.pendingSlackStreamFinal(id)) {
    if (row.due === null) return;
    if (row.intent === "start" || row.intent === "append") {
      registry.deferSlackStreamFinal(id, null);
      throw new Error("Slack native stream requires reconciliation");
    }
    if (closed()) throw new Error("Slack final outbox closed");
    const current: SlackStreamFinalRow = row;
    const parts = JSON.parse(row.parts) as string[];
    const part = parts[row.part];
    if (typeof part !== "string" || row.offset < 0 || row.offset > part.length || !row.channel.startsWith("D")) {
      registry.deferSlackStreamFinal(id, null);
      throw new Error("Invalid Slack native stream checkpoint");
    }
    const { channel, thread, stream_ts: ts, offset } = row;
    const isLast = row.part === parts.length - 1;
    if (!ts && (offset === part.length || part.length === 0)) {
      registry.advanceSlackStreamFinal(id, isLast);
      continue;
    }
    const intent: SlackStreamIntent = ts ? offset === part.length ? "stop" : "append" : "start";
    const end = splitAt(part, offset, intent === "start" ? SLACK_STREAM_START_CHARS : APPEND_CHARS);
    const markdown_text = part.slice(offset, end);
    try {
      await queue.send(writeMethod[intent], async () => {
        registry.setSlackStreamIntent(id, intent);
        try {
          if (intent === "start") {
            const result = await chat.startStream({ channel, thread_ts: thread, markdown_text });
            if (!result.ts) throw new Error("Slack did not confirm the native stream timestamp");
            registry.confirmSlackStreamBytes(id, result.ts, end);
          } else if (intent === "append") {
            await chat.appendStream({ channel, ts: ts!, markdown_text });
            registry.confirmSlackStreamBytes(id, ts, end);
          } else {
            const send_id = createHash("sha256").update(`${id}:stream:${current.part}:${ts}`).digest("hex");
            await chat.stopStream({ channel, ts: ts!, metadata: { event_type: "pi_team_final", event_payload: { send_id } } });
            registry.advanceSlackStreamFinal(id, isLast);
          }
        } catch (error) {
          const code = errorCode(error);
          if (confirmedRejection(error)) registry.setSlackStreamIntent(id, null);
          else if (intent === "start" && code && unavailable.has(code)) {
            // Only explicit rejection permits fallback; the current suffix was never sent.
            registry.fallbackSlackStreamFinal(current, [part.slice(offset), ...parts.slice(current.part + 1)], now());
            return;
          } else if (ts && code === "message_not_in_streaming_state") {
            // Slack closes expired streams; keep the confirmed prefix and never resend it.
            if (intent === "stop") registry.advanceSlackStreamFinal(id, isLast);
            else registry.confirmSlackStreamBytes(id, null, offset);
            return;
          }
          throw error;
        }
      }, undefined, intent !== "stop", "final", channel);
    } catch {
      const checkpoint = registry.pendingSlackStreamFinal(id);
      const uncertain = checkpoint?.intent === "start" || checkpoint?.intent === "append";
      registry.deferSlackStreamFinal(id, uncertain ? null : now() + RETRY_MS);
      throw new Error(uncertain ? "Slack native stream requires reconciliation" : "Slack native stream queued for delivery recovery");
    }
  }
}
