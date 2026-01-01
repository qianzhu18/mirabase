import type { Queryable } from "@mirabase/database"

import type { Engine } from "../engine.js"
import { withEngineTenant } from "../engine.js"
import type { CaptureOriginRow } from "../entries/capture-origin.js"
import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"
import { blobStillReferenced, deleteBlob } from "./blobs.js"
import { branchBlobs, heldBytes, resetBranchFeed } from "./store.js"

/**
 * Storage quota is released here and not through `cloud-api/usage-counters.ts`, because lifecycle code must not depend
 * on cloud-api. The window must match the accumulation window used there.
 */
async function releaseSpaceBytes(
  tx: Queryable,
  input: { readonly tenantId: string; readonly spaceId: string; readonly amount: number },
): Promise<void> {
  if (input.amount <= 0) return
  await tx.query(
    `UPDATE api_usage_counters
        SET used = GREATEST(used - $3::bigint, 0), updated_at = now()
      WHERE tenant = $1 AND space_id = $2 AND metric = 'storage_bytes' AND window_start = 'epoch'::timestamptz`,
    [input.tenantId, input.spaceId, input.amount],
  )
}

type TouchedBranch = { readonly id: string; readonly space_id: string }

/**
 * Branch rows that point at this entry: rows based on it, and rows with the same bytes (shared on merge, or the same
 * content written to the branch). Narrowed to the Space: identical bytes in another Space are not part of this purge.
 */
const MATCHED_NODES = `
  FROM branch_nodes AS node
  JOIN branches AS branch ON branch.tenant = node.tenant AND branch.id = node.branch_id
 WHERE node.tenant = $1
   AND (node.base_entry_id = $3 OR (branch.space_id = $2 AND node.sha256 = ANY($4::text[])))`

const MATCHED_CHECKPOINT_NODES = `
  FROM branch_checkpoint_nodes AS node
  JOIN branch_checkpoints AS checkpoint ON checkpoint.tenant = node.tenant AND checkpoint.id = node.checkpoint_id
  JOIN branches AS branch ON branch.tenant = checkpoint.tenant AND branch.id = checkpoint.branch_id
 WHERE node.tenant = $1
   AND (node.base_entry_id = $3 OR (branch.space_id = $2 AND node.sha256 = ANY($4::text[])))`

/**
 * Opaque objects have no path or base, so only identical bytes can be matched. The server cannot see inside bundles and
 * tar archives; those are removed when the branch is reclaimed.
 */
const MATCHED_OBJECTS = `
  FROM branch_objects AS object
  JOIN branches AS branch ON branch.tenant = object.tenant AND branch.id = object.branch_id
 WHERE object.tenant = $1 AND branch.space_id = $2 AND object.sha256 = ANY($4::text[]) AND $3::text IS NOT NULL`

/**
 * Purging an entry also covers branches: afterwards neither its content nor its path may remain in a branch or
 * checkpoint. Runs before the relational closure, while `versions.original_sha256` still exists. Bytes are deleted
 * before rows, so a crash in between is replayed from the rows.
 */
