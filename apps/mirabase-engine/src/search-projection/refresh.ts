import type { Transaction } from "@mirabase/database"
import type { Engine } from "../engine.js"
import { insertJob, insertJobs } from "../ingest/enqueue.js"
import {
  recordProjectionDelete, recordProjectionPayloadChange, recordProjectionPayloadChanges, recordProjectionUpsert,
} from "./outbox.js"

/**
 * Schedules a reprojection when the filter dimensions of an entry change without a new version.
 *
 * The payload is computed at projection time. Ownership changes and tagging create no version, so the publish intent is
 * not issued again and the payload would keep its old value. A payload that under-matches (the entry moved to library
 * B, the payload still says A) makes the external index filter the entry out, and recall silently loses it.
 * Over-matching is only rejected by the authoritative path.
 *
 * - Takes the transaction of the triggering write. If the write committed without the intent, nothing would notice the
 *   stale payload until reconciliation runs.
 * - Without an external index the intent is recorded but no job is enqueued, as in `stage-publish.ts`. The ledger is
 *   what `rebuildSearchProjection` replays when a backend is attached later.
 * - Does not check that the entry exists: callers hold the row in the same transaction.
 */
export async function scheduleProjectionRefresh(
  tx: Transaction,
  engine: Engine,
  input: { readonly tenant: string; readonly entryId: string; readonly versionId: string },
): Promise<void> {
  const work = await recordProjectionPayloadChange(tx, {
    tenant: input.tenant,
    entryId: input.entryId,
    sourceVersionId: input.versionId,
  })
  if (engine.searchIndex === undefined) return
  await insertJob(tx, {
    tenant: input.tenant,
    entryId: input.entryId,
    versionId: work.workId,
    stage: "projection",
  })
}

/**
 * Set form of `scheduleProjectionRefresh`, for a batch of files whose path ancestors changed (directory move, path
 * reattachment). Each entry's current version is projected; an entry without a current version reads the new path at
 * publish. The same three rules apply.
 */
export async function scheduleProjectionRefreshes(
  tx: Transaction,
  engine: Engine,
  input: { readonly tenant: string; readonly entryIds: readonly string[] },
): Promise<void> {
  if (input.entryIds.length === 0) return
  const works = await recordProjectionPayloadChanges(tx, input)
  if (engine.searchIndex === undefined) return
  await insertJobs(tx, {
    tenant: input.tenant,
    stage: "projection",
    jobs: works.map((work) => ({ entryId: work.entryId, versionId: work.workId })),
  })
}

/**
 * Removes the projection points of entries that leave the retrievable set (currently only on supersede).
 *
 * Leaving this to the authoritative path does not work here. Supersede is decided by high centroid cosine similarity,
 * so the superseded chunks are near-duplicates of the new version and score right next to it on any matching query.
 * They would fill the top of the dense branch's limit, the authoritative path (`en.superseded_by IS NULL`) would drop
 * them all, and the branch would contribute almost nothing.
 *
 * Removal is preferred over a `superseded` payload field: superseded content is never retrievable under any request,
 * and keeping it would accumulate a copy in the external index for every re-import.
 *
 * Runs in the same transaction as the triggering write. Otherwise the write could commit without the intent, and
 * reconciliation would trust the upsert intent still in the ledger.
 */
export async function scheduleProjectionRemoval(
  tx: Transaction,
  engine: Engine,
  input: { readonly tenant: string; readonly entryIds: readonly string[] },
): Promise<void> {
  // Sorted to fix the lock order: `recordProjectionDelete` takes one advisory lock per entry, and one supersede can
  // mark several entries. Two concurrent relate jobs locking in arbitrary order could deadlock, and PostgreSQL would
  // abort one of them.
  for (const entryId of [...input.entryIds].sort()) {
    const work = await recordProjectionDelete(tx, { tenant: input.tenant, entryId })
    if (engine.searchIndex === undefined) continue
    await insertJob(tx, { tenant: input.tenant, entryId, versionId: work.workId, stage: "projection" })
  }
}

/**
 * Reschedules the projection of entries that return to the retrievable set (the entry that superseded them was
 * deleted).
 *
 * Without this, `scheduleProjectionRemoval` is one-way: the ledger keeps a delete intent, reconciliation only expects
 * rows with `action = 'upsert'`, and the missing content is never repaired.
 *
 * The `current_version_id` is projected. Entries without a current version (being cleaned up or purged) are skipped.
 */
export async function scheduleProjectionRestore(
  tx: Transaction,
  engine: Engine,
  input: { readonly tenant: string; readonly entryIds: readonly string[] },
): Promise<void> {
  if (input.entryIds.length === 0) return
  const rows = await tx.query<{ readonly id: string; readonly current_version_id: string }>(
    // `ORDER BY id` fixes the lock order (see `scheduleProjectionRemoval`).
    `SELECT id, current_version_id
       FROM entries
      WHERE id = ANY($1::text[]) AND current_version_id IS NOT NULL
      ORDER BY id`,
    [[...input.entryIds]],
  )
  for (const row of rows.rows) {
    const work = await recordProjectionUpsert(tx, {
      tenant: input.tenant,
      entryId: row.id,
      sourceVersionId: row.current_version_id,
    })
    if (engine.searchIndex === undefined) continue
    await insertJob(tx, { tenant: input.tenant, entryId: row.id, versionId: work.workId, stage: "projection" })
  }
}
