import { randomBytes } from "node:crypto"

import type { Db, Queryable, Transaction } from "@mirabase/database"
import { runAcrossAllTenants } from "@mirabase/database"

import { acquireAdvisoryXactLock } from "../db/advisory-lock.js"
import { EngineError } from "../engine-error.js"
import { newId } from "../ids.js"
import { utcTimestampText } from "../lifecycle/llm-usage-events.js"
import type { WebhookErrorCode } from "./transport.js"

/**
 * The only reader and writer of `webhooks` and `webhook_deliveries` (migration 0102): management, claim, lease fencing,
 * outcomes, retention.
 *
 * Time is compared and computed only in SQL: leases, backoff and retention use the database `now()`, and list cursors
 * hold text timestamps from SQL, never a JS Date. Sequence numbers are BIGINT, read as text and passed to `BigInt`.
 */

export const WEBHOOK_OPS = ["create", "update", "move", "delete", "restore"] as const
/**
 * Processing events: available only with `MIRABASE_DEVELOPER_PROCESSING_EVENTS=on`, and only when requested explicitly.
 * A default subscription still has the five ops above.
 */
export const WEBHOOK_PROCESSING_OPS = ["searchable", "processed", "processing_failed"] as const
export const WEBHOOK_ALL_OPS = [...WEBHOOK_OPS, ...WEBHOOK_PROCESSING_OPS] as const
export type WebhookOp = (typeof WEBHOOK_ALL_OPS)[number]

export const WEBHOOK_DISABLED_REASONS = [
  "failing", "receiver_gone", "cursor_expired", "credential_revoked", "access_lost", "manual",
] as const
export type WebhookDisabledReason = (typeof WEBHOOK_DISABLED_REASONS)[number]

/** Maximum webhooks per Space. */
export const MAX_WEBHOOKS_PER_SPACE = 10
/** Maximum raw events per batch. */
export const WEBHOOK_BATCH_SIZE = 100
/** Lease in seconds. One delivery (resolve, connect, response) takes at most 10 seconds, which leaves ample margin. */
export const WEBHOOK_LEASE_SECONDS = 60
/** Backoff base and cap in seconds: `30 × 2^(n-1)`, capped at 1 hour, with ±10% jitter. */
export const WEBHOOK_BACKOFF_BASE_SECONDS = 30
export const WEBHOOK_BACKOFF_MAX_SECONDS = 3_600
/** Consecutive failures after which the webhook is disabled as `failing` (about 14 hours). */
export const WEBHOOK_MAX_FAILURES = 20
/** Retention of delivery records. */
export const WEBHOOK_DELIVERY_RETENTION_DAYS = 30

export type WebhookScope = { readonly tenantId: string; readonly spaceId: string }

export type WebhookRow = {
  readonly tenant: string
  readonly id: string
  readonly space_id: string
  readonly url: string
  readonly description: string | null
  readonly ops: readonly WebhookOp[]
  readonly status: "active" | "disabled"
  readonly disabled_reason: WebhookDisabledReason | null
  readonly principal_id: string
  readonly key_id: string | null
  readonly secret_ciphertext: Buffer
  readonly secret_nonce: Buffer
  readonly cursor_seq: string
  readonly batch_first_seq: string | null
  readonly batch_last_seq: string | null
  readonly batch_delivery_id: string | null
  readonly consecutive_failures: number
  readonly lease_token: string | null
  readonly next_attempt_at: string | null
  readonly last_success_at: string | null
  readonly last_failure_at: string | null
  readonly created_at: string
  readonly updated_at: string
}

