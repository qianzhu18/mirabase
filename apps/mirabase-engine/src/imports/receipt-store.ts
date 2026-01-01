import type { Db } from "@mirabase/database"
import { z } from "zod"
import { EngineError } from "../engine-error.js"
import { CLOUD_IMPORT_COLUMNS, SEALED_CLOUD_IMPORT_SOURCE, importTaskNotFound, readImportSummary, type CloudImportRow } from "./cloud-store.js"

const ID = z.string().min(1).max(256).regex(/^[^\s\u0000-\u001f\u007f]+$/)
export const ImportReceiptScopeSchema = z.object({
  tenantId: ID, principalId: ID, spaceId: ID, requestKey: ID,
  cursor: z.number().int().min(0).max(1_000).default(0),
  limit: z.number().int().min(1).max(100).default(100),
}).strict()
export type ImportReceiptScope = z.input<typeof ImportReceiptScopeSchema>

const Summary = z.object({
  task_id: ID, status: z.enum(["queued", "running", "completed", "cancelled", "failed"]),
  total: z.number().int().min(1).max(1_000), accepted: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(), pending: z.number().int().nonnegative(),
  processing: z.number().int().nonnegative(), published: z.number().int().nonnegative(), processing_failed: z.number().int().nonnegative(),
}).strict()
export const PrivateImportReceiptPageSchema = z.object({
  operation: z.literal("imports.receipts"), tenant_id: ID, principal_id: ID, space_id: ID, task_id: ID,
  source_kind: z.enum(["urls", "uploads"]), manifest_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  summary: Summary,
  receipts: z.array(z.object({
    position: z.number().int().min(0).max(999), status: z.enum(["pending", "processing", "accepted", "accepted_purged", "rejected"]),
    entry_id: ID.nullable(), version_id: ID.nullable(), entry_present: z.boolean(),
  }).strict()).max(100),
  next_cursor: z.number().int().min(1).max(1_000).optional(),
}).strict()
export type PrivateImportReceiptPage = z.infer<typeof PrivateImportReceiptPageSchema>

/** Workload-only bookkeeping. Scope is the immutable task owner/Space, never user-supplied entry IDs. */
export async function readPrivateImportReceipts(db: Db, value: ImportReceiptScope): Promise<PrivateImportReceiptPage> {
  const input = ImportReceiptScopeSchema.parse(value)
  return db.transaction(async (tx) => {
    const run = (await tx.query<CloudImportRow>(
      `SELECT ${CLOUD_IMPORT_COLUMNS} FROM import_runs
        WHERE tenant = $1 AND principal_id = $2 AND library_id = $3 AND cloud_idempotency_key = $4 FOR SHARE`,
      [input.tenantId, input.principalId, input.spaceId, input.requestKey],
    )).rows[0] ?? importTaskNotFound()
    const summary = await readImportSummary(tx, run)
    const counts = (await tx.query<{ readonly total: number; readonly accepted: number }>(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE status IN ('succeeded','skipped'))::int AS accepted
        FROM import_items WHERE tenant = $1 AND run_id = $2`, [input.tenantId, run.id],
    )).rows[0]
    // Physical purge deletes content-bearing import_items. Only accepted rows can have
    // an entry_id and be removed that way; immutable run counters prove those positions.
    const emptyFence = run.source_kind === SEALED_CLOUD_IMPORT_SOURCE && run.cancel_requested
      && run.status === "cancelled" && summary.accepted === 0 && summary.failed === 0 && counts?.total === 0
    if (counts === undefined || (!emptyFence && run.total_items - counts.total !== summary.accepted - counts.accepted)
      || counts.total > run.total_items || counts.accepted > summary.accepted) {
      throw new EngineError("internal_error", 500, "Import acceptance checkpoint counts unavailable")
    }
    const page = await tx.query<{
      readonly position: number; readonly status: string | null; readonly entry_id: string | null
      readonly version_id: string | null; readonly entry_present: boolean
    }>(
      `SELECT positions.position, i.status, i.entry_id, i.metadata->>'version_id' AS version_id,
        (e.id IS NOT NULL AND e.deleted = FALSE) AS entry_present
        FROM generate_series(0, $5::int - 1) AS positions(position)
        LEFT JOIN import_items i ON i.tenant = $1 AND i.run_id = $2 AND i.position = positions.position
        LEFT JOIN entries e ON e.tenant = i.tenant AND e.id = i.entry_id
        WHERE positions.position >= $3 ORDER BY positions.position LIMIT $4`,
      [input.tenantId, run.id, input.cursor, input.limit + 1, run.total_items],
    )
    const visible = page.rows.slice(0, input.limit)
    const receipts = visible.map((row) => {
      if (row.status === null) return { position: row.position, status: emptyFence ? "pending" as const : "accepted_purged" as const,
        entry_id: null, version_id: null, entry_present: false }
      const accepted = row.status === "succeeded" || row.status === "skipped"
      if (accepted && (row.entry_id === null || row.version_id === null)) {
        // Missing immutable acceptance identity cannot become a successful billing receipt.
        throw new EngineError("internal_error", 500, "Import acceptance identity unavailable")
      }
      const status = accepted ? "accepted" as const : row.status === "failed" ? "rejected" as const
        : row.status === "processing" ? "processing" as const : "pending" as const
      return { position: row.position, status, entry_id: accepted ? row.entry_id : null,
        version_id: accepted ? row.version_id : null, entry_present: accepted && row.entry_present }
    })
    const last = visible.at(-1)
    return PrivateImportReceiptPageSchema.parse({
      operation: "imports.receipts", tenant_id: run.tenant, principal_id: run.principal_id,
      space_id: run.library_id, task_id: run.id, source_kind: run.cloud_import_kind,
      manifest_sha256: run.cloud_input_hash, summary, receipts,
      ...(page.rows.length > input.limit && last !== undefined ? { next_cursor: last.position + 1 } : {}),
    })
  })
}
