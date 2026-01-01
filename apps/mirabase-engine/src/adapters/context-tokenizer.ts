import { createHash } from "node:crypto"

import { Tiktoken } from "js-tiktoken/lite"
import cl100k from "js-tiktoken/ranks/cl100k_base"

/**
 * The fixed unit for token budgets, separate from the billed usage that providers report. The vocabulary ships with the
 * dependency; no network access.
 */
export const CONTEXT_TOKENIZER = "cl100k_base" as const
/**
 * The library's own tokenizer, used only for comparison (`countContextTokensUncached`) and built lazily because it
 * carries a second copy of the vocabulary.
 */
let reference: Tiktoken | undefined

/**
 * Vocabulary: the bytes of a token (as a string with one latin1 character per byte) -> its rank. Read the same way as
 * the js-tiktoken 1.0.21 constructor.
 */
const ranks = new Map<string, number>()
for (const line of cl100k.bpe_ranks.split("\n")) {
  if (line === "") continue
  const [, offset, ...tokens] = line.split(" ")
  const base = Number.parseInt(offset ?? "", 10)
  tokens.forEach((token, index) => ranks.set(Buffer.from(token, "base64").toString("latin1"), base + index))
}

/**
 * Returns how many tokens one piece merges into, identical to js-tiktoken's `bytePairMerge`: each step merges the
 * adjacent pair with the lowest rank, leftmost on ties, until none can merge.
 *
 * The library rebuilds and looks up every adjacent pair at each step, which is O(n²) on a piece of n bytes. Piece
 * length is set by user content, and the synchronous work blocks every request in the process. This uses a linked list
 * and a min-heap, discarding stale heap entries on pop: O(n log n). Each step still picks the pair with the smallest
 * (rank, position), so the result is unchanged (`context-tokenizer.test.ts` compares on random text).
 */
function mergedPieceCount(bytes: string): number {
  const length = bytes.length
  if (length <= 1 || ranks.has(bytes)) return 1
  // Each segment runs from `start` to `next[start]`; `prev` is meaningful only at a segment start.
  const next = new Int32Array(length)
  const prev = new Int32Array(length)
  for (let index = 0; index < length; index += 1) { next[index] = index + 1; prev[index] = index - 1 }
  const alive = new Uint8Array(length).fill(1)
  // Heap entry: rank, start of the left segment, end of the pair. A changed end means the right segment has merged
  // since, so the entry is stale.
  const heap: number[][] = []
  const less = (left: number[], right: number[]): boolean => left[0]! < right[0]! || (left[0] === right[0] && left[1]! < right[1]!)
  const push = (item: number[]): void => {
    heap.push(item)
    let at = heap.length - 1
    while (at > 0) {
      const parent = (at - 1) >> 1
      if (!less(heap[at]!, heap[parent]!)) break
      ;[heap[at], heap[parent]] = [heap[parent]!, heap[at]!]
      at = parent
    }
  }
  const pop = (): number[] | undefined => {
    const top = heap[0]
    const last = heap.pop()
    if (heap.length > 0 && last !== undefined) {
      heap[0] = last
      let at = 0
      for (;;) {
        const left = at * 2 + 1, right = left + 1
        let smallest = at
        if (left < heap.length && less(heap[left]!, heap[smallest]!)) smallest = left
        if (right < heap.length && less(heap[right]!, heap[smallest]!)) smallest = right
        if (smallest === at) break
        ;[heap[at], heap[smallest]] = [heap[smallest]!, heap[at]!]
        at = smallest
      }
    }
    return top
  }
  const offer = (start: number): void => {
    const middle = next[start]!
    if (middle >= length) return
    const end = next[middle]!
    const rank = ranks.get(bytes.slice(start, end))
    if (rank !== undefined) push([rank, start, end])
  }
  for (let start = 0; start + 1 < length; start += 1) offer(start)
  let parts = length
  for (let item = pop(); item !== undefined; item = pop()) {
    const start = item[1]!, end = item[2]!
    const middle = next[start]!
    if (alive[start] !== 1 || middle >= length || next[middle] !== end) continue
    alive[middle] = 0
    next[start] = end
    if (end < length) prev[end] = start
    parts -= 1
    if (prev[start]! >= 0) offer(prev[start]!)
    offer(start)
  }
  return parts
}


