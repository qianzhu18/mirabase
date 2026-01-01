import type { Queryable, Transaction } from "@mirabase/database"

import { acquireAdvisoryXactLock } from "../db/advisory-lock.js"
import type { DeveloperApiLimits } from "../developer-api/config.js"
import { EngineError } from "../engine-error.js"
import { CONTROL_CHARACTER, utcTimestampText } from "../lifecycle/llm-usage-events.js"
import { carriedUsageSql, requireHostedPorts } from "../hosted-seam/ports.js"
import { readModelUsage } from "../developer-api/model-budget.js"
import { isDeveloperPlan, isPrepaidPlan, planLimits, servicePlan, tenantPlanSql, type DeveloperPlan } from "../developer-api/plans.js"
import { planPausedSql, purchasedTokensHeldSql } from "../jobs/plan-sql.js"
import { spaceAccessPredicate, type SpaceAccessMode } from "../access/space-access.js"
import { readTenantQueueState } from "../jobs/queue-estimate.js"
import { queueStats } from "../jobs/queue-stats.js"
import { log } from "../observability/logger.js"

/**
 * Durable quotas and queue backpressure. Unlike in-process rate limits, these numbers are in the database and shared by
 * replicas.
 *
 * How a write route uses them:
 *
 * ```text
 * first transaction   beginWriteAuthority → lockWriteSpaces → idempotency check
 * not a replay        assertTenantUsageRoom, assertIngestCapacity (fail fast)
 * in transaction      chargeSpaceUsage (by plan; the free-plan tenant total is checked atomically here) → write
 * ```
 *
 * `chargeSpaceUsage` must come after `lockWriteSpaces`. The foreign key of the counter row takes `FOR KEY SHARE` on the
 * Space row, which conflicts with `FOR UPDATE`; charging before locking the Space lets one write hold the counter row
 * waiting for the Space while another holds the Space waiting for the counter row.
 *
 * An idempotent replay is not a new write, so both checks and the charge come after the idempotency check: a 429 on the
 * retry of a committed write would tell the caller the write failed. Writes that prepare an original pass the checks
 * after the first transaction, outside any transaction; single-transaction writes pass them inside and pass `tx`.
 */
export type UsageMetric = "writes" | "storage_bytes"

/**
 * Storage charged for a URL entry. Its text, snapshot and parse result arrive only when the worker fetches them, so the
 * size is unknown in the write transaction and a fixed amount is reserved; the fetch itself is capped at 4 MiB in
 * `adapters/snapshot.ts`. Purge returns the same amount through `storedBytesOf`, so the two must change together.
 * Without it a URL would consume only `writes` and bypass the storage quota.
 */
export const URL_STORAGE_RESERVATION_BYTES = 1024 * 1024

/**
 * Window starts are computed only in SQL, never through a JS Date. Cumulative metrics have no period; their window is
 * fixed at the epoch.
 */
const MONTH_WINDOW = "date_trunc('month', now(), 'UTC')"
const CUMULATIVE_WINDOW = "'epoch'::timestamptz"

const METRICS = {
  writes: {
    window: MONTH_WINDOW,
    space: (limits: DeveloperApiLimits) => limits.spaceWritesPerMonth,
    tenant: (limits: DeveloperApiLimits) => limits.tenantWritesPerMonth,
  },
  storage_bytes: {
    window: CUMULATIVE_WINDOW,
    space: (limits: DeveloperApiLimits) => limits.spaceStorageBytes,
    tenant: (limits: DeveloperApiLimits) => limits.tenantStorageBytes,
  },
} as const satisfies Record<UsageMetric, unknown>

/**
 * The amount added to tenant-level usage: writes already made this month by the same identity before it closed its
 * account (`closed-account-usage.ts`). Storage is not carried: those bytes are gone after closure. Nor is it carried at
 * Space level: the carried amount belongs to no Space.
 */
function carriedSql(metric: UsageMetric, tenant: string): string {
  return metric === "writes" ? carriedUsageSql("writes_used", tenant) : "0"
}

type UsageDelta = {
  readonly tenantId: string
  readonly metric: UsageMetric
  readonly amount: number
}

