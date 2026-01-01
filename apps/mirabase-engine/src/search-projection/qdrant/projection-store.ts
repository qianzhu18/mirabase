import { z } from "zod"

import type { Db } from "../../db/db.js"
import type { Queryable } from "@mirabase/database"
import { applyUnderProjectionFence } from "../projection-watermark.js"
import type {
  SearchIndex,
  SearchProjectionApplyResult,
  SearchProjectionMutation,
  SearchProjectionPoint,
  SearchProjectionPointState,
} from "../search-index.js"
import { ensureQdrantCollection } from "./collection.js"
import { resolveEntryTimeMicros } from "./entry-time.js"
import { entryScopeExcludingFilter, entryScopeFilter, tenantScopeFilter } from "./filter.js"
import { fromQdrantPayload, qdrantPointId, STATE_PAYLOAD_FIELDS, toQdrantPoint } from "./point.js"
import type { QdrantTransport } from "./transport.js"
import { QdrantRequestError, qdrantCall, qdrantResult } from "./transport.js"

/** Qdrant answers 404 only when the collection does not exist (for upsert, scroll and query alike). */
function isMissingCollection(error: unknown): boolean {
  return error instanceof QdrantRequestError && error.status === 404
}

/**
 * Qdrant implementation of `SearchIndex` (the projection write path).
 *
 * The fence is not here: `applyUnderProjectionFence` provides it and the watermark lives in PostgreSQL; see
 * `projection-watermark.ts`.
 *
 * Write order: new points first, then delete the points outside the new set. Two Qdrant calls are not atomic. Clearing
 * first would leave a gap after a crash: the entry vanishes from the projection and recall silently misses it. Writing
 * first leaves a superset: stale chunks of the old version remain, and the authoritative check
 * (`c.version_id = en.current_version_id`) rejects them. The candidate layer may err only toward more.
 *
 * The points outside the new set are selected with `must_not: [{has_id: [...]}]`, not by projection version: point ids
 * derive from (tenant, entry, seq) without the version, so new points overwrite old ones with the same seq.
 * `has_id: []` deletes all points of the entry, which is what a delete needs.
 */
export class QdrantProjectionStore implements SearchIndex {
  readonly #transport: QdrantTransport
  readonly #collection: string
  readonly #db: Db
  readonly #developerFilters: boolean
  readonly #dimensions: number | undefined
  // Creating the collection is idempotent but costs a GET plus the index requests, so it runs once. A Promise is
  // cached, not a boolean: concurrent first applies trigger one creation, and a rejected Promise is retried by the next
  // call.
  // Shared with the views made by `withDb`: one creation per process.
  readonly #collectionState: { ensured: Promise<void> | undefined }

  constructor(deps: {
    readonly transport: QdrantTransport
    readonly collection: string
    readonly db: Db
    readonly developerFilters?: boolean
    readonly dimensions?: number
    readonly collectionState?: { ensured: Promise<void> | undefined }
  }) {
    this.#transport = deps.transport
    this.#collection = deps.collection
    this.#db = deps.db
    this.#developerFilters = deps.developerFilters ?? false
    this.#dimensions = deps.dimensions
    this.#collectionState = deps.collectionState ?? { ensured: undefined }
  }

