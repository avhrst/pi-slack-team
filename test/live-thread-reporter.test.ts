import { afterEach, describe, expect, it, vi } from "vitest";
import { SlackDeliveryQueue } from "../src/slack/delivery-queue.js";
import { SlackLiveThreadReporter } from "../src/slack/live-thread-reporter.js";
import { SlackThreadStatuses } from "../src/slack/thread-status.js";

function fixture() {
  const postMessage = vi.fn<(request: Record<string, unknown>) => Promise<{ ok: boolean; ts: string }>>(async () => ({ ok: true, ts: "1.2" }));
  const update = vi.fn<(request: Record<string, unknown>) => Promise<{ ok: boolean }>>(async () => ({ ok: true }));
  const onError = vi.fn();
  const deliver = vi.fn(async () => {});
  const stageFinal = vi.fn<(parts: string[], format: "text" | "markdown") => typeof deliver>(() => deliver);
  const status = vi.fn<(channel: string, thread: string, text: string) => Promise<void>>(async () => {});
  const reporter = new SlackLiveThreadReporter({ client: { chat: { postMessage, update } }, queue: new SlackDeliveryQueue(0),
    channel: "C-channel", threadTs: "1.1", onError, stageFinal, status: new SlackThreadStatuses(status).forThread("C-channel", "1.1") });
  return { reporter, postMessage, update, stageFinal, deliver, onError, status };
}
const start = { type: "tool_execution_start", toolCallId: "1", toolName: "bash", args: { command: "uptime" } };
const end = { type: "tool_execution_end", toolCallId: "1", toolName: "bash" };
afterEach(() => vi.useRealTimers());