function assertAmount(amount: number): void {
  if (!Number.isSafeInteger(amount) || amount < 0) throw new RangeError("usage amount must be a non-negative integer")
}

/** An exhausted quota is not fixed by retrying, so `retryable` is false and there is no `Retry-After`. */
function quotaExceeded(scope: "Space" | "tenant", metric: UsageMetric): EngineError {
  return new EngineError("quota_exceeded", 429, `${scope} ${metric} quota is exhausted`, undefined, false)
}

/**
 * Charges inside the transaction; exceeding the limit rolls back the whole write. Limits follow the plan of the tenant
 * (`planLimits`, read in this transaction): on the free plan the Space level is also 1 GiB and 10,000 writes per month,
 * not the deployment-level 10 GiB and 100,000.
 *
 * - Space level: the condition is on `ON CONFLICT ... WHERE`, so concurrent charges queue on the row lock and
 *   re-evaluate against the latest row; they cannot overcharge, and a rollback undoes the charge.
 * - Tenant level (free plan): take the quota lock of the tenant (transaction-level advisory), charge the Space row,
 *   then sum the tenant total in the same transaction. The lock is held until commit, so free-plan writes of one tenant
 *   are serialized from charge to commit and each sum sees earlier committed charges; N concurrent writes cannot exceed
 *   the limit even across Spaces. Lock order is Space lock (`lockWriteSpaces`), tenant quota lock, counter row. There
 *   is one lock per tenant for all metrics, so call sites that charge storage and then writes cannot form a cycle.
 * - `standard` plan: the tenant level is not checked in the transaction (`assertTenantUsageRoom` checks before it, and
 *   a small overshoot is accepted: the limit is a large deployment-level number and the excess is bounded by the Space
 *   level and per-Space write concurrency), so writes of one tenant are not serialized on one lock.
 */
export async function chargeSpaceUsage(
  tx: Transaction,
  limits: DeveloperApiLimits,
  input: UsageDelta & { readonly spaceId: string },
): Promise<void> {
  const { tenantId, spaceId, metric, amount } = input
  assertAmount(amount)
  if (amount === 0) return
  const definition = METRICS[metric]
  const plan = await readPlanInTransaction(tx, tenantId)
  const effective = planLimits(limits, plan)
  // `undefined`: this deployment sets no limit for the metric (`0` on a self-hosted one); usage is still counted.
  const limit = definition.space(effective)
  if (limit !== undefined && amount > limit) throw quotaExceeded("Space", metric)
  // With prepaid tokens the free plan has no limit of its own (`planLimits` returns the deployment numbers), so the
  // tenant lock is not needed: writes are gated by balance.
  const prepaid = isPrepaidPlan(limits, plan)
  const atomicTenant = plan === "free" && !prepaid
  if (atomicTenant) await acquireAdvisoryXactLock(tx, tenantUsageLock(tenantId))
  // Without a limit the statement has no condition; with one it is the statement as it always was.
  const charged = limit === undefined
    ? await tx.query(
      `INSERT INTO api_usage_counters (tenant, space_id, metric, window_start, used)
       VALUES ($1, $2, $3, ${definition.window}, $4::bigint)
       ON CONFLICT (tenant, space_id, metric, window_start) DO UPDATE
         SET used = api_usage_counters.used + EXCLUDED.used, updated_at = now()
       RETURNING used`,
      [tenantId, spaceId, metric, amount],
    )
    : await tx.query(
      `INSERT INTO api_usage_counters (tenant, space_id, metric, window_start, used)
     VALUES ($1, $2, $3, ${definition.window}, $4::bigint)
     ON CONFLICT (tenant, space_id, metric, window_start) DO UPDATE
       SET used = api_usage_counters.used + EXCLUDED.used, updated_at = now()
       WHERE api_usage_counters.used + EXCLUDED.used <= $5::bigint
     RETURNING used`,
      [tenantId, spaceId, metric, amount, limit],
    )
  if (charged.rows.length === 0) throw quotaExceeded("Space", metric)
  // Each counted write charges a fixed number of tokens (`REQUEST_CHARGES.write` in `billing/pricing.ts`) in the same
  // transaction as the count: a rollback also undoes the charge, and an insufficient balance fails the whole write with
  // 402, with no credit. Storage is not charged here; the part above the free allowance is charged daily
  // (`chargeStorageDaily` in `billing/metering.ts`).
  if (prepaid && metric === "writes") await requireHostedPorts("prepaid tokens (MIRABASE_DEVELOPER_BILLING)").billing.chargeWrites(tx, tenantId, amount, spaceId)
  if (prepaid && metric === "storage_bytes" && amount > 0) await requireHostedPorts("prepaid tokens (MIRABASE_DEVELOPER_BILLING)").billing.assertStorageGrowthCovered(tx, tenantId, limits)
  const tenantLimit = definition.tenant(effective)
  if (!atomicTenant || tenantLimit === undefined) return
  // A new statement after taking the lock: under READ COMMITTED it sees the committed charge of the previous lock
  // holder and the charge just made by this transaction.
  const total = (await tx.query<{ readonly used: string | number }>(
    `SELECT (COALESCE(sum(used), 0) + ${carriedSql(metric, "$1")})::bigint AS used FROM api_usage_counters
      WHERE tenant = $1 AND metric = $2 AND window_start = ${definition.window}`,
    [tenantId, metric],
  )).rows[0]
  if (Number(total?.used ?? 0) > tenantLimit) throw quotaExceeded("tenant", metric)
}

