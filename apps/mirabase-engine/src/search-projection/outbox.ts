import { z } from "zod"

import type { Queryable, Transaction } from "@mirabase/database"
import { acquireAdvisoryXactLock } from "../db/advisory-lock.js"
import { hashParts } from "../processing/lineage-hash.js"

// The outbox upserts end with `WHERE search_projection_outbox.tenant = EXCLUDED.tenant`: entry ids are global, but a row
// of another tenant is never taken over.

type ProjectionWorkBase = {
  readonly workId: string
  readonly tenant: string
  readonly entryId: string
  readonly projectionVersion: number
  /**
   * `dead` means the projection job for this intent used up `MAX_JOB_ATTEMPTS`. It is not terminal: reconciliation
   * replays dead rows, see `listDeadProjectionWork`.
   */
  readonly status: "pending" | "applied" | "dead"
}

export type ProjectionWork =
  | (ProjectionWorkBase & { readonly action: "upsert"; readonly sourceVersionId: string })
  | (ProjectionWorkBase & { readonly action: "delete"; readonly sourceVersionId: null })

type ProjectionWorkRow = {
  readonly work_id: string
  readonly tenant: string
  readonly entry_id: string
  readonly source_version_id: string | null
  readonly projection_version: string
  readonly action: ProjectionWork["action"]
  readonly status: ProjectionWork["status"]
}

type DesiredProjection = {
  readonly tenant: string
  readonly entryId: string
  readonly sourceVersionId: string | null
  readonly action: ProjectionWork["action"]
}

const ProjectionVersionSchema = z.coerce.number().int().positive().safe()

const PROJECTION_WORK_COLUMNS = `work_id, tenant, entry_id, source_version_id,
            projection_version::text, action, status`

/**
 * The work id is derived from (tenant, entry, projection version), so writing the same intent twice yields the same id
 * and `ON CONFLICT DO NOTHING` prevents a duplicate job.
 */
function projectionWorkId(tenant: string, entryId: string, projectionVersion: number): string {
  return `prw_${hashParts([tenant, entryId, projectionVersion]).slice(0, 32)}`
}

function toProjectionWork(row: ProjectionWorkRow): ProjectionWork {
  const base: ProjectionWorkBase = {
    workId: row.work_id,
    tenant: row.tenant,
    entryId: row.entry_id,
    projectionVersion: ProjectionVersionSchema.parse(row.projection_version),
    status: row.status,
  }
  switch (row.action) {
    case "upsert":
      if (row.source_version_id === null) throw new TypeError("upsert projection work has no source version")
      return { ...base, action: "upsert", sourceVersionId: row.source_version_id }
    case "delete":
      if (row.source_version_id !== null) throw new TypeError("delete projection work retained a source version")
      return { ...base, action: "delete", sourceVersionId: null }
    default: {
      const unreachable: never = row.action
      return unreachable
    }
  }
}

async function recordDesiredProjection(tx: Transaction, desired: DesiredProjection): Promise<ProjectionWork> {
  // A first write has no outbox row to lock. The transaction-level advisory lock covers read, increment and write, so
  // concurrent first writes do not both take `projection_version` 1.
  await acquireAdvisoryXactLock(tx, ["search-projection", desired.tenant, desired.entryId])
  const existing = await tx.query<ProjectionWorkRow>(
    `SELECT ${PROJECTION_WORK_COLUMNS}
       FROM search_projection_outbox
      WHERE entry_id = $1
      FOR UPDATE`,
    [desired.entryId],
  )
  const current = existing.rows[0]
  if (
    current !== undefined
    && current.action === desired.action
    && current.source_version_id === desired.sourceVersionId
  ) {
    return toProjectionWork(current)
  }

  const projectionVersion = current === undefined
    ? 1
    : ProjectionVersionSchema.parse(current.projection_version) + 1
  const workId = projectionWorkId(desired.tenant, desired.entryId, projectionVersion)
  const written = await tx.query<ProjectionWorkRow>(
    `INSERT INTO search_projection_outbox (
       entry_id, tenant, work_id, source_version_id, projection_version, action
     )
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (entry_id) DO UPDATE SET
       work_id = EXCLUDED.work_id,
       source_version_id = EXCLUDED.source_version_id,
       projection_version = EXCLUDED.projection_version,
       action = EXCLUDED.action,
       status = 'pending',
       applied_at = NULL,
       updated_at = now()
     WHERE search_projection_outbox.tenant = EXCLUDED.tenant
     RETURNING ${PROJECTION_WORK_COLUMNS}`,
    [desired.entryId, desired.tenant, workId, desired.sourceVersionId, projectionVersion, desired.action],
  )
  return requireWrittenWork(written)
}

