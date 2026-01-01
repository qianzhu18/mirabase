import type { Queryable } from "@mirabase/database"

import type { ChangeOp } from "../../change-feed/feed.js"
import { changeCursor, readScopedChanges, type ChangeRow } from "../../change-feed/read.js"
import { withEngineTenant, type Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { log } from "../../observability/logger.js"
import { AuthBoundaryError, hasCapability, type AuthContext } from "../../access/auth/index.js"
import { spaceAccessMode, spaceAccessPredicate } from "../../access/space-access.js"
import { jobAuth } from "../tree-jobs/auth.js"
import { signWebhookPayload } from "../../webhooks/secret.js"
import { recordWebhookOutcome, type LeasedWebhook, type WebhookDisabledReason, type WebhookOutcome } from "../../webhooks/store.js"
import { resolveWebhookTarget } from "../../webhooks/target.js"
import { classifyTransportError, WEBHOOK_TIMEOUT_MS, WebhookAttemptError } from "../../webhooks/transport.js"

/**
 * One delivery: rebuild the creator's current identity, read the batch (its range was pinned on the row at claim),
 * rewrite by read root and filter by `ops`. If everything is filtered out the cursor just advances; otherwise sign,
 * resolve and validate the address, send to the pinned address, and record the outcome in a fenced transaction.
 *
 * The HTTP request runs outside any transaction and holds no connection. Logs record only host, status code and event
 * count, never the URL path, query or payload.
 */

export type DeliveryResult = WebhookOutcome["kind"] | "lost"

export type WebhookDeliveryHooks = {
  /**
   * Called after signing and before the request is sent. Tests use it to let another worker take over the same webhook.
   */
  readonly beforeSend?: (info: { readonly webhookId: string; readonly deliveryId: string }) => void | Promise<void>
}

/** Returns the reason to disable the webhook when the creator's identity or access no longer holds. */
async function credentialProblem(db: Queryable, row: LeasedWebhook): Promise<{ readonly auth: AuthContext } | { readonly reason: WebhookDisabledReason }> {
  let auth: AuthContext
  try {
    auth = await jobAuth(db, row)
  } catch (error) {
    if (error instanceof EngineError && error.status === 401) return { reason: "credential_revoked" }
    if (error instanceof EngineError && error.status === 404) return { reason: "access_lost" }
    throw error
  }
  if (row.key_id !== null) {
    // The same condition as `lockLiveApiKey` on the request path, without the lock: revoked and expired keys both fail.
    const live = await db.query(
      `SELECT 1 FROM api_keys WHERE tenant = $1 AND id = $2 AND principal_id = $3
          AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > clock_timestamp())`,
      [row.tenant, row.key_id, row.principal_id],
    )
    if (live.rows.length === 0) return { reason: "credential_revoked" }
  }
  // Management needs `knowledge:manage`, and since content is pushed, `knowledge:read` as well. Without either, the
  // webhook must stop delivering.
  if (!hasCapability(auth, "knowledge:read") || !hasCapability(auth, "knowledge:manage")) return { reason: "access_lost" }
  const owned = await db.query(
    `SELECT 1 FROM collections AS space
      WHERE space.tenant = $1 AND space.id = $2 AND space.owner_principal_id = $3
        AND space.state = 'active' AND space.deleted = FALSE
        AND COALESCE(space.metadata ->> 'account_memory', 'false') <> 'true'
        AND ${spaceAccessPredicate("space", "$3", spaceAccessMode(auth))}`,
    [row.tenant, row.space_id, row.principal_id],
  )
  if (owned.rows.length === 0) return { reason: "access_lost" }
  return { auth }
}

/**
 * Returns the events of this batch as the creator may see them: rewritten or dropped by read root with the change feed
 * rules (the same function as `GET .../changes`), then filtered by `ops`. Throws 410 `cursor_expired` when the cursor
 * is outside retention.
 */
export async function batchEvents(
  db: Queryable,
  row: Pick<LeasedWebhook, "tenant" | "space_id" | "ops" | "batch_first_seq" | "batch_last_seq">,
  principalId: string,
): Promise<readonly ChangeRow[]> {
  const first = BigInt(row.batch_first_seq)
  const last = BigInt(row.batch_last_seq)
  const ops = new Set<ChangeOp>(row.ops)
  const { page } = await readScopedChanges(db, { tenantId: row.tenant, spaceId: row.space_id }, {
    after: first - 1n, limit: Number(last - first + 1n), principalId, ops,
  })
  return page.data.filter((event) => ops.has(event.op))
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return "invalid"
  }
}

