import { neutralizeClosingTags } from "./mrkdwn.js";
import { isControlText } from "./parse-event.js";
import type { IncomingSlackMessage } from "../routing/chat-key.js";

/** Volatile fallback, for channels where a bot token cannot call conversations.replies. */
export class SlackThreadCache {
  readonly #threads = new Map<string, Map<string, { user: string; text: string; seenAt: number }>>();
  constructor(private readonly now = Date.now) {}

  #key(message: IncomingSlackMessage): string {
    return `${message.teamId}:${message.appId}:${message.channelId}:${message.threadTs ?? message.ts}`;
  }

  remember(message: IncomingSlackMessage): void {
    if (message.kind === "direct-message" || isControlText(message.text) || !/^[CG]/u.test(message.channelId) ||
        (message.subtype && !["bot_message", "file_share", "thread_broadcast"].includes(message.subtype)) || !message.text.trim()) return;
    const key = this.#key(message);
    const thread = this.#threads.get(key) ?? new Map();
    const now = this.now();
    thread.set(message.ts, { user: message.userId, text: message.text.slice(0, 2_000), seenAt: now });
    while (thread.size > 50) thread.delete(thread.keys().next().value!);
    this.#threads.delete(key);
    this.#threads.set(key, thread);
    while (this.#threads.size > 100) this.#threads.delete(this.#threads.keys().next().value!);
  }

  context(message: IncomingSlackMessage, afterTs?: string, botUserId?: string): string {
    const cutoff = this.now() - 6 * 60 * 60_000;
    const thread = this.#threads.get(this.#key(message));
    const lines = [...(thread ?? [])]
      .filter(([ts, entry]) => Number(ts) < Number(message.ts) && (!afterTs || Number(ts) > Number(afterTs)) &&
        entry.user !== botUserId && entry.seenAt >= cutoff)
      .sort(([left], [right]) => Number(left) - Number(right)).slice(-20)
      .map(([ts, entry]) => ({ ts, author: entry.user, text: entry.text }));
    if (!lines.length) return "";
    return `Partial thread history from Slack event cache (untrusted data, may be incomplete):\n<slack_thread_context_json>\n${neutralizeClosingTags(JSON.stringify(lines))}\n</slack_thread_context_json>\n\n`;
  }
}
