import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentConfigSchema } from "../src/config/schema.js";
import type { Logger } from "../src/observability/logger.js";
import { ChatService, type PiPromptRunner } from "../src/routing/chat-service.js";
import { Registry } from "../src/storage/registry.js";

const slack = vi.hoisted(() => ({
  listeners: new Map<string, (args: Record<string, unknown>) => Promise<void>>(), post: vi.fn(), update: vi.fn(), replies: vi.fn(),
  status: vi.fn(), apiCall: vi.fn(), startStream: vi.fn(), appendStream: vi.fn(), stopStream: vi.fn(),
}));
vi.mock("@slack/bolt", () => ({
  LogLevel: { ERROR: "error" }, SocketModeReceiver: class { client = { on: vi.fn(), removeListener: vi.fn() }; },
  App: class {
    client = { auth: { test: async () => ({ team_id: "T01", user_id: "UBOT" }) } };
    async start() {} async stop() {} error() {}
    event(name: string, listener: (args: Record<string, unknown>) => Promise<void>) { slack.listeners.set(name, listener); }
  },
}));
vi.mock("@slack/web-api", () => ({ WebClient: class {
  apiCall = slack.apiCall;
  chat = { postMessage: slack.post, update: slack.update, startStream: slack.startStream, appendStream: slack.appendStream, stopStream: slack.stopStream };
  assistant = { threads: { setStatus: slack.status } };
  conversations = { replies: slack.replies };
} }));
const { SlackBridge } = await import("../src/slack/slack-bridge.js");
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;
const cleanups: Array<() => Promise<void>> = [];

async function setup(prompt: PiPromptRunner["prompt"], role: "manager" | "worker" = "worker", nativeDmStreaming = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pst-slack-direct-"));
  const config = agentConfigSchema.parse({ version: 1, agentId: "support", role, expectedUnixUser: "support-agent", stateDir: dir,
    slack: { teamId: "T01", appId: "A01", allowedUserIds: ["U01", "U02"], nativeDmStreaming }, pi: { cwd: dir, agentDir: dir, sessionDir: dir } });
  const registry = new Registry(path.join(dir, "state.sqlite"));
  const bridge = new SlackBridge(config, { botToken: "fake", appToken: "fake" },
    new ChatService(config, registry, { prompt }, logger), logger, () => undefined, registry);
  cleanups.push(async () => { await bridge.stop(); registry.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await bridge.start();
  return { bridge, registry };
}
function route(listener: "message" | "app_mention", eventId: string, event: Record<string, unknown> = {}) {
  return slack.listeners.get(listener)!({ body: { event_id: eventId, team_id: "T01", api_app_id: "A01" },
    event: { channel: "D01", channel_type: "im", user: "U01", ts: "1.1", text: "question", ...event } });
}
async function deliver(action: Promise<void>) { await vi.advanceTimersByTimeAsync(20_000); await action; }
const result = (text = "answer") => ({ text, sessionFile: "/tmp/s", sessionId: "s" });
beforeEach(() => {
  vi.useFakeTimers();
  let postCount = 0;
  slack.post.mockImplementation(async () => ({ ok: true, ts: `2.${++postCount}` }));
  slack.update.mockResolvedValue({ ok: true });
  slack.status.mockResolvedValue({ ok: true });
  slack.apiCall.mockResolvedValue({ ok: true });
  slack.startStream.mockResolvedValue({ ok: true, ts: "2.3" });
  slack.appendStream.mockResolvedValue({ ok: true });
  slack.stopStream.mockResolvedValue({ ok: true });
  slack.replies.mockResolvedValue({ ok: true, messages: [] });
});
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  slack.listeners.clear(); vi.resetAllMocks(); vi.useRealTimers();
});

