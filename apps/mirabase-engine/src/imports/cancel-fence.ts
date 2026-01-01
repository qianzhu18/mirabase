import type { Db } from "@mirabase/database"
import { z } from "zod"
import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"
import { spaceOwnerExpression } from "../access/space-access.js"
import { EngineError } from "../engine-error.js"
import {
  CLOUD_IMPORT_COLUMNS, SEALED_CLOUD_IMPORT_SOURCE, importTaskNotFound, lockCloudImportRequest,
  type CloudImportRow,
} from "./cloud-store.js"
import { ImportReceiptScopeSchema } from "./receipt-store.js"

export const CancelImportAttemptSchema = ImportReceiptScopeSchema.omit({ cursor: true, limit: true }).extend({
  manifestSha256: z.string().regex(/^[0-9a-f]{64}$/), total: z.number().int().min(1).max(1_000),
}).strict()
export type CancelImportAttempt = z.infer<typeof CancelImportAttemptSchema>
export const CancelImportAttemptBodySchema = z.object({
  request_key: z.string().min(1).max(256).regex(/^[^\s\u0000-\u001f\u007f]+$/),
  manifest_sha256: z.string().regex(/^[0-9a-f]{64}$/), total: z.number().int().min(1).max(1_000),
}).strict()

/**
 * A missing GET is not proof a timed-out start cannot still commit. Seal the original key
 * under the same transaction lock as start before the App releases any unaccepted quota.
 * The fence stores only scope/hash/count; never the original URL, payload or credentials.
 */
export async function sealPrivateImportAttempt(db: Db, value: CancelImportAttempt): Promise<void> {
  const input = CancelImportAttemptSchema.parse(value)
  await db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, input.tenantId)
    await lockCloudImportRequest(tx, input.tenantId, input.principalId, input.requestKey)
    // Same Space -> run order as an accepting writer. Deleted Spaces may be cancelled,
    // but a workload cannot create fences against another owner's Space.
    const owned = await tx.query(
      `SELECT id FROM collections c WHERE tenant = $1 AND id = $2
        AND ${spaceOwnerExpression("c")} = $3 FOR SHARE`,
      [input.tenantId, input.spaceId, input.principalId],
    )
    if (owned.rows.length !== 1) importTaskNotFound()
    const existing = (await tx.query<CloudImportRow>(
      `SELECT ${CLOUD_IMPORT_COLUMNS} FROM import_runs
        WHERE tenant = $1 AND principal_id = $2 AND cloud_idempotency_key = $3 FOR UPDATE`,
      [input.tenantId, input.principalId, input.requestKey],
    )).rows[0]
    if (existing === undefined) {
      await tx.query(
        `INSERT INTO import_runs (id, tenant, source_kind, principal_id, library_id, cloud_import_kind,
          cloud_idempotency_key, cloud_input_hash, total_items, status, cancel_requested)
          VALUES ($1,$2,$3,$4,$5,'urls',$6,$7,$8,'cancelled',true)`,
        [`imp_${crypto.randomUUID()}`, input.tenantId, SEALED_CLOUD_IMPORT_SOURCE, input.principalId,
          input.spaceId, input.requestKey, input.manifestSha256, input.total],
      )
      return
    }
    if (existing.library_id !== input.spaceId || existing.cloud_import_kind !== "urls") importTaskNotFound()
    if (existing.cloud_input_hash !== input.manifestSha256 || existing.total_items !== input.total) {
      throw new EngineError("conflict", 409, "Import cancellation manifest does not match the accepted attempt")
    }
    if (existing.source_kind !== SEALED_CLOUD_IMPORT_SOURCE) {
      const counts = (await tx.query<{ readonly total: number; readonly accepted: number }>(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE status IN ('succeeded','skipped'))::int AS accepted
          FROM import_items WHERE tenant = $1 AND run_id = $2`, [input.tenantId, existing.id],
      )).rows[0]
      const accepted = existing.completed_items + existing.skipped_items
      if (counts === undefined || existing.total_items - counts.total !== accepted - counts.accepted) {
        throw new EngineError("internal_error", 500, "Import acceptance checkpoint counts unavailable")
      }
    }
    await tx.query(
      `UPDATE import_runs SET source_kind = $3, cancel_requested = true, status = 'cancelled', updated_at = now()
        WHERE tenant = $1 AND id = $2`, [input.tenantId, existing.id, SEALED_CLOUD_IMPORT_SOURCE],
    )
    await tx.query(
      `UPDATE import_items SET status = 'pending', claim_token = NULL, claimed_at = NULL, updated_at = now()
        WHERE tenant = $1 AND run_id = $2 AND status = 'processing'`, [input.tenantId, existing.id],
    )
  })
}
