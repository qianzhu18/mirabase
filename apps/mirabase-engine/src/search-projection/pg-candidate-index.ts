import type { Queryable } from "@mirabase/database"

import { compileCandidateFilter } from "../recall/recall-scope.js"
import type { EntryCentroidCandidate, EntryCentroidCandidateIndex, EntryCentroidQuery } from "./qdrant/centroid-candidate-index.js"
import type { DenseCandidate, DenseCandidateIndex, DenseCandidateQuery } from "./search-index.js"

/**
 * `DenseCandidateIndex` over the built-in projection table: exact nearest neighbours computed in this process, for a
 * deployment that runs PostgreSQL and nothing else (`MIRABASE_SEARCH_PROJECTION_STORE=pg` with
 * `MIRABASE_PG_DENSE_SEARCH=on`).
 *
 * It needs no vector extension. One statement selects the points in scope, by joining the projection to `entries` and
 * applying `compileCandidateFilter`, the same clauses the authoritative recheck uses, so the candidate scope cannot
 * drift from the recheck. The vectors of those points are then scored here by cosine similarity. Vectors are stored as
 * JSON text, so parsed vectors are kept in a bounded cache keyed by point and checked against `vector_hash`; a query
 * parses only what changed since the last one.
 *
 * Scale: every query scores every point in scope. That is fine for tens of thousands of chunks and wrong for millions.
 * `maxPoints` bounds both the cache and the scope of one query; a scope beyond it throws, which recall reports as a
 * degraded, text-only result (`mirabase_recall_degraded_total`), never as a silently partial ranking. Past that size
 * use a vector index (`MIRABASE_SEARCH_PROJECTION_STORE=qdrant`).
 *
 * The contract of the port holds: identity and ranking only, failures throw, and the result is never the final
 * authorization.
 */
export const PG_DENSE_SEARCH_ENV = "MIRABASE_PG_DENSE_SEARCH"
export const PG_DENSE_MAX_POINTS_ENV = "MIRABASE_PG_DENSE_MAX_POINTS"
export const DEFAULT_PG_DENSE_MAX_POINTS = 50_000
const FETCH_BATCH = 500

type EnvMap = Readonly<Record<string, string | undefined>>

/** `on` or `off` (default). Anything else stops startup: a typo must not read as "off". */
export function pgDenseSearchEnabled(env: EnvMap): boolean {
  const raw = env[PG_DENSE_SEARCH_ENV]?.trim()
  if (raw === undefined || raw === "" || raw === "off") return false
  if (raw === "on") return true
  throw new Error(`${PG_DENSE_SEARCH_ENV}=${raw} is invalid; expected on or off (unset means off)`)
}

export function resolvePgDenseMaxPoints(env: EnvMap): number {
  const raw = env[PG_DENSE_MAX_POINTS_ENV]?.trim()
  if (raw === undefined || raw === "") return DEFAULT_PG_DENSE_MAX_POINTS
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 100 || value > 1_000_000) {
    throw new Error(`${PG_DENSE_MAX_POINTS_ENV}=${raw} is invalid; expected an integer from 100 to 1000000`)
  }
  return value
}

/** The scope of one query holds more points than this index scores. The message names the two ways out. */
export class PgDenseScopeTooLargeError extends Error {
  override readonly name = "PgDenseScopeTooLargeError"

  constructor(maxPoints: number) {
    super(
      `in-database dense search scores at most ${maxPoints} chunks per query (${PG_DENSE_MAX_POINTS_ENV}); `
        + "narrow the query to fewer Spaces or use a vector index (MIRABASE_SEARCH_PROJECTION_STORE=qdrant)",
    )
  }
}

type CachedVector = { readonly hash: string; readonly unit: Float32Array }

type ScopeRow = {
  readonly point_id: string
  readonly chunk_id: string
  readonly entry_id: string
  readonly vector_hash: string
}

export class PgCandidateIndex implements DenseCandidateIndex {
  readonly #db: Queryable
  readonly #maxPoints: number
  /** Insertion order is recency: a hit is moved to the end, the first key is the eviction candidate. */
  readonly #cache: Map<string, CachedVector>

  constructor(deps: { readonly db: Queryable; readonly maxPoints?: number; readonly cache?: Map<string, CachedVector> }) {
    this.#db = deps.db
    this.#maxPoints = deps.maxPoints ?? DEFAULT_PG_DENSE_MAX_POINTS
    this.#cache = deps.cache ?? new Map()
  }