const COLUMNS = `w.tenant, w.id, w.space_id, w.url, w.description, w.ops, w.status, w.disabled_reason, w.principal_id, w.key_id,
  w.secret_ciphertext, w.secret_nonce, w.cursor_seq::text AS cursor_seq, w.batch_first_seq::text AS batch_first_seq,
  w.batch_last_seq::text AS batch_last_seq, w.batch_delivery_id, w.consecutive_failures, w.lease_token,
  ${utcTimestampText("w.next_attempt_at")} AS next_attempt_at, ${utcTimestampText("w.last_success_at")} AS last_success_at,
  ${utcTimestampText("w.last_failure_at")} AS last_failure_at, ${utcTimestampText("w.created_at")} AS created_at,
  ${utcTimestampText("w.updated_at")} AS updated_at`

export function webhookNotFound(field = "webhook_id"): EngineError {
  return new EngineError("webhook_not_found", 404, "Webhook not found", field)
}

export async function countWebhooks(tx: Queryable, scope: WebhookScope): Promise<number> {
  const rows = await tx.query<{ readonly count: number }>(
    "SELECT count(*)::int AS count FROM webhooks WHERE tenant = $1 AND space_id = $2",
    [scope.tenantId, scope.spaceId],
  )
  return rows.rows[0]?.count ?? 0
}

export type NewWebhook = {
  readonly id: string
  readonly url: string
  readonly description: string | undefined
  readonly ops: readonly WebhookOp[]
  readonly principalId: string
  readonly keyId: string | undefined
  readonly secret: { readonly ciphertext: Buffer; readonly nonce: Buffer }
  /** Deliveries start after this sequence number. Defaults to the Space's current head (from now on). */
  readonly cursorSeq: bigint | undefined
}

/** A cursor beyond the head is invalid, by the same rule as the `changes` cursor. */
export async function insertWebhook(tx: Transaction, scope: WebhookScope, input: NewWebhook): Promise<WebhookRow> {
  const rows = await tx.query<WebhookRow>(
    `WITH head AS (SELECT COALESCE((SELECT seq FROM space_change_heads WHERE tenant = $1 AND space_id = $2), 0) AS seq),
     inserted AS (
       INSERT INTO webhooks (tenant, id, space_id, url, description, ops, principal_id, key_id, secret_ciphertext, secret_nonce,
                             cursor_seq, next_attempt_at)
       SELECT $1, $3, $2, $4, $5, $6::text[], $7, $8, $9, $10, COALESCE($11::bigint, head.seq), now()
         FROM head
        WHERE $11::bigint IS NULL OR $11::bigint <= head.seq
       RETURNING *
     )
     SELECT ${COLUMNS} FROM inserted AS w`,
    [
      scope.tenantId, scope.spaceId, input.id, input.url, input.description ?? null, [...input.ops], input.principalId,
      input.keyId ?? null, input.secret.ciphertext, input.secret.nonce, input.cursorSeq?.toString() ?? null,
    ],
  )
  const row = rows.rows[0]
  if (row === undefined) throw new EngineError("cursor_expired", 410, "cursor is ahead of this Space's change feed", "cursor")
  return row
}

export async function readWebhook(db: Queryable, tenantId: string, webhookId: string): Promise<WebhookRow | undefined> {
  const rows = await db.query<WebhookRow>(`SELECT ${COLUMNS} FROM webhooks AS w WHERE w.tenant = $1 AND w.id = $2`, [tenantId, webhookId])
  return rows.rows[0]
}

/** In a management transaction, locks the webhook row after the Space lock (lock order: Space, then webhook row). */
export async function lockWebhook(tx: Transaction, tenantId: string, webhookId: string): Promise<WebhookRow | undefined> {
  const rows = await tx.query<WebhookRow>(
    `SELECT ${COLUMNS} FROM webhooks AS w WHERE w.tenant = $1 AND w.id = $2 FOR UPDATE`,
    [tenantId, webhookId],
  )
  return rows.rows[0]
}

export type ListCursor = { readonly createdAt: string; readonly id: string }

const CURSOR_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u

export function listCursor(row: { readonly created_at: string; readonly id: string }): string {
  return Buffer.from(`${row.created_at}|${row.id}`, "utf8").toString("base64url")
}

