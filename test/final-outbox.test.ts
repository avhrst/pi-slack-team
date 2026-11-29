import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WebClient } from "@slack/web-api";
import { describe, expect, it, vi } from "vitest";
import { Registry } from "../src/storage/registry.js";
import { SlackFinalOutbox } from "../src/slack/final-outbox.js";
import { SlackDeliveryQueue } from "../src/slack/delivery-queue.js";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "pi-final-outbox-"));
  let registry = new Registry(join(dir, "state.sqlite"));
  let now = 1_800_000_000_000;
  const post = vi.fn<WebClient["chat"]["postMessage"]>();
  const replies = vi.fn<WebClient["conversations"]["replies"]>();
  const startStream = vi.fn<WebClient["chat"]["startStream"]>().mockResolvedValue({ ok: true, ts: "123.457" });
  const appendStream = vi.fn<WebClient["chat"]["appendStream"]>().mockResolvedValue({ ok: true });
  const stopStream = vi.fn<WebClient["chat"]["stopStream"]>().mockResolvedValue({ ok: true });
  const open = (scope = "TEAM:APP") => new SlackFinalOutbox(registry,
    { chat: { postMessage: post, startStream, appendStream, stopStream }, conversations: { replies } } as unknown as WebClient,
    new SlackDeliveryQueue(0), vi.fn(), scope, () => "UBOT", () => now);
  return { post, replies, startStream, appendStream, stopStream, open, pending: (id: string) => registry.pendingSlackFinal(`TEAM:APP:${id}`),
    stream: (id: string) => registry.pendingSlackStreamFinal(`TEAM:APP:${id}`),
    restart: () => { registry.close(); registry = new Registry(join(dir, "state.sqlite")); now += 60_000; return open(); },
    advance: () => { now += 60_000; },
    close: () => { registry.close(); rmSync(dir, { recursive: true, force: true }); } };
}

