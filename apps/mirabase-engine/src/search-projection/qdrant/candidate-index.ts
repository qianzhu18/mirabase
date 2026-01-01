import { z } from "zod"

import type { Queryable } from "@mirabase/database"
import type { DenseCandidate, DenseCandidateIndex, DenseCandidateQuery } from "../search-index.js"
import { DENSE_VECTOR, FIELD } from "./collection.js"
import { resolveEntryTimeMicros } from "./entry-time.js"
import type { EntryTimeBoundsMicros } from "./filter.js"
import { buildQdrantFilter } from "./filter.js"
import type { QdrantTransport } from "./transport.js"
import { qdrantCall, qdrantResult } from "./transport.js"

/**
 * Qdrant implementation of `DenseCandidateIndex` (the candidate read path).
 *
 * It returns identity and ranking only: `chunk_id`, `entry_id` and score. No text is requested from the payload, so
 * untrusted text cannot enter the pipeline through this path. The reported `entry_id` is not authoritative either:
 * `recall-authority.ts` reloads the authoritative row from PostgreSQL by `chunk_id`. It is returned only so that fusion
 * can deduplicate per entry earlier.
 *
 * It is enabled together with the write path by `MIRABASE_SEARCH_PROJECTION_STORE=qdrant`. When it is not configured,
 * `engine.candidateIndex` is `undefined` and recall falls back to full-text search only.
 */
export class QdrantCandidateIndex implements DenseCandidateIndex {
  readonly #transport: QdrantTransport
  readonly #collection: string
  readonly #db: Queryable

  constructor(deps: {
    readonly transport: QdrantTransport
    readonly collection: string
    /** Used only to convert time-window boundaries; see `entry-time.ts`. */
    readonly db: Queryable
  }) {
    this.#transport = deps.transport
    this.#collection = deps.collection
    this.#db = deps.db
  }

  /**
   * The same port reading and writing through another `db`; shared
   * caches stay shared.
   */
  withDb(db: Queryable): QdrantCandidateIndex {
    return new QdrantCandidateIndex({ transport: this.#transport, collection: this.#collection, db })
  }

  async searchDense(query: DenseCandidateQuery): Promise<readonly DenseCandidate[]> {
    // Qdrant answers 422 for limit=0. A request for zero candidates is not an error.
    if (query.limit < 1) return []
    const filter = buildQdrantFilter({
      filter: query.filter,
      modelId: query.modelId,
      entryTime: await this.#entryTimeBounds(query.filter.entryTimeFrom, query.filter.entryTimeTo),
    })
    const request = {
      method: "POST" as const,
      path: `/collections/${encodeURIComponent(this.#collection)}/points/query`,
      body: {
        query: [...query.vector],
        using: DENSE_VECTOR,
        filter,
        limit: query.limit,
        with_payload: [FIELD.chunkId, FIELD.entryId],
        with_vector: false,
      },
    }
    // Not caught: in the port contract an empty array means no candidates and an exception means failure. The caller's
    // branch-failure counter depends on that difference.
    const response = await qdrantCall(this.#transport, request)
    const result = QuerySchema.parse(qdrantResult(request, response))
    return result.points.map((point) => ({
      chunkId: point.payload[FIELD.chunkId],
      entryId: point.payload[FIELD.entryId],
      // Qdrant's Cosine distance returns a similarity (higher is closer), the same direction as the port contract.
      score: point.score,
    }))
  }

  async #entryTimeBounds(from: string | undefined, to: string | undefined): Promise<EntryTimeBoundsMicros> {
    if (from === undefined && to === undefined) return {}
    const bounds = [from, to].filter((value): value is string => value !== undefined)
    const micros = await resolveEntryTimeMicros(this.#db, bounds)
    const lookup = (value: string | undefined): number | undefined => {
      if (value === undefined) return undefined
      const resolved = micros.get(value)
      if (resolved === undefined) throw new TypeError(`time-window bound ${value} has no converted value`)
      return resolved
    }
    const fromMicros = lookup(from)
    const toMicros = lookup(to)
    return {
      ...(fromMicros === undefined ? {} : { fromMicros }),
      ...(toMicros === undefined ? {} : { toMicros }),
    }
  }
}

const QuerySchema = z.object({
  points: z.array(
    z.object({
      score: z.number(),
      payload: z.object({
        [FIELD.chunkId]: z.string(),
        [FIELD.entryId]: z.string(),
      }),
    }),
  ),
})

export function createQdrantCandidateIndex(deps: {
  readonly transport: QdrantTransport
  readonly collection: string
  readonly db: Queryable
}): QdrantCandidateIndex {
  return new QdrantCandidateIndex(deps)
}