/** The free-plan tenant quota lock: one per tenant for all metrics (see `chargeSpaceUsage`). */
function tenantUsageLock(tenantId: string): readonly string[] {
  return ["developer-tenant-usage", tenantId]
}

async function readPlanInTransaction(tx: Transaction, tenantId: string): Promise<DeveloperPlan> {
  const row = (await tx.query<{ readonly plan: string }>(`SELECT ${tenantPlanSql("$1")} AS plan`, [tenantId])).rows[0]
  return isDeveloperPlan(row?.plan) ? row.plan : "standard"
}

/** Returns storage quota at purge. Moving to the trash returns nothing: the content still takes space. */
export async function releaseStoredBytes(
  tx: Transaction,
  input: { readonly tenantId: string; readonly spaceId: string; readonly amount: number },
): Promise<void> {
  assertAmount(input.amount)
  await tx.query(
    `UPDATE api_usage_counters
        SET used = GREATEST(used - $3::bigint, 0), updated_at = now()
      WHERE tenant = $1 AND space_id = $2 AND metric = 'storage_bytes' AND window_start = ${CUMULATIVE_WINDOW}`,
    [input.tenantId, input.spaceId, input.amount],
  )
}

/**
 * Removes the storage of a deleted Space from usage: the tenant total is the sum over Spaces, so leaving the row would
 * keep charging the account. The write count of the month stays: deleting and recreating must not reset it.
 */
export async function dropSpaceStorageUsage(tx: Transaction, tenantId: string, spaceId: string): Promise<void> {
  await tx.query(
    "DELETE FROM api_usage_counters WHERE tenant = $1 AND space_id = $2 AND metric = 'storage_bytes'",
    [tenantId, spaceId],
  )
}

/**
 * Sums the tenant total before the transaction as a fail-fast check, so an exhausted tenant is rejected early. Two
 * concurrent writes may both see room; the free plan is checked again atomically in `chargeSpaceUsage`, and the
 * `standard` plan accepts a small overshoot (see there).
 *
 * Limits follow the plan of the tenant (migration 0118, `developer-api/plans.ts`), read in the same statement as usage.
 * App databases have no account row and are always `standard`.
 */