describe("in-thread Slack progress", () => {
  it("keeps one card for multiple tools, separate from the original commentary and final", async () => {
    vi.useFakeTimers();
    const { reporter, postMessage, update, stageFinal, deliver } = fixture();
    const note = "\n## Перевіряю\n\n`systemctl is-active sshd`\n\n```bash\n  node --version\n```\n";
    reporter.record({ type: "agent_progress", text: note });
    reporter.record(start);
    await vi.advanceTimersByTimeAsync(2_010);
    expect(postMessage.mock.calls.map(([request]) => request.thread_ts)).toEqual(["1.1", "1.1"]);
    expect(postMessage.mock.calls[0]?.[0]).toMatchObject({ markdown_text: note, link_names: false });
    expect(postMessage.mock.calls[0]?.[0]).not.toHaveProperty("text");
    const code = (text: string) => ({ type: "rich_text_preformatted", elements: [{ type: "text", text }] });
    expect(postMessage.mock.calls[1]?.[0]).toMatchObject({ text: expect.stringContaining("```\nuptime\n```"), blocks: [
      expect.objectContaining({ type: "rich_text", elements: expect.arrayContaining([code("uptime")]) }),
    ] });
    reporter.record(end);
    reporter.record({ ...start, toolCallId: "2", args: { command: "node --version" } });
    reporter.record({ ...end, toolCallId: "2" });
    reporter.record({ ...start, toolCallId: "3", args: { command: "curl -H 'Authorization: Bearer SECRET' https://example.com" } });
    await vi.advanceTimersByTimeAsync(1_990);
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenCalledOnce();
    expect(update.mock.calls[0]?.[0].text).not.toContain("SECRET");
    expect(update.mock.calls[0]?.[0].text).toContain("завершено 2");
    await Promise.all([reporter.complete("Answer"), reporter.complete("Duplicate")]);
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ ts: "1.2", text: expect.stringContaining("Завершено"), blocks: [
      expect.objectContaining({ elements: expect.arrayContaining([code("uptime"), code("node --version")]) }),
    ] }));
    expect(deliver.mock.invocationCallOrder[0]).toBeLessThan(update.mock.invocationCallOrder[1]!);
    expect(stageFinal).toHaveBeenCalledExactlyOnceWith(["Answer"], "markdown");
    expect(deliver).toHaveBeenCalledOnce();
  });

  it("only shows native working status for a quiet slow request and clears it", async () => {
    vi.useFakeTimers();
    const { reporter, status, postMessage } = fixture();
    reporter.start();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(status).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(status).toHaveBeenCalledExactlyOnceWith("C-channel", "1.1", "працює…");
    await vi.advanceTimersByTimeAsync(90_000);
    expect(status).toHaveBeenCalledTimes(2);
    await reporter.complete("Done");
    expect(status).toHaveBeenLastCalledWith("C-channel", "1.1", "");
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("does not let an old status clear overwrite the next request", async () => {
    const write = vi.fn<(channel: string, thread: string, text: string) => Promise<void>>(async () => {});
    const statuses = new SlackThreadStatuses(write);
    const first = statuses.forThread("D1", "1.1");
    const second = statuses.forThread("D1", "1.1");
    await first.show();
    await Promise.all([second.show(), first.clear()]);
    expect(write.mock.calls.map(([, , message]) => message)).toEqual(["працює…", "працює…"]);
    await second.clear();
    expect(write).toHaveBeenLastCalledWith("D1", "1.1", "");
  });

  it("keeps a quick run silent apart from its exact original Markdown", async () => {
    vi.useFakeTimers();
    const { reporter, stageFinal, postMessage, status } = fixture();
    const original = "\n## Заголовок\n\n**bold**\n\n```ts\n  f<T>(a && b);\n```\n\n";
    reporter.record(start);
    reporter.record(end);
    await reporter.complete(original);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(stageFinal).toHaveBeenCalledExactlyOnceWith([original], "markdown");
    expect(postMessage).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
  });

  it("does not drop consecutive identical Pi commentary or move it after the final", async () => {
    const { reporter, postMessage, deliver } = fixture();
    const original = "```bash\n  node --version\n```\n";
    reporter.record({ type: "agent_progress", text: original });
    reporter.record({ type: "agent_progress", text: original });
    await reporter.complete("Final");
    expect(postMessage.mock.calls.map(([request]) => request.markdown_text)).toEqual([original, original]);
    expect(postMessage.mock.invocationCallOrder[1]).toBeLessThan(deliver.mock.invocationCallOrder[0]!);
  });

  it("falls back to text only after Slack explicitly rejects rich blocks", async () => {
    vi.useFakeTimers();
    const { reporter, postMessage } = fixture();
    postMessage.mockRejectedValueOnce({ data: { error: "invalid_blocks" } });
    reporter.record(start);
    await vi.advanceTimersByTimeAsync(2_010);
    await reporter.complete("Final");
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(postMessage.mock.calls[1]?.[0].blocks).toEqual([]);
    expect(postMessage.mock.calls[1]?.[0].text).toContain("```\nuptime\n```");
  });

  it("does not duplicate an ambiguously posted card or lose the final", async () => {
    vi.useFakeTimers();
    const { reporter, postMessage, deliver, onError } = fixture();
    postMessage.mockRejectedValueOnce(new Error("reply was lost"));
    reporter.record(start);
    await vi.advanceTimersByTimeAsync(2_010);
    reporter.record(end);
    await reporter.complete("Final");
    expect(postMessage).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledOnce();
    expect(deliver).toHaveBeenCalledOnce();
  });
});

describe("Slack delivery pacing", () => {
  it("honors Retry-After on a rejected post", async () => {
    vi.useFakeTimers();
    const queue = new SlackDeliveryQueue(0);
    const post = vi.fn().mockRejectedValueOnce({ code: "slack_webapi_rate_limited_error", retryAfter: 3 }).mockResolvedValueOnce("sent");
    const pending = queue.send("post", post, undefined, true);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(post).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe("sent");
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("moves the final ahead of queued progress and does not wait on its method cooldown", async () => {
    vi.useFakeTimers();
    const queue = new SlackDeliveryQueue(1_250);
    const order: string[] = [];
    const edit = vi.fn(async () => { order.push("edit"); }).mockRejectedValueOnce({ statusCode: 429, retryAfter: 10 });
    const progress = queue.send("update", edit, undefined, false, "progress");
    const queuedProgress = queue.send("post", async () => { order.push("card"); }, undefined, true, "progress");
    const final = queue.send("post", async () => { order.push("final"); }, undefined, true, "final");
    await vi.advanceTimersByTimeAsync(1_250);
    await final;
    expect(order).toEqual(["final"]);
    await vi.advanceTimersByTimeAsync(8_750);
    await Promise.all([progress, queuedProgress]);
    expect(order).toEqual(["final", "card", "edit"]);
  });
});
