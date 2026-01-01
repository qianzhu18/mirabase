import { normalizeMemoryText } from "../memory-store/fingerprint.js"

/**
 * Pairs the facts an edit of a file retired with the new facts that restate them with another value (`editReplacements`
 * in `entry-distillation.ts`), so the old value is kept as superseded by the new one instead of vanishing.
 *
 * A real model distils the whole file again and rewords statements freely ("The cart cache design sets the Redis TTL to
 * 300 seconds." becomes "The Redis cache TTL is set to 120 seconds after the price complaints"), so comparing statements
 * misses most pairs (in an evaluation with a real model, 5 of 12 edits kept their history). The quotes do not reword: each
 * fact cites the file verbatim. So the pairing is decided by where the quotes stand in the two versions:
 *
 * 1. A line diff of the two texts splits them into unchanged lines and changed hunks (`lineHunks`).
 * 2. A retired fact is a candidate only if one of its quotes is gone from the new text (when all still stand, its
 *    sentences did not change and the new fact is a rewording, not a new value), and a new fact only if one of its
 *    quotes is not in the old text. A fact may quote a changed line and an unchanged one together.
 * 3. A pair must quote lines of the same changed hunk, and the quoted sentences must be alike (character bigrams,
 *    sentence by sentence, so a quote that spans two lines still matches the line that changed). The most alike pairs
 *    are taken first, each fact at most once.
 *
 * Facts whose quotes cannot be found in the texts (a table rendered for the prompt, a quote the model did not copy
 * exactly) fall back to the statement rule this module replaced: same kind and statements alike enough. Facts that step
 * 2 rules out are never paired by the fallback either.
 */

export type EditFact = {
  readonly id: string
  readonly kind: string
  readonly statement: string
  readonly sources?: readonly { readonly quote?: string }[]
}

/** Similarity of two quoted sentences from which they count as the same line with another value. */
const QUOTE_SIMILARITY = 0.45
/** Similarity of two statements from which a new statement counts as the same matter with another value (fallback). */
const STATEMENT_SIMILARITY = 0.5
/** Largest line diff computed exactly; beyond it the changed middle is one hunk. */
const MAX_DIFF_CELLS = 2_000_000

function bigrams(text: string): Map<string, number> {
  const chars = [...normalizeMemoryText(text).replace(/\s+/gu, " ")]
  const out = new Map<string, number>()
  for (let index = 0; index + 1 < chars.length; index += 1) {
    const pair = `${chars[index] ?? ""}${chars[index + 1] ?? ""}`
    out.set(pair, (out.get(pair) ?? 0) + 1)
  }
  return out
}

/** Dice coefficient of character bigrams. */
export function bigramSimilarity(a: string, b: string): number {
  const left = bigrams(a)
  const right = bigrams(b)
  let shared = 0
  let total = 0
  for (const count of left.values()) total += count
  for (const count of right.values()) total += count
  for (const [pair, count] of left) shared += Math.min(count, right.get(pair) ?? 0)
  return total === 0 ? 0 : (2 * shared) / total
}

function sentences(text: string): readonly string[] {
  return text.split(/(?<=[。！？!?；;])|(?<=\.)\s+|\n+/u).map((part) => part.trim()).filter((part) => part.length > 0)
}

/** Best similarity between any sentence of one quote and any sentence of the other. */
function quoteSimilarity(a: string, b: string): number {
  let best = 0
  for (const left of sentences(a)) {
    for (const right of sentences(b)) best = Math.max(best, bigramSimilarity(left, right))
  }
  return best
}

function quotesOf(fact: EditFact): readonly string[] {
  return (fact.sources ?? []).flatMap((source) => source.quote === undefined || source.quote.trim() === "" ? [] : [source.quote.trim()])
}

/** A text with its whitespace runs collapsed to one space, and the offset in the original of every kept character. */
type Collapsed = { readonly text: string; readonly offsets: readonly number[] }

function collapse(text: string): Collapsed {
  let out = ""
  const offsets: number[] = []
  let space = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? ""
    if (/\s/u.test(char)) {
      if (!space && out.length > 0) {
        out += " "
        offsets.push(index)
      }
      space = true
      continue
    }
    space = false
    out += char
    offsets.push(index)
  }
  return { text: out, offsets }
}