describe("durable Slack native streams", () => {
  const original = "# Answer\r\n" + "x".repeat(1_189) + "🙂\n" + "```js\n  f<T>(a && b);\n```\n\n".repeat(160);
  const stage = (outbox: SlackFinalOutbox, id = "stream") => outbox.stage(id, "D1", "123.456", [original], "markdown", true);

  it("preserves exact Markdown across start, append and stop and does not replay on restage", async () => {
    const f = fixture();
    try {
      const outbox = f.open();
      await stage(outbox)();
      const first = f.startStream.mock.calls[0]![0].markdown_text;
      const rest = f.appendStream.mock.calls.map(([args]) => args.markdown_text).join("");
      expect(first).toHaveLength(1199); // never split the emoji between calls
      expect(first + rest).toBe(original);
      expect(f.stopStream).toHaveBeenCalledWith(expect.objectContaining({ channel: "D1", ts: "123.457", metadata: expect.any(Object) }));
      expect(f.stream("stream")).toBeUndefined();
      await outbox.stage("stream", "D1", "123.456", [original], "markdown", false)();
      expect(f.post).not.toHaveBeenCalled();
      expect(f.startStream).toHaveBeenCalledOnce();
    } finally { f.close(); }
  });

  it("does not resend an ambiguously delivered append after restart", async () => {
    const f = fixture();
    try {
      f.appendStream.mockRejectedValueOnce(new Error("acknowledgement lost"));
      await expect(stage(f.open())()).rejects.toThrow("requires reconciliation");
      expect(f.stream("stream")).toMatchObject({ stream_ts: "123.457", offset: 1199, intent: "append", due: null });
      const restarted = f.restart();
      await restarted.retryDue();
      await restarted.stage("stream", "D1", "123.456", [original], "markdown")();
      expect(f.startStream).toHaveBeenCalledOnce();
      expect(f.appendStream).toHaveBeenCalledOnce();
      expect(f.post).not.toHaveBeenCalled();
      expect(f.pending("stream")).toBeUndefined();
    } finally { f.close(); }
  });

  it("does not fall back after an ambiguous native start", async () => {
    const f = fixture();
    try {
      f.startStream.mockRejectedValueOnce(new Error("post may have been accepted"));
      await expect(stage(f.open())()).rejects.toThrow("requires reconciliation");
      expect(f.stream("stream")).toMatchObject({ stream_ts: null, offset: 0, intent: "start", due: null });
      await f.restart().retryDue();
      expect(f.startStream).toHaveBeenCalledOnce();
      expect(f.post).not.toHaveBeenCalled();
    } finally { f.close(); }
  });

  it("falls back to ordinary native Markdown only after explicit lack of support", async () => {
    const f = fixture();
    try {
      f.startStream.mockRejectedValueOnce({ data: { error: "missing_scope" } });
      f.post.mockResolvedValueOnce({ ok: true, ts: "123.458" });
      await stage(f.open())();
      expect(f.post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ markdown_text: original }));
      expect(f.stream("stream")).toBeUndefined();
      expect(f.pending("stream")).toBeUndefined();
    } finally { f.close(); }
  });

  it("continues only the unaccepted suffix after explicit stream expiry", async () => {
    const f = fixture();
    try {
      f.startStream.mockResolvedValueOnce({ ok: true, ts: "123.457" }).mockResolvedValueOnce({ ok: true, ts: "123.458" });
      f.appendStream.mockRejectedValueOnce({ data: { error: "message_not_in_streaming_state" } });
      await stage(f.open())();
      const started = f.startStream.mock.calls.map(([args]) => args.markdown_text);
      expect(started[1]).toBe(original.slice(started[0]!.length, started[0]!.length + 1200));
      const confirmed = started.join("") + f.appendStream.mock.calls.slice(1).map(([args]) => args.markdown_text).join("");
      expect(confirmed).toBe(original);
      expect(f.stopStream).toHaveBeenCalledWith(expect.objectContaining({ ts: "123.458" }));
    } finally { f.close(); }
  });

  it("honors Retry-After for explicitly rejected append without repeating the confirmed prefix", async () => {
    vi.useFakeTimers();
    const f = fixture();
    try {
      f.appendStream.mockRejectedValueOnce({ code: "slack_webapi_rate_limited_error", retryAfter: 3 });
      const delivery = stage(f.open())();
      await vi.advanceTimersByTimeAsync(2_999);
      expect(f.startStream).toHaveBeenCalledOnce();
      expect(f.appendStream).toHaveBeenCalledOnce();
      expect(f.stream("stream")).toMatchObject({ offset: 1199, intent: null });
      await vi.advanceTimersByTimeAsync(1);
      await delivery;
      expect(f.appendStream.mock.calls[1]).toEqual(f.appendStream.mock.calls[0]);
      expect(f.startStream).toHaveBeenCalledOnce();
      expect(f.post).not.toHaveBeenCalled();
      expect(f.stream("stream")).toBeUndefined();
    } finally { f.close(); vi.useRealTimers(); }
  });

  it("recovers a lost textless stop after a restart, without resending text", async () => {
    const f = fixture();
    try {
      f.stopStream.mockRejectedValueOnce(new Error("acknowledgement lost"));
      await expect(stage(f.open())()).rejects.toThrow("queued");
      expect(f.stream("stream")).toMatchObject({ intent: "stop", offset: original.length });
      f.stopStream.mockRejectedValueOnce({ data: { error: "message_not_in_streaming_state" } });
      await f.restart().retryDue();
      expect(f.stopStream).toHaveBeenCalledTimes(2);
      expect(f.startStream).toHaveBeenCalledOnce();
      expect(f.stream("stream")).toBeUndefined();
      expect(f.post).not.toHaveBeenCalled();
    } finally { f.close(); }
  });
});