function requireWrittenWork(written: { readonly rows: readonly ProjectionWorkRow[] }): ProjectionWork {
  const row = written.rows[0]
  if (row === undefined) throw new TypeError("projection outbox write returned no row")
  return toProjectionWork(row)
}

export function recordProjectionUpsert(
  tx: Transaction,
  input: { readonly tenant: string; readonly entryId: string; readonly sourceVersionId: string },
): Promise<ProjectionWork> {
  return recordDesiredProjection(tx, { ...input, action: "upsert" })
}

export function recordProjectionDelete(
  tx: Transaction,
  input: { readonly tenant: string; readonly entryId: string },
): Promise<ProjectionWork> {
  return recordDesiredProjection(tx, { ...input, sourceVersionId: null, action: "delete" })
}

/**
 * Set form of `recordProjectionPayloadChange`, used when a directory of up to 1000 nodes is moved while the Space lock
 * is held.
 *
 * Only rows that already have an upsert intent and are still retrievable are touched. An entry without an intent is
 * unpublished and reads the new path at publish; a delete intent stays as it is. No advisory lock is needed: that lock
 * guards first writes, and row locks suffice for existing rows. A concurrent `FOR UPDATE` queues behind this statement
 * and reads the bumped version.
 *
 * `ORDER BY` fixes the lock order.
 */
export async function recordProjectionPayloadChanges(
  tx: Transaction,
  input: { readonly tenant: string; readonly entryIds: readonly string[] },
): Promise<readonly ProjectionWork[]> {
  const rows = await tx.query<{ readonly entry_id: string; readonly source_version_id: string; readonly projection_version: string }>(
    `SELECT outbox.entry_id, en.current_version_id AS source_version_id, outbox.projection_version::text
       FROM search_projection_outbox outbox
       JOIN entries en ON en.id = outbox.entry_id AND en.tenant = outbox.tenant
      WHERE outbox.tenant = $1 AND outbox.entry_id = ANY($2::text[]) AND outbox.action = 'upsert'
        AND en.deleted = FALSE AND en.superseded_by IS NULL AND en.current_version_id IS NOT NULL
      ORDER BY outbox.entry_id
      FOR UPDATE OF outbox`,
    [input.tenant, [...input.entryIds]],
  )
  if (rows.rows.length === 0) return []
  const versions = rows.rows.map((row) => ProjectionVersionSchema.parse(row.projection_version) + 1)
  const written = await tx.query<ProjectionWorkRow>(
    `UPDATE search_projection_outbox outbox
        SET work_id = item.work_id, source_version_id = item.source_version_id,
            projection_version = item.projection_version, status = 'pending', applied_at = NULL, updated_at = now()
       FROM unnest($1::text[], $2::text[], $3::text[], $4::bigint[])
         AS item(entry_id, work_id, source_version_id, projection_version)
      WHERE outbox.entry_id = item.entry_id
      RETURNING outbox.work_id, outbox.tenant, outbox.entry_id, outbox.source_version_id,
                outbox.projection_version::text, outbox.action, outbox.status`,
    [
      rows.rows.map((row) => row.entry_id),
      rows.rows.map((row, index) => projectionWorkId(input.tenant, row.entry_id, versions[index] ?? 0)),
      rows.rows.map((row) => row.source_version_id),
      versions,
    ],
  )
  return written.rows.map(toProjectionWork)
}

/**
 * Records a reprojection intent with a bumped version when the filter payload changed but the source version did not.
 *
 * `recordProjectionUpsert` returns the existing row when (action, source_version_id) is unchanged, because the same
 * source version implies the same content. The payload (tier, library, source type, language, tags, time) changes
 * independently of versions. The bump is required: the port contract treats the same version as a convergent replay of
 * identical content, so an adapter may skip it and the new payload would never be written. `scheduleProjectionRepair`
 * deliberately does not bump, because the expected content is unchanged there.
 *
 * A payload change never revives an entry that is not retrievable. If the entry is deleted, superseded or gone, the
 * intent becomes a delete; an existing delete is returned unchanged.
 *
 * The retrievable state is read after the advisory lock is taken. Writes that remove an entry from the retrievable set
 * update the `entries` row first and then record the delete intent under the same lock in the same transaction. Under
 * READ COMMITTED, either this read sees that write committed, or that write later overwrites this upsert; the ledger
 * ends on delete either way.
 */
