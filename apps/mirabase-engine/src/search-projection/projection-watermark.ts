import type { Db, Transaction } from "@mirabase/database"
import { acquireAdvisoryXactLock } from "../db/advisory-lock.js"
import type { SearchProjectionApplyResult } from "./search-index.js"

/**
 * The projection fence: the single implementation of the three port rules.
 *
 * Reject lower versions, replay the same version convergently, keep the watermark after a delete. All three need read
 * watermark, compare, write projection, write watermark to be atomic, so both `SearchIndex` implementations
 * (`PgProjectionStore`, `QdrantProjectionStore`) share this code. If they diverged, deleted content could reappear in
 * one backend.
 *
 * The watermark is stored in PostgreSQL even when the projection is in the vector index:
 *
 * 1. The vector index has no compare-and-set and no transactions. `jobs_active_stage_uq` is on (version_id, stage) and
 *    the `version_id` of a projection job is the work id, so two projection versions of one entry can run at once.
 *    Mutual exclusion must come from outside.
 * 2. After a delete the vector index holds no point for the entry, yet the watermark must remain, or a late upsert
 *    would see watermark 0 and revive deleted content.
 * 3. The vector index is a rebuildable projection; the projection version and whether an entry is deleted are facts
 *    owned by PostgreSQL.
 *
 * Cost: the vector index write happens inside this PostgreSQL transaction, so a connection is held for one network
 * round trip.
 */
const PROJECTION_FENCE_LOCK = "search-projection-store"

async function readWatermark(tx: Transaction, tenant: string, entryId: string): Promise<number> {
  const current = await tx.query<{ readonly projection_version: string }>(
    "SELECT projection_version::text FROM search_projection_entries WHERE entry_id = $1 AND tenant = $2",
    [entryId, tenant],
  )
  const row = current.rows[0]
  return row === undefined ? 0 : Number(row.projection_version)
}

/**
 * The fields the fence needs. `SearchProjectionMutation` (chunks) and `EntryCentroidMutation` (centroids) both satisfy
 * this shape structurally, so both can be passed to `applyUnderProjectionFence`.
 */
export type ProjectionFenceMutation = {
  readonly tenant: string
  readonly entryId: string
  readonly projectionVersion: number
}

async function writeWatermark(tx: Transaction, mutation: ProjectionFenceMutation): Promise<void> {
  await tx.query(
    `INSERT INTO search_projection_entries (tenant, entry_id, projection_version, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (entry_id) DO UPDATE SET
       projection_version = EXCLUDED.projection_version,
       updated_at = now()
     WHERE search_projection_entries.tenant = EXCLUDED.tenant`,
    [mutation.tenant, mutation.entryId, mutation.projectionVersion],
  )
}

/**
 * Changes the projection under the fence.
 *
 * `writeProjection` receives the transaction that holds the lock. The PostgreSQL implementation writes the points table
 * through it; the vector index implementation uses it to convert timestamps (see `qdrant/entry-time.ts`) and sends its
 * HTTP write inside it.
 *
 * The projection is written before the watermark. If `writeProjection` throws, the transaction rolls back, the
 * watermark stays and the job retry replays the same version. In the reverse order the watermark could advance without
 * the content, and a replay of the same version would be rejected as stale.
 */
export async function applyUnderProjectionFence<M extends ProjectionFenceMutation>(
  db: Db,
  mutation: M,
  writeProjection: (tx: Transaction) => Promise<void>,
): Promise<SearchProjectionApplyResult> {
  return db.transaction(async (tx) => {
    await acquireAdvisoryXactLock(tx, [PROJECTION_FENCE_LOCK, mutation.tenant, mutation.entryId])
    const watermark = await readWatermark(tx, mutation.tenant, mutation.entryId)
    if (mutation.projectionVersion < watermark) {
      return { kind: "stale", currentProjectionVersion: watermark }
    }
    await writeProjection(tx)
    await writeWatermark(tx, mutation)
    return { kind: "applied", currentProjectionVersion: mutation.projectionVersion }
  })
}
