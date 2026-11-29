import { describe, expect, it } from "vitest";
import { commandPreview } from "../src/slack/command-preview.js";
import { renderSlackWorkProgress, SlackWorkProgress } from "../src/slack/live-thread-reporter.js";

describe("Slack bash previews", () => {
  it("shows the command as code while running and retains it after completion", () => {
    const progress = new SlackWorkProgress();
    const start = progress.record({ type: "tool_execution_start", toolName: "bash", toolCallId: "1", args: { command: "fail2ban-client status sshd" } });
    expect(renderSlackWorkProgress(start!)).toContain("```\nfail2ban-client status sshd\n```");
    const end = progress.record({ type: "tool_execution_end", toolName: "bash", toolCallId: "1" });
    expect(renderSlackWorkProgress(end!)).toContain("```\nfail2ban-client status sshd\n```");
  });

  it.each(["journalctl -u sshd -n 20 --no-pager", "systemctl is-active fail2ban.service"])("shows allowlisted service checks verbatim: %s", command => {
    expect(commandPreview({ command }).code).toBe(command);
  });

  it.each(["curl https://example.test?token=DO_NOT_PUBLISH", "git status --short; echo DO_NOT_PUBLISH", "git status --short\necho DO_NOT_PUBLISH", "TOKEN=DO_NOT_PUBLISH npm test", "ssh ms5.apex.rest 'echo DO_NOT_PUBLISH'", "journalctl -u sshd\n```DO_NOT_PUBLISH", "systemctl status sshd --no-pager\nDO_NOT_PUBLISH", "journalctl -u DO_NOT_PUBLISH", "curl `echo DO_NOT_PUBLISH`", "journalctl -u sshd\u2028DO_NOT_PUBLISH"])("never copies private arguments from %s", command => {
    const result = commandPreview({ command });
    expect(result.title).toContain("аргументи приховано");
    expect(JSON.stringify(result)).not.toContain("DO_NOT_PUBLISH");
    if (result.code) expect(result.code.endsWith(" …")).toBe(true);
  });
});
