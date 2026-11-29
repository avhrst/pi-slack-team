import { describe, expect, it } from "vitest";
import { publicProgressEvent } from "../src/pi/activity-progress.js";
import { visibleEvent } from "../src/pi/visible-events.js";

describe("public progress", () => {
  it("extracts commentary accompanying tools, never final text or thinking", () => {
    const content = [{ type: "text", text: "Перевіряю журнал" }, { type: "thinking", thinking: "PRIVATE" }];
    expect(publicProgressEvent({ role: "assistant", content })).toBeUndefined();
    expect(publicProgressEvent({ role: "assistant", stopReason: "aborted", content: [...content, { type: "toolCall" }] })).toBeUndefined();
    expect(publicProgressEvent({ role: "assistant", content: [...content, { type: "toolCall" }] }))
      .toEqual({ type: "agent_progress", text: "Перевіряю журнал" });
  });

  it("keeps the original public text, including technical details and fenced Markdown", () => {
    const text = "\n## Хід роботи\n`systemctl status sshd` · [опис](https://example.test/docs)\n\n```bash\n  systemctl status sshd\n```\n";
    const event = publicProgressEvent({ role: "assistant", content: [{ type: "text", text }, { type: "toolCall" }] });
    expect(event).toEqual({ type: "agent_progress", text });
    expect(visibleEvent(event!)).toEqual(event);
  });

  it("the mailbox cannot forward assistant snapshots, private task details or subagent stdout", () => {
    expect(visibleEvent({ type: "message_update", message: "PRIVATE" })).toBeUndefined();
    expect(visibleEvent({ type: "tool_execution_start", toolName: "subagent", toolCallId: "1", args: { agent: "scout", task: "PRIVATE" } }))
      .toMatchObject({ args: { agent: "scout" } });
    const result = visibleEvent({ type: "tool_execution_end", toolName: "subagent", toolCallId: "1", result: { content: [{ type: "text", text: "PRIVATE" }] } });
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
  });
});
