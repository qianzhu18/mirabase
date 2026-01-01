import type { ContextPassage } from "./context-passages.js"

const normalized = (text: string): string => text.normalize("NFKC").replace(/[\p{Z}\s]+/gu, "")
// Digits, symbols and negation can reverse a conclusion even when they are a small part of a long passage; similarity
// must not drown them out.
const sensitive = (text: string): string => (text.normalize("NFKC").match(/[+\-−±<>=≤≥≠%‰]+|\d+(?:[.,]\d+)*|\b(?:not|never|no)\b|不|未|无|非|否/giu) ?? []).join("|")
/** A normalized text and its set of five-character grams; the set is built on first use. */
type Shape = { readonly text: string; grams?: Set<string> }
const shapeOf = (text: string): Shape => ({ text: normalized(text) })
const gramsOf = (shape: Shape): Set<string> =>
  shape.grams ??= new Set(Array.from({ length: shape.text.length - 4 }, (_, i) => shape.text.slice(i, i + 5)))
function similar(left: string, right: string, marksOf: (text: string) => string = sensitive, shapes: (text: string) => Shape = shapeOf): boolean {
  if (marksOf(left) !== marksOf(right)) return false
  const a = shapes(left), b = shapes(right)
  if (a.text === b.text) return true
  // One character can reverse a short sentence, so short texts are never merged; long passages merge only on very high
  // overlap (reposts).
  if (Math.min(a.text.length, b.text.length) < 80) return false
  const x = gramsOf(a), y = gramsOf(b)
  let intersection = 0
  for (const gram of x) if (y.has(gram)) intersection += 1
  return intersection / Math.max(x.size, y.size) >= 0.96
}
const ids = (passage: ContextPassage): readonly string[] => passage.chunkIds ?? [passage.hit.chunk_id]

/**
 * Runs after authorization and reranking. Both sides of a conflict are kept. Explicit historical versions are selected
 * by the permission SQL, not swapped here.
 *
 * Merging first sorts by entry id, so passages with equal scores would end up in id order, and ids are random.
 * `tieBreak` gives equal scores the caller's order: the developer API routes pass it (candidates from recent changes
 * tie, and their order is recency); `/v1` does not, and its ordering is unchanged.
 */
export function deduplicateContext(
  passages: readonly ContextPassage[],
  conflicts: readonly (readonly [string, string])[] = [],
  tieBreak?: (a: ContextPassage, b: ContextPassage) => number,
): ContextPassage[] {
  const conflictsWith = (a: ContextPassage, b: ContextPassage): boolean => conflicts.some(([x, y]) =>
    (ids(a).includes(x) && ids(b).includes(y)) || (ids(a).includes(y) && ids(b).includes(x)))
  const merged: ContextPassage[] = []
  // Adjacent and overlapping chunks are merged in source order first, then rerank scores are restored; rerank order
  // must not drop bridging chunks.
  for (const passage of [...passages].sort((a, b) => a.hit.entry_id.localeCompare(b.hit.entry_id) || a.hit.version_id.localeCompare(b.hit.version_id) || (a.start ?? 0) - (b.start ?? 0))) {
    const previous = merged.at(-1)
    const content = passage.hit.context?.content
    const table = passage.hit.evidence?.locators.some((locator) => (locator.type === "table_cell" || locator.type === "table-cell")) === true
    if (!table && previous !== undefined && !previous.hit.evidence?.locators.some((locator) => (locator.type === "table_cell" || locator.type === "table-cell")) &&
        previous.hit.entry_id === passage.hit.entry_id && previous.hit.version_id === passage.hit.version_id &&
        previous.start !== undefined && previous.end !== undefined && passage.start !== undefined && passage.end !== undefined &&
        content !== undefined && !conflictsWith(previous, passage) &&
        (passage.start <= previous.end || content.slice(previous.end, passage.start).trim() === "")) {
      const end = Math.max(previous.end, passage.end)
      const keepsPrevious = previous.hit.score >= passage.hit.score
      merged[merged.length - 1] = { hit: keepsPrevious ? previous.hit : passage.hit,
        start: previous.start, end, text: content.slice(previous.start, end), chunkIds: [...ids(previous), ...ids(passage)],
        // The merged passage takes the best chunk's score; remember where that chunk's own passage starts.
        anchorStart: keepsPrevious ? previous.anchorStart ?? previous.start : passage.start }
    } else merged.push(passage)
  }
  const kept: ContextPassage[] = []
  // Sensitive marks are computed once per passage: the comparison below is pairwise, and recomputing both sides each
  // time is slow with many candidates.
  const marks = new Map<string, string>()
  const marksOf = (text: string): string => {
    let value = marks.get(text)
    if (value === undefined) {
      value = sensitive(text)
      marks.set(text, value)
    }
    return value
  }
  // Normalized texts and their gram sets are cached for the same reason: rebuilding both sets for every comparison
  // dominates this step.
  const shapes = new Map<string, Shape>()
  const shapesOf = (text: string): Shape => {
    let value = shapes.get(text)
    if (value === undefined) {
      value = shapeOf(text)
      shapes.set(text, value)
    }
    return value
  }
  for (const passage of merged.sort((a, b) => b.hit.score - a.hit.score || (tieBreak?.(a, b) ?? 0))) {
    const duplicate = kept.some((other) => {
      if (conflictsWith(other, passage)) return false
      if (other.hit.entry_id === passage.hit.entry_id && other.hit.version_id !== passage.hit.version_id) return false
      const source = passage.hit.context?.canonicalUrl
      return (source != null && source !== "" && other.hit.entry_id !== passage.hit.entry_id && source === other.hit.context?.canonicalUrl) || similar(other.text, passage.text, marksOf, shapesOf)
    })
    if (!duplicate) kept.push(passage)
  }
  return kept
}