/** Where a quote stands in a text: [start, end) in UTF-16 units, or undefined. Whitespace differences are tolerated. */
function locate(text: string, collapsed: Collapsed, quote: string): readonly [number, number] | undefined {
  const exact = text.indexOf(quote)
  if (exact >= 0) return [exact, exact + quote.length]
  const needle = collapse(quote).text
  if (needle === "") return undefined
  const at = collapsed.text.indexOf(needle)
  if (at < 0) return undefined
  const start = collapsed.offsets[at] ?? 0
  const end = (collapsed.offsets[at + needle.length - 1] ?? start) + 1
  return [start, end]
}

/** Line index of every UTF-16 offset boundary: line starts in ascending order. */
function lineStarts(text: string): readonly number[] {
  const starts = [0]
  for (let index = 0; index < text.length; index += 1) if (text[index] === "\n") starts.push(index + 1)
  return starts
}

function linesCovered(starts: readonly number[], [start, end]: readonly [number, number]): readonly number[] {
  const lineOf = (offset: number): number => {
    let low = 0
    let high = starts.length - 1
    while (low < high) {
      const middle = (low + high + 1) >> 1
      if ((starts[middle] ?? 0) <= offset) low = middle
      else high = middle - 1
    }
    return low
  }
  const first = lineOf(start)
  const last = lineOf(Math.max(start, end - 1))
  return Array.from({ length: last - first + 1 }, (_, index) => first + index)
}

/**
 * Changed hunks of a line diff. Returns, for each line of `before` and of `after`, the hunk it belongs to, or -1 for a
 * line both versions share. Hunk numbers are the count of shared lines before the hunk, so a deleted line and an
 * inserted line between the same two shared lines get the same number.
 */
export function lineHunks(before: string, after: string): { readonly before: readonly number[]; readonly after: readonly number[] } {
  const left = before.split("\n").map((line) => line.trim())
  const right = after.split("\n").map((line) => line.trim())
  const oldHunk = new Array<number>(left.length).fill(-1)
  const newHunk = new Array<number>(right.length).fill(-1)
  let prefix = 0
  while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) prefix += 1
  let suffix = 0
  while (suffix < left.length - prefix && suffix < right.length - prefix && left[left.length - 1 - suffix] === right[right.length - 1 - suffix]) suffix += 1
  const a = left.slice(prefix, left.length - suffix)
  const b = right.slice(prefix, right.length - suffix)
  if (a.length * b.length > MAX_DIFF_CELLS) {
    for (let index = 0; index < a.length; index += 1) oldHunk[prefix + index] = prefix
    for (let index = 0; index < b.length; index += 1) newHunk[prefix + index] = prefix
    return { before: oldHunk, after: newHunk }
  }
  // Longest common subsequence of the middle, then walk it.
  const width = b.length + 1
  const table = new Uint32Array((a.length + 1) * width)
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i * width + j] = a[i] === b[j] ? (table[(i + 1) * width + j + 1] ?? 0) + 1 : Math.max(table[(i + 1) * width + j] ?? 0, table[i * width + j + 1] ?? 0)
    }
  }
  let i = 0
  let j = 0
  let shared = prefix
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i += 1
      j += 1
      shared += 1
    } else if (j < b.length && (i >= a.length || (table[i * width + j + 1] ?? 0) >= (table[(i + 1) * width + j] ?? 0))) {
      newHunk[prefix + j] = shared
      j += 1
    } else {
      oldHunk[prefix + i] = shared
      i += 1
    }
  }
  return { before: oldHunk, after: newHunk }
}

type Placed = {
  /** Hunks of changed lines its quotes cover; empty when the quotes cover only shared lines. */
  readonly hunks: ReadonlySet<number>
  /** Every quote was found in the text. */
  readonly located: boolean
}