describe("Slack to its own Pi", () => {
  it.each(["worker", "manager"] as const)("steers the %s in its channel thread and keeps !черга as separate work", async role => {
    const done = Promise.withResolvers<void>();
    const prompt = vi.fn<PiPromptRunner["prompt"]>()
      .mockImplementationOnce(async () => { await done.promise; return result("corrected answer"); })
      .mockResolvedValue(result("separate answer"));
    await setup(prompt, role);
    const channel = { channel: "C1", channel_type: "channel" };
    const source = { ...channel, thread_ts: "1.1" };
    const request = route("app_mention", "primary", { ...channel, text: "<@UBOT> first task" });
    await vi.advanceTimersByTimeAsync(1_100);
    const turn = prompt.mock.calls[0]![7]!;
    const reply = (id: string, ts: string, text: string) => role === "worker"
      ? route("message", id, { ...source, ts, text })
      : route("app_mention", id, { ...source, ts, text: "<@UBOT> " + text });
    const queued = reply("later", "1.2", "!черга write a summary");
    const edit = reply("edit", "1.3", "use only June");
    await reply("edit", "1.3", "use only June");
    await route("message", "other", { ...source, ts: "1.4", text: "<@UOTHER> ignore me" });
    if (role === "manager") await route("message", "notag", { ...source, ts: "1.5", text: "unaddressed" });
    await vi.advanceTimersByTimeAsync(1_000);
    const input = turn.take()!;
    expect(input.text).toBe("use only June");
    expect(turn.take()).toBeUndefined();
    expect(slack.replies).not.toHaveBeenCalled();
    expect(prompt).toHaveBeenCalledOnce();
    expect(slack.post.mock.calls.filter(([p]) => p.text?.includes("Запит у черзі"))).toHaveLength(1);
    expect(JSON.stringify(slack.update.mock.calls)).not.toContain("Уточнення прийнято");
    expect(turn.confirm(input.id, "accepted")).toBe(true);
    expect(turn.confirm(input.id, "accepted")).toBe(false);
    await deliver(edit);
    expect(slack.update).toHaveBeenCalledWith(expect.objectContaining({ ts: "2.1",
      text: expect.stringContaining("Уточнення прийнято · 1") }));
    expect(JSON.stringify(slack.update.mock.calls)).not.toContain("use only June");
    const status = reply("status", "1.6", "!статус");
    await deliver(status);
    expect(slack.post).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringMatching(/Уточнення прийнято · 1.*у черзі 1/u) }));
    expect(turn.take()).toBeUndefined();
    done.resolve();
    await deliver(Promise.all([request, queued]).then(() => undefined));
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(prompt.mock.calls[1]![2]).toMatch(/write a summary$/);
    expect(prompt.mock.calls[1]![2]).not.toContain("!черга");
    expect(slack.post.mock.calls.filter(([p]) => p.metadata?.event_type === "pi_team_final")
      .map(([p]) => p.markdown_text)).toEqual(["corrected answer", "separate answer"]);
  });

  it("steers an owner's DM reply, but keeps another root and explicit work out of the active run", async () => {
    const done = Promise.withResolvers<void>();
    const prompt = vi.fn<PiPromptRunner["prompt"]>().mockImplementationOnce(async () => {
      await done.promise; return result("one");
    }).mockResolvedValue(result("next"));
    await setup(prompt);
    const first = route("message", "first");
    // Reserve the first turn before even awaiting its initial status write.
    const edit = route("message", "edit", { ts: "1.2", thread_ts: "1.1", text: "correction" });
    const next = route("message", "newRoot", { ts: "1.3", text: "a different thread" });
    const later = route("message", "explicit", { ts: "1.4", thread_ts: "1.1", text: "!queue later" });
    await route("message", "impostor", { ts: "1.5", thread_ts: "1.1", text: "hijack", user: "U02" });
    await vi.advanceTimersByTimeAsync(10);
    const current = prompt.mock.calls[0]![7]!;
    const input = current.take()!;
    expect(input.text).toBe("correction");
    current.confirm(input.id, "accepted");
    await edit;
    expect(current.take()).toBeUndefined();
    done.resolve();
    await deliver(Promise.all([first, next, later]).then(() => undefined));
    expect(prompt).toHaveBeenCalledTimes(3);
    expect(prompt.mock.calls[1]![2]).toBe("a different thread");
    expect(prompt.mock.calls[2]![2]).toMatch(/later$/);
  });

  it("reserves dialog replies, accepts !черга independently and explains a missing task only to eligible senders", async () => {
    const prompt = vi.fn(async () => result());
    const { bridge, registry } = await setup(prompt);
    const key = { teamId: "T01", appId: "A01", channelId: "D01", threadTs: "1.1" };
    const conversation = registry.createConversation(key, "U01");
    const dialog = bridge.handlePiUiRequest({ conversation, request: { type: "extension_ui_request", method: "input", title: "Input" },
      signal: new AbortController().signal });
    await vi.advanceTimersByTimeAsync(100);
    const reply = { thread_ts: "1.1", ts: "1.2", text: "!черга" };
    await deliver(route("message", "empty", reply));
    await route("message", "empty", reply);
    await route("message", "invalid", { ...reply, user: "UOTHER" });
    await route("message", "different-owner", { ...reply, user: "U02" });
    await route("message", "unengaged", { ...reply, channel: "C2", channel_type: "channel" });
    expect(slack.post.mock.calls.filter(([p]) => p.text?.includes("Вкажіть завдання"))).toHaveLength(1);
    expect(prompt).not.toHaveBeenCalled();
    await deliver(route("message", "force", { ...reply, ts: "1.3", text: "!черга next" }));
    await deliver(route("message", "answer", { ...reply, ts: "1.4", text: "dialog answer" }));
    await expect(dialog).resolves.toEqual({ value: "dialog answer" });
    expect(prompt).toHaveBeenCalledOnce();
  });

  it("does not start a new task for a late unconfirmed edit or acknowledge it as accepted", async () => {
    const done = Promise.withResolvers<void>();
    const prompt = vi.fn<PiPromptRunner["prompt"]>(async () => { await done.promise; return result(); });
    await setup(prompt);
    const first = route("message", "primary");
    await vi.advanceTimersByTimeAsync(100);
    const edit = route("message", "edit", { thread_ts: "1.1", ts: "1.2", text: "late" });
    await vi.advanceTimersByTimeAsync(100);
    expect(prompt.mock.calls[0]![7]!.take()?.text).toBe("late");
    done.resolve();
    await deliver(Promise.all([first, edit]).then(() => undefined));
    expect(prompt).toHaveBeenCalledOnce();
    expect(slack.post).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("Pi не підтвердив отримання") }));
    expect(JSON.stringify(slack.update.mock.calls)).not.toContain("Уточнення прийнято");
  });

  it("acknowledges immediately and handles deduplicated requester controls outside Pi", async () => {
    const prompt = vi.fn<PiPromptRunner["prompt"]>(async (_key, _user, _text, progress, _shared, _source, signal) => {
      progress?.({ type: "answer_preview", text: "Уже пишу" });
      await new Promise<void>((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }));
      return result();
    });
    await setup(prompt);
    const active = route("message", "Ev1");
    await vi.advanceTimersByTimeAsync(0);
    expect(slack.apiCall).toHaveBeenCalledExactlyOnceWith("agents.sessions.setStatus", { channel_id: "D01", thread_ts: "1.1", status: "processing" });
    const control = { thread_ts: "1.1", ts: "1.2", text: "!статус" };
    await route("message", "Status", control);
    await route("message", "Status", control);
    expect(slack.post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: expect.stringContaining("Пишу відповідь") }));
    await route("message", "Stale", { ...control, text: "!stop", ts: "1.0" });
    await route("message", "Bot", { ...control, text: "!stop", bot_id: "B0" });
    await route("message", "NoAccess", { ...control, text: "!stop", user: "UOTHER" });
    expect(prompt.mock.calls[0]?.[6]?.aborted).toBe(false);
    await route("message", "Stop", { ts: "1.3", text: "!стоп" });
    await deliver(active);
    expect(prompt).toHaveBeenCalledOnce();
    expect(slack.post).toHaveBeenLastCalledWith(expect.objectContaining({ text: expect.stringContaining("Запит зупинено"), thread_ts: "1.1" }));
    expect(slack.apiCall).toHaveBeenLastCalledWith("agents.sessions.setStatus", expect.objectContaining({ status: "active" }));
  });

  it("accepts only a current native stop from the requesting human in this thread and workspace", async () => {
    const prompt = vi.fn<PiPromptRunner["prompt"]>(async (_key, _user, _text, _progress, _shared, _source, signal) =>
      new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true })));
    await setup(prompt, "manager");
    const ts = (offset: number) => ((Date.now() + offset) / 1_000).toFixed(6);
    const active = route("app_mention", "Ev1", { channel: "C1", channel_type: "channel", thread_ts: "1.1", ts: ts(-50), text: "<@UBOT> help" });
    await vi.advanceTimersByTimeAsync(20);
    const stop = (id: string, patch: Record<string, unknown> = {}, app = "A01") =>
      slack.listeners.get("agent_session_stopped")!({ body: { event_id: id, team_id: "T01", api_app_id: app },
        event: { type: "agent_session_stopped", channel: "C1", thread_ts: "1.1", user: "U01",
          event_ts: ts(0), streaming_message_ts: [], ...patch } });
    await stop("OtherUser", { user: "U02" });
    await stop("OtherThread", { thread_ts: "1.2" });
    await stop("OtherApp", {}, "AOTHER");
    await stop("Earlier", { event_ts: ts(-25) });
    await stop("Missing", { event_ts: undefined });
    await route("message", "OtherCMD", { channel: "C1", channel_type: "channel", thread_ts: "1.1", ts: ts(0), text: "!stop" });
    expect(prompt.mock.calls[0]?.[6]?.aborted).toBe(false);
    await stop("Stop");
    await deliver(active);
    expect(prompt.mock.calls[0]?.[6]?.aborted).toBe(true);
    expect(slack.post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ channel: "C1", thread_ts: "1.1", text: expect.stringContaining("зупинено") }));
  });

  it("cancels a queued request without starting it or advancing the next one early", async () => {
    let release!: () => void;
    const prompt = vi.fn<PiPromptRunner["prompt"]>().mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return result("first");
    }).mockResolvedValue(result("last"));
    await setup(prompt);
    const first = route("message", "One");
    await vi.advanceTimersByTimeAsync(100);
    const queued = route("message", "Two", { channel: "D02", ts: "2.0" });
    const next = route("message", "Three", { channel: "D03", ts: "3.0" });
    await vi.advanceTimersByTimeAsync(100);
    expect(slack.post).toHaveBeenCalledWith(expect.objectContaining({ channel: "D02", text: expect.stringContaining("у черзі") }));
    await route("message", "StopTwo", { channel: "D02", ts: "2.1", thread_ts: "2.0", text: "!stop" });
    await deliver(queued);
    expect(slack.post).toHaveBeenCalledWith(expect.objectContaining({ channel: "D02", text: expect.stringContaining("знято з черги") }));
    expect(prompt).toHaveBeenCalledOnce();
    release();
    await deliver(Promise.all([first, next]).then(() => undefined));
    expect(prompt.mock.calls.map(([key]) => key.channelId)).toEqual(["D01", "D03"]);
  });

  it("replies to a DM in its source thread and never creates another root", async () => {
    const markdown = "\n## Answer\n\n```bash\n  echo '<x>' && uptime\n```\n";
    const prompt = vi.fn<PiPromptRunner["prompt"]>(async (_key, _user, _text, progress) => {
      progress?.({ type: "tool_execution_start", toolName: "bash", toolCallId: "check", args: { command: "uptime" } });
      await new Promise(resolve => setTimeout(resolve, 4_000));
      progress?.({ type: "tool_execution_end", toolName: "bash", toolCallId: "check" });
      return result(markdown);
    });
    await setup(prompt);
    await deliver(route("message", "Ev1"));
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(slack.post.mock.calls.every(([x]) => x.channel === "D01" && x.thread_ts === "1.1")).toBe(true);
    expect(slack.post.mock.calls.map(([x]) => x.text).join(" ")).toContain("uptime");
    expect(slack.post).toHaveBeenLastCalledWith(expect.objectContaining({ markdown_text: markdown, thread_ts: "1.1", link_names: false,
      metadata: expect.objectContaining({ event_type: "pi_team_final" }) }));
    expect(slack.post.mock.calls.at(-1)?.[0]).not.toHaveProperty("text");
  });

  it("consumes the app_mention event once and does not answer a tag to a different bot", async () => {
    const prompt = vi.fn(async () => result());
    await setup(prompt);
    const source = { channel: "C1", channel_type: "channel", text: "<@UBOT> help", thread_ts: "1.0" };
    await route("message", "Ev1", source);
    expect(prompt).not.toHaveBeenCalled();
    await deliver(route("app_mention", "Ev1", source));
    await route("app_mention", "Ev1", source);
    await route("message", "Ev2", { ...source, text: "<@UOTHER> help" });
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(slack.post).toHaveBeenLastCalledWith(expect.objectContaining({ channel: "C1", thread_ts: "1.0" }));
  });

  it("routes actions from an explicitly tagged manager to its own Pi, using only the source thread", async () => {
    const prompt = vi.fn<PiPromptRunner["prompt"]>(async (_key, _user, _text, progress) => {
      progress?.({ type: "tool_execution_start", toolName: "jira_create_issue", toolCallId: "create" });
      await new Promise(resolve => setTimeout(resolve, 4_000));
      progress?.({ type: "tool_execution_end", toolName: "jira_create_issue", toolCallId: "create" });
      return result("Created TEST-1");
    });
    await setup(prompt, "manager");
    const source = { channel: "C1", channel_type: "channel", thread_ts: "1.0" };
    await route("message", "Ev1", { ...source, text: "discussion in worker's thread" });
    await route("message", "Ev2", { ...source, text: "worker response", ts: "1.2", subtype: "bot_message", bot_id: "B01", user: undefined });
    await route("message", "Ev3", { ...source, channel: "C2", text: "unrelated channel" });
    expect(prompt).not.toHaveBeenCalled();
    expect(slack.replies).not.toHaveBeenCalled();
    slack.replies.mockRejectedValueOnce(new Error("missing_scope"));
    await deliver(route("app_mention", "Ev4", { ...source, ts: "1.3", text: "<@UBOT> create a Jira ticket" }));
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(prompt.mock.calls[0]?.[2]).toContain("worker response");
    expect(prompt.mock.calls[0]?.[2]).toContain("create a Jira ticket");
    expect(prompt.mock.calls[0]?.[2]).not.toMatch(/review only|do not run tools/i);
    expect(prompt.mock.calls[0]?.[2]).not.toContain("unrelated channel");
    expect(slack.post).toHaveBeenCalledWith(expect.objectContaining({ channel: "C1", thread_ts: "1.0", markdown_text: "Created TEST-1" }));
    expect(slack.update).toHaveBeenCalled();
    await route("message", "Ev5", { ...source, ts: "1.4", text: "ordinary follow-up" });
    expect(prompt).toHaveBeenCalledTimes(1);
  });

  it("accepts the original manager requester's untagged dialog reply without starting a second turn", async () => {
    const prompt = vi.fn(async () => result());
    const { bridge, registry } = await setup(prompt, "manager");
    const conversation = registry.createConversation({ teamId: "T01", appId: "A01", channelId: "C1", threadTs: "1.0" }, "U01");
    const response = bridge.handlePiUiRequest({ conversation, request: { type: "extension_ui_request", method: "confirm", title: "Confirm action" },
      signal: new AbortController().signal });
    await vi.advanceTimersByTimeAsync(100);
    const source = { channel: "C1", channel_type: "channel", thread_ts: "1.0", text: "yes" };
    await route("message", "Ev1", { ...source, user: "UOTHER" });
    await deliver(route("message", "Ev2", source));
    await expect(response).resolves.toEqual({ confirmed: true });
    expect(slack.post).toHaveBeenCalledWith(expect.objectContaining({ text: "✅ Підтверджено.", thread_ts: "1.0" }));
    expect(prompt).not.toHaveBeenCalled();
  });

  it("lets Pi take the next request while Slack is still sending the first final", async () => {
    const prompt = vi.fn(async () => result());
    const { registry } = await setup(prompt);
    let finishFirst!: (value: { ok: boolean; ts: string }) => void;
    slack.post.mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }));
    const first = route("message", "Ev1");
    await vi.advanceTimersByTimeAsync(50);
    expect(slack.post).toHaveBeenCalledTimes(1);
    expect(registry.pendingSlackFinal("T01:A01:turn:Ev1")).toBeDefined();
    const second = route("message", "Ev2", { ts: "1.2" });
    await vi.advanceTimersByTimeAsync(50);
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(registry.pendingSlackFinal("T01:A01:turn:Ev2")).toBeDefined();
    finishFirst({ ok: true, ts: "2.1" });
    await deliver(Promise.all([first, second]).then(() => undefined));
  });

  it("only uses native streaming for long worker DM finals and waits for completed Pi text", async () => {
    const markdown = "\n## Answer\n" + "**точний Markdown**\n".repeat(170);
    const prompt = vi.fn<PiPromptRunner["prompt"]>(async (_key, _user, _text, progress) => {
      progress?.({ type: "message_update", text: "not a confirmed public answer" });
      await new Promise(resolve => setTimeout(resolve, 4_000));
      return result(markdown);
    });
    await setup(prompt, "worker", true);
    const dm = route("message", "Ev1");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(slack.startStream).not.toHaveBeenCalled();
    await deliver(dm);
    expect(slack.startStream).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ channel: "D01", thread_ts: "1.1" }));
    expect([...slack.startStream.mock.calls, ...slack.appendStream.mock.calls].map(([request]) => request.markdown_text).join("")).toBe(markdown);
    expect(slack.stopStream).toHaveBeenCalledOnce();
    // The only regular Slack post is the live card, not a duplicate final.
    expect(slack.post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ channel: "D01", thread_ts: "1.1",
      metadata: expect.objectContaining({ event_type: "pi_team_progress" }) }));
    const channel = { channel: "C1", channel_type: "channel", text: "<@UBOT> help", thread_ts: "1.0" };
    await deliver(route("app_mention", "Ev2", channel));
    expect(slack.startStream).toHaveBeenCalledOnce();
    expect(slack.post).toHaveBeenCalledWith(expect.objectContaining({ channel: "C1", thread_ts: "1.0", markdown_text: markdown }));
  });

  it("keeps a Slack send failure queued instead of retrying Pi", async () => {
    const prompt = vi.fn(async () => result());
    const { registry } = await setup(prompt);
    slack.post.mockRejectedValueOnce(new Error("unknown delivery"));
    await deliver(route("message", "Ev1"));
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(registry.pendingSlackFinal("T01:A01:turn:Ev1")).toBeDefined();
  });
});