export async function assertTenantUsageRoom(
  db: Queryable,
  limits: DeveloperApiLimits,
  input: UsageDelta,
): Promise<void> {
  const { tenantId, metric, amount } = input
  assertAmount(amount)
  const definition = METRICS[metric]
  const row = (await db.query<{ readonly used: number; readonly plan: string }>(
    `SELECT (COALESCE(sum(used), 0) + ${carriedSql(metric, "$1")})::bigint AS used, ${tenantPlanSql("$1")} AS plan FROM api_usage_counters
      WHERE tenant = $1 AND metric = $2 AND window_start = ${definition.window}`,
    [tenantId, metric],
  )).rows[0]
  const plan = isDeveloperPlan(row?.plan) ? row.plan : "standard"
  const effective = planLimits(limits, plan)
  const tenantLimit = definition.tenant(effective)
  if (tenantLimit !== undefined && Number(row?.used ?? 0) + amount > tenantLimit) throw quotaExceeded("tenant", metric)
  // Prepaid tokens: when the balance cannot pay for these writes the request is 402 before the transaction (the exact
  // check is in `chargeSpaceUsage`). A chunk of an async job that writes nothing (only directories) asks for 0: no
  // charge, so no room is needed.
  if (metric === "writes" && amount > 0 && isPrepaidPlan(limits, plan)) await requireHostedPorts("prepaid tokens (MIRABASE_DEVELOPER_BILLING)").billing.assertWriteBalance(db, tenantId, amount)
}

type TenantResource = "api_keys" | "static_api_keys" | "principals" | "spaces"

const TENANT_RESOURCES = {
  api_keys: {
    limit: (limits: DeveloperApiLimits) => limits.tenantApiKeys,
    count: "SELECT count(*)::int AS count FROM api_keys WHERE tenant = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > clock_timestamp())",
    label: "active API keys",
  },
  // With MCP OAuth enabled the static key limit counts only static keys; MCP connections are counted separately
  // (`assertConnectionRoom` in `mcp-oauth/store.ts`).
  static_api_keys: {
    limit: (limits: DeveloperApiLimits) => limits.tenantApiKeys,
    count: "SELECT count(*)::int AS count FROM api_keys WHERE tenant = $1 AND kind = 'static' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > clock_timestamp())",
    label: "active API keys",
  },
  principals: {
    limit: (limits: DeveloperApiLimits) => limits.tenantPrincipals,
    count: "SELECT count(*)::int AS count FROM principals WHERE tenant = $1",
    label: "principals",
  },
  spaces: {
    limit: (limits: DeveloperApiLimits) => limits.tenantSpaces,
    count: "SELECT count(*)::int AS count FROM collections WHERE tenant = $1 AND deleted = FALSE",
    label: "Spaces",
  },
} as const satisfies Record<TenantResource, unknown>

/**
 * Per-tenant resource count limits (abuse protection under open registration). An advisory lock serializes counting and
 * insertion per tenant and resource, after the idempotency check so replays are unaffected. Only transactions that take
 * this lock ever wait on it, so no cycle forms.
 */
export async function assertTenantResourceRoom(tx: Transaction, limits: DeveloperApiLimits, tenantId: string, resource: TenantResource): Promise<void> {
  // Static keys and MCP connections share one lock, so both counts queue together.
  await acquireAdvisoryXactLock(tx, ["developer-tenant-resource", tenantId, resource === "static_api_keys" ? "api_keys" : resource])
  const definition = TENANT_RESOURCES[resource]
  const row = (await tx.query<{ readonly count: number }>(definition.count, [tenantId])).rows[0]
  const limit = definition.limit(limits)
  if ((row?.count ?? 0) >= limit) {
    throw new EngineError("tenant_limit_reached", 409, `an account holds at most ${String(limit)} ${definition.label}`)
  }
}

/** Bounds of `Retry-After` in seconds: at least 30, at most 10 minutes. */
export const INGEST_BACKLOG_RETRY_AFTER = { min: 30, max: 600 } as const

/**
 * The `queue` section added to the envelope when the queue of the account is full; the `/v2` middleware writes it with
 * `Retry-After`.
 */
export type BacklogDetail = {
  readonly queued: number
  readonly limit: number
  readonly paused: boolean
  readonly eta_seconds?: number
}

/**
 * 429 `ingest_backlog`: the queued jobs of the account on the way to searchable reached their limit
 * (`tenantQueuedJobs`), or post-publish enrichment jobs reached their much wider limit (`enrichmentQueueLimit`).
 * Carries the queued count, the limit, whether an operator paused the account and the estimated time to drain at the
 * current rate (`jobs/queue-estimate.ts`). `Retry-After` is roughly how long until the count drops below the limit (30
 * to 600 seconds). The message keeps its opening ("too many queued ingest jobs"); callers branch on `code`.
 */
