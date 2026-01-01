import { createHash } from "node:crypto"
import type { Queryable, Transaction } from "@mirabase/database"
import { z } from "zod"
import { EngineError } from "../engine-error.js"
import { acquireAdvisoryXactLock } from "../db/advisory-lock.js"

type ImportIdentity = {
  readonly tenant_id: string
  readonly principal_id: string
  readonly delegation?: {
    readonly grant_id: string; readonly grant_version: number
    readonly actions: readonly string[]; readonly space_ids: readonly string[]
  }
}
export type CloudImportSummary = {
  readonly task_id: string
  readonly status: "queued" | "running" | "completed" | "cancelled" | "failed"
  readonly total: number; readonly accepted: number; readonly failed: number; readonly pending: number
  readonly proposed?: number
  readonly processing: number; readonly published: number; readonly processing_failed: number
}

export const StoredImportDelegationSchema = z.object({
  grantId: z.string().min(1).max(256), grantVersion: z.number().int().nonnegative(),
  actions: z.array(z.enum(["read", "recall", "write", "manage", "memory.candidate", "memory.confirm"])).max(6),
  spaceIds: z.array(z.string().min(1).max(256)).max(1_000),
}).strict()

export type CloudImportRow = {
  readonly id: string
  readonly tenant: string
  readonly source_kind: string
  readonly principal_id: string
  readonly library_id: string
  readonly cloud_import_kind: "urls" | "uploads"
  readonly cloud_input_hash: string
  readonly cloud_delegation: unknown
  readonly manifest_ref: string | null
  readonly status: CloudImportSummary["status"]
  readonly cancel_requested: boolean
  readonly total_items: number
  readonly completed_items: number
  readonly failed_items: number
  readonly skipped_items: number
}

export const CLOUD_IMPORT_COLUMNS = `id, tenant, source_kind, principal_id, library_id, cloud_import_kind,
  cloud_input_hash, cloud_delegation, manifest_ref, status, cancel_requested,
  total_items, completed_items, failed_items, skipped_items`

export function importTaskNotFound(): never {
  throw new EngineError("not_found", 404, "Import task not found", "task_id")
}

export function importFingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

export async function readImportSummary(db: Queryable, row: CloudImportRow): Promise<CloudImportSummary> {
  const accepted = row.completed_items + row.skipped_items
  const result = await db.query<{ readonly proposed: number; readonly published: number; readonly processing_failed: number; readonly item_count: number }>(
    `SELECT count(*) FILTER (WHERE v.index_state = 'held')::int AS proposed, count(*)::int AS item_count, count(*) FILTER (WHERE v.status = 'published')::int AS published,
      count(*) FILTER (WHERE v.id IS NULL OR v.status IN ('failed','no_recallable_content'))::int AS processing_failed
      FROM import_items i LEFT JOIN versions v ON v.entry_id = i.entry_id AND v.id = (i.metadata->>'version_id')
      WHERE i.tenant = $1 AND i.run_id = $2 AND i.status IN ('succeeded','skipped')`,
    [row.tenant, row.id],
  )
  const proposed = result.rows[0]?.proposed ?? 0
  const published = result.rows[0]?.published ?? 0
  const materialized = result.rows[0]?.item_count ?? 0
  if (materialized > accepted) throw new EngineError("internal_error", 500, "Import acceptance counters unavailable")
  const processingFailed = (result.rows[0]?.processing_failed ?? 0) + accepted - materialized
  return {
    task_id: row.id, status: row.status, total: row.total_items,
    accepted, failed: row.failed_items, pending: row.total_items - accepted - row.failed_items,
    published, processing_failed: processingFailed, processing: accepted - published - processingFailed - proposed,
    ...(proposed === 0 ? {} : { proposed }),
  }
}

export async function findOwnedImport(
  db: Queryable, auth: ImportIdentity, ref: { readonly taskId: string } | { readonly manifestRef: string },
): Promise<CloudImportRow> {
  const [column, value] = "taskId" in ref ? ["id", ref.taskId] : ["manifest_ref", ref.manifestRef]
  const result = await db.query<CloudImportRow>(
    `SELECT ${CLOUD_IMPORT_COLUMNS} FROM import_runs
      WHERE tenant = $1 AND principal_id = $2 AND ${column} = $3`,
    [auth.tenant_id, auth.principal_id, value],
  )
  return result.rows[0] ?? importTaskNotFound()
}

export type CloudImportSeed = {
  readonly id: string
  readonly spaceId: string
  readonly kind: "urls" | "uploads"
  readonly key: string
  readonly fingerprint: string
  readonly manifestRef?: string
  readonly itemCount: number
}

/**
 * Must be called after the owner/Space authorization lock. The unique index resolves concurrent inserts with the same
 * key.
 */
export async function insertCloudImport(
  tx: Transaction, auth: ImportIdentity, seed: CloudImportSeed,
): Promise<{ readonly row: CloudImportRow; readonly created: boolean }> {
  const delegation = auth.delegation
  const stored = delegation === undefined ? null : {
    grantId: delegation.grant_id, grantVersion: delegation.grant_version,
    actions: delegation.actions, spaceIds: delegation.space_ids,
  }
  const inserted = await tx.query<CloudImportRow>(
    `INSERT INTO import_runs (id, tenant, source_kind, principal_id, library_id,
      cloud_import_kind, cloud_idempotency_key, cloud_input_hash, cloud_delegation,
      manifest_ref, total_items, completed_items, status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13)
      ON CONFLICT (tenant, principal_id, cloud_idempotency_key) WHERE principal_id IS NOT NULL DO NOTHING
      RETURNING ${CLOUD_IMPORT_COLUMNS}`,
    [seed.id, auth.tenant_id, seed.kind === "urls" ? "webpage" : "upload",
      auth.principal_id, seed.spaceId, seed.kind, seed.key, seed.fingerprint,
      stored === null ? null : JSON.stringify(stored), seed.manifestRef ?? null, seed.itemCount,
      seed.kind === "uploads" ? seed.itemCount : 0, seed.kind === "uploads" ? "completed" : "queued"],
  )
  const created = inserted.rows[0]
  if (created !== undefined) return { row: created, created: true }
  const existing = await tx.query<CloudImportRow>(
    `SELECT ${CLOUD_IMPORT_COLUMNS} FROM import_runs
      WHERE tenant = $1 AND principal_id = $2 AND cloud_idempotency_key = $3`,
    [auth.tenant_id, auth.principal_id, seed.key],
  )
  const row = existing.rows[0]
  if (row === undefined) throw new EngineError("internal_error", 500, "Import idempotency row disappeared")
  if (row.cloud_input_hash !== seed.fingerprint || row.library_id !== seed.spaceId || row.cloud_import_kind !== seed.kind) {
    throw new EngineError("conflict", 409, "Import idempotency key was used with a different manifest", "idempotency_key")
  }
  return { row, created: false }
}

/** A workload-sealed attempt may never be retried after the App released unaccepted quota. */
export const SEALED_CLOUD_IMPORT_SOURCE = "sealed_cloud_url_import"
export function lockCloudImportRequest(tx: Transaction, tenant: string, principal: string, key: string): Promise<void> {
  return acquireAdvisoryXactLock(tx, ["cloud-import-request", tenant, principal, key])
}
