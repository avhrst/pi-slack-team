import type { PiEvent } from "./events.js";

export const MAX_PROGRESS_NOTE_CHARS = 450;
export const PUBLIC_PROGRESS_GUIDANCE =
  "Public progress style: before the first tool and at meaningful phase changes, write 1–2 short Ukrainian sentences explaining what you are checking/changing and why. " +
  "After a material finding, say what was established and the next step or blocker. Do not narrate every tool, emit empty heartbeats, or claim unverified success. " +
  "These notes are visible to the Slack user: omit shell/SQL commands, raw tool names, arguments, traces, credentials and unrelated data. " +
  "Give concise outcome-oriented explanations, never private reasoning. Keep the final answer separate from progress notes.";

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Public-facing text only. Never feed raw tool output or thinking to this helper. */
export function compactProgressText(value: string, limit = MAX_PROGRESS_NOTE_CHARS): string {
  const text = value.replace(/```[\s\S]*?(?:```|$)/gu, " [технічний блок приховано] ")
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/gu, " ")
    .replace(/\b(?:xox[baprs]-|xapp-|ghp_|github_pat_|sk-)[A-Za-z0-9_-]{12,}/gu, "[секрет приховано]")
    .replace(/\bauthorization\s*[:=]\s*(?:Bearer|Basic)\s+[^\s,;]+/giu, "[секрет приховано]")
    .replace(/\b(?:password|passwd|token|secret|api[_-]?key|authorization)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu, "[секрет приховано]")
    .replace(/\b[A-Za-z][\w$#]*\/[^\s@]+@[\w.-]+(?::\d+)?(?:\/[\w.-]+)?/gu, "[з'єднання приховано]")
    .replace(/\s+/gu, " ").trim();
  if (text.length <= limit) return text;
  const prefix = text.slice(0, limit - 1);
  const boundary = prefix.lastIndexOf(" ");
  return `${boundary > limit * 0.7 ? prefix.slice(0, boundary) : prefix}…`;
}

/** Completed public commentary accompanying tools, never final answers or reasoning. */
export function publicProgressEvent(value: unknown): PiEvent | undefined {
  const message = record(value);
  if (message?.role !== "assistant" || !Array.isArray(message.content) || ["error", "aborted"].includes(String(message.stopReason))) return;
  const content = message.content.map(record);
  if (!content.some(part => part?.type === "toolCall")) return;
  const text = compactProgressText(content.filter(part => part?.type === "text" && typeof part.text === "string")
    .map(part => part!.text as string).join("\n"));
  if (text) return { type: "agent_progress", text };
}

/** Generic or localized tool categories, not guesses from arguments or results. */
export function toolActivity(name: unknown): string {
  if (typeof name !== "string") return "Виконую робочий крок";
  if (["read", "grep", "find", "ls"].includes(name)) return "Переглядаю файли та контекст";
  if (["edit", "write"].includes(name)) return "Вношу зміни до файлів";
  if (name === "story_context" || name.startsWith("jira_")) return /^jira_(?:create|update|delete|transition|add|move|link|remove|rank|batch_create)/u.test(name)
    ? "Оновлюю робочі дані в Jira" : "Збираю контекст у Jira";
  if (name.startsWith("confluence_")) return /^confluence_(?:create|update|delete|add)/u.test(name)
    ? "Оновлюю документацію" : "Переглядаю документацію";
  if (name.startsWith("apexlang")) return "Працюю із застосунком APEX";
  return "Виконую робочий крок";
}
