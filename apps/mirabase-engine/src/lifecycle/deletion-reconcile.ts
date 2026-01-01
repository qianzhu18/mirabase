import { runAcrossAllTenants, runInTenantScope } from "@mirabase/database"
import type { Engine } from "../engine.js"
import { deletionJobVersionId } from "../entries/entries.js"
import { enqueueJob } from "../ingest.js"
import { log } from "../observability/logger.js"

type StuckDeletionRow = {
  readonly id: string
  readonly tenant: string
  readonly latest_version_id: string | null
  readonly deletion_mode: string | null
  readonly purge_prepared: boolean
}

export type StuckDeletionReconcile = {
  readonly requeued: number
  /**
   * Tenants whose requeue failed. One tenant's failure does not stop the run, but it is never swallowed: each failure
   * is logged with tenant and entry_id and summarized here.
   */
  readonly failedTenants: readonly string[]
}

/**
 * Upper bound per run. The scan is process-wide over an unbounded number of tenants.
 *
 * Batching starves no one: a requeued entry gets a job row and drops out of the predicate. Ordering by `e.id` instead
 * of `(tenant, id)` is deliberate: ids are random hex (`newId` in `ids.ts`), which spreads tenants so one large backlog
 * cannot fill a whole run.
 */
const REQUEUE_LIMIT = 500

/**
 * How long after a cancellation a remaining tombstone counts as a restore that died midway. A restore first commits the
 * cleanup cancellation and then removes the tombstone in a transaction (`prepareRestoreEntry`, then
 * `restoreEntryInTransaction`); if the process exits in between, the entry stays in cleanup_pending with only a
 * cancelled deletion job. A recent cancellation is left alone: the restore may still be committing, and requeueing
 * cleanup would erase the derived data of a just restored entry.
 */
const CANCELLED_DELETION_GRACE_INTERVAL = "15 minutes"

/**
 * A memory forgotten through the API is a soft-delete tombstone that deliberately has no cleanup job
 * (`deleteEntryInTransaction` with `deferCleanup`): its text stays so the forget can be undone at once. It is not
 * stuck. The record of the forget is the `forgotten` relation written in the same transaction; once the memory is
 * restored through the trash or erased the record is gone and the ordinary rules apply. A purge is never deferred.
 */
const NOT_FORGOTTEN_MEMORY_SQL = `NOT (e.deletion_mode IS NOT DISTINCT FROM 'delete' AND e.memory_kind IS NOT NULL AND EXISTS (
          SELECT 1 FROM memory_relations forgotten
           WHERE forgotten.tenant = e.tenant AND forgotten.related_memory_id = e.id AND forgotten.relation = 'forgotten'))`

/**
 * Chooses the stage to requeue.
 *
 * A non-NULL `deletion_mode` is the original intent written with the tombstone and is followed as is: a purge
 * interrupted by a crash must still purge, not degrade to a soft delete that keeps the L0 original.
 *
 * NULL is a row from before migration 0013. The mode is inferred from `lifecycle_purges` and defaults to cleanup:
 * treating a delete as a purge would destroy the L0 original irreversibly.
 */
function requeueStage(row: StuckDeletionRow): "cleanup" | "purge" {
  if (row.deletion_mode === "purge") return "purge"
  if (row.deletion_mode === "delete") return "cleanup"
  return row.purge_prepared ? "purge" : "cleanup"
}

/**
 * Reconciles stuck deletions: requeues entries with `deletion_status = 'cleanup_pending'` that have no cleanup or purge
 * job.
 *
 * Scans all tenants and does not filter by `engine.tenant`: the callers are startup (server.ts) and periodic
 * maintenance (retention.ts), where no current tenant exists. The tenant is read from the entry row and carried to the
 * job row (`jobs.tenant`, migration 0022).
 *
 * An entry is requeued only when it has no cleanup or purge job at all, regardless of job status, so a repeatedly
 * failing deletion is not requeued forever. The one exception is a deletion job cancelled long ago (see
 * `CANCELLED_DELETION_GRACE_INTERVAL`): only a restore cancels it, and a restore that never committed leaves a
 * tombstone that still needs cleanup.
 *
 * Only the entry's most recent deletion job counts. A done cleanup from an earlier delete and restore cycle must not
 * block the current one: every delete that sets cleanup_pending enqueues a newer job in the same transaction. A most
 * recent job in failed or dead is not requeued.
 *
 * Cleanup or purge is chosen by `deletion_mode` (migration 0013); see `requeueStage`.
 */
export async function requeueStuckDeletions(engine: Engine): Promise<StuckDeletionReconcile> {
  // Process-wide reconciliation must see every tenant, so the cross-tenant scope is declared on purpose. Each requeue
  // narrows back to its own tenant.
  const stuck = await runAcrossAllTenants("deletion-reconcile-scan", () =>
    engine.db.query<StuckDeletionRow>(
      `SELECT e.id,
            e.tenant,
            e.latest_version_id,
            e.deletion_mode,
            EXISTS (SELECT 1 FROM lifecycle_purges p WHERE p.entry_id = e.id) AS purge_prepared
       FROM entries e
      WHERE e.deleted = TRUE
        AND e.deletion_status = 'cleanup_pending'
        AND ${NOT_FORGOTTEN_MEMORY_SQL}
        AND NOT EXISTS (
          SELECT 1 FROM (
            SELECT j.status, j.updated_at FROM jobs j
             WHERE j.entry_id = e.id AND j.stage IN ('cleanup', 'purge')
             ORDER BY j.created_at DESC, j.id DESC
             LIMIT 1
          ) latest
           WHERE NOT (latest.status = 'done' OR (latest.status = 'cancelled' AND latest.updated_at < now() - $2::interval))
        )
      ORDER BY e.id
      LIMIT $1`,
      [REQUEUE_LIMIT, CANCELLED_DELETION_GRACE_INTERVAL],
    ),
  )
  const failedTenants = new Set<string>()
  let requeued = 0
  for (const row of stuck.rows) {
    try {
      // Recheck under the entry lock: the scan is a snapshot and a restore may have committed since.
      const enqueued = await runInTenantScope(row.tenant, () =>
        engine.db.transaction(async (tx) => {
          const locked = await tx.query<{ readonly id: string }>(
            `SELECT e.id FROM entries e
              WHERE e.id = $1 AND e.tenant = $2
                AND e.deleted = TRUE AND e.deletion_status = 'cleanup_pending'
                AND ${NOT_FORGOTTEN_MEMORY_SQL}
                AND NOT EXISTS (
                  SELECT 1 FROM jobs j
                   WHERE j.entry_id = e.id AND j.stage IN ('cleanup', 'purge')
                     AND j.status IN ('queued', 'running', 'not_configured')
                )
              FOR UPDATE OF e`,
            [row.id, row.tenant],
          )
          if (locked.rows[0] === undefined) return false
          await enqueueJob(tx, {
            tenant: row.tenant,
            entryId: row.id,
            versionId: deletionJobVersionId(row.id, row.latest_version_id),
            stage: requeueStage(row),
          })
          return true
        }),
      )
      if (enqueued) requeued += 1
    } catch (error) {
      // Log and continue with the next row. tenant and entry_id are scalar ids, not user content, and are safe to log.
      failedTenants.add(row.tenant)
      log.error("lifecycle.deletion_requeue_failed", { tenant: row.tenant, entry_id: row.id }, error)
    }
  }
  return { requeued, failedTenants: [...failedTenants] }
}
