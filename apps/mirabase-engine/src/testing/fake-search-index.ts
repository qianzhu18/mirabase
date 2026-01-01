import type {
  EntryCentroidCandidate,
  EntryCentroidCandidateIndex,
  EntryCentroidQuery,
} from "../search-projection/qdrant/centroid-candidate-index.js"
import type { EntryCentroidIndex, EntryCentroidMutation } from "../search-projection/qdrant/centroid-store.js"
import { entryCentroidPointId } from "../search-projection/qdrant/centroid-point.js"
import type { EntryCentroidPoint, EntryCentroidPointState } from "../search-projection/qdrant/centroid-point.js"
import type {
  DenseCandidate,
  DenseCandidateIndex,
  DenseCandidateQuery,
  SearchIndex,
  SearchProjectionApplyResult,
  SearchProjectionMutation,
  SearchProjectionPoint,
  SearchProjectionPointState,
} from "../search-projection/search-index.js"

const KEY_SEPARATOR = "\u0000"

type StoredProjection = {
  readonly projectionVersion: number
  readonly points: readonly SearchProjectionPoint[]
}

function entryKey(tenant: string, entryId: string): string {
  return tenant + KEY_SEPARATOR + entryId
}

function tenantPrefix(tenant: string): string {
  return tenant + KEY_SEPARATOR
}

/** Test-only executable contract for provider fencing and convergent replacement. */
export class FakeSearchIndex implements SearchIndex {
  readonly #entries = new Map<string, StoredProjection>()

  #pointsFor(tenant: string): readonly SearchProjectionPoint[] {
    const prefix = tenantPrefix(tenant)
    return [...this.#entries.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .flatMap(([, entry]) => entry.points)
  }

