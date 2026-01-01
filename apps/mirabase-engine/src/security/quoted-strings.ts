/**
 * Keeps string patterns with escapes (`"(?:\\[\s\S]|[^"\\])*"`) linear on input without a closing quote.
 *
 * On unclosed input such as `"\"\"\"…` the regex scans from every `"` to the end of the text before failing, which is
 * quadratic. The CSS of a page snapshot is third-party input.
 *
 * There is a definite boundary P: strings opened by a quote before P close, and those opened at or after P do not. A
 * scan from P reaches the end without meeting an unescaped quote, so every later quote is an escaped character and a
 * scan from it stays in step with the scan from P; and a closed string ends at P at the latest (if it ended after P, P
 * would be inside it, in step, and would close too). Quotes after P can therefore neither open nor close a string. They
 * are replaced by a private-use character absent from the text, the regex runs, and they are restored: the regex fails
 * immediately at those positions and scans to the end only once, from P. The result is identical as long as the pattern
 * uses the quote only as string opener and closer and inside character classes (`[^'\\]`, `[\s\S]` and `\\[^\r\n\f]`
 * treat a quote and a private-use character alike; for `[\w-]`, `\s` and `\b` neither is a word character or
 * whitespace). Patterns passed to these functions must meet this condition; `quoted-strings.test.ts` checks the four
 * patterns of `styled-snapshot.ts` differentially.
 */

/**
 * Returns the first position where a backslash-escaped string opened by `quote` never closes (P in the file header), or
 * -1 when all close. One pass over the text: the quote that closes one string can open the next, so the scan continues
 * from the closer.
 */
export function firstUnclosedQuote(text: string, quote: string): number {
  let start = text.indexOf(quote)
  while (start >= 0) {
    let cursor = start + 1
    let closed = -1
    while (cursor < text.length) {
      const char = text[cursor]
      if (char === "\\") { cursor += 2; continue }
      if (char === quote) { closed = cursor; break }
      cursor += 1
    }
    if (closed < 0) return start
    // Quotes between opener and closer are all escaped, and a scan from any of them also ends at `closed`. The next
    // opener to check is the closing quote itself.
    start = closed
  }
  return -1
}

function unusedCharacter(text: string, taken: readonly string[]): string {
  for (let code = 0xe000; code <= 0xf8ff; code += 1) {
    const candidate = String.fromCharCode(code)
    if (!taken.includes(candidate) && !text.includes(candidate)) return candidate
  }
  // A text that already contains every private-use character: no replacement is made (slower, still correct).
  return ""
}

/**
 * Replaces the unclosed `quotes` in `text` with characters absent from the text (same length, positions preserved);
 * `restore` reverses it. Returns the text unchanged when every quote closes.
 */
export function neutralizeUnclosedQuotes(text: string, quotes: readonly string[]): { readonly text: string; readonly restore: (value: string) => string } {
  let neutral = text
  const placeholders: [string, string][] = []
  for (const quote of quotes) {
    const from = firstUnclosedQuote(text, quote)
    if (from < 0) continue
    const placeholder = unusedCharacter(text, placeholders.map(([taken]) => taken))
    if (placeholder === "") continue
    // P itself stays: it may close the preceding string.
    neutral = neutral.slice(0, from + 1) + neutral.slice(from + 1).replaceAll(quote, placeholder)
    placeholders.push([placeholder, quote])
  }
  return {
    text: neutral,
    restore: (value) => placeholders.reduce((restored, [placeholder, quote]) => restored.replaceAll(placeholder, quote), value),
  }
}

/**
 * Identical to `text.replace(pattern, replacement)` under the conditions in the file header, and linear on input
 * without a closing quote. `replacement` receives only the match and its groups, not the offset or the whole text,
 * which is the neutralized copy.
 */
export function replaceQuoted(
  text: string, quotes: readonly string[], pattern: RegExp, replacement: (match: string, ...groups: (string | undefined)[]) => string,
): string {
  const neutral = neutralizeUnclosedQuotes(text, quotes)
  return neutral.restore(neutral.text.replace(pattern, (match: string, ...rest: unknown[]) => {
    // Callback arguments: match, groups, offset (a number), whole text. Groups end at the first number.
    const offset = rest.findIndex((value) => typeof value === "number")
    const groups = rest.slice(0, offset).map((group) => (typeof group === "string" ? neutral.restore(group) : undefined))
    return replacement(neutral.restore(match), ...groups)
  }))
}
