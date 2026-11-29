export const PUBLIC_PROGRESS_GUIDANCE =
  "Public progress style: before the first tool and at meaningful phase changes, write 1–2 short Ukrainian sentences explaining what you are checking/changing and why. " +
  "After a material finding, say what was established and the next step or blocker. Do not narrate every tool, emit empty heartbeats, or claim unverified success. " +
  "Slack shows these notes as written. Use Markdown for public technical details when useful; never include credentials, private tool output or unrelated data. " +
  "Give concise outcome-oriented explanations, never private reasoning. Keep the final answer separate from progress notes.";

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Completed public commentary accompanying tools, never final answers or reasoning. */
export function publicProgressEvent(value: unknown): { type: "agent_progress"; text: string } | undefined {
  const message = record(value);
  if (message?.role !== "assistant" || !Array.isArray(message.content) || ["error", "aborted"].includes(String(message.stopReason))) return;
  const content = message.content.map(record);
  if (!content.some(part => part?.type === "toolCall")) return;
  const text = content.filter(part => part?.type === "text" && typeof part.text === "string")
    .map(part => part!.text as string).join("\n");
  if (text.trim()) return { type: "agent_progress", text };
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
