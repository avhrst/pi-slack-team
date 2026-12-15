import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { agentConfigSchema } from "../src/config/schema.js";
import { createLogger } from "../src/observability/logger.js";
import { Registry } from "../src/storage/registry.js";
import { TmuxAgentRunner } from "../src/tmux/agent-runner.js";
import tmuxAgent from "../src/tmux/agent-extension.js";
import { TmuxMailbox, tmuxSocketPath } from "../src/tmux/mailbox.js";

const tmux = ["/usr/local/bin/tmux", "/usr/bin/tmux", "/opt/homebrew/bin/tmux"].find(file => fs.existsSync(file));
const available = Boolean(tmux && spawnSync(tmux, ["-V"]).status === 0);
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllEnvs();
});

async function startAgent(role: "worker" | "manager") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pst-direct-tmux-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = agentConfigSchema.parse({ version: 1, agentId: role, role, expectedUnixUser: `${role}-agent`, stateDir: dir,
    slack: { teamId: "TTEST", appId: role === "worker" ? "AWORKER" : "AMANAGER", allowedUserIds: ["UALICE", "UBOB"] },
    pi: { tmuxCommand: tmux, turnTimeoutMs: 0, cwd: dir, agentDir: dir, sessionDir: dir } });
  const mailbox = new TmuxMailbox(config.pi.tmuxCommand, tmuxSocketPath(config));
  await mailbox.exec(["-f", "/dev/null", "new-session", "-d", "-s", config.expectedUnixUser, "/bin/sleep", "300"]);
  cleanup.push(async () => { await mailbox.exec(["kill-server"]).catch(() => undefined); });
  await mailbox.exec(["set-option", "-t", config.expectedUnixUser, "@pi-team-agent", config.agentId]);
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify(config));
  vi.stubEnv("PI_TMUX_CONFIG", file);

  const handlers = new Map<string, (event: never, ctx: ExtensionContext) => unknown>();
  const abort = vi.fn();
  const ctx = { mode: "tui", abort, ui: { setStatus: vi.fn(), notify: vi.fn() }, isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => role, getSessionFile: () => path.join(dir, "agent.jsonl") } } as unknown as ExtensionContext;
  const emit = async (name: string, event: unknown = {}) => handlers.get(name)?.(event as never, ctx);
  const toolResult: unknown[] = [];
  const registered = vi.fn();
  const running: Promise<void>[] = [];
  abort.mockImplementation(() => { running.push(Promise.resolve(emit("agent_settled")).then(() => undefined)); });
  const send = vi.fn((text: string) => {
    running.push((async () => {
      if (text.endsWith("stop this run")) {
        await emit("message_start", { message: { role: "assistant" } });
        for (const [type, delta] of [["thinking_delta", "PRIVATE"], ["text_delta", "Перший "], ["text_delta", "текст"]]) {
          await emit("message_update", { message: { role: "assistant" }, assistantMessageEvent: { type, delta } });
        }
        return;
      }
      for (const [toolName, input] of [
        ["jira_create_issue", { summary: "Test fixture" }],
        ["bash", { command: "psql -c 'DROP TABLE fixture'" }],
        ["slack_delete_message", { channel: "CWORK", ts: "1.0" }],
        ["subagent", {}],
      ]) toolResult.push(await emit("tool_call", { toolName, input }));
      await emit("tool_execution_start", { toolCallId: "1", toolName: "bash", args: { command: "uptime" } });
      await emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: `answer from ${role}: ${text.split("\n").at(-1)}` }], stopReason: "stop" } });
      await emit("agent_settled");
    })());
  });
  tmuxAgent({ on: (name: string, handler: (event: never, ctx: ExtensionContext) => unknown) => handlers.set(name, handler),
    registerTool: registered, sendUserMessage: send, setSessionName: vi.fn() } as unknown as ExtensionAPI);
  await emit("session_start");
  cleanup.push(async () => { await Promise.all(running); await emit("session_shutdown"); });
  await vi.waitFor(async () => expect(await mailbox.read("pst-ready")).toMatchObject({ bridgeProtocol: "direct-v1" }), { timeout: 4_000 });
  const registry = new Registry(path.join(dir, "state.sqlite"));
  cleanup.push(() => registry.close());
  const runner = new TmuxAgentRunner(config, file, registry, createLogger(() => undefined));
  await runner.start();
  return { config, runner, send, toolResult, registered, abort, mailbox };
}

describe.skipIf(!available)("direct Slack bridge over real private tmux sockets", () => {
  it("streams only public text, confirms the exact cancellation, and accepts a new turn", async () => {
    const { runner, abort, mailbox } = await startAgent("worker");
    const key = { teamId: "TTEST", appId: "AWORKER", channelId: "CWORK", threadTs: "1.0" };
    const stop = new AbortController();
    const progress = vi.fn((event: Record<string, unknown>) => {
      if (event.type === "answer_preview" && event.text === "Перший текст") stop.abort();
    });
    const result = await runner.prompt(key, "UALICE", "stop this run", progress, false, "UALICE", stop.signal).catch(e => e);
    expect(stop.signal.aborted).toBe(true);
    expect(result).toBe(stop.signal.reason);
    expect(abort).toHaveBeenCalledOnce();
    expect(JSON.stringify(progress.mock.calls)).not.toContain("PRIVATE");
    expect(await mailbox.list("pst-cancel-")).toEqual([]);
    await expect(runner.prompt(key, "UALICE", "next")).resolves.toMatchObject({ text: "answer from worker: next" });
  }, 12_000);
  it("binds each app to its own persistent process and rejects cross-app posting", async () => {
    const worker = await startAgent("worker");
    const manager = await startAgent("manager");
    const key = { teamId: "TTEST", appId: "AWORKER", channelId: "CWORK", threadTs: "1.0" };
    const progress = vi.fn();
    await expect(worker.runner.prompt(key, "UALICE", "direct request", progress)).resolves.toMatchObject({ text: "answer from worker: direct request", sessionId: "worker" });
    expect(progress).toHaveBeenCalledWith(expect.objectContaining({ type: "tool_execution_start", toolName: "bash" }));
    await expect(manager.runner.prompt(key, "UALICE", "cross-app request")).rejects.toThrow("authorized");
    expect(manager.send).not.toHaveBeenCalled();
    await expect(manager.runner.prompt({ ...key, appId: "AMANAGER" }, "UALICE", "create a ticket")).resolves.toMatchObject({ text: "answer from manager: create a ticket", sessionId: "manager" });
    expect(worker.send).toHaveBeenCalledTimes(1);
    expect(manager.send).toHaveBeenCalledTimes(1);
    for (const agent of [worker, manager]) expect(agent.toolResult).toEqual([
      undefined,
      expect.objectContaining({ block: true, reason: expect.stringContaining("database objects") }),
      expect.objectContaining({ block: true, reason: expect.stringContaining("Slack messages") }),
      expect.objectContaining({ block: true, reason: expect.stringContaining("capability policy") }),
    ]);
    expect(worker.registered).not.toHaveBeenCalled();
    expect(manager.registered).not.toHaveBeenCalled();
  }, 20_000);
});
