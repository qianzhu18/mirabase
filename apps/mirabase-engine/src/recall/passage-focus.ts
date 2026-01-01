import { contentChars } from "./context-router/task-coverage.js"

/**
 * Chooses which part to keep when a passage does not fit and must be trimmed (per-source packing in the developer API,
 * `ContextPackSlice.focus` in `context-pack.ts`).
 *
 * Keeping the beginning loses answers that sit later in a long passage. Each sentence is scored against the question
 * and the best one is kept.
 *
 * The score is the number of question terms in the sentence: for Chinese, adjacent character pairs after removing
 * question phrases and function characters; for English, digits and identifiers, the whole token. Purely lexical, pure
 * function, no model.
 */

const LATIN_TERM = /[a-z0-9][a-z0-9_.-]*[a-z0-9]|[a-z0-9]/gu
const CJK_CHAR = /[々-〇㐀-䶿一-鿿豈-﫿]/u
/** Single letters and these words do not identify anything specific. */
const SKIPPED_LATIN = new Set(["a", "an", "and", "are", "as", "at", "be", "by", "for", "in", "is", "it", "of", "on", "or", "the", "to", "was", "what", "when", "which", "with"])

export function focusTerms(query: string): readonly string[] {
  const terms = new Set<string>()
  const lowered = query.normalize("NFKC").toLowerCase()
  for (const word of lowered.match(LATIN_TERM) ?? []) if (word.length > 1 && !SKIPPED_LATIN.has(word)) terms.add(word)
  // Bigrams are taken only from characters adjacent in the original text: two characters that become neighbors after
  // function characters are removed are not a term.
  const kept = new Set(contentChars(lowered))
  const chars = [...lowered]
  for (let index = 0; index + 1 < chars.length; index += 1) {
    const left = chars[index] ?? ""
    const right = chars[index + 1] ?? ""
    if (CJK_CHAR.test(left) && CJK_CHAR.test(right) && kept.has(left) && kept.has(right)) terms.add(`${left}${right}`)
  }
  return [...terms]
}

/** Number of question terms matched by each sentence. */
export function focusScores(terms: readonly string[], sentences: readonly string[]): readonly number[] {
  if (terms.length === 0) return sentences.map(() => 0)
  return sentences.map((sentence) => {
    const lowered = sentence.normalize("NFKC").toLowerCase()
    return terms.reduce((count, term) => count + (lowered.includes(term) ? 1 : 0), 0)
  })
}

/** Minimum matched terms to move the window: a single bigram proves nothing. A one-term question needs only one. */
const MIN_FOCUS_TERMS = 2

/**
 * Returns the index of the sentence to keep, or `undefined` when no sentence clearly matches or the best one is already
 * in the kept beginning; the beginning is then kept. `keptThrough` is the index of the last sentence kept by trimming
 * from the start, -1 when none.
 */
export function focusSentence(terms: readonly string[], sentences: readonly string[], keptThrough: number): number | undefined {
  const scores = focusScores(terms, sentences)
  let best = -1
  let bestScore = 0
  scores.forEach((score, index) => { if (score > bestScore) { best = index; bestScore = score } })
  if (best <= keptThrough || bestScore < Math.min(MIN_FOCUS_TERMS, terms.length)) return undefined
  // A sentence in the kept beginning matches equally well: do not move.
  const keptBest = Math.max(0, ...scores.slice(0, keptThrough + 1))
  return keptBest >= bestScore ? undefined : best
}
