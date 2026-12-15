import { stripVTControlCharacters } from "node:util";

/** Sanitize the assembled prefix before taking its tail. Mask incomplete
 * technical spans as well, since an edit cannot undo a notification. */
export function answerPreview(value: string): string {
  const safe = stripVTControlCharacters(value)
    .replace(/```[\s\S]*?(?:```|$)/gu, " [технічний блок приховано] ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x09\x0b-\x1f\x7f]/gu, " ")
    .replace(/\b(?:xox[baprs]-|xapp-|ghp_|github_pat_|sk-)[A-Za-z0-9_-]+/gu, "[секрет приховано]")
    .replace(/\bauthorization\s*[:=]\s*(?:Bearer|Basic)\s+[^\s,;]+/giu, "[секрет приховано]")
    .replace(/\b(?:password|passwd|token|secret|api[_-]?key|authorization)\s*[:=]\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s,;]+)/giu, "[секрет приховано]")
    .replace(/\b[A-Za-z][\w$#]*\/[^\s@]+@[\w.-]+(?::\d+)?(?:\/[\w.-]+)?/gu, "[з'єднання приховано]")
    .replace(/`[^`\n]*(?:`|$)/gu, "[фрагмент коду]")
    .replace(/(?:https?:\/\/|mailto:)[^\s<>]*/giu, "[посилання]")
    .replace(/\b[A-Za-z][\w$#]*\/[^\s]*$/u, "[технічний фрагмент]")
    .replace(/[\uD800-\uDFFF]/gu, "").trim();
  if (!safe) return "";
  const chars = Array.from(safe);
  return (chars.length > 1_200 ? "…" + chars.slice(-1_200).join("") : safe) + " ▌";
}
