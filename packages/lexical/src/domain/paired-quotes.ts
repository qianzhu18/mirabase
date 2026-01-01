/**
 * Finds text between paired quotes, with the same results as a regex such as `/"([^"]*)"|“([^”]*)”|「([^」]*)」/g` but
 * reading each character a constant number of times.
 *
 * Such a regex tries every start: an opening quote without a closing one scans to the end of the text, so a long run of
 * opening quotes is quadratic. This scan remembers where the next closing quote of each kind is, and the pointers only
 * move forward.
 *
 * Semantics: the earliest start from the left wins; a quote at a start counts only when its closing quote follows, and
 * with `allowEmpty` false the two quotes may not be adjacent. The search continues after each span.
 */
export type QuotePair = readonly [open: string, close: string]
export type QuotedSpan = { readonly start: number; readonly end: number; readonly pair: number; readonly inner: string }

export function pairedQuoteSpans(text: string, pairs: readonly QuotePair[], allowEmpty: boolean): QuotedSpan[] {
  const spans: QuotedSpan[] = []
  const nextClose = pairs.map(() => -2)
  let at = 0
  while (at < text.length) {
    const char = text[at] ?? ""
    const pair = pairs.findIndex(([open]) => open === char)
    if (pair < 0) { at += 1; continue }
    const close = pairs[pair]?.[1] ?? ""
    if ((nextClose[pair] ?? -2) !== -1 && (nextClose[pair] ?? -2) <= at) nextClose[pair] = text.indexOf(close, at + 1)
    const end = nextClose[pair] ?? -1
    if (end < 0 || (!allowEmpty && end === at + 1)) { at += 1; continue }
    spans.push({ start: at, end: end + 1, pair, inner: text.slice(at + 1, end) })
    at = end + 1
  }
  return spans
}

/** Counterpart of `text.replace(regex, callback)`. */
export function replacePairedQuotes(text: string, pairs: readonly QuotePair[], allowEmpty: boolean, replace: (span: QuotedSpan) => string): string {
  let output = "", cursor = 0
  for (const span of pairedQuoteSpans(text, pairs, allowEmpty)) {
    output += text.slice(cursor, span.start) + replace(span)
    cursor = span.end
  }
  return output + text.slice(cursor)
}