function place(fact: EditFact, text: string, collapsed: Collapsed, starts: readonly number[], hunkOf: readonly number[]): Placed {
  const quotes = quotesOf(fact)
  const hunks = new Set<number>()
  let located = quotes.length > 0
  for (const quote of quotes) {
    const span = locate(text, collapsed, quote)
    if (span === undefined) {
      located = false
      continue
    }
    for (const line of linesCovered(starts, span)) {
      const hunk = hunkOf[line] ?? -1
      if (hunk >= 0) hunks.add(hunk)
    }
  }
  return { hunks, located }
}

function containsQuote(text: string, collapsed: Collapsed, quote: string): boolean {
  return locate(text, collapsed, quote) !== undefined
}

type Candidate = { readonly oldId: string; readonly newId: string; readonly score: number }

function greedy(candidates: Candidate[], pairs: Map<string, string>, taken: Set<string>): void {
  candidates.sort((a, b) => b.score - a.score || a.oldId.localeCompare(b.oldId) || a.newId.localeCompare(b.newId))
  for (const candidate of candidates) {
    if (pairs.has(candidate.oldId) || taken.has(candidate.newId)) continue
    pairs.set(candidate.oldId, candidate.newId)
    taken.add(candidate.newId)
  }
}

/**
 * Old id → new id for the retired facts an edit replaced. `texts` are the text of the version the retired facts were
 * distilled from and of the new version; without them only the statement rule applies.
 */
export function pairEditReplacements(
  retired: readonly EditFact[],
  added: readonly EditFact[],
  texts?: { readonly before: string; readonly after: string },
): ReadonlyMap<string, string> {
  const pairs = new Map<string, string>()
  const taken = new Set<string>()
  const changed = (fact: EditFact) => normalizeMemoryText(fact.statement)
  let olds = retired
  let news = added
  if (texts !== undefined) {
    const before = collapse(texts.before)
    const after = collapse(texts.after)
    const hunks = lineHunks(texts.before, texts.after)
    const beforeStarts = lineStarts(texts.before)
    const afterStarts = lineStarts(texts.after)
    // Step 2: a retired fact whose quotes all still stand, or a new fact that only quotes the old text, is a rewording.
    olds = retired.filter((fact) => {
      const quotes = quotesOf(fact)
      return quotes.length === 0 || quotes.some((quote) => !containsQuote(texts.after, after, quote))
    })
    news = added.filter((fact) => {
      const quotes = quotesOf(fact)
      return quotes.length === 0 || quotes.some((quote) => !containsQuote(texts.before, before, quote))
    })
    const oldPlaces = new Map(olds.map((fact) => [fact.id, place(fact, texts.before, before, beforeStarts, hunks.before)]))
    const newPlaces = new Map(news.map((fact) => [fact.id, place(fact, texts.after, after, afterStarts, hunks.after)]))
    const candidates: Candidate[] = []
    for (const old of olds) {
      const from = oldPlaces.get(old.id)
      if (from === undefined || from.hunks.size === 0) continue
      for (const next of news) {
        const to = newPlaces.get(next.id)
        if (to === undefined || ![...to.hunks].some((hunk) => from.hunks.has(hunk))) continue
        if (changed(old) === changed(next)) continue
        let score = 0
        for (const left of quotesOf(old)) for (const right of quotesOf(next)) score = Math.max(score, quoteSimilarity(left, right))
        if (score >= QUOTE_SIMILARITY) candidates.push({ oldId: old.id, newId: next.id, score })
      }
    }
    greedy(candidates, pairs, taken)
    // The fallback only for facts whose quotes could not be placed in the texts.
    olds = olds.filter((fact) => !pairs.has(fact.id) && oldPlaces.get(fact.id)?.located !== true)
    news = news.filter((fact) => !taken.has(fact.id) && newPlaces.get(fact.id)?.located !== true)
  }
  const fallback: Candidate[] = []
  for (const old of olds) {
    for (const next of news) {
      if (old.kind !== next.kind || changed(old) === changed(next)) continue
      const score = bigramSimilarity(old.statement, next.statement)
      if (score >= STATEMENT_SIMILARITY) fallback.push({ oldId: old.id, newId: next.id, score })
    }
  }
  greedy(fallback, pairs, taken)
  return pairs
}