/**
 * The tokenizer splits text into pieces with this regex, then merges bytes within each piece independently, so the
 * token count of a text is the sum over its pieces. The same regex is applied here and the result is cached per piece.
 *
 * Byte merging within pieces dominates tokenization time, and Chinese text without spaces forms one long piece per
 * sentence. The same piece is counted several times per request and again in later requests. A per-piece cache hits
 * however the text is sliced or joined, unlike the whole-text cache in `countContextTokensMemoized`.
 *
 * The result equals `tokenizer.encode(text, [], []).length`: with both special-token arguments empty, the library
 * recognizes no special tokens and splits the whole text with this regex (js-tiktoken 1.0.21 `encode`). Re-read its
 * `encode` when upgrading js-tiktoken.
 */
const PIECE_PATTERN = new RegExp(cl100k.pat_str, "ug")
/** Number of pieces cached. Pieces average a dozen characters, so 100,000 take a few megabytes. */
export const CONTEXT_TOKEN_PIECE_CAPACITY = 100_000
/** Longer pieces (long runs without whitespace) are not cached: they are rare and large. */
const PIECE_MEMO_MAX_CHARS = 512
/**
 * Total characters of cached pieces (about 4 MB of strings). A count limit alone would allow over 100 MB in the worst
 * case.
 */
const PIECE_MEMO_CHAR_BUDGET = 2_000_000
const pieces = new Map<string, number>()
let pieceChars = 0

export function countContextTokens(text: string): number {
  let total = 0
  for (const match of text.matchAll(PIECE_PATTERN)) {
    const piece = match[0]
    let count = pieces.get(piece)
    if (count === undefined) {
      count = mergedPieceCount(Buffer.from(piece, "utf8").toString("latin1"))
      if (piece.length <= PIECE_MEMO_MAX_CHARS) {
        pieces.set(piece, count)
        pieceChars += piece.length
        while (pieces.size > CONTEXT_TOKEN_PIECE_CAPACITY || pieceChars > PIECE_MEMO_CHAR_BUDGET) {
          const oldest = pieces.keys().next()
          if (oldest.done === true) break
          pieces.delete(oldest.value)
          pieceChars -= oldest.value.length
        }
      }
    }
    total += count
  }
  return total
}

/** Test only: the library's own count, the reference for comparison. */
export function countContextTokensUncached(text: string): number {
  reference ??= new Tiktoken(cl100k)
  return reference.encode(text, [], []).length
}

/** Shorter texts are counted directly: hashing costs about as much as tokenizing. */
const MEMO_MIN_CHARS = 256
/** Number of texts cached. Each stores a 20-byte digest and a number. */
export const CONTEXT_TOKEN_MEMO_CAPACITY = 4_096
const memo = new Map<string, number>()

/**
 * Equals `countContextTokens` exactly but does not recount the same text: results are cached by the text's SHA-256 in
 * an in-process LRU.
 *
 * Used by the context router (`recall/context-router/assemble.ts`), which estimates the size of every candidate before
 * splitting the budget; the same chunks tend to recur across requests. The key is the digest of the whole text rather
 * than a chunk id, because the estimate covers the whole item shape (title, path, times).
 */
export function countContextTokensMemoized(text: string): number {
  if (text.length < MEMO_MIN_CHARS) return countContextTokens(text)
  const key = createHash("sha256").update(text, "utf8").digest("base64")
  const known = memo.get(key)
  if (known !== undefined) {
    memo.delete(key)
    memo.set(key, known)
    return known
  }
  const counted = countContextTokens(text)
  memo.set(key, counted)
  if (memo.size > CONTEXT_TOKEN_MEMO_CAPACITY) {
    const oldest = memo.keys().next()
    if (oldest.done !== true) memo.delete(oldest.value)
  }
  return counted
}

/** Test only. */
export function clearContextTokenMemo(): void {
  memo.clear()
  pieces.clear()
  pieceChars = 0
}
