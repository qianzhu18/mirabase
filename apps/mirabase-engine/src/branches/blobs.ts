import type { Queryable } from "@mirabase/database"

import type { Engine } from "../engine.js"
import type { CaptureOriginRow } from "../entries/capture-origin.js"
import { requireExternalObjects } from "../entries/external-objects.js"
import { newId } from "../ids.js"
import { log } from "../observability/logger.js"

/**
 * Stores the bytes of a branch. `MIRABASE_CAPTURE_ORIGIN_STORE` decides where, the same switch as for small files on
 * main.
 *
 * Every write gets a new key; keys are not content-addressed. Released bytes are deleted asynchronously by
 * `sweepReleasedBlobs`; if the same content could come back under the same key, the sweep could delete bytes that were
 * just written. A key that is never reused cannot be referenced again once released. `heldBlob` avoids storing the same
 * content twice.
 *
 * Bytes are shared: a child branch references its parent's objects, a main file renamed in a branch references the main
 * capture, and a merged multipart object is also referenced by a capture. Always ask `blobStillReferenced` before
 * deleting; it checks rows in the referencing tables, not the shape of the key.
 */
export async function putBranchBlob(
  engine: Engine,
  input: { readonly branchId: string; readonly sha256: string; readonly body: Uint8Array; readonly mediaType: string },
): Promise<CaptureOriginRow> {
  const blobId = newId("blb")
  if (engine.captureOriginStore === "l0") {
    const key = `branches/${input.branchId}/${input.sha256}-${blobId}.bin`
    await engine.l0.put(key, input.body, { kind: "branch", branch_id: input.branchId })
    return { l0_path: key, object_ref: null }
  }
  const objectRef = await requireExternalObjects(engine).putObject({
    tenantId: engine.tenant, objectId: `branch-${input.branchId}-${blobId}`, body: input.body, mediaType: input.mediaType,
  })
  return { l0_path: null, object_ref: objectRef }
}

const REFERENCED_SQL = `SELECT (
    EXISTS (SELECT 1 FROM branch_nodes AS n WHERE n.tenant = $1 AND n.object_ref = $2)
    OR EXISTS (SELECT 1 FROM branch_nodes AS n WHERE n.tenant = $1 AND n.l0_path = $3)
    OR EXISTS (SELECT 1 FROM branch_checkpoint_nodes AS n WHERE n.tenant = $1 AND n.object_ref = $2)
    OR EXISTS (SELECT 1 FROM branch_checkpoint_nodes AS n WHERE n.tenant = $1 AND n.l0_path = $3)
    OR EXISTS (SELECT 1 FROM branch_objects AS o WHERE o.tenant = $1 AND (o.object_ref = $2 OR o.l0_path = $3))
    OR EXISTS (SELECT 1 FROM captures AS c WHERE c.object_ref = $2)
    OR EXISTS (SELECT 1 FROM captures AS c WHERE c.l0_path = $3)
  ) AS referenced`

/** The caller must delete its own rows first or exclude them with `exceptBranchId`. */
export async function blobStillReferenced(db: Queryable, tenantId: string, blob: CaptureOriginRow, exceptBranchId?: string): Promise<boolean> {
  if (exceptBranchId === undefined) {
    const rows = await db.query<{ readonly referenced: boolean }>(REFERENCED_SQL, [tenantId, blob.object_ref, blob.l0_path])
    return rows.rows[0]?.referenced === true
  }
  const rows = await db.query<{ readonly referenced: boolean }>(
    `SELECT (
       EXISTS (SELECT 1 FROM branch_nodes AS n
                WHERE n.tenant = $1 AND n.branch_id <> $4 AND (n.object_ref = $2 OR n.l0_path = $3))
       OR EXISTS (SELECT 1 FROM branch_checkpoint_nodes AS n
                    JOIN branch_checkpoints AS c ON c.tenant = n.tenant AND c.id = n.checkpoint_id
                   WHERE n.tenant = $1 AND c.branch_id <> $4 AND (n.object_ref = $2 OR n.l0_path = $3))
       OR EXISTS (SELECT 1 FROM branch_objects AS o
                   WHERE o.tenant = $1 AND o.branch_id <> $4 AND (o.object_ref = $2 OR o.l0_path = $3))
       OR EXISTS (SELECT 1 FROM captures AS c WHERE c.object_ref = $2 OR c.l0_path = $3)
     ) AS referenced`,
    [tenantId, blob.object_ref, blob.l0_path, exceptBranchId],
  )
  return rows.rows[0]?.referenced === true
}

/** Idempotent: a missing blob counts as success, because the sweep and purge replay. */
export async function deleteBlob(engine: Pick<Engine, "l0" | "objects">, tenantId: string, blob: CaptureOriginRow): Promise<void> {
  if (blob.l0_path !== null) {
    await engine.l0.delete(blob.l0_path)
    return
  }
  if (blob.object_ref === null) return
  await requireExternalObjects(engine as Engine).deleteObject({ tenantId, objectRef: blob.object_ref })
}

/**
 * Removes bytes that a write stored but did not use. The key is new, so the reference check only guards against
 * re-entry. Errors are swallowed: this is a rollback path and the worst outcome is an orphan, as in
 * `discardPreparedVersion`.
 */
export async function discardBranchBlob(engine: Engine, blob: CaptureOriginRow): Promise<void> {
  try {
    if (await blobStillReferenced(engine.db, engine.tenant, blob)) return
    await deleteBlob(engine, engine.tenant, blob)
  } catch (error) {
    log.error("branch.discard_blob_failed", {}, error)
  }
}