  /**
   * The same port reading and writing through another `db`; shared
   * caches stay shared: entries are checked against the row read under RLS.
   */
  withDb(db: Queryable): PgCandidateIndex {
    return new PgCandidateIndex({ db, maxPoints: this.#maxPoints, cache: this.#cache })
  }

  async searchDense(query: DenseCandidateQuery): Promise<readonly DenseCandidate[]> {
    if (query.limit < 1) return []
    const target = unitVector(query.vector)
    if (target === undefined) return []
    const scope = compileCandidateFilter(query.filter)
    const params = [...scope.params, query.modelId, this.#maxPoints + 1]
    const model = params.length - 1
    // `source_version_id = current_version_id`: a point of a version that was replaced but not yet reprojected would
    // be rejected by the recheck anyway and would only take a candidate slot.
    const rows = (await this.#db.query<ScopeRow>(
      `SELECT p.point_id, p.chunk_id, p.entry_id, p.vector_hash
         FROM search_projection_points p
         JOIN entries en ON en.tenant = p.tenant AND en.id = p.entry_id
        WHERE p.model_id = $${model}
          AND p.source_version_id = en.current_version_id
          AND ${scope.clauses.join("\n          AND ")}
        LIMIT $${model + 1}`,
      params,
    )).rows
    if (rows.length > this.#maxPoints) throw new PgDenseScopeTooLargeError(this.#maxPoints)
    const vectors = await this.#vectorsOf(query.filter.tenant, rows)

    const scored: DenseCandidate[] = []
    for (const row of rows) {
      const unit = vectors.get(row.point_id)
      // A vector of another dimension belongs to an embedder that was replaced; the model filter normally excludes it.
      if (unit === undefined || unit.length !== target.length) continue
      let dot = 0
      for (let index = 0; index < unit.length; index += 1) dot += (unit[index] as number) * (target[index] as number)
      scored.push({ chunkId: row.chunk_id, entryId: row.entry_id, score: dot })
    }
    // Ties break on the chunk id so that the same query over the same data ranks the same way.
    scored.sort((left, right) => right.score - left.score || (left.chunkId < right.chunkId ? -1 : left.chunkId > right.chunkId ? 1 : 0))
    return scored.slice(0, query.limit)
  }

  /** Test seam: parsed vectors currently held. */
  cachedVectorCount(): number {
    return this.#cache.size
  }

  async #vectorsOf(tenant: string, rows: readonly ScopeRow[]): Promise<ReadonlyMap<string, Float32Array>> {
    const found = new Map<string, Float32Array>()
    const missing: string[] = []
    for (const row of rows) {
      const cached = this.#cache.get(row.point_id)
      if (cached !== undefined && cached.hash === row.vector_hash) {
        this.#cache.delete(row.point_id)
        this.#cache.set(row.point_id, cached)
        found.set(row.point_id, cached.unit)
      } else {
        missing.push(row.point_id)
      }
    }
    for (let offset = 0; offset < missing.length; offset += FETCH_BATCH) {
      const batch = missing.slice(offset, offset + FETCH_BATCH)
      const fetched = await this.#db.query<{ readonly point_id: string; readonly vector: string; readonly vector_hash: string }>(
        "SELECT point_id, vector, vector_hash FROM search_projection_points WHERE tenant = $1 AND point_id = ANY($2::text[])",
        [tenant, batch],
      )
      for (const row of fetched.rows) {
        const unit = unitVector(parseVector(row.vector))
        if (unit === undefined) continue
        this.#cache.set(row.point_id, { hash: row.vector_hash, unit })
        found.set(row.point_id, unit)
      }
    }
    while (this.#cache.size > this.#maxPoints) {
      const oldest = this.#cache.keys().next()
      if (oldest.done === true) break
      this.#cache.delete(oldest.value)
    }
    return found
  }
}

/**
 * `EntryCentroidCandidateIndex` over `doc_embeddings`, the authoritative entry-level vectors (one per version): the
 * document branch of recall, near-duplicate detection on write and the supersede check use it. Same method, bound and
 * failure mode as `PgCandidateIndex`; only current versions are in scope.
 */
export class PgEntryCentroidCandidateIndex implements EntryCentroidCandidateIndex {
  readonly #db: Queryable
  readonly #maxPoints: number
  /** Keyed by version and model; a version's centroid never changes, so there is nothing to invalidate. */
  readonly #cache: Map<string, Float32Array>

