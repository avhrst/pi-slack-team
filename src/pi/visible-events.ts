import { compactProgressText } from "./activity-progress.js";
import type { PiEvent } from "./events.js";

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function smallResult(value: unknown) {
  const content = record(value)?.content;
  if (!Array.isArray(content)) return undefined;
  const text = content.flatMap(part => {
    const item = record(part);
    return item?.type === "text" && typeof item.text === "string" ? [item.text] : [];
  }).join("\n").slice(-8_000);
  return { content: [{ type: "text", text }] };
}

/** Progress only. No assistant snapshots, thinking, child task text or final text. */
export function visibleEvent(event: PiEvent): PiEvent | undefined {
  if (["tool_execution_start", "tool_execution_update", "tool_execution_end"].includes(event.type)) {
    if (typeof event.toolCallId !== "string" || typeof event.toolName !== "string") return;
    const { type, toolCallId, toolName } = event;
    const args = record(event.args);
    const visible: PiEvent = { type, toolCallId: toolCallId.slice(0, 300), toolName: toolName.slice(0, 80) };
    if (type === "tool_execution_start" && args) {
      if (toolName === "bash" && typeof args.command === "string") visible.args = { command: args.command.slice(0, 8_000) };
      if (toolName === "subagent") visible.args = { agent: typeof args.agent === "string" ? args.agent.slice(0, 32) : undefined,
        action: typeof args.action === "string" ? args.action.slice(0, 32) : undefined };
    }
    if (toolName === "bash" && type === "tool_execution_update") visible.partialResult = smallResult(event.partialResult);
    if (toolName === "bash" && type === "tool_execution_end") visible.result = smallResult(event.result);
    if (type === "tool_execution_end") visible.isError = event.isError === true;
    return visible;
  }
  if (event.type === "agent_progress" && typeof event.text === "string") {
    const text = compactProgressText(event.text);
    if (text) return { type: event.type, text };
  }
  if (["agent_waiting", "agent_resumed", "compaction_start", "auto_retry_start"].includes(event.type)) return { type: event.type };
  return undefined;
}