export async function deliverWebhook(
  engine: Engine,
  leased: LeasedWebhook,
  options: { readonly signal?: AbortSignal; readonly hooks?: WebhookDeliveryHooks } = {},
): Promise<DeliveryResult> {
  const scoped = withEngineTenant(engine, leased.tenant)
  const finish = async (outcome: WebhookOutcome): Promise<DeliveryResult> =>
    (await recordWebhookOutcome(scoped.db, leased, outcome)) ? outcome.kind : "lost"
  const secrets = engine.webhooks.secrets
  if (secrets === undefined) return finish({ kind: "released", delaySeconds: 60 })

  const identity = await credentialProblem(scoped.db, leased)
  if ("reason" in identity) {
    log.info("webhook.disabled", { webhook_id: leased.id, reason: identity.reason })
    return finish({ kind: "disabled", reason: identity.reason })
  }
  let events: readonly ChangeRow[]
  try {
    events = await batchEvents(scoped.db, leased, identity.auth.principal_id)
  } catch (error) {
    if (error instanceof EngineError && error.code === "cursor_expired") {
      log.info("webhook.disabled", { webhook_id: leased.id, reason: "cursor_expired" })
      return finish({ kind: "disabled", reason: "cursor_expired" })
    }
    if (error instanceof AuthBoundaryError) return finish({ kind: "disabled", reason: "access_lost" })
    throw error
  }
  if (events.length === 0) return finish({ kind: "skipped" })

  let secret: string
  try {
    secret = secrets.open({ ciphertext: leased.secret_ciphertext, nonce: leased.secret_nonce }, { tenantId: leased.tenant, webhookId: leased.id })
  } catch (error) {
    // The encryption key is wrong. This is not the receiver's fault, so it does not count as a failure or disable the
    // webhook; retry in five minutes.
    log.error("webhook.secret_unreadable", { webhook_id: leased.id }, error)
    return finish({ kind: "released", delaySeconds: 300 })
  }
  const scope = { tenantId: leased.tenant, spaceId: leased.space_id }
  const body = JSON.stringify({
    type: "space.changes",
    webhook_id: leased.id,
    delivery_id: leased.batch_delivery_id,
    space_id: leased.space_id,
    events,
    cursor: changeCursor(scope, BigInt(leased.batch_last_seq)),
  })
  const headers = {
    "content-type": "application/json",
    "user-agent": "Mirabase-Webhooks/1",
    "mirabase-webhook-id": leased.id,
    "mirabase-delivery-id": leased.batch_delivery_id,
    // The signing time is wall-clock seconds, which the receiver uses for its time window. It is not stored and is not
    // a cursor.
    "mirabase-signature": signWebhookPayload(secret, Math.floor(Date.now() / 1000), body),
  }
  await options.hooks?.beforeSend?.({ webhookId: leased.id, deliveryId: leased.batch_delivery_id })

  const outer = options.signal
  const signal = outer === undefined ? AbortSignal.timeout(WEBHOOK_TIMEOUT_MS) : AbortSignal.any([AbortSignal.timeout(WEBHOOK_TIMEOUT_MS), outer])
  const started = performance.now()
  const host = hostOf(leased.url)
  try {
    const target = await resolveWebhookTarget(leased.url, engine.webhooks.resolveHost, signal)
    const response = await engine.webhooks.transport.post({ url: target.url, addresses: target.addresses, headers, body, signal })
    const durationMs = performance.now() - started
    if (response.status >= 200 && response.status < 300) {
      log.info("webhook.delivered", { webhook_id: leased.id, host, status: response.status, events: events.length })
      return finish({ kind: "delivered", eventCount: events.length, httpStatus: response.status, durationMs })
    }
    // A receiver can return any three-digit status (Node's parser accepts 999). The CHECK on
    // `webhook_deliveries.http_status` allows only 100..599; writing another value would roll back the outcome
    // transaction, leaving no failure count, backoff, disabling or record, and the delivery would repeat at every lease
    // expiry. Out-of-range statuses count as a failure without a recorded status.
    const recordable = Number.isInteger(response.status) && response.status >= 100 && response.status <= 599
    log.info("webhook.failed", { webhook_id: leased.id, host, status: recordable ? response.status : 0, error_code: "http_status" })
    return finish({
      kind: "failed", eventCount: events.length, code: "http_status", httpStatus: recordable ? response.status : undefined, durationMs,
    })
  } catch (error) {
    // Shutdown: release the webhook without counting a failure.
    if (outer?.aborted === true) return finish({ kind: "released", delaySeconds: 0 })
    const failure = error instanceof WebhookAttemptError ? error : classifyTransportError(error, signal)
    log.info("webhook.failed", { webhook_id: leased.id, host, error_code: failure.code })
    return finish({ kind: "failed", eventCount: events.length, code: failure.code, httpStatus: undefined, durationMs: performance.now() - started })
  }
}