/**
 * The cursor holds a text timestamp from SQL (microseconds) that never goes through a JS Date. `prefix` is the id
 * prefix of the list.
 */
export function parseListCursor(cursor: string, prefix: "whk_" | "wha_"): ListCursor {
  const raw = Buffer.from(cursor, "base64url").toString("utf8")
  const [createdAt = "", id = "", ...rest] = raw.split("|")
  if (rest.length > 0 || !CURSOR_TIMESTAMP.test(createdAt) || !id.startsWith(prefix)) {
    throw new EngineError("validation_error", 422, "cursor does not belong to this listing", "cursor")
  }
  return { createdAt, id }
}

/** Newest first. */
export async function listWebhooks(db: Queryable, scope: WebhookScope, input: {
  readonly limit: number
  readonly cursor?: ListCursor
}): Promise<readonly WebhookRow[]> {
  const params: unknown[] = [scope.tenantId, scope.spaceId]
  const after = input.cursor === undefined
    ? ""
    : `AND (w.created_at, w.id) < ($${String(params.push(input.cursor.createdAt))}::timestamptz, $${String(params.push(input.cursor.id))})`
  const rows = await db.query<WebhookRow>(
    `SELECT ${COLUMNS} FROM webhooks AS w
      WHERE w.tenant = $1 AND w.space_id = $2 ${after}
      ORDER BY w.created_at DESC, w.id DESC
      LIMIT $${String(params.push(input.limit))}`,
    params,
  )
  return rows.rows
}

export type WebhookPatch = {
  readonly url?: string
  readonly ops?: readonly WebhookOp[]
  /** `null` clears it. */
  readonly description?: string | null
  /** `active` reopens (resets the failure count, deliverable at once); `disabled` disables manually (`manual`). */
  readonly status?: "active" | "disabled"
  /** Moves the cursor to the Space's current head and discards the batch in flight. */
  readonly resetCursor?: boolean
}

/**
 * Updates a webhook. Disabling and reopening both release the lease: the outcome of the delivery in flight cannot be
 * written (fencing), the cursor does not move, and after reopening the same batch is sent again (at least once).
 * Changing the URL or `ops` keeps the batch in flight: it is resent to the new address or with the new filter under the
 * same `delivery_id`, so the receiver can still deduplicate.
 */
export async function updateWebhook(tx: Transaction, row: WebhookRow, patch: WebhookPatch): Promise<WebhookRow> {
  const reopen = patch.status === "active" && row.status === "disabled"
  const disable = patch.status === "disabled" && row.status === "active"
  const rows = await tx.query<WebhookRow>(
    `WITH head AS (SELECT COALESCE((SELECT seq FROM space_change_heads WHERE tenant = $1 AND space_id = $3), 0) AS seq),
     updated AS (
       UPDATE webhooks AS target
          SET url = COALESCE($4, target.url),
              ops = COALESCE($5::text[], target.ops),
              description = CASE WHEN $6::boolean THEN $7 ELSE target.description END,
              status = CASE WHEN $8::boolean THEN 'active' WHEN $9::boolean THEN 'disabled' ELSE target.status END,
              disabled_reason = CASE WHEN $8::boolean THEN NULL WHEN $9::boolean THEN 'manual' ELSE target.disabled_reason END,
              consecutive_failures = CASE WHEN $8::boolean THEN 0 ELSE target.consecutive_failures END,
              next_attempt_at = CASE WHEN $8::boolean THEN now() WHEN $9::boolean THEN NULL ELSE target.next_attempt_at END,
              lease_token = CASE WHEN $8::boolean OR $9::boolean OR $10::boolean THEN NULL ELSE target.lease_token END,
              lease_expires_at = CASE WHEN $8::boolean OR $9::boolean OR $10::boolean THEN NULL ELSE target.lease_expires_at END,
              cursor_seq = CASE WHEN $10::boolean THEN head.seq ELSE target.cursor_seq END,
              batch_first_seq = CASE WHEN $10::boolean THEN NULL ELSE target.batch_first_seq END,
              batch_last_seq = CASE WHEN $10::boolean THEN NULL ELSE target.batch_last_seq END,
              batch_delivery_id = CASE WHEN $10::boolean THEN NULL ELSE target.batch_delivery_id END,
              updated_at = now()
         FROM head
        WHERE target.tenant = $1 AND target.id = $2
       RETURNING target.*
     )
     SELECT ${COLUMNS} FROM updated AS w`,
    [
      row.tenant, row.id, row.space_id, patch.url ?? null, patch.ops === undefined ? null : [...patch.ops],
      patch.description !== undefined, patch.description ?? null, reopen, disable, patch.resetCursor === true,
    ],
  )
  const updated = rows.rows[0]
  if (updated === undefined) throw webhookNotFound()
  // An active webhook must be deliverable at once after a cursor reset; `next_attempt_at` may still be in backoff.
  if (patch.resetCursor === true && updated.status === "active" && !reopen) {
    await tx.query("UPDATE webhooks SET next_attempt_at = now(), consecutive_failures = 0 WHERE tenant = $1 AND id = $2", [row.tenant, row.id])
    return { ...updated, consecutive_failures: 0 }
  }
  return updated
}