export class IngestBacklogError extends EngineError {
  constructor(
    readonly backlog: BacklogDetail,
    readonly retryAfterSeconds: number,
    readonly enrichment = false,
    /**
     * `free_plan`: the free plan's smaller queue limit was reached. `plan_paused`: an operator paused new background work
     * of the caller's plan (`jobs/plan-pauses.ts`); `queue.paused` is true and `Retry-After` is the longest wait.
     */
    readonly backlogKind?: "free_plan" | "plan_paused",
  ) {
    // The message contains no counts or pause state: it also becomes the failure reason of background jobs, which a
    // narrowed key may read. The numbers are in `queue`, tailored to the reader. When the enrichment limit is the full
    // one, the message names that class: uploads are not backed up; summaries, classification, relations and memories
    // are. The plan is the caller's own account, so naming it reveals nothing about other Spaces.
    super("ingest_backlog", 429, backlogKind === "plan_paused"
      ? "too many queued ingest jobs for this tenant: new background processing for free-plan accounts is paused by the operator; retry later or upgrade the plan"
      : `too many queued ingest jobs for this tenant${enrichment ? " (enrichment jobs: summaries, classification, relations, memories)" : ""}${backlogKind === "free_plan" ? " (free-plan queue limit)" : ""}; wait for processing to catch up`)
  }

  /**
   * The version for narrowed credentials (limited to some Spaces, or a key with a metadata scope): the queue size,
   * pause state and estimate of the account reveal how busy users of other Spaces are. It says only that the limit is
   * reached (`queued` reported as the limit, no pause or estimate), with `Retry-After` fixed at 60 seconds.
   */
  forNarrowedCaller(): { readonly backlog: BacklogDetail; readonly retryAfterSeconds: number } {
    // A plan pause says nothing about other Spaces (it is the operator's switch for the whole plan), so it is kept.
    if (this.backlogKind === "plan_paused") return { backlog: { queued: this.backlog.limit, limit: this.backlog.limit, paused: true }, retryAfterSeconds: this.retryAfterSeconds }
    return { backlog: { queued: this.backlog.limit, limit: this.backlog.limit, paused: false }, retryAfterSeconds: NARROWED_BACKLOG_RETRY_AFTER }
  }
}

/**
 * `Retry-After` in seconds when a narrowed credential hits `ingest_backlog`; it does not follow the account estimate.
 */
export const NARROWED_BACKLOG_RETRY_AFTER = 60

function retryAfterFor(state: { readonly due: number; readonly eta_seconds?: number; readonly paused: boolean }, over: number): number {
  if (state.paused || state.eta_seconds === undefined || state.due === 0) return INGEST_BACKLOG_RETRY_AFTER.max
  const perJob = state.eta_seconds / state.due
  const wait = Math.ceil(over * perJob)
  return Math.min(INGEST_BACKLOG_RETRY_AFTER.max, Math.max(INGEST_BACKLOG_RETRY_AFTER.min, wait))
}

/**
 * The limit for post-publish enrichment jobs (classification, summary, relations, distillation: `fair_class` 1) is this
 * multiple of `tenantQueuedJobs`. They do not block content from becoming searchable (they have their own workers,
 * `jobs/worker-pool.ts`), are often scheduled hours later (merge window, per-tenant distillation rate, free-plan
 * monthly pause), and a file queues at most four. Counted under the foreground limit, a large import would make every
 * later upload return 429 until they drained. A limit is still required to bound the table and disk. Five times covers
 * four enrichment jobs for each file of a full queue.
 */
export const ENRICHMENT_QUEUE_FACTOR = 5

export function enrichmentQueueLimit(limits: DeveloperApiLimits): number {
  return limits.tenantQueuedJobs * ENRICHMENT_QUEUE_FACTOR
}

