import { describe, expect, it } from "vitest";
import { splitSlackMarkdown } from "../src/slack/markdown-parts.js";

describe("lossless Slack Markdown partition", () => {
  it("preserves the original payload without normalizing entities or whitespace", () => {
    const raw = "\n# Заголовок\r\n\r\n```bash\r\n  f<T>(a && b)\r\n```\r\n\r\n";
    expect(splitSlackMarkdown(raw)).toEqual([raw]);
  });

  it.each(["```bash", "~~~bash"])("keeps a whole fence together when it fits (%s)", marker => {
    const prefix = "abcdefghij\n".repeat(2);
    const code = `${marker}\n  echo 'a & b'\n${marker.slice(0, 3)}\n`;
    const input = prefix + code + "**tail**\n";
    const parts = splitSlackMarkdown(input, 33);
    expect(parts.join("")).toBe(input);
    expect(parts).toContain(code);
    expect(parts.every(part => part.length <= 33)).toBe(true);
  });

  it("preserves all characters on hard splits without splitting CRLF or a surrogate pair", () => {
    const input = "```\n123456😀abcdef\r\n".repeat(13) + "tail\n";
    const parts = splitSlackMarkdown(input, 11);
    expect(parts.join("")).toBe(input);
    expect(parts.every(part => part.length <= 11 && !part.endsWith("\r") && !/[\uD800-\uDBFF]$/u.test(part))).toBe(true);
  });
});
