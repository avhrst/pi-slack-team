import { describe, expect, it } from "vitest";
import { compactProgressText, publicProgressEvent } from "../src/pi/activity-progress.js";
import { visibleEvent } from "../src/pi/visible-events.js";

describe("public progress", () => {
  it("extracts commentary accompanying tools, never final text or thinking", () => {
    const content = [{ type: "text", text: "Перевіряю журнал" }, { type: "thinking", thinking: "PRIVATE" }];
    expect(publicProgressEvent({ role: "assistant", content })).toBeUndefined();
    expect(publicProgressEvent({ role: "assistant", stopReason: "aborted", content: [...content, { type: "toolCall" }] })).toBeUndefined();
    expect(publicProgressEvent({ role: "assistant", content: [...content, { type: "toolCall" }] }))
      .toEqual({ type: "agent_progress", text: "Перевіряю журнал" });
  });

  it("bounds notes and redacts technical blocks and secrets", () => {
    const note = compactProgressText(`Перевірка \x1b[33m\`\`\`bash\nPRIVATE_COMMAND\n\`\`\` token=PRIVATE_TOKEN ${"довгий текст ".repeat(80)}`, 100);
    expect(note.length).toBeLessThanOrEqual(100);
    expect(note).not.toMatch(/PRIVATE|\[33m/u);
    expect(note).toContain("секрет приховано");
  });

  it("the mailbox cannot forward assistant snapshots, private task details or subagent stdout", () => {
    expect(visibleEvent({ type: "message_update", message: "PRIVATE" })).toBeUndefined();
    expect(visibleEvent({ type: "tool_execution_start", toolName: "subagent", toolCallId: "1", args: { agent: "scout", task: "PRIVATE" } }))
      .toMatchObject({ args: { agent: "scout" } });
    const result = visibleEvent({ type: "tool_execution_end", toolName: "subagent", toolCallId: "1", result: { content: [{ type: "text", text: "PRIVATE" }] } });
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
  });
});