export async function replaceWebhookSecret(
  tx: Transaction,
  row: Pick<WebhookRow, "tenant" | "id">,
  secret: { readonly ciphertext: Buffer; readonly nonce: Buffer },
): Promise<void> {
  await tx.query(
    "UPDATE webhooks SET secret_ciphertext = $3, secret_nonce = $4, updated_at = now() WHERE tenant = $1 AND id = $2",
    [row.tenant, row.id, secret.ciphertext, secret.nonce],
  )
}

export async function deleteWebhook(tx: Transaction, tenantId: string, webhookId: string): Promise<void> {
  await tx.query("DELETE FROM webhooks WHERE tenant = $1 AND id = $2", [tenantId, webhookId])
}

/**
 * Deletes all webhooks of a Space that is being deleted. Deliveries stop, and delivery records go with the foreign key
 * cascade.
 */
export async function deleteSpaceWebhooks(tx: Transaction, tenantId: string, spaceId: string): Promise<void> {
  await tx.query("DELETE FROM webhooks WHERE tenant = $1 AND space_id = $2", [tenantId, spaceId])
}

export type DeliveryRow = {
  readonly id: string
  readonly delivery_id: string
  readonly first_seq: string
  readonly last_seq: string
  readonly event_count: number
  readonly attempt: number
  readonly outcome: "delivered" | "failed"
  readonly http_status: number | null
  readonly error_code: WebhookErrorCode | null
  readonly duration_ms: number
  readonly created_at: string
}

export async function listDeliveries(db: Queryable, tenantId: string, webhookId: string, input: {
  readonly limit: number
  readonly cursor?: ListCursor
}): Promise<readonly DeliveryRow[]> {
  const params: unknown[] = [tenantId, webhookId]
  const after = input.cursor === undefined
    ? ""
    : `AND (d.created_at, d.id) < ($${String(params.push(input.cursor.createdAt))}::timestamptz, $${String(params.push(input.cursor.id))})`
  const rows = await db.query<DeliveryRow>(
    `SELECT d.id, d.delivery_id, d.first_seq::text AS first_seq, d.last_seq::text AS last_seq, d.event_count, d.attempt,
            d.outcome, d.http_status, d.error_code, d.duration_ms, ${utcTimestampText("d.created_at")} AS created_at
       FROM webhook_deliveries AS d
      WHERE d.tenant = $1 AND d.webhook_id = $2 ${after}
      ORDER BY d.created_at DESC, d.id DESC
      LIMIT $${String(params.push(input.limit))}`,
    params,
  )
  return rows.rows
}

