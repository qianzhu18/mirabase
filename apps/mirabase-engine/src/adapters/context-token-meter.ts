import { countContextTokens } from "./context-tokenizer.js"

/**
 * Counts the tokens of a text that changes a little on each call. The result equals `countContextTokens` exactly, but
 * only the changed part is recounted.
 *
 * Packing a context pack measures the whole pack's JSON for every candidate, so full recounts grow quadratically and
 * block the process, since counting is synchronous.
 *
 * Why a partial count is exact: the tokenizer first splits the text into pieces with a regex and merges bytes within
 * each piece independently. If a cut falls between two pieces, the total is the sum of the counts on both sides. Only
 * one kind of cut is used: the previous character is a letter and this one is not. Pieces containing letters (letter
 * runs and contractions such as `'s`, `'ll`) end where the letters end, which depends only on the next character.
 * Supplementary-plane letters take two code units and cannot be recognized from one, so positions next to a surrogate
 * are never cuts.
 *
 * Use one meter per kind of text, because it remembers the previous text. Alternating two kinds through one meter is
 * correct but recounts from the start each time.
 */
export type ContextTokenMeter = (text: string) => number

/** Minimum characters between two checkpoints: denser stores more, sparser recounts a longer tail. */
const CHECKPOINT_SPACING = 256

const LETTER = /^\p{L}$/u

function isSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdfff
}

/** Returns whether `position` is guaranteed to fall between two pieces; see the file header. */
function isHardBoundary(text: string, position: number): boolean {
  const previous = text.charCodeAt(position - 1)
  const next = text.charCodeAt(position)
  if (isSurrogate(previous) || isSurrogate(next)) return false
  return LETTER.test(text[position - 1] ?? "") && !LETTER.test(text[position] ?? "")
}

/** Returns the first boundary at or after `from`, or the end of the text. */
function nextBoundary(text: string, from: number): number {
  for (let position = Math.max(1, from); position < text.length; position += 1) {
    if (isHardBoundary(text, position)) return position
  }
  return text.length
}

/**
 * Returns how many of the previous checkpoints are still valid. A checkpoint is valid when all characters before it and
 * the character at it (the one that ended the previous piece) are unchanged.
 *
 * Compares whole slices rather than single characters, and never compares a slice twice. Usually only the tail changed,
 * so it tries all checkpoints first and bisects on a mismatch.
 */
function keptCheckpoints(previous: string, text: string, offsets: readonly number[]): number {
  // The first `low` checkpoints are valid and the first `agreed` characters of both texts are equal; checkpoints from
  // `high` on are invalid.
  let low = 0
  let agreed = 0
  let high = offsets.length
  let probe = high
  while (low < high) {
    const end = (offsets[probe - 1] ?? 0) + 1
    if (end <= text.length && previous.slice(agreed, end) === text.slice(agreed, end)) {
      low = probe
      agreed = end
    } else high = probe - 1
    probe = low + Math.ceil((high - low) / 2)
  }
  return low
}

/** Creates a meter. `spacing` is lowered only in tests: denser checkpoints expose a cut inside a piece more easily. */
export function createContextTokenMeter(spacing: number = CHECKPOINT_SPACING): ContextTokenMeter {
  let previous = ""
  /** Checkpoints in the previous text, ascending. */
  const offsets: number[] = []
  /** `tokens[i]` is the token count before `offsets[i]` in the previous text. */
  const tokens: number[] = []
  return (text) => {
    const kept = keptCheckpoints(previous, text, offsets)
    offsets.length = kept
    tokens.length = kept
    let position = kept === 0 ? 0 : offsets[kept - 1] ?? 0
    let total = kept === 0 ? 0 : tokens[kept - 1] ?? 0
    while (position < text.length) {
      const next = nextBoundary(text, position + Math.max(1, spacing))
      total += countContextTokens(text.slice(position, next))
      if (next < text.length) {
        offsets.push(next)
        tokens.push(total)
      }
      position = next
    }
    previous = text
    return total
  }
}
