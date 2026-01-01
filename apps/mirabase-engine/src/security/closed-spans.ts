/**
 * Keeps patterns such as `<[^>]*>` (an opener, a middle that excludes the closer, then the closer) linear on user
 * content.
 *
 * The regex engine tries every start position. When the tail of the text has no closer, every `<` in it scans to the
 * end before failing, which is quadratic; web pages, imported files and Office XML are user-supplied.
 *
 * The pattern therefore runs only on the part up to the last closer, and the rest is appended unchanged. The result is
 * identical to running on the whole text, provided that:
 * - every match of the pattern ends with `closer` (so no match can lie after the last closer);
 * - the pattern does not end with an assertion (`$`, `(?=…)`, `\b`), so truncation changes no match;
 * - from any start, the first closer met by the middle part ends the match (`[^>]*>`, `[^>]+>`), so every start in the
 *   truncated part succeeds and no character is scanned twice.
 * Paired forms such as `<tag>…</tag>` do not meet the third condition and must not use these functions.
 */

/**
 * Returns `text` up to and including the last `closer`, or the empty string when there is none (no match is possible).
 */
export function throughLast(text: string, closer: string): string {
  const at = text.lastIndexOf(closer)
  return at < 0 ? "" : text.slice(0, at + closer.length)
}

/** Identical to `text.replace(pattern, replacement)` under the conditions in the file header. */
export function replaceClosed(text: string, closer: string, pattern: RegExp, replacement: string | ((match: string) => string)): string {
  const head = throughLast(text, closer)
  const replaced = typeof replacement === "string" ? head.replace(pattern, replacement) : head.replace(pattern, replacement)
  return replaced + text.slice(head.length)
}