/** A claimed webhook: the batch in flight is pinned on the row and `lease_token` identifies this lease. */
export type LeasedWebhook = WebhookRow & {
  readonly lease_token: string
  readonly batch_first_seq: string
  readonly batch_last_seq: string
  readonly batch_delivery_id: string
}

/**
 * Claims one webhook that is due: active, past `next_attempt_at`, and with a Space head beyond its cursor (or a batch
 * in flight). It crosses tenants (`runAcrossAllTenants`) because the owner is unknown before the claim. `SKIP LOCKED`
 * lets only one of two workers take a row. Tenants being deleted are skipped; their rows are behind the lifecycle write
 * fence.
 *
 * Fair across tenants: the tenant with the fewest deliveries in flight goes first, then the earliest due time. A tenant
 * with hundreds of webhooks pointing at a black hole can fill the lanes only while no other tenant has events due;
 * another tenant's due event takes the next free lane, after at most one delivery timeout.
 *
 * The same statement pins the batch range on the row: without a batch in flight it takes `cursor + 1 .. min(head,
 * cursor + 100)` and issues a new `delivery_id`; with one it keeps it, so a retry resends the same range and does not
 * grow with new events. `next_attempt_at` moves to the lease expiry, so if the worker dies another can claim the
 * webhook after the lease expires.
 */
export async function claimWebhook(db: Db): Promise<LeasedWebhook | undefined> {
  const token = randomBytes(16).toString("hex")
  const deliveryId = newId("whd")
  // The claim runs under a queue-level transaction lock. The ordering by deliveries in flight per tenant reads a
  // statement snapshot, so concurrent claims would not see each other and would pick the same tenant. Serialized, each
  // claim sees the previous one. The lock covers only this statement; the delivery runs outside it.
  const claimed = await runAcrossAllTenants("webhook-claim", () => db.transaction(async (tx) => {
    await acquireAdvisoryXactLock(tx, ["queue-claim", "webhooks"])
    return tx.query<WebhookRow>(
      `WITH next AS (
         SELECT hook.tenant, hook.id, head.seq AS head_seq FROM webhooks AS hook
           JOIN space_change_heads AS head ON head.tenant = hook.tenant AND head.space_id = hook.space_id
          WHERE hook.status = 'active' AND hook.next_attempt_at <= now()
            AND (hook.batch_first_seq IS NOT NULL OR head.seq > hook.cursor_seq)
            AND NOT EXISTS (
              SELECT 1 FROM tenant_lifecycle_state AS state
               WHERE state.tenant = hook.tenant AND state.state <> 'active')
          ORDER BY
            (SELECT count(*) FROM webhooks AS busy
              WHERE busy.tenant = hook.tenant AND busy.id <> hook.id
                AND busy.lease_token IS NOT NULL AND busy.lease_expires_at > now()),
            hook.next_attempt_at, hook.id
          LIMIT 1
          FOR UPDATE OF hook SKIP LOCKED
       ), updated AS (
         UPDATE webhooks AS hook
            SET lease_token = $1,
                lease_expires_at = now() + make_interval(secs => $2),
                next_attempt_at = now() + make_interval(secs => $2),
                batch_first_seq = COALESCE(hook.batch_first_seq, hook.cursor_seq + 1),
                batch_last_seq = COALESCE(hook.batch_last_seq, LEAST(next.head_seq, hook.cursor_seq + $3)),
                batch_delivery_id = COALESCE(hook.batch_delivery_id, $4),
                updated_at = now()
           FROM next
          WHERE hook.tenant = next.tenant AND hook.id = next.id
         RETURNING hook.*
       )
       SELECT ${COLUMNS} FROM updated AS w`,
      [token, WEBHOOK_LEASE_SECONDS, WEBHOOK_BATCH_SIZE, deliveryId],
    )
  }))
  const row = claimed.rows[0]
  if (row === undefined || row.batch_first_seq === null || row.batch_last_seq === null || row.batch_delivery_id === null) return undefined
  return {
    ...row, lease_token: token,
    batch_first_seq: row.batch_first_seq, batch_last_seq: row.batch_last_seq, batch_delivery_id: row.batch_delivery_id,
  }
}