export async function recordProjectionPayloadChange(
  tx: Transaction,
  input: { readonly tenant: string; readonly entryId: string; readonly sourceVersionId: string },
): Promise<ProjectionWork> {
  await acquireAdvisoryXactLock(tx, ["search-projection", input.tenant, input.entryId])
  const existing = await tx.query<ProjectionWorkRow>(
    `SELECT ${PROJECTION_WORK_COLUMNS}
       FROM search_projection_outbox
      WHERE entry_id = $1
      FOR UPDATE`,
    [input.entryId],
  )
  const current = existing.rows[0]
  const entry = await tx.query<{ readonly recallable: boolean }>(
    `SELECT (deleted = FALSE AND superseded_by IS NULL) AS recallable
       FROM entries
      WHERE id = $1 AND tenant = $2`,
    [input.entryId, input.tenant],
  )
  if (entry.rows[0]?.recallable !== true) {
    if (current?.action === "delete") return toProjectionWork(current)
    return recordDesiredProjection(tx, {
      tenant: input.tenant,
      entryId: input.entryId,
      sourceVersionId: null,
      action: "delete",
    })
  }
  const projectionVersion = current === undefined
    ? 1
    : ProjectionVersionSchema.parse(current.projection_version) + 1
  const workId = projectionWorkId(input.tenant, input.entryId, projectionVersion)
  const written = await tx.query<ProjectionWorkRow>(
    `INSERT INTO search_projection_outbox (
       entry_id, tenant, work_id, source_version_id, projection_version, action
     )
     VALUES ($1, $2, $3, $4, $5, 'upsert')
     ON CONFLICT (entry_id) DO UPDATE SET
       work_id = EXCLUDED.work_id,
       source_version_id = EXCLUDED.source_version_id,
       projection_version = EXCLUDED.projection_version,
       action = EXCLUDED.action,
       status = 'pending',
       applied_at = NULL,
       updated_at = now()
     WHERE search_projection_outbox.tenant = EXCLUDED.tenant
     RETURNING ${PROJECTION_WORK_COLUMNS}`,
    [input.entryId, input.tenant, workId, input.sourceVersionId, projectionVersion],
  )
  return requireWrittenWork(written)
}

export async function loadProjectionWork(db: Queryable, workId: string): Promise<ProjectionWork | undefined> {
  const result = await db.query<ProjectionWorkRow>(
    `SELECT ${PROJECTION_WORK_COLUMNS}
       FROM search_projection_outbox
      WHERE work_id = $1`,
    [workId],
  )
  const row = result.rows[0]
  return row === undefined ? undefined : toProjectionWork(row)
}

/** Lists all current projection intents of a tenant: the state the database expects the index to have. */
export async function listProjectionLedger(db: Queryable, tenant: string): Promise<readonly ProjectionWork[]> {
  const result = await db.query<ProjectionWorkRow>(
    `SELECT ${PROJECTION_WORK_COLUMNS}
       FROM search_projection_outbox
      WHERE tenant = $1
      ORDER BY entry_id`,
    [tenant],
  )
  return result.rows.map(toProjectionWork)
}

/**
 * Paged form of `listProjectionLedger`, keyed by `entry_id > $after`. The cursor uses the same sort key as
 * `search_projection_backfill_checkpoint`, which makes the backfill in `backfill.ts` resumable.
 */
export async function listProjectionLedgerPage(
  db: Queryable,
  tenant: string,
  page: { readonly after: string | undefined; readonly limit: number },
): Promise<readonly ProjectionWork[]> {
  const result =
    page.after === undefined
      ? await db.query<ProjectionWorkRow>(
          `SELECT ${PROJECTION_WORK_COLUMNS}
             FROM search_projection_outbox
            WHERE tenant = $1
            ORDER BY entry_id
            LIMIT $2`,
          [tenant, page.limit],
        )
      : await db.query<ProjectionWorkRow>(
          `SELECT ${PROJECTION_WORK_COLUMNS}
             FROM search_projection_outbox
            WHERE tenant = $1 AND entry_id > $2
            ORDER BY entry_id
            LIMIT $3`,
          [tenant, page.after, page.limit],
        )
  return result.rows.map(toProjectionWork)
}

/**
 * Marks the projection intent of an entry as pending again so that reconciliation or a rebuild can replay it.
 *
 * `observedProjectionVersion` is the current watermark of the external index: the highest projection version among the
 * entry's points, or 0 when it has none.
 *
 * - When the ledger version is not below the watermark, the intent is replayed in place without a bump. A bump would
 *   create a new round on every reconciliation and never converge.
 * - When the watermark is higher, the ledger is raised to it; lower writes are rejected by the adapter as late writes.
 *
 * If the ledger has no row for the entry, a delete intent is added: the index holds an id the database does not know.
 * This requires `entry_id` to have no foreign key (migration 0025).
 */
