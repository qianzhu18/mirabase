import type { Transaction } from "@mirabase/database"

import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import type { ImportTier } from "./contract.js"

export const IMPORT_ITEM_LEASE_SECONDS = 300

export type ImportItemReceipt = {
  readonly position: number
  readonly external_id: string
  readonly content_hash: string
  readonly tier: ImportTier
  readonly status: "pending" | "processing" | "succeeded" | "skipped" | "failed"
  readonly attempt_count: number
  readonly entry_id: string | null
  readonly error_code: string | null
  readonly error_message: string | null
  readonly metadata: Readonly<Record<string, unknown>>
  readonly occurred_at: string | null
  readonly canonical_url: string | null
}

export type ImportRunReceipt = {
  readonly run_id: string
  readonly source_kind: string
  readonly status: "queued" | "running" | "completed" | "cancelled" | "failed"
  readonly cancel_requested: boolean
  readonly total_items: number
  readonly completed_items: number
  readonly failed_items: number
  readonly skipped_items: number
  readonly checkpoint_position: number
  readonly items: readonly ImportItemReceipt[]
}

export type ImportRunRow = Omit<ImportRunReceipt, "run_id" | "items"> & { readonly id: string }
export type ImportRunIdentity = Pick<ImportRunRow, "id" | "source_kind">
export type ImportItemRow = ImportItemReceipt & {
  readonly payload: unknown
  readonly claim_token: string
}

export type ImportItemLease = {
  readonly tenant: string
  readonly runId: string
  readonly position: number
  readonly claimToken: string
}

export type ImportItemCheckpoint = ImportItemLease & {
  readonly status: "succeeded" | "skipped" | "failed"
  readonly entryId?: string
  readonly error?: { readonly code: string; readonly message: string }
}

export async function prepareImportRun(engine: Engine, runId: string): Promise<ImportRunIdentity> {
  return engine.db.transaction(async (tx) => {
    const authorized = await tx.query<ImportRunIdentity>(
      `SELECT id, source_kind
         FROM import_runs
        WHERE tenant = $1 AND id = $2 AND principal_id IS NULL
        FOR UPDATE`,
      [engine.tenant, runId],
    )
    const run = authorized.rows[0]
    if (run === undefined) throw new EngineError("not_found", 404, "import run not found", "run_id")
    await tx.query(
      `UPDATE import_items
          SET status = 'pending', claim_token = NULL, claimed_at = NULL, updated_at = now()
        WHERE tenant = $1 AND run_id = $2 AND status = 'processing'
          AND claimed_at <= clock_timestamp() - ($3 || ' seconds')::interval`,
      [engine.tenant, runId, String(IMPORT_ITEM_LEASE_SECONDS)],
    )
    await tx.query(
      `UPDATE import_runs
          SET status = 'running', cancel_requested = FALSE, updated_at = now()
        WHERE tenant = $1 AND id = $2 AND status IN ('queued', 'running', 'cancelled', 'failed')`,
      [engine.tenant, runId],
    )
    return run
  })
}

export async function claimImportItem(
  engine: Engine,
  input: { readonly runId: string; readonly claimToken: string },
): Promise<ImportItemRow | undefined> {
  return engine.db.transaction(async (tx) => {
    const run = await tx.query<{ readonly status: ImportRunReceipt["status"]; readonly cancel_requested: boolean }>(
      `SELECT status, cancel_requested
         FROM import_runs
        WHERE tenant = $1 AND id = $2
        FOR UPDATE`,
      [engine.tenant, input.runId],
    )
    const state = run.rows[0]
    if (state === undefined) throw new EngineError("not_found", 404, "import run not found", "run_id")
    if (state.status !== "running" || state.cancel_requested) return undefined
    const claimed = await tx.query<ImportItemRow>(
      `UPDATE import_items
          SET status = 'processing', attempt_count = attempt_count + 1,
              claim_token = $3, claimed_at = clock_timestamp(), updated_at = now()
        WHERE (tenant, run_id, position) = (
          SELECT tenant, run_id, position
            FROM import_items
           WHERE tenant = $1 AND run_id = $2 AND status = 'pending'
           ORDER BY position
           LIMIT 1
           FOR UPDATE SKIP LOCKED
        )
        RETURNING position, external_id, content_hash, tier, status, attempt_count, entry_id,
                  error_code, error_message, metadata, payload, occurred_at, canonical_url, claim_token`,
      [engine.tenant, input.runId, input.claimToken],
    )
    return claimed.rows[0]
  })
}

