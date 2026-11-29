import { describe, expect, it } from "vitest";
import { commandPreview } from "../src/slack/command-preview.js";
import { renderSlackWorkProgress, SlackWorkProgress } from "../src/slack/live-thread-reporter.js";

describe("Slack bash previews", () => {
  it("shows exact fixed commands and retains the safe title after completion", () => {
    const progress = new SlackWorkProgress();
    const start = progress.record({ type: "tool_execution_start", toolName: "bash", toolCallId: "1", args: { command: "fail2ban-client status sshd" } });
    expect(renderSlackWorkProgress(start!)).toContain("fail2ban-client status sshd");
    const end = progress.record({ type: "tool_execution_end", toolName: "bash", toolCallId: "1" });
    expect(renderSlackWorkProgress(end!)).toContain("fail2ban-client status sshd");
  });

  it.each(["curl https://example.test?token=DO_NOT_PUBLISH", "git status --short; echo DO_NOT_PUBLISH", "git status --short\necho DO_NOT_PUBLISH", "TOKEN=DO_NOT_PUBLISH npm test"])("never copies arguments from %s", command => {
    expect(commandPreview({ command })).toContain("аргументи приховано");
    expect(commandPreview({ command })).not.toContain("DO_NOT_PUBLISH");
  });
});