/**
 * The queue check before a write. The two limits are counted separately and each count stops at its limit. It uses
 * `jobs_tenant_claim_ix` (migration 0126, leading with tenant and class), so each class reads only its own rows, at
 * most up to its limit. The two foreground classes are written as separate equalities (`fair_class = 0`, `= 2`) and
 * combined: `<> 1` is not an index condition, and with `= ANY` the planner prefers fetching everything for the tenant.
 *
 * - Jobs on the way to searchable (fast and recognition: parse, embed, publish, projection, recognition of images,
 *   audio and video; `fair_class` 0 and 2), due or not: limit `tenantQueuedJobs`;
 * - enrichment jobs (`fair_class` 1): limit `enrichmentQueueLimit`.
 */
/**
 * Counts each backlog class up to its limit. $1 tenant, $2 foreground limit, $3 enrichment limit. Exported for the plan
 * test.
 */
export const INGEST_BACKLOG_SQL = `SELECT (SELECT count(*)::int FROM (
               SELECT 1 FROM (
                 (SELECT 1 FROM jobs WHERE tenant = $1 AND status = 'queued' AND fair_class = 0 LIMIT $2::int)
                 UNION ALL
                 (SELECT 1 FROM jobs WHERE tenant = $1 AND status = 'queued' AND fair_class = 2 LIMIT $2::int)
               ) AS foreground LIMIT $2::int
             ) AS backlog) AS searchable,
            (SELECT count(*)::int FROM (
               SELECT 1 FROM jobs WHERE tenant = $1 AND status = 'queued' AND fair_class = 1 LIMIT $3::int
             ) AS backlog) AS enrichment`

/**
 * The check before a write, in one statement: the two backlog counts (`INGEST_BACKLOG_SQL`, counted up to the
 * deployment limits), the account's plan and whether an operator paused new work of that plan
 * (`plan_queue_pauses`, migration 0138). The plan's own limit (`planLimits`: the free plan's queue is smaller) is applied
 * here to the counts; they stop at the deployment limits, which are never smaller, so they are exact up to the plan's.
 */
export const INGEST_CAPACITY_SQL = `SELECT backlog.searchable, backlog.enrichment, account.plan,
            ${planPausedSql("account.plan")} AS plan_paused
       FROM (${INGEST_BACKLOG_SQL}) AS backlog, (SELECT ${tenantPlanSql("$1")} AS plan) AS account`

/**
 * The same check with prepaid tokens on: it also reads whether the account holds purchased tokens (`purchased`), which
 * serves a free account on the paid tier: the deployment's queue limit, and never paused
 * with the free plan. Still one statement.
 */
export const INGEST_CAPACITY_PREPAID_SQL = `SELECT backlog.searchable, backlog.enrichment, account.plan, account.purchased,
            NOT account.purchased AND ${planPausedSql("account.plan")} AS plan_paused
       FROM (${INGEST_BACKLOG_SQL}) AS backlog,
            (SELECT ${tenantPlanSql("$1")} AS plan, ${purchasedTokensHeldSql("$1")} AS purchased) AS account`

/** `Retry-After` while new work of the caller's plan is paused: the longest backlog wait. */
export const PLAN_PAUSED_RETRY_AFTER = INGEST_BACKLOG_RETRY_AFTER.max