export async function scheduleProjectionRepair(
  tx: Transaction,
  input: {
    readonly tenant: string
    readonly entryId: string
    readonly observedProjectionVersion: number
  },
): Promise<ProjectionWork> {
  await acquireAdvisoryXactLock(tx, ["search-projection", input.tenant, input.entryId])
  const existing = await tx.query<ProjectionWorkRow>(
    `SELECT ${PROJECTION_WORK_COLUMNS}
       FROM search_projection_outbox
      WHERE entry_id = $1
      FOR UPDATE`,
    [input.entryId],
  )
  const current = existing.rows[0]
  if (current === undefined) {
    // CHECK (projection_version > 0): start at 1 when the index watermark is 0.
    const projectionVersion = Math.max(input.observedProjectionVersion, 1)
    // ON CONFLICT backs up the check-then-insert and is nearly unreachable under the advisory lock. A conflict means a
    // concurrent writer just recorded an intent for this entry, so the orphan conclusion is stale: adopt that intent
    // and mark it pending instead of overwriting it with a delete.
    const written = await tx.query<ProjectionWorkRow>(
      `INSERT INTO search_projection_outbox (
         entry_id, tenant, work_id, source_version_id, projection_version, action
       )
       VALUES ($1, $2, $3, NULL, $4, 'delete')
       ON CONFLICT (entry_id) DO UPDATE SET
         status = 'pending',
         applied_at = NULL,
         updated_at = now()
       WHERE search_projection_outbox.tenant = EXCLUDED.tenant
       RETURNING ${PROJECTION_WORK_COLUMNS}`,
      [input.entryId, input.tenant, projectionWorkId(input.tenant, input.entryId, projectionVersion), projectionVersion],
    )
    return requireWrittenWork(written)
  }

  const currentVersion = ProjectionVersionSchema.parse(current.projection_version)
  const projectionVersion = Math.max(currentVersion, input.observedProjectionVersion)
  const written = await tx.query<ProjectionWorkRow>(
    `UPDATE search_projection_outbox
        SET work_id = $2,
            projection_version = $3,
            status = 'pending',
            applied_at = NULL,
            updated_at = now()
      WHERE entry_id = $1
      RETURNING ${PROJECTION_WORK_COLUMNS}`,
    [input.entryId, projectionWorkId(input.tenant, input.entryId, projectionVersion), projectionVersion],
  )
  return requireWrittenWork(written)
}

/**
 * Lists the dead intents of a tenant.
 *
 * Reconciliation uses this to replay them: a dead row can match the index exactly (the job crashed after writing the
 * index and before `markProjectionApplied`), so drift classification never finds it. Replay is idempotent.
 *
 * `limit` is required because a long provider outage can produce thousands of dead rows and the caller schedules one
 * job for each. Rows are ordered by `entry_id` so that batches are reproducible and no row is starved.
 */
export async function listDeadProjectionWork(
  db: Queryable,
  tenant: string,
  limit: number,
): Promise<readonly ProjectionWork[]> {
  const result = await db.query<ProjectionWorkRow>(
    `SELECT ${PROJECTION_WORK_COLUMNS}
       FROM search_projection_outbox
      WHERE tenant = $1 AND status = 'dead'
      ORDER BY entry_id
      LIMIT $2`,
    [tenant, limit],
  )
  return result.rows.map(toProjectionWork)
}

/**
 * Tries to lock an outbox row without waiting. Bulk lease reclaim already holds locks on other entries and must not
 * wait for an outbox row held by a publish transaction. A missing intent needs no lock.
 */
export async function tryLockProjectionWork(tx: Transaction, workId: string): Promise<boolean> {
  const result = await tx.query<{ readonly available: boolean }>(
    `WITH observed AS MATERIALIZED (
       SELECT work_id FROM search_projection_outbox WHERE work_id = $1
     ), locked AS (
       SELECT work_id FROM search_projection_outbox WHERE work_id = $1 FOR UPDATE SKIP LOCKED
     )
     SELECT NOT EXISTS (SELECT 1 FROM observed) OR EXISTS (SELECT 1 FROM locked) AS available`,
    [workId],
  )
  return result.rows[0]?.available === true
}

/**
 * Marks an intent as dead. Only `pending` rows qualify: an `applied` row has already landed, and a repeated call must
 * not refresh `updated_at`, which records how long the intent has been dead. Returns whether a row changed.
 */
export async function deadLetterProjectionWork(tx: Transaction, workId: string): Promise<boolean> {
  const result = await tx.query<{ readonly entry_id: string }>(
    `UPDATE search_projection_outbox
        SET status = 'dead', updated_at = now()
      WHERE work_id = $1 AND status = 'pending'
      RETURNING entry_id`,
    [workId],
  )
  return result.rows[0] !== undefined
}

export async function markProjectionApplied(
  tx: Transaction,
  input: { readonly workId: string; readonly projectionVersion: number },
): Promise<boolean> {
  const result = await tx.query<{ readonly work_id: string }>(
    `UPDATE search_projection_outbox
        SET status = 'applied', applied_at = now(), updated_at = now()
      WHERE work_id = $1 AND projection_version = $2
      RETURNING work_id`,
    [input.workId, input.projectionVersion],
  )
  return result.rows[0] !== undefined
}
