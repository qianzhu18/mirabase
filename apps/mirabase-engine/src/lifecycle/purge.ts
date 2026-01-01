import type { Engine } from "../engine.js"
import { eraseEntryFromBranches } from "../branches/erase.js"
import { completeRelationalPurge, type PurgeLockOptions } from "./purge-relational.js"
import { preparePurge, releasePurgeBlobs } from "./purge-candidates.js"
import { purgeEntryProjections } from "./projection-cleanup.js"
import { releaseEntryObjects } from "./release-objects.js"
import { completeAccountMemoryEntryPurge } from "../memory-store/deletion.js"

// The tenant is passed explicitly: the production caller is the worker's purge stage, where the tenant can only come
// from the job row (see ingest/job-row.ts). Reading it from the engine would look up the entry under the wrong tenant
// and report a missing reference.
export async function purgeEntryClosure(
  engine: Engine,
  tenant: string,
  entryId: string,
  options: { readonly tenantLifecycleFenceHeld?: boolean } & PurgeLockOptions = {},
): Promise<void> {
  const purge = await preparePurge(engine, tenant, entryId)
  const state = await engine.db.query<{ readonly phase: string }>(
    "SELECT phase FROM lifecycle_purges WHERE id = $1",
    [purge.id],
  )
  const phase = state.rows[0]?.phase
  if (phase === "completed") {
    await engine.db.transaction(async (tx) => {
      await completeAccountMemoryEntryPurge(tx, tenant, entryId)
      // Repairs tombstones left pending by a repeated purge so reconciliation does not requeue a purge every run.
      await tx.query(
        `UPDATE entries SET deletion_status = 'cleanup_completed', updated_at = now()
          WHERE tenant = $1 AND id = $2 AND deleted = TRUE AND deletion_status = 'cleanup_pending'`,
        [tenant, entryId],
      )
    })
    return
  }
  if (phase === "prepared" && !options.tenantLifecycleFenceHeld) {
    // The relational closure below deletes the outbox row, so the fenced provider delete and
    // zero-residue proof must finish while that authoritative projection version still exists.
    await purgeEntryProjections(engine, tenant, entryId)
  }
  // External originals must be released before the relational closure is deleted: afterwards the capture rows are gone
  // and nothing points at the objects. Local L0 uses `purge_blob_candidates`, which snapshots the candidates first.
  if (phase === "prepared") {
    // Skipped during tenant deletion: branch rows and bytes are removed in bulk by `stageTenantExternalCleanup` and the
    // catalog sweep.
    if (!options.tenantLifecycleFenceHeld) await eraseEntryFromBranches(engine, tenant, entryId)
    await releaseEntryObjects(engine, tenant, entryId)
    await completeRelationalPurge(engine, purge, options)
  }
  await releasePurgeBlobs(engine, purge)
  await engine.db.transaction((tx) => completeAccountMemoryEntryPurge(tx, tenant, entryId))
}