describe("Slack final outbox", () => {
  it("recovers a committed first chunk after restart without posting it twice", async () => {
    const f = fixture();
    try {
      const first = f.open();
      f.post.mockRejectedValueOnce(new Error("lost acknowledgement"));
      const deliver = first.stage("ev1", "D1", "123.456", ["first", "second"]);
      expect(f.pending("ev1")?.attempted_at).toBeNull();
      await expect(deliver()).rejects.toThrow("queued");
      expect(f.pending("ev1")?.attempted_at).not.toBeNull();
      const metadata = f.post.mock.calls[0]![0].metadata;
      f.replies.mockResolvedValueOnce({ ok: true, messages: [{ ts: "123.457", user: "UBOT", text: "first", metadata }] });
      f.post.mockResolvedValueOnce({ ok: true, ts: "123.458" });
      await first.close();
      const after = f.restart();
      await after.retryDue();
      expect(f.post.mock.calls.map(([args]) => args.text)).toEqual(["first", "second"]);
      expect(f.pending("ev1")).toBeUndefined();
      await after.stage("ev1", "D1", "123.456", ["duplicate"])();
      expect(f.post).toHaveBeenCalledTimes(2);
    } finally { f.close(); }
  });

  it("recovers native Markdown from SQLite and keeps its bytes and delivery identity", async () => {
    const f = fixture();
    try {
      const original = "\n```js\n  f<T>(a && b);\n```\n";
      const before = f.open();
      f.post.mockRejectedValueOnce(new Error("lost acknowledgement"));
      await expect(before.stage("raw", "D1", "123.456", [original], "markdown")()).rejects.toThrow("queued");
      const first = f.post.mock.calls[0]![0];
      expect(first).toMatchObject({ markdown_text: original, link_names: false });
      expect(first).not.toHaveProperty("text");
      expect(f.pending("raw")?.parts).toBe(JSON.stringify({ format: "markdown", parts: [original] }));
      const after = f.restart();
      f.replies.mockResolvedValueOnce({ ok: true, messages: [{ ts: "123.457", user: "UBOT", text: "Slack rendered it differently", metadata: first.metadata }] });
      await after.retryDue();
      expect(f.pending("raw")).toBeUndefined();
      expect(f.post).toHaveBeenCalledOnce();
    } finally { f.close(); }
  });

  it("does not resend rendered Markdown when Slack IDs are missing and the clock is slightly behind", async () => {
    const f = fixture();
    try {
      const before = f.open();
      f.post.mockRejectedValueOnce(new Error("lost acknowledgement"));
      await expect(before.stage("skew", "D1", "123.456", ["**original**"], "markdown")()).rejects.toThrow("queued");
      const ts = String((f.pending("skew")!.attempted_at! - 750) / 1000);
      const after = f.restart();
      f.replies.mockResolvedValueOnce({ ok: true, messages: [{ ts, user: "UBOT", text: "*original*" }] });
      await after.retryDue();
      expect(f.pending("skew")).toBeDefined();
      expect(f.post).toHaveBeenCalledOnce();
    } finally { f.close(); }
  });

  it("does not resend after an ambiguous failure when history cannot be read", async () => {
    const f = fixture();
    try {
      const outbox = f.open();
      f.post.mockRejectedValueOnce(new Error("lost acknowledgement"));
      await expect(outbox.stage("ev2", "C1", "123.456", ["answer"])()).rejects.toThrow("queued");
      f.replies.mockRejectedValueOnce(new Error("missing_scope"));
      f.advance();
      await outbox.retryDue();
      expect(f.replies).toHaveBeenCalledTimes(1);
      expect(f.post).toHaveBeenCalledTimes(1);
      expect(f.pending("ev2")).toBeDefined();
    } finally { f.close(); }
  });

  it("does not recover rows from another Slack workspace/app", async () => {
    const f = fixture();
    try {
      f.open().stage("ev4", "D1", "123.456", ["private answer"]);
      f.advance();
      await f.open("OTHER:APP").retryDue();
      expect(f.post).not.toHaveBeenCalled();
      expect(f.pending("ev4")).toBeDefined();
    } finally { f.close(); }
  });

  it("retries only after thread history confirms absence, preserving the send ID", async () => {
    const f = fixture();
    try {
      const outbox = f.open();
      f.post.mockRejectedValueOnce(new Error("timeout")).mockResolvedValueOnce({ ok: true, ts: "123.457" });
      await expect(outbox.stage("ev3", "D1", "123.456", ["answer"])()).rejects.toThrow("queued");
      f.replies.mockResolvedValueOnce({ ok: true, messages: [{ ts: "123.456", text: "question" }], has_more: false });
      f.advance();
      await outbox.retryDue();
      expect(f.post).toHaveBeenCalledTimes(2);
      expect(f.post.mock.calls[0]![0].metadata).toEqual(f.post.mock.calls[1]![0].metadata);
    } finally { f.close(); }
  });
});
