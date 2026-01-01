import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { recordProjectionDelete } from "../search-projection/outbox.js"
import type { EntryCentroidIndex } from "../search-projection/qdrant/centroid-store.js"
import type { SearchIndex } from "../search-projection/search-index.js"

/**
 * The projection stores a physical purge or tenant deletion must clean. With `MIRABASE_SEARCH_PROJECTION_STORE=off` there
 * are none and with `pg` only the chunk store (it has no centroid form): those are skipped, so the purge completes
 *. Otherwise (`qdrant`, or stores passed in) both are required, and a missing one
 * fails closed before anything is changed.
 */
function projectionStores(engine: Engine): readonly (SearchIndex | EntryCentroidIndex)[] {
  if (engine.projectionStoreKind === "off" && engine.searchIndex === undefined && engine.entryCentroidIndex === undefined) return []
  if (engine.projectionStoreKind === "pg" && engine.searchIndex !== undefined && engine.entryCentroidIndex === undefined) return [engine.searchIndex]
  if (engine.searchIndex === undefined || engine.entryCentroidIndex === undefined) {
    throw new EngineError(
      "projection_store_unavailable",
      503,
      "physical purge requires both search and Entry centroid projection stores",
    )
  }
  return [engine.searchIndex, engine.entryCentroidIndex]
}

export function assertPhysicalPurgeProjectionStores(engine: Engine): void {
  projectionStores(engine)
}

/** Delete one Entry from both derived stores with the authoritative outbox fence, then prove it. */
export async function purgeEntryProjections(
  engine: Engine,
  tenant: string,
  entryId: string,
): Promise<void> {
  const stores = projectionStores(engine)
  if (stores.length === 0) return
  const work = await engine.db.transaction((tx) => recordProjectionDelete(tx, { tenant, entryId }))
  const mutation = {
    kind: "delete" as const,
    tenant,
    entryId,
    projectionVersion: work.projectionVersion,
  }
  for (const store of stores) await store.apply(mutation)

  const residue = await Promise.all(stores.map((store) => store.hasEntryPoints(tenant, entryId)))
  if (residue.some(Boolean)) {
    throw new EngineError(
      "projection_residue",
      503,
      "physical purge could not prove zero Entry projection residue",
      undefined,
      true,
    )
  }
}

/** Tenant teardown also owns orphan derived points that no relational Entry can enumerate. */
export async function clearTenantProjections(engine: Engine, tenant: string): Promise<void> {
  const stores = projectionStores(engine)
  for (const store of stores) await store.clear(tenant)
  const points = await Promise.all(stores.map((store) => store.listPoints(tenant)))
  if (points.some((list) => list.length !== 0)) {
    throw new EngineError(
      "projection_residue",
      503,
      "tenant deletion could not prove zero projection residue",
      undefined,
      true,
    )
  }
}
