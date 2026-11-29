const SLACK_MARKDOWN_LIMIT = 12_000;

/** Lossless partition for Slack's per-message limit. Prefer existing line breaks
 * outside fenced code. An oversized single line/fence still needs a hard split;
 * don't add synthetic fences or trim the original text. */
export function splitSlackMarkdown(text: string, limit = SLACK_MARKDOWN_LIMIT): string[] {
  if (!Number.isSafeInteger(limit) || limit < 4 || limit > SLACK_MARKDOWN_LIMIT) throw new RangeError("Invalid Slack Markdown limit");
  if (!text.length) return [];
  if (text.length <= limit) return [text];

  const boundaries: number[] = [];
  let fence: string | undefined;
  for (const row of text.matchAll(/([^\r\n]*)(\r\n|[\r\n]|$)/gu)) {
    const line = row[1]!;
    const marker = /^(?: {0,3})(`{3,}|~{3,})(.*)$/u.exec(line);
    if (marker) {
      const ticks = marker[1]!;
      if (fence) {
        if (ticks[0] === fence[0] && ticks.length >= fence.length && !marker[2]!.trim()) fence = undefined;
      } else if (ticks[0] !== "`" || !marker[2]!.includes("`")) fence = ticks;
    }
    if (!fence && row[2]) boundaries.push(row.index + row[0].length);
  }

  const parts: string[] = [];
  for (let from = 0; from < text.length;) {
    const max = Math.min(from + limit, text.length);
    let to = max === text.length ? max : boundaries.findLast(end => end > from && end <= max) ?? max;
    if (to < text.length && ((text[to - 1] === "\r" && text[to] === "\n") ||
        (text.charCodeAt(to - 1) >= 0xd800 && text.charCodeAt(to - 1) <= 0xdbff && text.charCodeAt(to) >= 0xdc00 && text.charCodeAt(to) <= 0xdfff))) to--;
    parts.push(text.slice(from, to));
    from = to;
  }
  return parts;
}
