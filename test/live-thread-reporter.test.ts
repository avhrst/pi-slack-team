import { afterEach, describe, expect, it, vi } from "vitest";
import { SlackDeliveryQueue } from "../src/slack/delivery-queue.js";
import { SlackLiveThreadReporter } from "../src/slack/live-thread-reporter.js";

function fixture() {
  const postMessage = vi.fn<(request: Record<string, unknown>) => Promise<{ ok: boolean; ts: string }>>(async () => ({ ok: true, ts: "1.2" }));
  const update = vi.fn<(request: Record<string, unknown>) => Promise<{ ok: boolean }>>(async () => ({ ok: true }));
  const onError = vi.fn();
  const deliver = vi.fn(async () => {});
  const stageFinal = vi.fn<(parts: string[], format: "text" | "markdown") => typeof deliver>(() => deliver);
  const reporter = new SlackLiveThreadReporter({ client: { chat: { postMessage, update } }, queue: new SlackDeliveryQueue(0),
    channel: "C-channel", threadTs: "1.1", onError, stageFinal });
  return { reporter, postMessage, update, stageFinal, deliver, onError };
}
const start = { type: "tool_execution_start", toolCallId: "1", toolName: "bash", args: { command: "uptime" } };
const end = { type: "tool_execution_end", toolCallId: "1", toolName: "bash" };
afterEach(() => vi.useRealTimers());

describe("in-thread Slack progress", () => {
  it("posts in the source thread, updates a step in place, and stages one final", async () => {
    vi.useFakeTimers();
    const { reporter, postMessage, update, stageFinal, deliver } = fixture();
    const note = "\n## Перевіряю\n\n`systemctl is-active sshd`\n\n```bash\n  node --version\n```\n";
    reporter.record({ type: "agent_progress", text: note });
    reporter.record(start);
    await vi.advanceTimersByTimeAsync(260);
    expect(postMessage.mock.calls.map(([request]) => request.thread_ts)).toEqual(["1.1", "1.1"]);
    expect(postMessage.mock.calls[0]?.[0]).toMatchObject({ markdown_text: note, link_names: false });
    expect(postMessage.mock.calls[0]?.[0]).not.toHaveProperty("text");
    const codeBlock = expect.objectContaining({ type: "rich_text", elements: expect.arrayContaining([
      { type: "rich_text_preformatted", elements: [{ type: "text", text: "uptime" }] },
    ]) });
    expect(postMessage.mock.calls[1]?.[0]).toMatchObject({ text: expect.stringContaining("```\nuptime\n```"), blocks: [codeBlock] });
    reporter.record(end);
    await Promise.all([reporter.complete("Answer"), reporter.complete("Duplicate")]);
    expect(update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ts: "1.2", text: expect.stringContaining("Завершено"), blocks: [codeBlock] }));
    expect(stageFinal).toHaveBeenCalledExactlyOnceWith(["Answer"], "markdown");
    expect(deliver).toHaveBeenCalledOnce();
  });

  it("passes Pi Markdown through exactly, with code fence language and whitespace", async () => {
    const { reporter, stageFinal } = fixture();
    const original = "\n## Заголовок\n\n**bold**\n\n```ts\n  f<T>(a && b);\n```\n\n";
    await reporter.complete(original);
    expect(stageFinal).toHaveBeenCalledExactlyOnceWith([original], "markdown");
  });

  it("does not drop consecutive identical Pi commentary", async () => {
    const { reporter, postMessage } = fixture();
    const original = "```bash\n  node --version\n```\n";
    reporter.record({ type: "agent_progress", text: original });
    reporter.record({ type: "agent_progress", text: original });
    await reporter.complete("Final");
    expect(postMessage.mock.calls.map(([request]) => request.markdown_text)).toEqual([original, original]);
  });

  it("falls back to plain text only after Slack explicitly rejects a card", async () => {
    const { reporter, postMessage } = fixture();
    postMessage.mockRejectedValueOnce({ data: { error: "invalid_blocks" } });
    reporter.record(start);
    reporter.record(end);
    await reporter.complete("Final");
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(postMessage.mock.calls[1]?.[0].blocks).toBeUndefined();
    expect(postMessage.mock.calls[1]?.[0].text).toContain("```\nuptime\n```");
  });

  it("does not duplicate an ambiguously posted card or lose the final", async () => {
    vi.useFakeTimers();
    const { reporter, postMessage, deliver, onError } = fixture();
    postMessage.mockRejectedValueOnce(new Error("reply was lost"));
    reporter.record(start);
    await vi.advanceTimersByTimeAsync(260);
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
});