/**
 * Outcome of one attempt. `skipped`: the whole batch was filtered out, nothing is sent and the cursor advances.
 * `released`: shutdown; the webhook is released without counting.
 */
export type WebhookOutcome =
  | { readonly kind: "delivered"; readonly eventCount: number; readonly httpStatus: number; readonly durationMs: number }
  | {
    readonly kind: "failed"
    readonly eventCount: number
    readonly code: WebhookErrorCode
    readonly httpStatus: number | undefined
    readonly durationMs: number
  }
  | { readonly kind: "skipped" }
  | { readonly kind: "disabled"; readonly reason: WebhookDisabledReason }
  | { readonly kind: "released"; readonly delaySeconds: number }

/**
 * Outcome transaction: locks the webhook row `FOR UPDATE` by lease token (fencing). If the lease is no longer held,
 * nothing is written and false is returned. Only the webhook row is locked, never the Space: management locks Space
 * then webhook row, and this path takes no lock in the opposite order.
 *
 * - Delivered: writes a record, advances the cursor to the end of the batch, clears the batch and the failure count;
 *   the next batch is deliverable at once.
 * - Failed: writes a record and increments the failure count. A 410 from the receiver disables the webhook as
 *   `receiver_gone` at once, 20 consecutive failures disable it as `failing`, and otherwise it backs off by `30 s ×
 *   2^(n-1)` (capped at 1 hour, ±10% jitter), computed in SQL. `attempt` is the attempt number of this batch, which is
 *   the failure count plus one: until the batch is delivered, failures can only belong to it.
 */
export async function recordWebhookOutcome(db: Db, leased: LeasedWebhook, outcome: WebhookOutcome): Promise<boolean> {
  return db.transaction(async (tx) => {
    const locked = await tx.query<{ readonly lease_token: string | null; readonly status: string; readonly consecutive_failures: number }>(
      "SELECT lease_token, status, consecutive_failures FROM webhooks WHERE tenant = $1 AND id = $2 FOR UPDATE",
      [leased.tenant, leased.id],
    )
    const row = locked.rows[0]
    if (row?.status !== "active" || row.lease_token !== leased.lease_token) return false
    const key = [leased.tenant, leased.id]
    switch (outcome.kind) {
      case "delivered":
      case "failed": {
        await tx.query(
          `INSERT INTO webhook_deliveries (tenant, id, webhook_id, delivery_id, first_seq, last_seq, event_count, attempt, outcome,
                                           http_status, error_code, duration_ms)
           VALUES ($1, $2, $3, $4, $5::bigint, $6::bigint, $7, $8, $9, $10, $11, $12)`,
          [
            leased.tenant, newId("wha"), leased.id, leased.batch_delivery_id, leased.batch_first_seq, leased.batch_last_seq,
            outcome.eventCount, row.consecutive_failures + 1, outcome.kind,
            outcome.httpStatus ?? null, outcome.kind === "failed" ? outcome.code : null, Math.max(0, Math.round(outcome.durationMs)),
          ],
        )
        if (outcome.kind === "delivered") {
          await advance(tx, key, leased, "last_success_at = now(),")
          return true
        }
        const failures = row.consecutive_failures + 1
        const reason: WebhookDisabledReason | undefined = outcome.httpStatus === 410 ? "receiver_gone"
          : failures >= WEBHOOK_MAX_FAILURES ? "failing" : undefined
        if (reason !== undefined) {
          await tx.query(
            `UPDATE webhooks SET status = 'disabled', disabled_reason = $3, consecutive_failures = $4, next_attempt_at = NULL,
                    lease_token = NULL, lease_expires_at = NULL, last_failure_at = now(), updated_at = now()
              WHERE tenant = $1 AND id = $2`,
            [...key, reason, failures],
          )
          return true
        }
        await tx.query(
          `UPDATE webhooks
              SET consecutive_failures = $3, lease_token = NULL, lease_expires_at = NULL, last_failure_at = now(), updated_at = now(),
                  next_attempt_at = now() + make_interval(secs => LEAST($4 * power(2, $3 - 1), $5) * (0.9 + random() * 0.2))
            WHERE tenant = $1 AND id = $2`,
          [...key, failures, WEBHOOK_BACKOFF_BASE_SECONDS, WEBHOOK_BACKOFF_MAX_SECONDS],
        )
        return true
      }
      case "skipped":
        await advance(tx, key, leased, "")
        return true
      case "disabled":
        await tx.query(
          `UPDATE webhooks SET status = 'disabled', disabled_reason = $3, next_attempt_at = NULL,
                  lease_token = NULL, lease_expires_at = NULL, updated_at = now()
            WHERE tenant = $1 AND id = $2`,
          [...key, outcome.reason],
        )
        return true
      case "released":
        await tx.query(
          `UPDATE webhooks SET lease_token = NULL, lease_expires_at = NULL, updated_at = now(),
                  next_attempt_at = now() + make_interval(secs => $3)
            WHERE tenant = $1 AND id = $2`,
          [...key, outcome.delaySeconds],
        )
        return true
    }
  })
}

