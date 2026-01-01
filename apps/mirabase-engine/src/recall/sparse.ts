import { documentTokens } from "@mirabase/lexical"

// The lexical channel's representation in an external index: a sparse vector.
//
// Tokenization must be the same as PostgreSQL FTS (the document-side `documentTokens` used by `ftsDocument`). The
// sparse vector is computed only when the projection is written. If the two lexical channels tokenized differently, a
// query would hit on one side and not the other, and RRF fusion would hide it as a ranking difference.

/**
 * Wire format of a sparse vector: `indices` ascending and unique, aligned one to one with `values`. This is the shape
 * sparse vector indexes accept, so adapters need no translation.
 */
export type SparseVector = {
  readonly indices: readonly number[]
  readonly values: readonly number[]
}

/**
 * Maps a token to a u32 term id with FNV-1a.
 *
 * A hash is used instead of a vocabulary table: a table is state that the engine and the index would each hold and that
 * could drift, making the term ids of old documents point to new words. A hash is stateless: the same word always gets
 * the same id.
 *
 * Collisions are acceptable: two rare words merge into one term and cost a little precision. This is neither a
 * correctness nor a security issue, because the candidate layer is untrusted input and PostgreSQL rechecks identity and
 * text.
 */
export function sparseTermId(token: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < token.length; index += 1) {
    hash ^= token.charCodeAt(index)
    // FNV prime 16777619, written as shifts so the 32-bit multiply does not overflow into floating point.
    hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0
  }
  return hash >>> 0
}

/**
 * Returns the sparse representation of a text. Values are raw term frequencies, not BM25 weights.
 *
 * IDF is not computed here on purpose: it is a corpus statistic and must reflect what the index actually holds. The
 * projection is written to the external index incrementally, so an engine-side IDF would be wrong while the index is
 * partly filled; the index applies IDF from its own collection statistics at query time.
 *
 * Length normalization is omitted for the same reason: BM25 `b` and `avgdl` depend on the corpus.
 */
export function sparseVectorFor(text: string): SparseVector {
  const counts = new Map<number, number>()
  for (const token of documentTokens(text)) {
    const id = sparseTermId(token)
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  // Ascending order is part of the wire format: most indexes require sorted indices.
  const indices = [...counts.keys()].sort((left, right) => left - right)
  return {
    indices,
    values: indices.map((id) => counts.get(id) ?? 0),
  }
}
