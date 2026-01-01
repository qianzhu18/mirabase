import type { Engine } from "../engine.js"
import { enqueueJob } from "../ingest.js"
import { reportProjectionDrift } from "./drift-report.js"
import type { Transaction } from "@mirabase/database"
import {
  listDeadProjectionWork,
  listProjectionLedger,
  recordProjectionDelete,
  recordProjectionUpsert,
  scheduleProjectionRepair,
} from "./outbox.js"
import { classifyProjectionDrift } from "./reconciliation.js"
import { classifyCentroidDrift } from "./reconciliation-centroid.js"
import { SearchIndexUnavailableError } from "./search-index.js"

export type ProjectionReconciliationReport = {
  readonly missing: number
  readonly stale: number
  readonly orphan: number
  /**
   * Number of dead intents replayed in this round. It is a different view from missing/stale/orphan: those describe the
   * index, this describes intents the ledger side gave up on, and the two can be disjoint. Already included in
   * `scheduled`; an entry that is both drifted and dead is scheduled once.
   *
   * Bounded by `deadRepairLimit`, so it is not the total; see `mirabase_projection_outbox_dead_total` for that.
   */
  readonly dead: number
  readonly scheduled: number
  /** Whether dead intents were left for the next round because `deadRepairLimit` was reached. */
  readonly deadTruncated: boolean
  /**
   * Drift counts of the centroid collection. The key is present only when `engine.entryCentroidIndex` is configured
   * (absent, not `undefined`). The top-level `missing/stale/orphan` cover the chunk collection only.
   */
  readonly centroid?: { readonly missing: number; readonly stale: number; readonly orphan: number }
}

/**
 * Default maximum of dead intents replayed per tenant per round, for direct callers (CLI, tests). The periodic sweep
 * passes its own budget (`reconcile-schedule.ts`).
 */
const DEFAULT_DEAD_REPAIR_LIMIT = 500

export type ProjectionReconciliationOptions = {
  /**
   * Shutdown signal. It is not passed to vector index requests: every call already has
   * `AbortSignal.timeout(QDRANT_TIMEOUT_MS)` (`qdrant/transport.ts`), and a second signal would mix timeout and
   * shutdown failures. It is checked between repair jobs so that `stop()` does not wait for thousands of them.
   */
  readonly signal?: AbortSignal
  readonly deadRepairLimit?: number
}

/**
 * Records a replay intent and enqueues its job in one transaction.
 *
 * If they were separate, a crash after the commit and before the enqueue would leave an intent that stays pending with
 * no job, and reconciliation would not converge.
 *
 * Also used by `backfill.ts`.
 */
export async function scheduleRepairJob(
  engine: Engine,
  input: { readonly entryId: string; readonly observedProjectionVersion: number },
): Promise<void> {
  await engine.db.transaction(async (tx) => {
    await realignLedgerWithCurrentVersion(tx, engine.tenant, input.entryId)
    const work = await scheduleProjectionRepair(tx, {
      tenant: engine.tenant,
      entryId: input.entryId,
      observedProjectionVersion: input.observedProjectionVersion,
    })
    await enqueueJob(tx, {
      tenant: engine.tenant,
      entryId: input.entryId,
      versionId: work.workId,
      stage: "projection",
    })
  })
}

/**
 * Realigns a ledger row whose source version is no longer the entry's current version.
 *
 * `scheduleProjectionRepair` replays the ledger as is; if the ledger points at old text (written by a late publish of
 * an old version), every replay reproduces it. If the current version has chunks to project, the row becomes its
 * upsert; if not, it becomes a delete. Only upsert rows are changed: delete intents come from deletion or supersede and
 * do not depend on the current version.
 */
async function realignLedgerWithCurrentVersion(tx: Transaction, tenant: string, entryId: string): Promise<void> {
  const row = await tx.query<{
    readonly source_version_id: string | null
    readonly current_version_id: string | null
    readonly has_chunks: boolean
  }>(
    `SELECT outbox.source_version_id, en.current_version_id,
            EXISTS (SELECT 1 FROM chunks c WHERE c.entry_id = en.id AND c.version_id = en.current_version_id) AS has_chunks
       FROM search_projection_outbox outbox
       JOIN entries en ON en.id = outbox.entry_id AND en.tenant = outbox.tenant
      WHERE outbox.entry_id = $1 AND outbox.tenant = $2 AND outbox.action = 'upsert'`,
    [entryId, tenant],
  )
  const ledger = row.rows[0]
  if (ledger === undefined || ledger.source_version_id === ledger.current_version_id) return
  if (ledger.current_version_id !== null && ledger.has_chunks) {
    await recordProjectionUpsert(tx, { tenant, entryId, sourceVersionId: ledger.current_version_id })
  } else {
    await recordProjectionDelete(tx, { tenant, entryId })
  }
}

/**
 * Reconciles the expected state in PostgreSQL with the actual state of the external index: classifies and counts drift
 * and schedules a replayable repair for each affected entry.
 *
 * Repairs go through the normal write path (outbox intent plus projection job), which already provides retries, leases
 * and fencing. `scheduled` counts entries, not points: an entry's projection is replaced as a whole.
 *
 * Chunks and centroids are reconciled separately and the results united, because the two collections have no shared
 * transaction (`applyProjectionJob` in `worker.ts`) and drift independently. `observedProjectionVersion` is the higher
 * of the two watermarks; with the lower one, the collection at the higher version would reject the repair as a late
 * write.
 *
 * Per-collection drift counts and alerts go through `reportProjectionDrift`.
 */
