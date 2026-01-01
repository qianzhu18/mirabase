import type { Engine } from "../engine.js"
import type { AuthContext } from "../access/auth/index.js"
import { distillAvailability } from "./memory-processing.js"
import { readWriteStatuses, type WriteStatus } from "./write-status.js"

/**
 * Adds `status` to a write receipt. It is read fresh on every response and is not stored in the idempotency ledger: the
 * ledger stores the receipt returned by the command (recorded inside the transaction), and this is added in the route
 * afterwards, so a replay also gets the current status, not a permanent `accepted`. Omitted when the version cannot be
 * read at that moment, for example right after another request deleted it.
 */
export async function withWriteStatus<T extends { readonly version_id: string }>(
  engine: Engine, auth: AuthContext, body: T,
): Promise<T & { readonly status?: WriteStatus }> {
  const status = (await readWriteStatuses(engine.db, auth, [body.version_id], distillAvailability(engine))).get(body.version_id)
  return status === undefined ? body : { ...body, status }
}

/** Reads the statuses of a batch of receipts in one query (batch write). */
export async function writeStatusesOf(engine: Engine, auth: AuthContext, versionIds: readonly string[]): Promise<ReadonlyMap<string, WriteStatus>> {
  return versionIds.length === 0 ? new Map() : readWriteStatuses(engine.db, auth, versionIds, distillAvailability(engine))
}

/** A reprocess receipt has only the job id; the version it processes is read from the job row. */
export async function versionOfJob(engine: Engine, auth: AuthContext, jobId: string): Promise<{ readonly versionId: string; readonly spaceId: string | undefined } | undefined> {
  const row = (await engine.db.query<{ readonly version_id: string; readonly space_id: string | null }>(
    `SELECT j.version_id, e.collection_id AS space_id FROM jobs AS j JOIN entries AS e ON e.id = j.entry_id AND e.tenant = j.tenant
      WHERE j.id = $1 AND j.tenant = $2`,
    [jobId, auth.tenant_id],
  )).rows[0]
  return row === undefined ? undefined : { versionId: row.version_id, spaceId: row.space_id ?? undefined }
}