export async function assertIngestCapacity(
  db: Queryable,
  limits: DeveloperApiLimits,
  tenantId: string,
): Promise<void> {
  const row = (await db.query<{
    readonly searchable: number; readonly enrichment: number; readonly plan: string; readonly purchased?: boolean; readonly plan_paused: boolean
  }>(
    limits.prepaidBilling === true ? INGEST_CAPACITY_PREPAID_SQL : INGEST_CAPACITY_SQL,
    [tenantId, limits.tenantQueuedJobs, enrichmentQueueLimit(limits)],
  )).rows[0]
  const plan = servicePlan(isDeveloperPlan(row?.plan) ? row.plan : "standard", row?.purchased === true)
  const effective = planLimits(limits, plan)
  const foregroundLimit = effective.tenantQueuedJobs
  const enrichmentLimit = enrichmentQueueLimit(effective)
  const searchable = row?.searchable ?? 0
  const enrichment = row?.enrichment ?? 0
  if (row?.plan_paused === true) {
    // An operator stopped new background work of this plan (`jobs/plan-pauses.ts`); reads and other plans go on.
    queueStats.backpressureRejected()
    throw new IngestBacklogError({ queued: Math.min(searchable, foregroundLimit), limit: foregroundLimit, paused: true }, PLAN_PAUSED_RETRY_AFTER, false, "plan_paused")
  }
  const tripped = searchable >= foregroundLimit
    ? { queued: searchable, limit: foregroundLimit, enrichment: false }
    : enrichment >= enrichmentLimit ? { queued: enrichment, limit: enrichmentLimit, enrichment: true } : undefined
  if (tripped !== undefined) {
    queueStats.backpressureRejected()
    // The estimate is computed only on the rejection path; if it fails, the 429 is still returned without it.
    const state = await readTenantQueueState(db, tenantId).catch((error: unknown) => {
      log.warn("queue.backlog_estimate_failed", { tenant: tenantId }, error)
      return undefined
    })
    // The exact queued count of the full class (the count above stopped at the limit). Computed only on the rejection
    // path.
    const exact = (await db.query<{ readonly queued: number }>(
      "SELECT count(*)::int AS queued FROM jobs WHERE tenant = $1 AND status = 'queued' AND (fair_class = 1) = $2",
      [tenantId, tripped.enrichment],
    ).catch(() => undefined))?.rows[0]?.queued ?? tripped.queued
    const detail: BacklogDetail = {
      queued: exact, limit: tripped.limit, paused: state?.paused ?? false,
      ...(state?.eta_seconds === undefined ? {} : { eta_seconds: state.eta_seconds }),
    }
    const retryAfter = state === undefined ? INGEST_BACKLOG_RETRY_AFTER.min : retryAfterFor(state, exact - tripped.limit + 1)
    throw new IngestBacklogError(detail, retryAfter, tripped.enrichment, plan === "free" ? "free_plan" : undefined)
  }
}

export type TenantUsageFigure = {
  readonly metric: string
  readonly window_start: string
  readonly used: number
  /** Absent when this deployment sets no limit for the metric. */
  readonly limit?: number
}

export type SpaceUsageFigure = TenantUsageFigure & { readonly space_id: string }

type TenantUsageRow = {
  readonly metric: UsageMetric
  readonly window_text: string
  readonly used: number
}

type SpaceUsageRow = TenantUsageRow & { readonly space_id: string }

/**
 * The current windows. Cumulative metrics have a fixed window, so this table has exactly one row per metric and the
 * values are defined only here.
 */
const CURRENT_WINDOWS_SQL = `current_windows (metric, window_start) AS (VALUES ${
  Object.entries(METRICS).map(([metric, definition]) => `('${metric}'::text, ${definition.window})`).join(", ")
})`

function usageFigure(limits: DeveloperApiLimits, scope: "space" | "tenant", row: TenantUsageRow): TenantUsageFigure {
  const limit = METRICS[row.metric][scope](limits)
  return {
    metric: row.metric,
    window_start: row.window_text,
    used: row.used,
    ...(limit === undefined ? {} : { limit }),
  }
}

/**
 * Returns a row even for metrics with zero usage: callers want the remaining amount, and a missing row would make them
 * guess. Limits follow the plan. The free plan adds two rows from the model call ledger
 * (`developer-api/model-budget.ts`): `model_tokens` (tokens generated by language models) and `model_spend_micro_usd`
 * (all billable calls converted to millionths of a US dollar by the price list). `used` in both includes reservations
 * for calls in progress. `standard` does not limit these two and omits them.
 */
export async function readTenantUsage(
  db: Queryable,
  limits: DeveloperApiLimits,
  tenantId: string,
): Promise<readonly TenantUsageFigure[]> {
  const model = await readModelUsage(db, limits, tenantId)
  const effective = planLimits(limits, model.plan)
  const counters = await readCounterUsage(db, effective, tenantId)
  const figures: TenantUsageFigure[] = [...counters]
  if (model.tokens !== undefined) figures.push({ metric: "model_tokens", window_start: model.windowStart, ...model.tokens })
  if (model.spend !== undefined) figures.push({ metric: "model_spend_micro_usd", window_start: model.windowStart, ...model.spend })
  return figures
}

