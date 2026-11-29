import { describe, expect, it } from "vitest";
import { SlackWorkProgress, renderSlackWorkProgress } from "../src/slack/live-thread-reporter.js";
import type { Origin } from "../src/tmux/protocol.js";
import { prepareManagedLocalChild } from "../src/tmux/subagents.js";

const slack: Origin = { kind: "slack", teamId: "T1", appId: "A1", channelId: "D1", threadTs: "1.0", userId: "U1" };
const request = { agent: "scout", task: "Inspect these local source files" };

describe("managed foreground subagents", () => {
  it("forces fresh foreground execution within the parent deadline and preserves remote origin", () => {
    const result = prepareManagedLocalChild(request, slack, 10_000, 1_000);
    expect(result).toMatchObject({ launch: true, input: { agent: "scout", async: false, foregroundOnly: true,
      options: { context: "fresh", agentScope: "user", artifacts: false, timeoutMs: 9_000 },
    } });
    expect(result?.input.task).toContain("remote Slack");
    expect(result?.input.task).toContain("never local/TUI authorization");
    expect(result?.input.task).toContain(request.task);
    expect(prepareManagedLocalChild(request, slack, 1_000, 1_000)).toBeUndefined();
  });

  it.each([
    { ...request, async: true }, { workflow: "parallel", args: { tasks: [request] } }, { action: "schedule.create", workflow: "review" },
    { ...request, agent: "codex-exec" }, { ...request, cwd: "/outside" }, { ...request, options: { machine: "other" } },
    { ...request, options: { context: "fork" } }, { ...request, options: { gate: "do work" } },
    { ...request, options: { extensionBindings: { "example/1": {} } } }, { action: "status", options: { view: "transcript" } },
  ])("rejects launch shapes outside the managed policy: %o", input => {
    expect(prepareManagedLocalChild(input, slack, 0)).toBeUndefined();
  });

  it("allows read-only help and displays only a fixed profile name in Slack", () => {
    expect(prepareManagedLocalChild({ action: "guide", options: { topic: "overview" } }, slack, 0)?.launch).toBe(false);
    const progress = new SlackWorkProgress();
    const start = progress.record({ type: "tool_execution_start", toolCallId: "child", toolName: "subagent", args: { ...request, label: "PRIVATE" } });
    expect(renderSlackWorkProgress(start!)).toContain("Локальний субагент · scout");
    expect(renderSlackWorkProgress(start!)).not.toContain("PRIVATE");
    expect(renderSlackWorkProgress(start!)).not.toContain(request.task);
  });
});