export async function eraseEntryFromBranches(engine: Engine, tenant: string, entryId: string): Promise<void> {
  const facts = (await engine.db.query<{ readonly space_id: string | null; readonly hashes: readonly string[] | null }>(
    `SELECT entry.collection_id AS space_id,
            ARRAY(SELECT v.original_sha256 FROM versions AS v
                   WHERE v.entry_id = entry.id AND v.original_sha256 IS NOT NULL) AS hashes
       FROM entries AS entry WHERE entry.tenant = $1 AND entry.id = $2`,
    [tenant, entryId],
  )).rows[0]
  if (facts?.space_id == null) return
  const params = [tenant, facts.space_id, entryId, facts.hashes ?? []]
  const blobs = await engine.db.query<CaptureOriginRow>(
    `SELECT node.l0_path, node.object_ref ${MATCHED_NODES} AND (node.l0_path IS NOT NULL OR node.object_ref IS NOT NULL)
     UNION
     SELECT node.l0_path, node.object_ref ${MATCHED_CHECKPOINT_NODES} AND (node.l0_path IS NOT NULL OR node.object_ref IS NOT NULL)
     UNION
     SELECT object.l0_path, object.object_ref ${MATCHED_OBJECTS}`,
    params,
  )
  const touched = await engine.db.query<TouchedBranch>(
    `SELECT DISTINCT branch.id, branch.space_id ${MATCHED_NODES}
     UNION
     SELECT DISTINCT branch.id, branch.space_id ${MATCHED_CHECKPOINT_NODES}
     UNION
     SELECT DISTINCT branch.id, branch.space_id ${MATCHED_OBJECTS}`,
    params,
  )
  if (touched.rows.length === 0) return
  const scoped = withEngineTenant(engine, tenant)
  await scoped.db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, tenant)
    // Same lock order as `/v2` writes: the Space first, then the branch rows.
    const spaces = [...new Set(touched.rows.map((row) => row.space_id))].sort()
    await tx.query("SELECT 1 FROM collections WHERE tenant = $1 AND id = ANY($2::text[]) ORDER BY id FOR UPDATE", [tenant, spaces])
    const ids = touched.rows.map((row) => row.id).sort()
    await tx.query("SELECT 1 FROM branches WHERE tenant = $1 AND id = ANY($2::text[]) ORDER BY id FOR UPDATE", [tenant, ids])
    const before = new Map<string, number>()
    for (const id of ids) before.set(id, await heldBytes(tx, tenant, id))
    await tx.query(
      `DELETE FROM branch_nodes AS target USING (SELECT node.branch_id, node.path_key ${MATCHED_NODES}) AS matched
        WHERE target.tenant = $1 AND target.branch_id = matched.branch_id AND target.path_key = matched.path_key`,
      params,
    )
    await tx.query(
      `DELETE FROM branch_checkpoint_nodes AS target USING (SELECT node.checkpoint_id, node.path_key ${MATCHED_CHECKPOINT_NODES}) AS matched
        WHERE target.tenant = $1 AND target.checkpoint_id = matched.checkpoint_id AND target.path_key = matched.path_key`,
      params,
    )
    await tx.query(
      `DELETE FROM branch_objects AS target USING (SELECT object.branch_id, object.sha256 ${MATCHED_OBJECTS}) AS matched
        WHERE target.tenant = $1 AND target.branch_id = matched.branch_id AND target.sha256 = matched.sha256`,
      params,
    )
    for (const { id, space_id: spaceId } of touched.rows) {
      await resetBranchFeed(tx, tenant, id)
      await releaseSpaceBytes(tx, { tenantId: tenant, spaceId, amount: (before.get(id) ?? 0) - await heldBytes(tx, tenant, id) })
    }
  })
  // The reference check runs after the rows are deleted. The entry's own capture on main is released by
  // `releaseEntryObjects`, which also checks the branch tables.
  for (const blob of blobs.rows) {
    if (await blobStillReferencedOutsideEntry(engine, tenant, blob, entryId)) continue
    await deleteBlob(engine, tenant, blob)
  }
}

async function blobStillReferencedOutsideEntry(engine: Engine, tenant: string, blob: CaptureOriginRow, entryId: string): Promise<boolean> {
  const rows = await engine.db.query<{ readonly referenced: boolean }>(
    `SELECT (
       EXISTS (SELECT 1 FROM branch_nodes AS n WHERE n.tenant = $1 AND (n.object_ref = $2 OR n.l0_path = $3))
       OR EXISTS (SELECT 1 FROM branch_checkpoint_nodes AS n WHERE n.tenant = $1 AND (n.object_ref = $2 OR n.l0_path = $3))
       OR EXISTS (SELECT 1 FROM branch_objects AS o WHERE o.tenant = $1 AND (o.object_ref = $2 OR o.l0_path = $3))
       OR EXISTS (SELECT 1 FROM captures AS c JOIN versions AS v ON v.id = c.version_id
                   WHERE (c.object_ref = $2 OR c.l0_path = $3) AND v.entry_id <> $4)
     ) AS referenced`,
    [tenant, blob.object_ref, blob.l0_path, entryId],
  )
  return rows.rows[0]?.referenced === true
}

/**
 * Reclaims a branch in a terminal state: bytes, checkpoints, nodes and quota. A terminal branch cannot be written or
 * used as `from`, so no new reference can appear after the check. Bytes are deleted before rows, so a crash in between
 * is replayed from the rows.
 */
export async function reclaimBranch(engine: Engine, tenant: string, branch: TouchedBranch): Promise<void> {
  const scoped = withEngineTenant(engine, tenant)
  for (const blob of await branchBlobs(scoped.db, tenant, branch.id)) {
    if (await blobStillReferenced(scoped.db, tenant, blob, branch.id)) continue
    await deleteBlob(engine, tenant, blob)
  }
  await scoped.db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, tenant)
    await tx.query("SELECT 1 FROM collections WHERE tenant = $1 AND id = $2 FOR UPDATE", [tenant, branch.space_id])
    await releaseSpaceBytes(tx, { tenantId: tenant, spaceId: branch.space_id, amount: await heldBytes(tx, tenant, branch.id) })
    // The path is user text and must not remain in the ledger after the branch is gone.
    await tx.query("UPDATE upload_ledger SET target_path = NULL, updated_at = now() WHERE tenant = $1 AND target_branch_id = $2", [tenant, branch.id])
    await tx.query("DELETE FROM branches WHERE tenant = $1 AND id = $2", [tenant, branch.id])
  })
}
