import type { ChunkHit } from "../../recall/chunk-hit.js"
import { locatorsFor } from "@mirabase/evidence"
import { excerpt } from "@mirabase/text-boundaries"
import { isUrlLikeTitle } from "../../recall/title-quality.js"
import type { LocatorType, RecallEvidence } from "../../contracts/recall-contract.js"
import { DEFAULT_LOCATOR_TYPES } from "../../contracts/recall-contract.js"
import type { TableEvidenceProjection } from "../../recall/table-evidence.js"

// Maps authoritative hits (`ChunkHit`) to wire evidence: turns a chunk's identity into a locator the caller can follow
// back to the source.

function titleFor(hit: ChunkHit): string {
  const title = hit.title?.trim()
  // A URL-like title is treated like an empty one: use the start of the text.
  return title === undefined || title === "" || isUrlLikeTitle(title) ? excerpt(hit.text, 40) : title
}

/**
 * Creates the projector from hits to wire evidence.
 *
 * It takes `locatorTypes` instead of always emitting the most precise type: the server guarantees that each hit's
 * `locator.type` is in the caller's declared set, and older callers declare only heading.
 *
 * `snippet` is the chunk text verbatim, not `excerpt()`: excerpt collapses line breaks, so `text_range` byte offsets
 * would no longer match the returned text. A chunk is capped at 900 characters (`HARD_MAX` in chunk.ts), so the payload
 * stays bounded.
 *
 * `citation_id` is assigned in result order (c1, c2, ...); the returned function's `(hit, index)` signature matches
 * `Array#map`. The answer re-check rebuilds evidence in the same order, so ids are stable.
 */
export function createRecallEvidenceProjection(
  locatorTypes: readonly LocatorType[] = DEFAULT_LOCATOR_TYPES,
  tables?: ReadonlyMap<string, TableEvidenceProjection>,
): (hit: ChunkHit, index: number) => RecallEvidence {
  const declared = new Set(locatorTypes)
  return (hit, index) => {
    const table = tables?.get(hit.chunk_id)
    const locators = locatorsFor(table === undefined ? hit : { ...hit, text: table.snippet }, declared, table === undefined ? hit.evidence?.locators : [table.locator])
    const locator = locators[0]
    if (locator === undefined) throw new Error("evidence has no usable location")
    return {
      entry_id: hit.entry_id,
      version_id: hit.version_id,
      chunk_id: hit.chunk_id,
      citation_id: `c${index + 1}`,
      title: titleFor(hit),
      snippet: table?.snippet ?? hit.text,
      locator,
      locators: [...locators],
      source_type: hit.source_type,
      space_id: hit.space_id,
      score: Number(hit.score.toFixed(6)),
      processing_status: "published",
    }
  }
}
