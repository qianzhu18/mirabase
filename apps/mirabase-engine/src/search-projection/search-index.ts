import type { Queryable } from "@mirabase/database"
import type { Db } from "../db/db.js"
import type { CandidateFilter } from "../recall/recall-scope.js"
import type { SparseVector } from "../recall/sparse.js"

/**
 * The filter payload that can be pushed down: an external index turns `CandidateFilter` into its own filter expression
 * from it instead of over-fetching and filtering in PostgreSQL. Fields map one to one to `CandidateFilter`, and the two
 * types must change together; a dimension without a payload field silently loses pushdown.
 *
 * `deleted`, `supersededBy` and `memoryConfirmed` are deliberately absent. The rule is the direction in which a stale
 * value errs:
 *
 * - When these three change, the payload can only over-match. That is safe: the authoritative check in
 *   `recall-authority.ts` runs the same `ScopeFilter` against PostgreSQL and rejects the extras.
 * - A stale value of the fields below makes the payload under-match: the external index filters the entry out and
 *   recall silently loses it. Every write that changes one of them must schedule a projection refresh
 *   (`scheduleProjectionRefresh`).
 */
export type SearchProjectionFilterPayload = {
  readonly tier: string
  /** `entries.collection_id`; null for uncollected entries, which corresponds to `LibraryScope.includeUncollected`. */
  readonly collectionId: string | null
  readonly sourceType: string
  /** `documents.meta->>'language'` of the current version. */
  readonly language: string | null
  /** `event_tags.collection`, assigned by the consolidation layer; not the same as `collectionId`. */
  readonly tagCollection: string | null
  /** `event_tags.topics`; matching any one counts. */
  readonly topics: readonly string[]
  /** `COALESCE(entries.occurred_at, entries.created_at)` as an ISO string. */
  readonly entryTime: string
  /**
   * `path_nodes.ancestor_ids` of the file node: directory node ids, not paths.
   *
   * This field and `labels` omit the key when empty, so App points and their reconciliation fingerprints are unchanged
   * (`optionalFilterParts`).
   */
  readonly pathAncestors?: readonly string[]
  /** `entries.labels` in expanded `key=value` form. */
  readonly labels?: readonly string[]
}

/**
 * The optional dimensions of the reconciliation fingerprint. Empty fields contribute no element, so the `hashParts`
 * input and existing fingerprints are unchanged. Values are sorted (set semantics) and named, so a single field cannot
 * collide with the other.
 */
export function optionalFilterParts(filter: SearchProjectionFilterPayload): readonly string[] {
  return [
    ...(filter.pathAncestors === undefined ? [] : ["path_ancestors", JSON.stringify([...filter.pathAncestors].sort())]),
    ...(filter.labels === undefined ? [] : ["labels", JSON.stringify([...filter.labels].sort())]),
  ]
}

export type SearchProjectionPoint = {
  readonly pointId: string
  readonly tenant: string
  readonly entryId: string
  readonly sourceVersionId: string
  readonly projectionVersion: number
  readonly chunkId: string
  readonly sequence: number
  readonly text: string
  readonly textHash: string
  readonly vector: readonly number[]
  readonly vectorHash: string
  readonly modelId: string
  readonly chunkArtifactId: string
  readonly embeddingArtifactId: string
  readonly filter: SearchProjectionFilterPayload
  /**
   * The lexical channel. Tokenization matches PostgreSQL FTS (`segmentForFts`) and values are raw term frequencies: IDF
   * is a corpus statistic that only the index knows, see `sparse.ts`.
   *
   * Like `text` it is derived from content, so it is not part of `SearchProjectionPointState`; reconciliation compares
   * state, and content changes are already expressed by `textHash`.
   */
  readonly sparseVector: SparseVector
}

export type SearchProjectionPointState = Omit<
  SearchProjectionPoint,
  "text" | "vector" | "sparseVector"
>

export type SearchProjectionMutation =
  | {
      readonly kind: "upsert"
      readonly tenant: string
      readonly entryId: string
      readonly sourceVersionId: string
      readonly projectionVersion: number
      readonly points: readonly SearchProjectionPoint[]
    }
  | {
      readonly kind: "delete"
      readonly tenant: string
      readonly entryId: string
      readonly projectionVersion: number
    }

export type SearchProjectionApplyResult = {
  readonly kind: "applied" | "stale"
  readonly currentProjectionVersion: number
}