  /**
   * The same port reading and writing through another `db`; shared
   * caches stay shared.
   */
  withDb(db: Db): QdrantProjectionStore {
    return new QdrantProjectionStore({
      transport: this.#transport, collection: this.#collection, db, developerFilters: this.#developerFilters,
      ...(this.#dimensions === undefined ? {} : { dimensions: this.#dimensions }), collectionState: this.#collectionState,
    })
  }

  /**
   * Creates the collection at startup (`prepareQdrantCollections`). Otherwise the read path of a fresh deployment hits
   * a 404 before the first projection, and the read path treats a 404 as a search failure, not as no candidates.
   * Idempotent; shares the cache with the first write.
   */
  ensureCollection(): Promise<void> {
    return this.#ensureCollection()
  }

  async #ensureCollection(): Promise<void> {
    if (this.#collectionState.ensured === undefined) {
      this.#collectionState.ensured = ensureQdrantCollection(this.#transport, this.#collection, {
        developerFilters: this.#developerFilters, ...(this.#dimensions === undefined ? {} : { dimensions: this.#dimensions }),
      }).catch((error: unknown) => {
        this.#collectionState.ensured = undefined
        throw error
      })
    }
    await this.#collectionState.ensured
  }

  async apply(mutation: SearchProjectionMutation): Promise<SearchProjectionApplyResult> {
    await this.#ensureCollection()
    return applyUnderProjectionFence(this.#db, mutation, async (tx) => {
      const points = mutation.kind === "upsert" ? mutation.points : []
      // Encode the points first, which asks PostgreSQL to convert times, then send HTTP: the retry below resends only
      // the request and does not repeat the query.
      const encoded = await this.#encode(tx, points)
      const keep = points.map((point) => qdrantPointId(point.pointId))
      try {
        await this.#push(mutation.tenant, mutation.entryId, encoded, keep)
      } catch (error) {
        if (!isMissingCollection(error)) throw error
        // The collection was dropped after this process cached it as created (provider change, accidental deletion, or
        // the clear before `rebuildSearchProjection`). Without invalidating the cache every write would return 404, and
        // this write is the only path that recreates the collection.
        this.#collectionState.ensured = undefined
        await this.#ensureCollection()
        await this.#push(mutation.tenant, mutation.entryId, encoded, keep)
      }
    })
  }

  async #encode(tx: Queryable, points: readonly SearchProjectionPoint[]): Promise<readonly unknown[]> {
    if (points.length === 0) return []
    const micros = await resolveEntryTimeMicros(tx, points.map((point) => point.filter.entryTime))
    return points.map((point) => {
      const value = micros.get(point.filter.entryTime)
      if (value === undefined) throw new TypeError(`entry time ${point.filter.entryTime} has no converted value`)
      return toQdrantPoint(point, value)
    })
  }

  async #push(
    tenant: string,
    entryId: string,
    encoded: readonly unknown[],
    keep: readonly string[],
  ): Promise<void> {
    // Written in batches: a long document (thousands of chunks times EMBED_DIM floats) would produce a request body of
    // tens of MB.
    //
    // Batches run serially. Concurrency would turn a crash from leaving a superset into leaving an arbitrary subset,
    // which only reconciliation can repair.
    for (let start = 0; start < encoded.length; start += UPSERT_BATCH) {
      await qdrantCall(this.#transport, {
        method: "PUT",
        // `wait=true`: otherwise the delete below could run before the write takes effect, and it relies on the new
        // points being present.
        path: `${this.#basePath()}/points?wait=true`,
        body: { points: encoded.slice(start, start + UPSERT_BATCH) },
      })
    }
    await qdrantCall(this.#transport, {
      method: "POST",
      path: `${this.#basePath()}/points/delete?wait=true`,
      body: { filter: entryScopeExcludingFilter(tenant, entryId, keep) },
    })
  }

  /**
   * Returns state only: payload without vectors.
   *
   * Pages through `next_page_offset` until it is null, with no total cap: a missed page would make reconciliation
   * report the unseen points as missing on every round.
   *
   * Returns an empty list when the collection does not exist, unlike the read path (`candidate-index.ts`), where a 404
   * must fail loudly. The callers are reconciliation and full rebuild; for them an emptied index is the expected case,
   * and the next `apply` recreates the collection.
   */
  async listPoints(tenant: string): Promise<readonly SearchProjectionPointState[]> {
    const states: SearchProjectionPointState[] = []
    let offset: string | number | undefined = undefined
    for (;;) {
      const request = {
        method: "POST" as const,
        path: `${this.#basePath()}/points/scroll`,
        body: {
          filter: tenantScopeFilter(tenant),
          limit: SCROLL_PAGE,
          with_payload: [...STATE_PAYLOAD_FIELDS],
          with_vector: false,
          ...(offset === undefined ? {} : { offset }),
        },
      }
      const response = await qdrantCall(this.#transport, request, [404])
      if (response.status === 404) return []
      const page = ScrollSchema.parse(qdrantResult(request, response))
      for (const point of page.points) states.push(fromQdrantPayload(point.payload))
      const next = page.next_page_offset
      if (next === null || next === undefined) break
      offset = next
    }
    // Same order as `PgProjectionStore.listPoints`, so the two implementations can be compared directly.
    return states.sort((left, right) =>
      left.entryId === right.entryId ? left.sequence - right.sequence : left.entryId < right.entryId ? -1 : 1,
    )
  }

  /**
   * Proves that a purged entry left no points: one exact count filtered by (tenant, entry). A missing collection means
   * no points.
   */
  async hasEntryPoints(tenant: string, entryId: string): Promise<boolean> {
    return countEntryPoints(this.#transport, this.#basePath(), tenant, entryId)
  }

  /**
   * Deletes only this tenant's points in this collection and keeps the watermark table; see `SearchIndex.clear`. A
   * missing collection counts as already cleared.
   */
  async clear(tenant: string): Promise<void> {
    await qdrantCall(
      this.#transport,
      {
        method: "POST",
        path: `${this.#basePath()}/points/delete?wait=true`,
        body: { filter: tenantScopeFilter(tenant) },
      },
      [404],
    )
  }

  #basePath(): string {
    return `/collections/${encodeURIComponent(this.#collection)}`
  }
}

const UPSERT_BATCH = 128
const SCROLL_PAGE = 256

const ScrollSchema = z.object({
  points: z.array(z.object({ payload: z.unknown() })),
  next_page_offset: z.union([z.string(), z.number(), z.null()]).optional(),
})

export function createQdrantProjectionStore(deps: {
  readonly transport: QdrantTransport
  readonly collection: string
  readonly db: Db
  readonly developerFilters?: boolean
  readonly dimensions?: number
}): QdrantProjectionStore {
  return new QdrantProjectionStore(deps)
}

const CountSchema = z.object({ count: z.number().int().nonnegative() })

/**
 * Shared by the chunk and centroid collections. `exact: true`: an approximate count could report one remaining point as
 * 0.
 */
export async function countEntryPoints(
  transport: QdrantTransport,
  basePath: string,
  tenant: string,
  entryId: string,
): Promise<boolean> {
  const request = {
    method: "POST" as const,
    path: `${basePath}/points/count`,
    body: { filter: entryScopeFilter(tenant, entryId), exact: true },
  }
  const response = await qdrantCall(transport, request, [404])
  if (response.status === 404) return false
  return CountSchema.parse(qdrantResult(request, response)).count > 0
}