export async function assertImportItemLease(tx: Transaction, lease: ImportItemLease): Promise<void> {
  const active = await tx.query<{ readonly position: number }>(
    `SELECT position
       FROM import_items
      WHERE tenant = $1 AND run_id = $2 AND position = $3
        AND status = 'processing' AND claim_token = $4
        AND claimed_at > clock_timestamp() - ($5 || ' seconds')::interval
      FOR UPDATE`,
    [lease.tenant, lease.runId, lease.position, lease.claimToken, String(IMPORT_ITEM_LEASE_SECONDS)],
  )
  if (active.rows[0] === undefined) {
    throw new EngineError("import_lease_lost", 409, "import item lease is no longer active")
  }
}

export async function checkpointImportItem(tx: Transaction, input: ImportItemCheckpoint): Promise<boolean> {
  const checkpointed = await tx.query<{ readonly id: string }>(
    `WITH item AS (
       UPDATE import_items
          SET status = $5, entry_id = $6, error_code = $7, error_message = $8,
              claim_token = NULL, claimed_at = NULL, updated_at = now()
        WHERE tenant = $1 AND run_id = $2 AND position = $3
          AND status = 'processing' AND claim_token = $4
          AND claimed_at > clock_timestamp() - ($9 || ' seconds')::interval
        RETURNING position
     )
     UPDATE import_runs
        SET completed_items = completed_items + CASE WHEN $5 = 'succeeded' THEN 1 ELSE 0 END,
            failed_items = failed_items + CASE WHEN $5 = 'failed' THEN 1 ELSE 0 END,
            skipped_items = skipped_items + CASE WHEN $5 = 'skipped' THEN 1 ELSE 0 END,
            checkpoint_position = GREATEST(checkpoint_position, (SELECT position + 1 FROM item)),
            updated_at = now()
      WHERE tenant = $1 AND id = $2 AND EXISTS (SELECT 1 FROM item)
      RETURNING id`,
    [
      input.tenant,
      input.runId,
      input.position,
      input.claimToken,
      input.status,
      input.entryId ?? null,
      input.error?.code ?? null,
      input.error?.message ?? null,
      String(IMPORT_ITEM_LEASE_SECONDS),
    ],
  )
  return checkpointed.rows[0] !== undefined
}

export async function finishImportRun(engine: Engine, runId: string): Promise<void> {
  await engine.db.query(
    `UPDATE import_runs
        SET status = CASE WHEN cancel_requested THEN 'cancelled' ELSE 'completed' END,
            completed_at = CASE WHEN cancel_requested THEN completed_at ELSE now() END,
            updated_at = now()
      WHERE tenant = $1 AND id = $2 AND status = 'running'
        AND NOT EXISTS (
          SELECT 1 FROM import_items
           WHERE tenant = $1 AND run_id = $2 AND status IN ('pending', 'processing')
        )`,
    [engine.tenant, runId],
  )
}

export type ReadImportRunOptions = {
  /**
   * Whether the receipt carries each item's `payload`. Defaults to false, matching the declared shape of
   * `ImportRunReceipt`.
   *
   * This function produces the responses of `GET /v1/imports/:id` (status polling), `POST /v1/imports` and `POST
   * /v1/imports/:id/commit`. With payloads, every progress poll of a large import would return the whole imported
   * content, which the client itself has just sent.
   */
  readonly includePayload?: boolean
}

export async function readImportRun(
  engine: Engine,
  runId: string,
  options: ReadImportRunOptions = {},
): Promise<ImportRunReceipt> {
  const runResult = await engine.db.query<ImportRunRow>(
    `SELECT id, source_kind, status, cancel_requested, total_items, completed_items,
            failed_items, skipped_items, checkpoint_position
       FROM import_runs WHERE id = $1 AND tenant = $2 AND principal_id IS NULL`,
    [runId, engine.tenant],
  )
  const run = runResult.rows[0]
  if (run === undefined) throw new EngineError("not_found", 404, "import run not found", "run_id")
  const payloadColumn = options.includePayload === true ? ", payload" : ""
  const items = await engine.db.query<ImportItemReceipt & { readonly payload?: unknown }>(
    `SELECT position, external_id, content_hash, tier, status, attempt_count, entry_id,
            error_code, error_message, metadata, occurred_at, canonical_url${payloadColumn}
       FROM import_items WHERE tenant = $2 AND run_id = $1 ORDER BY position`,
    [runId, engine.tenant],
  )
  return {
    run_id: run.id,
    source_kind: run.source_kind,
    status: run.status,
    cancel_requested: run.cancel_requested,
    total_items: run.total_items,
    completed_items: run.completed_items,
    failed_items: run.failed_items,
    skipped_items: run.skipped_items,
    checkpoint_position: run.checkpoint_position,
    items: items.rows,
  }
}
