// One retrieved chunk after the authoritative recheck: the hit shape every retrieval path (search, context, answer)
// passes around. Kept apart from `recall.ts`, the `/v1` recall orchestration, so the developer API does not depend on it.
import type { ChunkLocatorFacts, EvidenceUnit } from "@mirabase/evidence"
import type { FactProjectionMatch } from "../contract.js"

export type ChunkHit = {
  /**
   * Read only by the context path. It passes through the authoritative SQL together with the text; plain recall does
   * not load it.
   */
  readonly context?: import("./context-pack.js").ContextSource
  readonly chunk_id: string
  readonly entry_id: string
  readonly version_id: string
  readonly seq: number
  readonly text: string
  readonly title: string | null
  readonly source_type: string
  readonly source_id: string | null
  /**
   * The Space this hit belongs to (`entries.collection_id`).
   *
   * `null` is meaningful: the footprint branch (ephemeral page context) has no `entries` row and so no Space, and
   * legacy entries of a personal space may have an empty `collection_id`.
   */
  readonly space_id: string | null
  readonly tier: "knowledge" | "memory" | "footprint"
  readonly content_role: "consumed" | "inspiration" | "authored" | null
  readonly user_relation: "personal" | "external" | "mixed" | "unknown" | null
  readonly relation_reason: string | null
  readonly score: number
  readonly projection?: FactProjectionMatch
  readonly event_time?: string
  readonly captured_at?: string
  /** PostgreSQL FTS `@@` confirmed the hit; see `CandidateRef.ftsMatch` in `recall-candidates.ts`. */
  readonly ftsMatch?: boolean
  /** Strong lexical hit; only these bypass the rerank floor (`CandidateRef.ftsStrong`). */
  readonly ftsStrong?: boolean
  /**
   * The one or two hits the answer path keeps as a fallback when the floor filters every candidate (`floorFallback`):
   * their rerank score is below the threshold and they are only the closest candidates. In-process only (the prompt
   * marks them low confidence); not on the wire.
   */
  readonly belowFloor?: true
  /** Hit added by save time. In-process only. */
  readonly recent?: true
  /**
   * Authoritative metadata used to filter answer sources; the text chunks of a note with images are explicitly `false`.
   * In-process only.
   */
  readonly imageContent?: boolean
  readonly selfReference?: boolean
  /** Internal relation routing guard, never part of public evidence or model input. */
  readonly sourceQuotes?: readonly string[]
  /**
   * Locator facts. Optional: the footprint branch has no `chunks` row and so no locator columns. When absent, the
   * heading is used.
   */
  readonly locator?: ChunkLocatorFacts
  /**
   * The full evidence unit, rechecked together with the current authoritative text and version. Rows that have not been
   * reprocessed may lack it.
   */
  readonly evidence?: EvidenceUnit
}
