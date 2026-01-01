import { z } from "zod"

import type { Db, Transaction } from "@mirabase/database"
import { applyUnderProjectionFence } from "../projection-watermark.js"
import type { SearchProjectionApplyResult } from "../search-index.js"
import type { EntryCentroidPoint, EntryCentroidPointState } from "./centroid-point.js"
import { CENTROID_STATE_PAYLOAD_FIELDS, fromQdrantCentroidPayload, toQdrantCentroidPoint } from "./centroid-point.js"
import { ensureQdrantCollection } from "./collection.js"
import { resolveEntryTimeMicros } from "./entry-time.js"
import { entryScopeFilter, tenantScopeFilter } from "./filter.js"
import type { QdrantTransport } from "./transport.js"
import { QdrantRequestError, qdrantCall, qdrantResult } from "./transport.js"
import { countEntryPoints } from "./projection-store.js"

/** Qdrant answers 404 only when the collection does not exist. */
function isMissingCollection(error: unknown): boolean {
  return error instanceof QdrantRequestError && error.status === 404
}

/**
 * The write path for entry centroids.
 *
 * The fence shares the watermark table (`search_projection_entries`) with the chunk side through
 * `applyUnderProjectionFence`. An entry's centroid and chunks come from the same index event in one PostgreSQL
 * transaction, so they advance one `projection_version`.
 *
 * A centroid is exactly one point: a new version upserts the same point id and overwrites the old content, with no
 * stale points to remove.
 */
export type EntryCentroidMutation =
  | {
      readonly kind: "upsert"
      readonly tenant: string
      readonly entryId: string
      readonly projectionVersion: number
      readonly point: EntryCentroidPoint
    }
  | {
      readonly kind: "delete"
      readonly tenant: string
      readonly entryId: string
      readonly projectionVersion: number
    }

export interface EntryCentroidIndex {
  /** The port bound to another `db` (tenant views, `withEngineTenant`); test doubles without a `db` omit it. */
  withDb?(db: Db): EntryCentroidIndex
  apply(mutation: EntryCentroidMutation): Promise<SearchProjectionApplyResult>
  listPoints(tenant: string): Promise<readonly EntryCentroidPointState[]>
  hasEntryPoints(tenant: string, entryId: string): Promise<boolean>
  /** Removes the tenant's points and keeps the watermarks; see `SearchIndex.clear`. */
  clear(tenant: string): Promise<void>
}

export class QdrantEntryCentroidStore implements EntryCentroidIndex {
  readonly #transport: QdrantTransport
  readonly #collection: string
  readonly #db: Db
  readonly #developerFilters: boolean
  readonly #dimensions: number | undefined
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
  withDb(db: Db): QdrantEntryCentroidStore {
    return new QdrantEntryCentroidStore({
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
        sparse: false, developerFilters: this.#developerFilters, ...(this.#dimensions === undefined ? {} : { dimensions: this.#dimensions }),
      }).catch((error: unknown) => {
        this.#collectionState.ensured = undefined
        throw error
      })
    }
    await this.#collectionState.ensured
  }

  async apply(mutation: EntryCentroidMutation): Promise<SearchProjectionApplyResult> {
    await this.#ensureCollection()
    return applyUnderProjectionFence(this.#db, mutation, async (tx) => {
      // Upsert and delete share the retry that recreates a missing collection once and replays. A delete does not
      // assume its goal is already met when the collection is gone.
      const write =
        mutation.kind === "delete"
          ? () => this.#delete(mutation.tenant, mutation.entryId)
          : await this.#preparedUpsert(tx, mutation.point)
      try {
        await write()
      } catch (error) {
        if (!isMissingCollection(error)) throw error
        this.#collectionState.ensured = undefined
        await this.#ensureCollection()
        await write()
      }
    })
  }

  /**
   * Encodes first, which asks PostgreSQL to convert the time, and returns a replay function that only sends HTTP, so a
   * retry does not repeat the query.
   */
  async #preparedUpsert(tx: Transaction, point: EntryCentroidPoint): Promise<() => Promise<void>> {
    const micros = await resolveEntryTimeMicros(tx, [point.filter.entryTime])
    const value = micros.get(point.filter.entryTime)
    if (value === undefined) throw new TypeError(`entry time ${point.filter.entryTime} has no converted value`)
    const encoded = toQdrantCentroidPoint(point, value)
    return () => this.#upsert(encoded)
  }

  async #upsert(encoded: unknown): Promise<void> {
    await qdrantCall(this.#transport, {
      method: "PUT",
      // wait=true: the call returns only once the write is visible to reads.
      path: `${this.#basePath()}/points?wait=true`,
      body: { points: [encoded] },
    })
  }

  async #delete(tenant: string, entryId: string): Promise<void> {
    await qdrantCall(this.#transport, {
      method: "POST",
      path: `${this.#basePath()}/points/delete?wait=true`,
      // `entryScopeFilter` always includes the tenant, so a delete never spans tenants.
      body: { filter: entryScopeFilter(tenant, entryId) },
    })
  }

  /** Returns an empty list when the collection does not exist; see `projection-store.ts`. */
  async listPoints(tenant: string): Promise<readonly EntryCentroidPointState[]> {
    const states: EntryCentroidPointState[] = []
    let offset: string | number | undefined = undefined
    for (;;) {
      const request = {
        method: "POST" as const,
        path: `${this.#basePath()}/points/scroll`,
        body: {
          filter: tenantScopeFilter(tenant),
          limit: SCROLL_PAGE,
          with_payload: [...CENTROID_STATE_PAYLOAD_FIELDS],
          with_vector: false,
          ...(offset === undefined ? {} : { offset }),
        },
      }
      const response = await qdrantCall(this.#transport, request, [404])
      if (response.status === 404) return []
      const page = ScrollSchema.parse(qdrantResult(request, response))
      for (const point of page.points) states.push(fromQdrantCentroidPayload(point.payload))
      const next = page.next_page_offset
      if (next === null || next === undefined) break
      offset = next
    }
    return states.sort((left, right) => (left.entryId < right.entryId ? -1 : left.entryId > right.entryId ? 1 : 0))
  }

  async hasEntryPoints(tenant: string, entryId: string): Promise<boolean> {
    return countEntryPoints(this.#transport, this.#basePath(), tenant, entryId)
  }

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

const SCROLL_PAGE = 256

const ScrollSchema = z.object({
  points: z.array(z.object({ payload: z.unknown() })),
  next_page_offset: z.union([z.string(), z.number(), z.null()]).optional(),
})

export function createQdrantEntryCentroidStore(deps: {
  readonly transport: QdrantTransport
  readonly collection: string
  readonly db: Db
  readonly developerFilters?: boolean
  readonly dimensions?: number
}): QdrantEntryCentroidStore {
  return new QdrantEntryCentroidStore(deps)
}
