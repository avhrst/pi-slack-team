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

  it("posts one visible acknowledgement and refreshes it even before the first Pi event", async () => {
    vi.useFakeTimers();
    const { reporter, status, postMessage, update } = fixture();
    reporter.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(status).toHaveBeenCalledExactlyOnceWith("C-channel", "1.1", "processing");
    await vi.advanceTimersByTimeAsync(499);
    expect(postMessage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ thread_ts: "1.1", text: expect.stringContaining("Запит прийнято") }));
    expect(status).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(29_510);
    expect(postMessage).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ ts: "1.2", text: expect.stringContaining("Ще немає подій від агента") }));
    await reporter.complete("Done");
    expect(status).toHaveBeenLastCalledWith("C-channel", "1.1", "active");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(update).toHaveBeenCalledTimes(3);
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ text: expect.stringContaining("Завершено") }));
  });

  it("updates elapsed time and retains only observed deployment counts on a quiet tool", async () => {
    vi.useFakeTimers();
    const { reporter, postMessage, update } = fixture();
    reporter.record(start);
    const progress = (completed: number, stage = "apex") => reporter.record({ type: "tool_execution_update", toolCallId: "1", partialResult: {
      content: [{ type: "text", text: `PRIVATE_OUTPUT\nPI_DEPLOY_PROGRESS ${JSON.stringify({ version: 1, stage, state: "running",
        planned: 3, completed, pending: 3 - completed, ok: completed, warn: 0, fail: 0, skip: 0, current: "TT3" })}` }],
    } });
    progress(1, "preflight");
    await vi.advanceTimersByTimeAsync(60_010);
    expect(postMessage).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledTimes(4);
    expect(update.mock.lastCall?.[0].text).toContain("Перевірка цілей: 1/3 ТТ");
    expect(update.mock.lastCall?.[0].text).toContain("Остання подія від агента — 60 с тому");
    expect(update.mock.lastCall?.[0].text).not.toContain("PRIVATE_OUTPUT");
    progress(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(update.mock.lastCall?.[0].text).toContain("APEX: 2/3 операцій");
    expect(update.mock.lastCall?.[0].text).not.toContain("Остання подія від агента");
    await reporter.fail("stopped");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(update).toHaveBeenCalledTimes(6);
    expect(update.mock.lastCall?.[0].text).toContain("Запит не завершено");
  });

  it("does not let an old status clear overwrite the next request", async () => {
    const write = vi.fn<(channel: string, thread: string, text: string) => Promise<void>>(async () => {});
    const statuses = new SlackThreadStatuses(write);
    const first = statuses.forThread("D1", "1.1");
    const second = statuses.forThread("D1", "1.1");
    await first.show();
    await Promise.all([second.show(), first.clear()]);
    expect(write.mock.calls.map(([, , message]) => message)).toEqual(["processing", "processing"]);
    await second.clear();
    expect(write).toHaveBeenLastCalledWith("D1", "1.1", "active");
  });

  it("keeps processing until both the reply and the last Slack card edit are acknowledged", async () => {
    vi.useFakeTimers();
    const { reporter, status, deliver, update } = fixture();
    const posted = Promise.withResolvers<void>();
    const edited = Promise.withResolvers<{ ok: boolean }>();
    deliver.mockReturnValueOnce(posted.promise);
    update.mockReturnValueOnce(edited.promise);
    reporter.start();
    await vi.advanceTimersByTimeAsync(500);
    const finished = reporter.complete("ready");
    await vi.advanceTimersByTimeAsync(100);
    expect(status).toHaveBeenCalledExactlyOnceWith("C-channel", "1.1", "processing");
    expect(update).not.toHaveBeenCalled();
    posted.resolve();
    await vi.advanceTimersByTimeAsync(100);
    expect(update).toHaveBeenCalledOnce();
    expect(status).toHaveBeenCalledOnce();
    edited.resolve({ ok: true });
    await finished;
    expect(status).toHaveBeenLastCalledWith("C-channel", "1.1", "active");
  });

  it("edits one preview in place, discards retracted text and delivers the original final once", async () => {
    vi.useFakeTimers();
    const { reporter, postMessage, update, stageFinal } = fixture();
    reporter.start();
    reporter.record({ type: "answer_preview", text: "Текст <@U01> token=notPublic https://example.net/private" });
    await vi.advanceTimersByTimeAsync(500);
    expect(postMessage.mock.calls[0]?.[0].text).toContain("Текст &lt;@U01&gt;");
    expect(JSON.stringify(postMessage.mock.calls)).not.toMatch(/notPublic|example.net/);
    for (let i = 0; i < 80; i++) reporter.record({ type: "answer_preview", text: `Пишу ${i} 🐝` });
    await vi.advanceTimersByTimeAsync(1_050);
    expect(update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ts: "1.2", text: expect.stringContaining("Пишу 79 🐝 ▌") }));
    reporter.record({ type: "auto_retry_start" });
    await vi.advanceTimersByTimeAsync(1_050);
    expect(update.mock.lastCall?.[0].text).not.toContain("Пишу");
    reporter.record({ type: "answer_preview", text: "Оновлений текст" });
    await vi.advanceTimersByTimeAsync(1_050);
    expect(update.mock.lastCall?.[0].text).toContain("Оновлений текст");
    await reporter.complete("**Остаточний текст**");
    expect(update.mock.lastCall?.[0].text).not.toMatch(/Оновлений|▌/u);
    expect(update.mock.lastCall?.[0].text).not.toContain("!стоп");
    expect(reporter.deliveryTiming).toMatchObject({ statusMs: 0, cardMs: 500, previewMs: 500, finalMs: 3_650, outcome: "complete" });
    expect(postMessage).toHaveBeenCalledOnce();
    expect(stageFinal).toHaveBeenCalledExactlyOnceWith(["**Остаточний текст**"], "markdown");
  });

  it("suspends for interactive input, resumes and reports pending delivery on failure", async () => {
    vi.useFakeTimers();
    const { reporter, deliver, status, update } = fixture();
    reporter.start();
    await vi.advanceTimersByTimeAsync(500);
    reporter.record({ type: "agent_waiting" });
    await vi.advanceTimersByTimeAsync(1_050);
    expect(update.mock.lastCall?.[0].text).toContain("Очікую на вашу відповідь");
    reporter.record({ type: "agent_resumed" });
    await vi.advanceTimersByTimeAsync(1_050);
    deliver.mockRejectedValueOnce(new Error("delivery pending"));
    await expect(reporter.complete("Done")).rejects.toThrow("delivery pending");
    expect(update.mock.lastCall?.[0].text).toContain("збережено для доставки");
    expect(status.mock.calls.map(([, , state]) => state)).toEqual(["processing", "suspended", "processing", "active"]);
  });

  it("falls back to assistant status on older workspaces for the full lifecycle", async () => {
    const native = vi.fn().mockRejectedValue({ data: { error: "unknown_method" } });
    const legacy = vi.fn().mockResolvedValue({});
    const status = new SlackThreadStatuses(native, legacy).forThread("D1", "1.1");
    await status.show();
    await status.show(true);
    await status.clear();
    expect(native).toHaveBeenCalledOnce();
    expect(legacy.mock.calls.map(([, , text]) => text)).toEqual(["працює…", "очікує відповіді…", ""]);
  });

  it("respects status Retry-After and discards obsolete processing retries", async () => {
    vi.useFakeTimers();
    const native = vi.fn().mockRejectedValueOnce({ statusCode: 429, retryAfter: 3 }).mockResolvedValue({});
    const status = new SlackThreadStatuses(native).forThread("D1", "1.1");
    const first = status.show();
    await vi.advanceTimersByTimeAsync(100);
    const done = status.clear();
    await vi.advanceTimersByTimeAsync(2_899);
    expect(native).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([first, done]);
    expect(native.mock.calls.map(([, , text]) => text)).toEqual(["processing", "active"]);
  });

  it("signals a quick request without posting an extra card alongside its exact Markdown", async () => {
    vi.useFakeTimers();
    const { reporter, stageFinal, postMessage, status } = fixture();
    const original = "\n## Заголовок\n\n**bold**\n\n```ts\n  f<T>(a && b);\n```\n\n";
    reporter.record(start);
    reporter.record(end);
    await reporter.complete(original);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(stageFinal).toHaveBeenCalledExactlyOnceWith([original], "markdown");
    expect(postMessage).not.toHaveBeenCalled();
    expect(status.mock.calls.map(([, , state]) => state)).toEqual(["processing", "active"]);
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
    await vi.advanceTimersByTimeAsync(92_010);
    reporter.record(end);
    await reporter.complete("Final");
    expect(postMessage).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledOnce();
    expect(deliver).toHaveBeenCalledOnce();
  });
});

describe("Slack delivery pacing", () => {
  it("paces channel posts independently of other channels and card edits", async () => {
    vi.useFakeTimers();
    const queue = new SlackDeliveryQueue();
    const writes: string[] = [];
    const send = (method: "post" | "update", channel: string) => queue.send(method, async () => {
      writes.push(method + channel);
    }, undefined, true, "normal", channel);
    await send("post", "D1");
    const next = send("post", "D1");
    await send("post", "D2");
    await send("update", "D1");
    expect(writes).toEqual(["postD1", "postD2", "updateD1"]);
    await vi.advanceTimersByTimeAsync(1_050);
    await next;
    expect(writes.at(-1)).toBe("postD1");
  });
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