export async function reconcileSearchProjection(
  engine: Engine,
  options: ProjectionReconciliationOptions = {},
): Promise<ProjectionReconciliationReport> {
  const searchIndex = engine.searchIndex
  if (searchIndex === undefined) throw new SearchIndexUnavailableError()
  // Reading the property once would be narrowed by TypeScript to a constant, and later checks would always be false.
  const aborted = (): boolean => options.signal?.aborted === true

  const drift = await classifyProjectionDrift(engine.db, searchIndex, engine.tenant)
  await reportProjectionDrift(engine.db, { tenant: engine.tenant, collection: "chunk", drift })

  const affected = new Map(drift.affected)
  let centroid: ProjectionReconciliationReport["centroid"]
  const entryCentroidIndex = engine.entryCentroidIndex
  if (entryCentroidIndex !== undefined) {
    const centroidDrift = await classifyCentroidDrift(engine.db, entryCentroidIndex, engine.tenant)
    await reportProjectionDrift(engine.db, { tenant: engine.tenant, collection: "centroid", drift: centroidDrift })
    for (const [entryId, observedProjectionVersion] of centroidDrift.affected) {
      affected.set(entryId, Math.max(affected.get(entryId) ?? 0, observedProjectionVersion))
    }
    centroid = { missing: centroidDrift.missing, stale: centroidDrift.stale, orphan: centroidDrift.orphan }
  }

  // Dead intents are included in the repair, or a projection job that failed all its attempts would stay missing
  // permanently: a dead row can match the index exactly (the job crashed after writing the index and before
  // `markProjectionApplied`), and drift classification would never find it. The watermark is the value already in
  // `affected`, or 0, which replays the ledger version as is.
  //
  // Bounded, because a long provider outage can create thousands of dead rows and each schedules a job. One extra row
  // is fetched to detect a remainder, which is cheaper than a count.
  const deadLimit = options.deadRepairLimit ?? DEFAULT_DEAD_REPAIR_LIMIT
  const deadPage = await listDeadProjectionWork(engine.db, engine.tenant, deadLimit + 1)
  const deadTruncated = deadPage.length > deadLimit
  const dead = deadTruncated ? deadPage.slice(0, deadLimit) : deadPage
  for (const work of dead) {
    affected.set(work.entryId, affected.get(work.entryId) ?? 0)
  }

  // Check the shutdown signal before each repair: a round can schedule thousands, and `stop()` waits for this promise.
  // Repairs already scheduled are not rolled back; they are idempotent replay intents.
  let scheduled = 0
  for (const [entryId, observedProjectionVersion] of affected) {
    if (aborted()) break
    await scheduleRepairJob(engine, { entryId, observedProjectionVersion })
    scheduled += 1
  }
  return {
    missing: drift.missing,
    stale: drift.stale,
    orphan: drift.orphan,
    dead: dead.length,
    deadTruncated,
    scheduled,
    ...(centroid === undefined ? {} : { centroid }),
  }
}

/**
 * Full rebuild: reschedules every intent in the ledger without comparing.
 *
 * Used when the index was replaced, emptied or moved to another provider. Versions are still raised to the index's
 * current watermarks, so a partly populated old index is overwritten.
 *
 * Orphans are not handled: only reconciliation sees points the ledger never recorded.
 */
export async function rebuildSearchProjection(engine: Engine): Promise<{ readonly scheduled: number }> {
  const searchIndex = engine.searchIndex
  if (searchIndex === undefined) throw new SearchIndexUnavailableError()

  const indexed = await searchIndex.listPoints(engine.tenant)
  const watermarks = new Map<string, number>()
  for (const point of indexed) {
    watermarks.set(point.entryId, Math.max(watermarks.get(point.entryId) ?? 0, point.projectionVersion))
  }

  const ledger = await listProjectionLedger(engine.db, engine.tenant)
  for (const work of ledger) {
    await scheduleRepairJob(engine, {
      entryId: work.entryId,
      observedProjectionVersion: watermarks.get(work.entryId) ?? 0,
    })
  }
  return { scheduled: ledger.length }
}

/**
 * Clears the index, then rebuilds it.
 *
 * `clear` deletes only this tenant's points and keeps the watermark table (see `SearchIndex.clear`);
 * `rebuildSearchProjection` then replays the ledger. After the clear `listPoints` is empty and the observed watermarks
 * are 0, so `scheduleProjectionRepair` replays every entry at its ledger version and the rebuilt index holds the same
 * version numbers as before.
 *
 * The centroid collection is cleared too when it is configured, since the two collections drift independently.
 */
export async function clearAndRebuildSearchProjection(engine: Engine): Promise<{ readonly scheduled: number }> {
  const searchIndex = engine.searchIndex
  if (searchIndex === undefined) throw new SearchIndexUnavailableError()

  await searchIndex.clear(engine.tenant)
  if (engine.entryCentroidIndex !== undefined) await engine.entryCentroidIndex.clear(engine.tenant)

  return rebuildSearchProjection(engine)
}