async function readCounterUsage(
  db: Queryable,
  limits: DeveloperApiLimits,
  tenantId: string,
): Promise<readonly TenantUsageFigure[]> {
  const rows = (await db.query<TenantUsageRow>(
    `WITH ${CURRENT_WINDOWS_SQL}
     SELECT current.metric, ${utcTimestampText("current.window_start")} AS window_text,
            (COALESCE(sum(counter.used), 0)
              + CASE WHEN current.metric = 'writes' THEN ${carriedUsageSql("writes_used", "$1")} ELSE 0 END)::bigint AS used
       FROM current_windows AS current
       LEFT JOIN api_usage_counters AS counter
         ON counter.tenant = $1 AND counter.metric = current.metric AND counter.window_start = current.window_start
      GROUP BY current.metric, current.window_start
      ORDER BY current.metric`,
    [tenantId],
  )).rows
  return rows.map((row) => usageFigure(limits, "tenant", row))
}

function invalidUsageCursor(): EngineError {
  return new EngineError("validation_error", 422, "cursor is not a cursor this service issued", "cursor")
}

function encodeSpaceUsageCursor(spaceId: string, metric: string): string {
  return Buffer.from(JSON.stringify([spaceId, metric]), "utf8").toString("base64url")
}

function isCursorPart(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value.length <= 256 && !CONTROL_CHARACTER.test(value)
}

function decodeSpaceUsageCursor(cursor: string): readonly [string, string] {
  let decoded: unknown
  try {
    decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))
  } catch (error) {
    if (error instanceof SyntaxError) throw invalidUsageCursor()
    throw error
  }
  if (!Array.isArray(decoded) || decoded.length !== 2) throw invalidUsageCursor()
  const [spaceId, metric]: readonly unknown[] = decoded
  // The decoded values go straight into SQL parameters: a NUL would fail binding with 22021 and a 500.
  if (!isCursorPart(spaceId) || !isCursorPart(metric)) throw invalidUsageCursor()
  return [spaceId, metric]
}

export type SpaceUsagePage = {
  readonly data: readonly SpaceUsageFigure[]
  readonly next_cursor?: string
}

/**
 * Lists only Spaces visible to the caller, using the same predicate as `GET /v2/spaces`, so narrowed keys are
 * constrained automatically.
 */
export async function readSpaceUsage(
  db: Queryable,
  limits: DeveloperApiLimits,
  input: {
    readonly tenantId: string
    readonly principalId: string
    readonly mode: SpaceAccessMode
    readonly limit: number
    readonly cursor?: string
  },
): Promise<SpaceUsagePage> {
  const params: unknown[] = [input.tenantId, input.principalId]
  let keyset = ""
  if (input.cursor !== undefined) {
    const [spaceId, metric] = decodeSpaceUsageCursor(input.cursor)
    keyset = ` AND (counter.space_id, counter.metric) > ($${params.push(spaceId)}, $${params.push(metric)})`
  }
  const rows = (await db.query<SpaceUsageRow>(
    `WITH ${CURRENT_WINDOWS_SQL}
     SELECT counter.metric, counter.space_id, ${utcTimestampText("counter.window_start")} AS window_text, counter.used
       FROM api_usage_counters AS counter
       JOIN current_windows AS current
         ON current.metric = counter.metric AND current.window_start = counter.window_start
       JOIN collections AS space ON space.tenant = counter.tenant AND space.id = counter.space_id
      WHERE counter.tenant = $1 AND space.deleted = FALSE AND space.state = 'active'
        AND ${spaceAccessPredicate("space", "$2", input.mode)}${keyset}
      ORDER BY counter.space_id, counter.metric
      LIMIT $${params.push(input.limit + 1)}`,
    params,
  )).rows
  const page = rows.slice(0, input.limit)
  const last = page.at(-1)
  return {
    data: page.map((row) => ({ ...usageFigure(limits, "space", row), space_id: row.space_id })),
    ...(rows.length > input.limit && last !== undefined
      ? { next_cursor: encodeSpaceUsageCursor(last.space_id, last.metric) }
      : {}),
  }
}