async function advance(tx: Transaction, key: readonly unknown[], leased: LeasedWebhook, extra: string): Promise<void> {
  await tx.query(
    `UPDATE webhooks
        SET cursor_seq = $3::bigint, batch_first_seq = NULL, batch_last_seq = NULL, batch_delivery_id = NULL,
            consecutive_failures = 0, ${extra} lease_token = NULL, lease_expires_at = NULL, next_attempt_at = now(), updated_at = now()
      WHERE tenant = $1 AND id = $2`,
    [...key, leased.batch_last_seq],
  )
}

const RETENTION_BATCH = 1_000
const RETENTION_MAX_BATCHES = 100

/**
 * Deletes delivery records after 30 days. Tenants being deleted are skipped and cleaned up by tenant deletion. Each
 * batch is one transaction, and `SKIP LOCKED` lets replicas delete disjoint rows.
 */
export async function sweepWebhookDeliveries(db: Db, input: { readonly signal?: AbortSignal; readonly retentionDays?: number } = {}): Promise<number> {
  const days = input.retentionDays ?? WEBHOOK_DELIVERY_RETENTION_DAYS
  let deleted = 0
  for (let batch = 0; batch < RETENTION_MAX_BATCHES; batch += 1) {
    if (input.signal?.aborted === true) break
    const removed = await runAcrossAllTenants("webhook-deliveries-retention", () =>
      db.transaction(async (tx) => {
        const result = await tx.query(
          `WITH expired AS (
             SELECT delivery.tenant, delivery.id FROM webhook_deliveries AS delivery
              WHERE delivery.created_at < now() - make_interval(days => $1)
                AND NOT EXISTS (
                  SELECT 1 FROM tenant_lifecycle_state AS state
                   WHERE state.tenant = delivery.tenant AND state.state <> 'active')
              ORDER BY delivery.created_at
              LIMIT $2
              FOR UPDATE OF delivery SKIP LOCKED
           )
           DELETE FROM webhook_deliveries AS delivery USING expired
            WHERE delivery.tenant = expired.tenant AND delivery.id = expired.id
           RETURNING delivery.id`,
          [days, RETENTION_BATCH],
        )
        return result.rows.length
      }))
    deleted += removed
    if (removed < RETENTION_BATCH) break
  }
  return deleted
}
