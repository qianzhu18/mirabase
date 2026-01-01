import type { Engine } from "../engine.js"
import { requireExternalObjects } from "../entries/external-objects.js"
import { snapshotKey, snapshotObjectId } from "../ingest/stage-snapshot.js"
import { TABLE_GRID_MEDIA_TYPE } from "../tables/storage.js"

/**
 * `snapshotKey(version)` split around the version id, so SQL can rebuild the key per row from `version_id` and compare.
 */
const L0_SNAPSHOT_KEY_PARTS = snapshotKey("\0").split("\0") as [string, string]

/**
 * Releases this entry's originals in the external object store (migration 0030).
 *
 * Only on purge, never on soft delete (cleanup). As with local L0, a trashed entry can be restored, and restore reruns
 * parse, index and publish from the original.
 *
 * Called from `purgeEntryClosure`, before the relational closure is deleted: afterwards the capture rows are gone and
 * the object references cannot be found.
 *
 * Call only outside the request path (purge job or lifecycle port): deleting bytes must be replayable and retryable.
 *
 * Idempotent: a missing object counts as success (`deleteObject` guarantees it), so a rerun of the job is safe.
 */
export async function releaseEntryObjects(
  engine: Engine,
  tenant: string,
  entryId: string,
): Promise<number> {
  const refs = await engine.db.query<{ readonly object_ref: string }>(
    `SELECT DISTINCT c.object_ref
       FROM captures c
       JOIN versions v ON v.id = c.version_id
       JOIN entries e ON e.id = v.entry_id AND e.tenant = $2
      WHERE v.entry_id = $1 AND c.object_ref IS NOT NULL
      ORDER BY c.object_ref`,
    [entryId, tenant],
  )
  // With the object store as original layer, snapshots live there too and
  // `artifacts(source_table='snapshots').source_id` holds the object reference. Older registrations hold the local L0
  // key `snapshotKey(version)` instead; deleting that as an object fails tenant validation as not found and fails the
  // whole purge. L0 keys are reclaimed through `purge_blob_candidates` and skipped here.
  const snapshotRefs =
    engine.captureOriginStore === "object"
      ? await engine.db.query<{ readonly object_ref: string }>(
          `SELECT DISTINCT source_id AS object_ref FROM artifacts
            WHERE tenant = $2 AND entry_id = $1 AND source_table = 'snapshots'
              AND (kind = 'snapshot' OR media_type = $5)
              AND source_id <> $3 || version_id || $4
              AND source_id NOT LIKE 'table-grids/%'
            ORDER BY source_id`,
          [entryId, tenant, ...L0_SNAPSHOT_KEY_PARTS, TABLE_GRID_MEDIA_TYPE],
        )
      : { rows: [] as { readonly object_ref: string }[] }
  // Snapshot objects that were stored but never registered, because the process died between the PUT and the commit of
  // the registration. Their keys derive from the id of each snapshot run of this entry (`snapshotObjectId`), and run
  // records are stored before the PUT, so the keys can be recomputed here.
  const snapshotRuns =
    engine.captureOriginStore === "object"
      ? await engine.db.query<{ readonly id: string; readonly version_id: string }>(
          `SELECT id, version_id FROM processing_runs
            WHERE tenant = $2 AND entry_id = $1 AND operation = 'snapshot'
            ORDER BY id`,
          [entryId, tenant],
        )
      : { rows: [] as { readonly id: string; readonly version_id: string }[] }
  if (refs.rows.length === 0 && snapshotRefs.rows.length === 0 && snapshotRuns.rows.length === 0) return 0
  // External originals without a configured object store are a deployment error and fail with 503. Skipping silently
  // would claim a deletion that did not happen.
  const objects = requireExternalObjects(engine)
  const snapshotObjects = new Set(snapshotRefs.rows.map((row) => row.object_ref))
  if (objects.objectRefFor !== undefined) {
    for (const run of snapshotRuns.rows) {
      snapshotObjects.add(objects.objectRefFor({ tenantId: tenant, objectId: snapshotObjectId(run.version_id, run.id) }))
    }
  }
  let deleted = 0
  for (const objectRef of snapshotObjects) {
    await objects.deleteObject({ tenantId: tenant, objectRef })
    deleted += 1
  }
  for (const row of refs.rows) {
    // An object still referenced by another entry must not be deleted; reruns and imports copy capture rows. Branch
    // nodes, checkpoints and branch objects point at main's capture without copying it (`cloud-api/branches/nodes.ts`);
    // `eraseEntryFromBranches` has already removed the rows based on this entry or with its bytes in its Space, so any
    // branch row still naming the object belongs to something else and keeps it.
    const shared = await engine.db.query<{ readonly shared: boolean }>(
      `SELECT (EXISTS (
         SELECT 1 FROM captures c JOIN versions v ON v.id = c.version_id
          WHERE c.object_ref = $1 AND v.entry_id <> $2
       ) OR EXISTS (SELECT 1 FROM branch_nodes n WHERE n.tenant = $3 AND n.object_ref = $1)
         OR EXISTS (SELECT 1 FROM branch_checkpoint_nodes n WHERE n.tenant = $3 AND n.object_ref = $1)
         OR EXISTS (SELECT 1 FROM branch_objects o WHERE o.tenant = $3 AND o.object_ref = $1)) AS shared`,
      [row.object_ref, entryId, tenant],
    )
    if (shared.rows[0]?.shared === true) continue
    await objects.deleteObject({ tenantId: tenant, objectRef: row.object_ref })
    deleted += 1
  }
  return deleted
}