/**
 * Provider-neutral L2 boundary. Implementations must fence per (tenant, entry):
 * lower projection_version is rejected, equal is a convergent replay, and delete
 * retains its version watermark so a late upsert cannot resurrect content.
 */
export interface SearchIndex {
  /** The port bound to another `db` (tenant views, `withEngineTenant`); test doubles without a `db` omit it. */
  withDb?(db: Db): SearchIndex
  apply(mutation: SearchProjectionMutation): Promise<SearchProjectionApplyResult>
  listPoints(tenant: string): Promise<readonly SearchProjectionPointState[]>
  /**
   * Returns whether the entry still has points in this index. Used to prove that a purge left nothing, without listing
   * the whole tenant.
   */
  hasEntryPoints(tenant: string, entryId: string): Promise<boolean>
  /**
   * Deletes all points of the tenant in this index and keeps the watermarks.
   *
   * The watermark records which version was projected and whether the entry was deleted; clearing the rebuildable index
   * does not change that. A replay of the ledger (`rebuildSearchProjection`) writes the same version numbers back, and
   * the fence compares the written version with the watermark regardless of the points present. Clearing the watermarks
   * would let a late job from before the clear be accepted during the replay.
   *
   * Only this tenant's points are deleted: a collection can be shared and is isolated by the `tenant` payload field, so
   * this is a filtered delete, never a drop of the collection.
   */
  clear(tenant: string): Promise<void>
}

/**
 * The only shape candidate retrieval returns: identity and ranking, no text.
 *
 * Omitting the text keeps untrusted content out at the type level. `recall-authority.ts` discards candidate text anyway
 * and uses the authoritative PostgreSQL row.
 */
export type DenseCandidate = {
  readonly chunkId: string
  readonly entryId: string
  /** Cosine similarity (`1 - distance`); higher is closer. */
  readonly score: number
}

export type DenseCandidateQuery = {
  /** Only vectors of the same embedding model are compared: cosine distance across spaces is noise. */
  readonly modelId: string
  readonly vector: readonly number[]
  readonly filter: CandidateFilter
  /** Upper bound; fewer may be returned. */
  readonly limit: number
}

/**
 * The read port: dense candidate retrieval.
 *
 * A closed port: it exists so that the implementations shipped with the engine can be swapped. It is not a contract for
 * third parties and has no capability negotiation. Only dense vector candidate retrieval is pluggable; the lexical
 * channel, entry centroids and RRF fusion are built into the engine.
 *
 * It is deliberately separate from `SearchIndex` (the write port).
 *
 * Implementation contract:
 * - Return identity and ranking only. Text, titles and ACL decisions are not returned and would not be trusted.
 * - Candidates are best effort. Missing a valid candidate only lowers quality; returning an invalid one is not a
 *   security problem, because the authoritative path rejects it. An implementation must not assume its filter is the
 *   final authorization.
 * - Failures throw. An empty array means no candidates; the caller's branch-failure counter relies on exceptions to
 *   tell the two apart.
 *
 * Scope pushdown: `SearchProjectionPoint.filter` carries every `CandidateFilter` dimension except the three that can
 * only over-match (see `SearchProjectionFilterPayload`), so `limit` is meaningful. `deleted`, `superseded` and
 * `memory_confirmed` are left to the authoritative path.
 *
 * Lexical channel: the projection carries a sparse vector in `SearchProjectionPoint.sparseVector`, built with the
 * same tokenizer as PostgreSQL FTS, but the read path has no sparse port. `searchDense` is dense only, and lexical candidates and RRF
 * fusion stay inside the engine.
 */
export interface DenseCandidateIndex {
  /** The port bound to another `db` (tenant views, `withEngineTenant`); test doubles without a `db` omit it. */
  withDb?(db: Queryable): DenseCandidateIndex
  searchDense(query: DenseCandidateQuery): Promise<readonly DenseCandidate[]>
}

export class SearchIndexUnavailableError extends Error {
  override readonly name = "SearchIndexUnavailableError"

  constructor() {
    super("search projection index is not configured")
  }
}

export function projectionPointId(input: {
  readonly tenant: string
  readonly entryId: string
  readonly sequence: number
}): string {
  return `spp_${hashParts([input.tenant, input.entryId, input.sequence]).slice(0, 32)}`
}
import { hashParts } from "../processing/lineage-hash.js"