  apply(mutation: SearchProjectionMutation): Promise<SearchProjectionApplyResult> {
    const key = entryKey(mutation.tenant, mutation.entryId)
    const current = this.#entries.get(key)
    if (current !== undefined && mutation.projectionVersion < current.projectionVersion) {
      return Promise.resolve({ kind: "stale", currentProjectionVersion: current.projectionVersion })
    }

    switch (mutation.kind) {
      case "upsert":
        this.#entries.set(key, {
          projectionVersion: mutation.projectionVersion,
          points: [...mutation.points],
        })
        return Promise.resolve({ kind: "applied", currentProjectionVersion: mutation.projectionVersion })
      case "delete":
        // An empty point set still keeps its watermark; otherwise a late, older upsert after a delete would bring the
        // content back.
        this.#entries.set(key, { projectionVersion: mutation.projectionVersion, points: [] })
        return Promise.resolve({ kind: "applied", currentProjectionVersion: mutation.projectionVersion })
      default: {
        const unreachable: never = mutation
        return Promise.reject(new TypeError(`unsupported projection mutation: ${String(unreachable)}`))
      }
    }
  }

  listPoints(tenant: string): Promise<readonly SearchProjectionPointState[]> {
    return Promise.resolve(this.#pointsFor(tenant))
  }

  hasEntryPoints(tenant: string, entryId: string): Promise<boolean> {
    return Promise.resolve(this.#pointsFor(tenant).some((point) => point.entryId === entryId))
  }

  listStoredPoints(tenant: string): Promise<readonly SearchProjectionPoint[]> {
    return Promise.resolve(this.#pointsFor(tenant))
  }

  /** Clears points and keeps watermarks, as the real adapter's `clear` does. */
  clear(tenant: string): Promise<void> {
    const prefix = tenantPrefix(tenant)
    for (const [key, entry] of this.#entries) {
      if (key.startsWith(prefix)) this.#entries.set(key, { ...entry, points: [] })
    }
    return Promise.resolve()
  }

  dropAll(): void {
    this.#entries.clear()
  }
}

type StoredCentroid = {
  readonly projectionVersion: number
  readonly point: EntryCentroidPoint | undefined
}

/** Test double for `EntryCentroidIndex` with the same fencing semantics as `FakeSearchIndex`. */
export class FakeEntryCentroidIndex implements EntryCentroidIndex {
  readonly #entries = new Map<string, StoredCentroid>()

  #pointsFor(tenant: string): readonly EntryCentroidPointState[] {
    const prefix = tenantPrefix(tenant)
    const states: EntryCentroidPointState[] = []
    for (const [key, entry] of this.#entries) {
      if (!key.startsWith(prefix) || entry.point === undefined) continue
      const point = entry.point
      states.push({
        pointId: entryCentroidPointId(point),
        tenant: point.tenant,
        entryId: point.entryId,
        sourceVersionId: point.sourceVersionId,
        projectionVersion: point.projectionVersion,
        vectorHash: point.vectorHash,
        modelId: point.modelId,
        embeddingArtifactId: point.embeddingArtifactId,
        filter: point.filter,
      })
    }
    return states
  }

  apply(mutation: EntryCentroidMutation): Promise<SearchProjectionApplyResult> {
    const key = entryKey(mutation.tenant, mutation.entryId)
    const current = this.#entries.get(key)
    if (current !== undefined && mutation.projectionVersion < current.projectionVersion) {
      return Promise.resolve({ kind: "stale", currentProjectionVersion: current.projectionVersion })
    }
    switch (mutation.kind) {
      case "upsert":
        this.#entries.set(key, { projectionVersion: mutation.projectionVersion, point: mutation.point })
        return Promise.resolve({ kind: "applied", currentProjectionVersion: mutation.projectionVersion })
      case "delete":
        this.#entries.set(key, { projectionVersion: mutation.projectionVersion, point: undefined })
        return Promise.resolve({ kind: "applied", currentProjectionVersion: mutation.projectionVersion })
      default: {
        const unreachable: never = mutation
        return Promise.reject(new TypeError(`unsupported centroid mutation: ${String(unreachable)}`))
      }
    }
  }

  listPoints(tenant: string): Promise<readonly EntryCentroidPointState[]> {
    return Promise.resolve(this.#pointsFor(tenant))
  }

  hasEntryPoints(tenant: string, entryId: string): Promise<boolean> {
    return Promise.resolve(this.#pointsFor(tenant).some((point) => point.entryId === entryId))
  }

  clear(tenant: string): Promise<void> {
    const prefix = tenantPrefix(tenant)
    for (const [key, entry] of this.#entries) {
      if (key.startsWith(prefix)) this.#entries.set(key, { ...entry, point: undefined })
    }
    return Promise.resolve()
  }

  dropAll(): void {
    this.#entries.clear()
  }
}

/**
 * Test double for the read-side port that returns whatever it is told to.
 *
 * It makes the premise that external candidates are untrusted testable: feed cross-tenant, tombstoned or fabricated
 * candidates into the retrieval pipeline and check that the authority layer stops them. A real vector index never
 * returns these, so only a double covers those paths.
 */
export class FakeDenseCandidateIndex implements DenseCandidateIndex {
  readonly queries: DenseCandidateQuery[] = []
  #candidates: readonly DenseCandidate[] = []
  #failure: Error | undefined

  returns(candidates: readonly DenseCandidate[]): void {
    this.#candidates = candidates
    this.#failure = undefined
  }

  /**
   * Makes the next search throw. The port contract requires failures to be exceptions, never an empty array posing as
   * no hits.
   */
  fails(error: Error): void {
    this.#failure = error
  }

  searchDense(query: DenseCandidateQuery): Promise<readonly DenseCandidate[]> {
    this.queries.push(query)
    if (this.#failure !== undefined) return Promise.reject(this.#failure)
    return Promise.resolve(this.#candidates)
  }
}

/**
 * Test double for the entry and version centroid candidate port, parallel to `FakeDenseCandidateIndex`. Used to show
 * that the database recheck in `entryVectorBranch` (current version and scope) stops unauthorized or stale candidates
 * from the vector index.
 */
export class FakeEntryCentroidCandidateIndex implements EntryCentroidCandidateIndex {
  readonly queries: EntryCentroidQuery[] = []
  #candidates: readonly EntryCentroidCandidate[] = []
  #failure: Error | undefined

  returns(candidates: readonly EntryCentroidCandidate[]): void {
    this.#candidates = candidates
    this.#failure = undefined
  }

  fails(error: Error): void {
    this.#failure = error
  }

  searchCentroids(query: EntryCentroidQuery): Promise<readonly EntryCentroidCandidate[]> {
    this.queries.push(query)
    if (this.#failure !== undefined) return Promise.reject(this.#failure)
    return Promise.resolve(this.#candidates)
  }
}
