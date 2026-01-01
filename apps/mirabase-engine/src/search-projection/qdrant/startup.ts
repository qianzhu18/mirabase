import { developerApiEnabled } from "../../developer-api/config.js"
import { log } from "../../observability/logger.js"
import { QdrantEntryCentroidStore } from "./centroid-store.js"
import { QdrantCollectionShapeError } from "./collection.js"
import { QdrantProjectionStore } from "./projection-store.js"
import { QdrantRequestError } from "./transport.js"

/**
 * Creates the two Qdrant collections (chunk and entry centroid) at process startup. Idempotent
 * (`ensureQdrantCollection`).
 *
 * On a fresh deployment the first relate job and the first search would otherwise hit a 404, because the write path
 * creates a collection only on its first write. The read path does not treat a 404 as empty (`candidate-index.ts`), so
 * the collections are created here.
 *
 * Does nothing and returns 0 when the Qdrant backend is not selected (`pg`, `off`, or a test fake). Returns the number
 * of collections created or confirmed. Errors propagate; the caller decides whether to continue.
 */
export async function prepareQdrantCollections(stores: {
  readonly searchIndex?: unknown
  readonly entryCentroidIndex?: unknown
}): Promise<number> {
  const qdrant = [stores.searchIndex, stores.entryCentroidIndex]
    .filter((store): store is QdrantProjectionStore | QdrantEntryCentroidStore =>
      store instanceof QdrantProjectionStore || store instanceof QdrantEntryCentroidStore)
  await Promise.all(qdrant.map((store) => store.ensureCollection()))
  return qdrant.length
}

/** The vector index is misconfigured and startup must not continue: every write would fail. */
export class VectorIndexMisconfiguredError extends Error {
  override readonly name = "VectorIndexMisconfiguredError"
}

/**
 * Distinguishes a configuration error from a transient one. A wrong collection shape (dimension, distance, not created
 * by this engine) or a rejected request (401/403, 400/422) cannot be fixed by retrying. Unreachable, timeout, 5xx and
 * 429 are transient.
 */
function misconfigured(error: unknown): boolean {
  if (error instanceof QdrantCollectionShapeError) return true
  return error instanceof QdrantRequestError && error.status >= 400 && error.status < 500 && error.status !== 404 && error.status !== 409 && error.status !== 429
}

/**
 * Called by the startup wiring (`server.ts`).
 *
 * - A transient failure (Qdrant unreachable, 5xx) logs a warning and startup continues: the write path creates the
 *   collection on the first projection.
 * - A configuration error (wrong dimension or distance, a collection not created by this engine, a wrong key) fails
 *   startup on the developer API (`MIRABASE_DEVELOPER_API=on`), and the error names the collection and the mismatch.
 * - With the developer API off it only logs a warning and starts: a restricted key or a payload index conflict still allows it to serve
 *   reads. `/v1` behavior is unchanged.
 */
export async function prepareQdrantCollectionsAtStartup(
  stores: Parameters<typeof prepareQdrantCollections>[0] & { readonly env: Readonly<Record<string, string | undefined>> },
): Promise<void> {
  try {
    const prepared = await prepareQdrantCollections(stores)
    if (prepared > 0) log.info("search_projection.collections_ready", { collections: prepared })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    if (developerApiEnabled(stores.env) && misconfigured(error)) {
      throw new VectorIndexMisconfiguredError(`the vector index is misconfigured; the engine will not start: ${reason}`, { cause: error })
    }
    log.warn("search_projection.collections_unprepared", { reason })
  }
}