  constructor(deps: { readonly db: Queryable; readonly maxPoints?: number; readonly cache?: Map<string, Float32Array> }) {
    this.#db = deps.db
    this.#maxPoints = deps.maxPoints ?? DEFAULT_PG_DENSE_MAX_POINTS
    this.#cache = deps.cache ?? new Map()
  }

  /**
   * The same port reading and writing through another `db`; shared
   * caches stay shared.
   */
  withDb(db: Queryable): PgEntryCentroidCandidateIndex {
    return new PgEntryCentroidCandidateIndex({ db, maxPoints: this.#maxPoints, cache: this.#cache })
  }

  async searchCentroids(query: EntryCentroidQuery): Promise<readonly EntryCentroidCandidate[]> {
    if (query.limit < 1) return []
    const target = unitVector(query.vector)
    if (target === undefined) return []
    const scope = compileCandidateFilter(query.filter)
    const params = [...scope.params, query.modelId, this.#maxPoints + 1]
    const model = params.length - 1
    const rows = (await this.#db.query<{ readonly entry_id: string; readonly version_id: string }>(
      `SELECT de.entry_id, de.version_id
         FROM doc_embeddings de
         JOIN entries en ON en.id = de.entry_id AND en.current_version_id = de.version_id
        WHERE de.model = $${model}
          AND de.vec_f32 IS NOT NULL
          AND ${scope.clauses.join("\n          AND ")}
        LIMIT $${model + 1}`,
      params,
    )).rows
    if (rows.length > this.#maxPoints) throw new PgDenseScopeTooLargeError(this.#maxPoints)

    const key = (versionId: string): string => `${versionId}\0${query.modelId}`
    const missing = rows.filter((row) => !this.#cache.has(key(row.version_id))).map((row) => row.version_id)
    for (let offset = 0; offset < missing.length; offset += FETCH_BATCH) {
      const fetched = await this.#db.query<{ readonly version_id: string; readonly vec_f32: readonly number[] }>(
        "SELECT version_id, vec_f32 FROM doc_embeddings WHERE model = $1 AND version_id = ANY($2::text[]) AND vec_f32 IS NOT NULL",
        [query.modelId, missing.slice(offset, offset + FETCH_BATCH)],
      )
      for (const row of fetched.rows) {
        const unit = unitVector(row.vec_f32)
        if (unit !== undefined) this.#cache.set(key(row.version_id), unit)
      }
    }
    const scored: EntryCentroidCandidate[] = []
    for (const row of rows) {
      const unit = this.#cache.get(key(row.version_id))
      if (unit === undefined || unit.length !== target.length) continue
      let dot = 0
      for (let index = 0; index < unit.length; index += 1) dot += (unit[index] as number) * (target[index] as number)
      scored.push({ entryId: row.entry_id, sourceVersionId: row.version_id, score: dot })
    }
    while (this.#cache.size > this.#maxPoints) {
      const oldest = this.#cache.keys().next()
      if (oldest.done === true) break
      this.#cache.delete(oldest.value)
    }
    scored.sort((left, right) => right.score - left.score || (left.entryId < right.entryId ? -1 : left.entryId > right.entryId ? 1 : 0))
    return scored.slice(0, query.limit)
  }
}

export function createPgEntryCentroidCandidateIndex(deps: { readonly db: Queryable; readonly maxPoints?: number }): PgEntryCentroidCandidateIndex {
  return new PgEntryCentroidCandidateIndex(deps)
}

function parseVector(text: string): readonly number[] {
  const parsed: unknown = JSON.parse(text)
  if (!Array.isArray(parsed)) throw new TypeError("a stored projection vector is not an array")
  return parsed as readonly number[]
}

/** Normalized copy, so that scoring is one dot product. A zero or non-finite vector has no direction. */
function unitVector(vector: readonly number[]): Float32Array | undefined {
  let sum = 0
  for (const value of vector) sum += value * value
  const norm = Math.sqrt(sum)
  if (!Number.isFinite(norm) || norm === 0) return undefined
  const unit = new Float32Array(vector.length)
  for (let index = 0; index < vector.length; index += 1) unit[index] = (vector[index] as number) / norm
  return unit
}

export function createPgCandidateIndex(deps: { readonly db: Queryable; readonly maxPoints?: number }): PgCandidateIndex {
  return new PgCandidateIndex(deps)
}
