import type { MiddlewareHandler } from "hono"

import { isDeveloperMcpTransportPath } from "./mcp/paths.js"
import { errorBody } from "../contract.js"
import { consoleRequestsPerMinute, tenantRequestsPerMinute, type DeveloperApiLimits } from "../developer-api/config.js"
import { EngineError } from "../engine-error.js"
import { IngestBacklogError } from "./usage-counters.js"
import { isPrepaidPlan, planLimits, type TenantPlanCache } from "../developer-api/plans.js"
import { rateLimitKind, TASK_RECORD_LIMIT_MESSAGE_PREFIX } from "./developer-remediation.js"
import { authContentNarrowed } from "../access/space-access.js"
import type { AuthContext } from "../access/auth/index.js"
import type { CloudHonoEnv } from "./http.js"
import { createWaitQueues, waitInLine, wakeHead } from "./wait-in-line.js"
import { noteSharedLimitFallback, sharedLimits, waitForSharedSlots, type SharedLimitStore } from "./shared-limits.js"

/**
 * Rate limits of `/v2`: request rate and per-Space write concurrency. By default they are computed in the process as a
 * per-process load guard, so N replicas allow N times the limit. With `MIRABASE_DEVELOPER_SHARED_LIMITS=on`, shared
 * state in the database decides (`shared-limits.ts`, migration 0130) with the same rules and values, falling back to
 * the process on database errors. Neither is the billing measure; that is the quota in the database, see
 * `usage-counters.ts`.
 */
export type RateClass = "read" | "write"

export type RateDecision = {
  readonly limit: number
  readonly remaining: number
  /** Seconds until the bucket is full. */
  readonly resetSeconds: number
  /** Set only on rejection: seconds until the next token. */
  readonly retryAfterSeconds?: number
}

export type SpaceWriteSlot = { release(): void }

export type DeveloperLimiter = {
  /** Deployment-level values; the shared decision (`shared-limits.ts`) derives capacities from them. */
  readonly limits: DeveloperApiLimits
  /**
   * `effective` is the quota of the tenant's plan (`planLimits` in `developer-api/plans.ts`). The deployment-level
   * values apply when it is omitted.
   */
  takeRequest(auth: AuthContext, rateClass: RateClass, effective?: DeveloperApiLimits): RateDecision
  /**
   * Console session (cookie) requests use their own buckets and do not consume key or plan API limits: one bucket per
   * session, plus an outer bucket shared by all sessions of the account (`consoleRequestsPerMinute`). The rate is set
   * for interactive use, independent of the plan; billing quotas (storage, writes, model) are still enforced in the
   * database.
   */
  takeConsoleRequest(session: { readonly sessionId: string; readonly tenant: string }, rateClass: RateClass): RateDecision
  /** Takes a slot immediately or throws 429. */
  acquireSpaceWrite(tenantId: string, spaceId: string): SpaceWriteSlot
  /** Waits briefly (`limits.slotWaitMs`) for a slot, then throws 429. Write routes use this. */
  waitForSpaceWrite(tenantId: string, spaceId: string): Promise<SpaceWriteSlot>
  /** Number of key buckets held in memory. */
  readonly trackedBuckets: () => number
  /** Number of tenant outer buckets held in memory. */
  readonly trackedTenantBuckets: () => number
  /** Number of console buckets held in memory (sessions and accounts together). */
  readonly trackedConsoleBuckets: () => number
}

type Bucket = { tokens: number; updatedAtMs: number }

const MS_PER_MINUTE = 60_000
/**
 * Process-wide cap on requests waiting for a write slot. Each holds a fully read body, so an unbounded queue would
 * exhaust memory.
 */
const MAX_WAITING_WRITES = 256
const SWEEP_INTERVAL_MS = MS_PER_MINUTE

function rateSubject(auth: AuthContext): string {
  // Reachable without a key when `cloud_developer` uses OIDC; the bucket is then keyed by principal, so no request goes
  // unlimited.
  return JSON.stringify([auth.tenant_id, auth.api_key?.key_id ?? null, auth.principal_id])
}

/**
 * Bucket capacity equals the per-minute limit, so `RateLimit-Limit` matches the configuration and an empty bucket
 * refills in a minute. The clock is monotonic, unaffected by system time changes, and injectable for tests.
 */
export function createDeveloperLimiter(
  limits: DeveloperApiLimits,
  now: () => number = () => performance.now(),
): DeveloperLimiter {
  const buckets = new Map<string, Bucket>()
  // Outer bucket: issuing many keys in one tenant must not multiply its request rate.
  const tenantBuckets = new Map<string, Bucket>()
  // Console session buckets, separate from key buckets: session requests take no token from key or plan limits.
  const consoleBuckets = new Map<string, Bucket>()
  const activeWrites = new Map<string, number>()
  const waitingWrites = createWaitQueues()
  let lastSweepMs = now()

  const perMinute = (rateClass: RateClass, effective: DeveloperApiLimits): number =>
    rateClass === "read" ? effective.readRequestsPerMinute : effective.writeRequestsPerMinute

  // A full bucket is equivalent to no bucket and can be dropped. Buckets exist only for verified credentials, so their
  // number is bounded by the active keys.
  const sweep = (atMs: number): void => {
    if (atMs - lastSweepMs < SWEEP_INTERVAL_MS) return
    lastSweepMs = atMs
    for (const pool of [buckets, tenantBuckets, consoleBuckets]) {
      for (const [key, bucket] of pool) {
        if (atMs - bucket.updatedAtMs >= MS_PER_MINUTE) pool.delete(key)
      }
    }
  }

  const refilled = (pool: Map<string, Bucket>, key: string, limit: number, atMs: number): Bucket => {
    const bucket = pool.get(key) ?? { tokens: limit, updatedAtMs: atMs }
    const elapsedMs = Math.max(0, atMs - bucket.updatedAtMs)
    bucket.tokens = Math.min(limit, bucket.tokens + elapsedMs / (MS_PER_MINUTE / limit))
    bucket.updatedAtMs = atMs
    pool.set(key, bucket)
    return bucket
  }

  const decisionOf = (bucket: Bucket, limit: number, tokensBefore: number, allowed: boolean): RateDecision =>
    rateDecision(limit, bucket.tokens, tokensBefore, allowed)

  const spaceKey = (tenantId: string, spaceId: string): string => JSON.stringify([tenantId, spaceId])
  const tooManyWrites = (): EngineError => new EngineError("rate_limited", 429, "too many concurrent writes to this Space")
  const acquireSpaceWrite = (tenantId: string, spaceId: string): SpaceWriteSlot => {
    const key = spaceKey(tenantId, spaceId)
    const active = activeWrites.get(key) ?? 0
    if (active >= limits.spaceWriteConcurrency) throw tooManyWrites()
    activeWrites.set(key, active + 1)
    let released = false
    return {
      release() {
        if (released) return
        released = true
        const next = (activeWrites.get(key) ?? 1) - 1
        if (next <= 0) activeWrites.delete(key)
        else activeWrites.set(key, next)
        wakeHead(waitingWrites, key)
      },
    }
  }

  return {
    limits,
    takeRequest(auth, rateClass, effective = limits) {
      const atMs = now()
      sweep(atMs)
      const limit = perMinute(rateClass, effective)
      const bucket = refilled(buckets, `${rateClass}:${rateSubject(auth)}`, limit, atMs)
      if (bucket.tokens < 1) return decisionOf(bucket, limit, bucket.tokens, false)
      // A token is taken from both buckets only if both have one: a request rejected by the key limit does not consume
      // the tenant total, and the reverse.
      const tenantLimit = tenantRequestsPerMinute(effective, rateClass)
      const tenantBucket = refilled(tenantBuckets, `${rateClass}:${auth.tenant_id}`, tenantLimit, atMs)
      if (tenantBucket.tokens < 1) return decisionOf(tenantBucket, tenantLimit, tenantBucket.tokens, false)
      bucket.tokens -= 1
      tenantBucket.tokens -= 1
      return decisionOf(bucket, limit, bucket.tokens + 1, true)
    },

    takeConsoleRequest(session, rateClass) {
      const atMs = now()
      sweep(atMs)
      const limit = consoleRequestsPerMinute(limits, rateClass, "session")
      const bucket = refilled(consoleBuckets, JSON.stringify([rateClass, "session", session.sessionId]), limit, atMs)
      if (bucket.tokens < 1) return decisionOf(bucket, limit, bucket.tokens, false)
      const accountLimit = consoleRequestsPerMinute(limits, rateClass, "account")
      const account = refilled(consoleBuckets, JSON.stringify([rateClass, "account", session.tenant]), accountLimit, atMs)
      if (account.tokens < 1) return decisionOf(account, accountLimit, account.tokens, false)
      bucket.tokens -= 1
      account.tokens -= 1
      return decisionOf(bucket, limit, bucket.tokens + 1, true)
    },

    acquireSpaceWrite,

    async waitForSpaceWrite(tenantId, spaceId) {
      const key = spaceKey(tenantId, spaceId)
      let waitingEverywhere = 0
      for (const queue of waitingWrites.values()) waitingEverywhere += queue.length
      const maxWaiters = waitingEverywhere >= MAX_WAITING_WRITES ? 0 : Math.max(8, limits.spaceWriteConcurrency * 4)
      const shared = sharedLimits()
      if (shared !== undefined) {
        try {
          return await sharedSpaceWrite(shared, waitingWrites, key, tenantId, spaceId, limits, maxWaiters, tooManyWrites)
        } catch (error) {
          if (error instanceof EngineError) throw error
          noteSharedLimitFallback("space_write", error)
        }
      }
      return waitInLine({
        queues: waitingWrites,
        key,
        free: () => (activeWrites.get(key) ?? 0) < limits.spaceWriteConcurrency,
        take: () => acquireSpaceWrite(tenantId, spaceId),
        maxWaitMs: limits.slotWaitMs,
        // Waiting requests hold fully read bodies, so a process-wide count stops accepting waiters when full.
        maxWaiters,
        busy: tooManyWrites,
      })
    },

    trackedBuckets: () => buckets.size,
    trackedTenantBuckets: () => tenantBuckets.size,
    trackedConsoleBuckets: () => consoleBuckets.size,
  }
}

/** Task records one key may write in an hour. */
export const TASK_RECORDS_PER_HOUR = 200
/**
 * Task records one tenant may write in an hour, whatever the number of its keys (review 1201 m1: issuing more keys must
 * not multiply the allowance, the same reason the request rate has a tenant bucket).
 */
export const TASK_RECORDS_PER_TENANT_PER_HOUR = 1_000
const MS_PER_HOUR = 3_600_000

/** 429 `rate_limited` with `limit: "task_records"`; `Retry-After` is the time until the next record is allowed. */
export class TaskRecordLimitError extends EngineError {
  constructor(readonly retryAfterSeconds: number, perHour: number, who: "key" | "account" = "key") {
    super("rate_limited", 429, `${TASK_RECORD_LIMIT_MESSAGE_PREFIX}: ${who === "key" ? "a key" : "an account"} writes at most ${String(perHour)} per hour`)
  }
}

export type TaskRecordLimiter = {
  /**
   * Takes one record from the key's and the tenant's hourly allowance or throws `TaskRecordLimitError` (nothing is
   * taken when either is short). The returned function gives both back; the route calls it when the attempt should not
   * count (see `developer-task-routes.ts`).
   */
  take(auth: AuthContext): () => void
  /** Key and tenant buckets held. */
  readonly trackedBuckets: () => number
}

/**
 * The same token bucket as the request rate, over an hour, twice: per key (tenant, key, principal, like the request
 * rate) `perHour` records at once, refilled evenly (one every 18 seconds at 200), and per tenant `perTenantHour` (one
 * every 3.6 seconds at 1,000), so more keys do not mean more records. In the process only, like the request rate
 * without `MIRABASE_DEVELOPER_SHARED_LIMITS`: N API replicas allow N times both figures. The shared store refills per
 * minute and an hourly bucket there needs a migration, which this limit was to do without; it is load and flooding
 * protection, not the billing measure (each record is also charged as one write against the monthly quota).
 */
export function createTaskRecordLimiter(
  perHour: number = TASK_RECORDS_PER_HOUR,
  now: () => number = () => performance.now(),
  perTenantHour: number = TASK_RECORDS_PER_TENANT_PER_HOUR,
): TaskRecordLimiter {
  const buckets = new Map<string, Bucket>()
  let lastSweepMs = now()
  const refilled = (key: string, capacity: number, atMs: number): Bucket => {
    const bucket = buckets.get(key) ?? { tokens: capacity, updatedAtMs: atMs }
    bucket.tokens = Math.min(capacity, bucket.tokens + Math.max(0, atMs - bucket.updatedAtMs) / (MS_PER_HOUR / capacity))
    bucket.updatedAtMs = atMs
    buckets.set(key, bucket)
    return bucket
  }
  return {
    take(auth) {
      const atMs = now()
      // A bucket idle for an hour is full again, which is the same as no bucket.
      if (atMs - lastSweepMs >= SWEEP_INTERVAL_MS) {
        lastSweepMs = atMs
        for (const [key, bucket] of buckets) if (atMs - bucket.updatedAtMs >= MS_PER_HOUR) buckets.delete(key)
      }
      const held = [
        { bucket: refilled(`key:${rateSubject(auth)}`, perHour, atMs), capacity: perHour, who: "key" as const },
        { bucket: refilled(`tenant:${auth.tenant_id}`, perTenantHour, atMs), capacity: perTenantHour, who: "account" as const },
      ]
      // Both are checked before either is taken: a refusal takes nothing from the other bucket.
      for (const { bucket, capacity, who } of held) {
        if (bucket.tokens < 1) throw new TaskRecordLimitError(Math.max(1, Math.ceil((1 - bucket.tokens) * (MS_PER_HOUR / capacity) / 1000)), capacity, who)
      }
      for (const { bucket } of held) bucket.tokens -= 1
      let returned = false
      return () => {
        if (returned) return
        returned = true
        for (const { bucket, capacity } of held) bucket.tokens = Math.min(capacity, bucket.tokens + 1)
      }
    },
    trackedBuckets: () => buckets.size,
  }
}

/**
 * Builds the four numbers of a decision. Shared by the in-process and shared paths, so `RateLimit-*` and `Retry-After`
 * are identical.
 */
export function rateDecision(limit: number, tokensAfter: number, tokensBefore: number, allowed: boolean): RateDecision {
  const msPerToken = MS_PER_MINUTE / limit
  const decision = { limit, remaining: Math.floor(tokensAfter), resetSeconds: Math.ceil((limit - tokensAfter) * msPerToken / 1000) }
  return allowed ? decision : { ...decision, retryAfterSeconds: Math.max(1, Math.ceil((1 - tokensBefore) * msPerToken / 1000)) }
}

/**
 * Shared decision over a group of buckets (key or session first, then tenant or account). When allowed it reports the
 * first bucket; when rejected, the first bucket that is short, in the same order as the in-process check.
 */
async function sharedRateDecision(
  store: SharedLimitStore,
  buckets: readonly { readonly key: readonly string[]; readonly capacity: number }[],
): Promise<RateDecision> {
  const cacheKey = JSON.stringify(buckets.map((bucket) => [bucket.key, bucket.capacity]))
  const askedAt = performance.now()
  const cached = cachedDenial(store, cacheKey, askedAt)
  if (cached !== undefined) return cached
  // The store decides at some point between request and reply. Timing from the request keeps the cache from admitting
  // later than the store when the reply is slow.
  const taken = await store.takeRate(buckets)
  if (taken.allowed) {
    const before = taken.tokens[0] ?? 0
    return rateDecision(buckets[0]?.capacity ?? 1, before - 1, before, true)
  }
  rememberDenial(store, cacheKey, buckets, taken.tokens, askedAt)
  const index = Math.max(0, taken.tokens.findIndex((tokens) => tokens < 1))
  const before = taken.tokens[index] ?? 0
  return rateDecision(buckets[index]?.capacity ?? 1, before, before, false)
}

/**
 * A rejected group of buckets is cached in the process until the earliest moment it could have enough tokens, so a
 * saturated key does not take a row lock in the database on every request within Retry-After. The cached decision is
 * never stricter than the store: other replicas only remove tokens and tokens refill only with time, so the store would
 * reject until then too. The cache is attached to the store (a different store has its own) and holds at most
 * `MAX_CACHED_DENIALS` groups.
 */
type CachedDenial = {
  readonly untilMs: number
  readonly atMs: number
  readonly capacity: number
  readonly tokens: number
}

const MAX_CACHED_DENIALS = 10_000
const deniedByStore = new WeakMap<SharedLimitStore, Map<string, CachedDenial>>()

function cachedDenial(store: SharedLimitStore, cacheKey: string, atMs: number): RateDecision | undefined {
  const denials = deniedByStore.get(store)
  const denial = denials?.get(cacheKey)
  if (denial === undefined) return undefined
  if (atMs >= denial.untilMs) {
    denials?.delete(cacheKey)
    return undefined
  }
  const tokens = Math.min(denial.capacity, denial.tokens + (atMs - denial.atMs) * denial.capacity / MS_PER_MINUTE)
  return rateDecision(denial.capacity, tokens, tokens, false)
}

function rememberDenial(
  store: SharedLimitStore,
  cacheKey: string,
  buckets: readonly { readonly capacity: number }[],
  tokens: readonly number[],
  atMs: number,
): void {
  const index = Math.max(0, tokens.findIndex((value) => value < 1))
  const capacity = buckets[index]?.capacity ?? 1
  // The longest time any short bucket needs to reach one token; until then the group stays rejected.
  let waitMs = 0
  buckets.forEach((bucket, position) => {
    const value = tokens[position] ?? 0
    if (value < 1) waitMs = Math.max(waitMs, (1 - value) * MS_PER_MINUTE / bucket.capacity)
  })
  if (waitMs <= 0) return
  let denials = deniedByStore.get(store)
  if (denials === undefined) {
    denials = new Map()
    deniedByStore.set(store, denials)
  }
  if (denials.size >= MAX_CACHED_DENIALS) {
    for (const [key, denial] of denials) if (atMs >= denial.untilMs) denials.delete(key)
    if (denials.size >= MAX_CACHED_DENIALS) return
  }
  denials.set(cacheKey, { untilMs: atMs + waitMs, atMs, capacity, tokens: tokens[index] ?? 0 })
}

/**
 * Request rate decision for a key: in-process or shared (`MIRABASE_DEVELOPER_SHARED_LIMITS`), falling back to
 * in-process on database errors.
 */
export async function takeRequestDecision(
  limiter: DeveloperLimiter,
  auth: AuthContext,
  rateClass: RateClass,
  effective: DeveloperApiLimits = limiter.limits,
): Promise<RateDecision> {
  const store = sharedLimits()
  if (store === undefined) return limiter.takeRequest(auth, rateClass, effective)
  try {
    return await sharedRateDecision(store, [
      { key: ["rate", rateClass, "key", auth.tenant_id, auth.api_key?.key_id ?? "", auth.principal_id],
        capacity: rateClass === "read" ? effective.readRequestsPerMinute : effective.writeRequestsPerMinute },
      { key: ["rate", rateClass, "tenant", auth.tenant_id], capacity: tenantRequestsPerMinute(effective, rateClass) },
    ])
  } catch (error) {
    noteSharedLimitFallback("request_rate", error)
    return limiter.takeRequest(auth, rateClass, effective)
  }
}

/** Request rate decision for a console session: in-process or shared. */
export async function takeConsoleRequestDecision(
  limiter: DeveloperLimiter,
  session: { readonly sessionId: string; readonly tenant: string },
  rateClass: RateClass,
): Promise<RateDecision> {
  const store = sharedLimits()
  if (store === undefined) return limiter.takeConsoleRequest(session, rateClass)
  try {
    return await sharedRateDecision(store, [
      { key: ["rate", rateClass, "session", session.sessionId], capacity: consoleRequestsPerMinute(limiter.limits, rateClass, "session") },
      { key: ["rate", rateClass, "account", session.tenant], capacity: consoleRequestsPerMinute(limiter.limits, rateClass, "account") },
    ])
  } catch (error) {
    noteSharedLimitFallback("console_rate", error)
    return limiter.takeConsoleRequest(session, rateClass)
  }
}

async function sharedSpaceWrite(
  store: SharedLimitStore,
  queues: ReturnType<typeof createWaitQueues>,
  queueKey: string,
  tenantId: string,
  spaceId: string,
  limits: DeveloperApiLimits,
  maxWaiters: number,
  busy: () => EngineError,
): Promise<SpaceWriteSlot> {
  const outcome = await waitForSharedSlots({
    store, queues, queueKey,
    slots: [{ key: ["space-write", tenantId, spaceId], limit: limits.spaceWriteConcurrency }],
    waitFor: () => true,
    maxWaitMs: limits.slotWaitMs,
    maxWaiters,
    busy,
    aborted: busy,
  })
  if (outcome.kind === "full") throw busy()
  return { release: () => outcome.lease.release() }
}

/**
 * These use `POST` only because the query does not fit a query string; they do not change the knowledge base. Same test
 * as `registerRecallReadRoutes`.
 * Feedback counts too: it writes a row beside the trace, not to the knowledge base.
 */
function isRetrievalQuery(path: string): boolean {
  return path === "/v2/retrieval/search" || path === "/v2/retrieval/context" || path === "/v2/retrieval/answer"
    || /^\/v2\/retrieval\/context\/[^/]+\/feedback$/u.test(path)
}

/**
 * Console session reads of the knowledge layer and the memory views: the map, the item list, an
 * item, the dossier by id, the profile and the related memories. Each reads across a Space or a source and costs what
 * the same read costs a key, so it is metered like one. The other session GETs (lists, usage,
 * settings) stay on the console bucket alone.
 */
const SESSION_PLAN_READS: readonly RegExp[] = [
  /^\/v2\/spaces\/[^/]+\/knowledge$/u,
  /^\/v2\/spaces\/[^/]+\/knowledge\/items$/u,
  /^\/v2\/knowledge\/items\/[^/]+$/u,
  /^\/v2\/entries\/[^/]+\/dossier$/u,
  /^\/v2\/spaces\/[^/]+\/profile$/u,
  /^\/v2\/memories\/[^/]+\/related$/u,
]

/**
 * Console session requests that also count against the plan's API read rate: search, context and answer from the
 * retrieval playground, and the heavy reads of `SESSION_PLAN_READS` (`HEAD` is `GET` for the session gate, so for this
 * test too).
 */
export function isSessionPlanRead(method: string, path: string): boolean {
  const upper = method.toUpperCase()
  if (upper === "POST") return path === "/v2/retrieval/search" || path === "/v2/retrieval/context" || path === "/v2/retrieval/answer"
  return (upper === "GET" || upper === "HEAD") && SESSION_PLAN_READS.some((pattern) => pattern.test(path))
}

/**
 * The outer `/mcp` request counts as a read. A tool call passes through `/v2` inside and is counted again there as a
 * read or write, so it takes two tokens. `initialize` and `tools/list` have no inner request and take only this one.
 */
function isMcpTransport(path: string): boolean {
  return isDeveloperMcpTransportPath(path)
}

/**
 * Batch read of processing status by version: `POST` only because the ids do not fit a query string; it does not change
 * the knowledge base.
 */
function isStatusQuery(path: string): boolean {
  return path === "/v2/versions/batch-status"
}

/** The memory graph walk is a read; it is a POST only because its start set does not fit a query string. */
function isMemoryGraphWalk(method: string, path: string): boolean {
  return method === "POST" && /^\/v2\/spaces\/[^/]+\/memory\/graph$/u.test(path)
}

/**
 * The table aggregate of the knowledge layer (`MIRABASE_KNOWLEDGE_MAP`) is a read: a computation over a stored table, a
 * POST only because its conditions are a JSON body. It takes a retrieval slot, not a write slot.
 */
function isKnowledgeAggregate(method: string, path: string): boolean {
  return method === "POST" && /^\/v2\/spaces\/[^/]+\/knowledge\/tables\/[^/]+\/aggregate$/u.test(path)
}

export function rateClassOf(method: string, path: string): RateClass {
  const upper = method.toUpperCase()
  return upper === "GET" || upper === "HEAD" || upper === "OPTIONS" || isRetrievalQuery(path) || isMcpTransport(path) || isStatusQuery(path)
    || isMemoryGraphWalk(upper, path) || isKnowledgeAggregate(upper, path)
    ? "read" : "write"
}

function rateLimitHeaders(decision: RateDecision): Readonly<Record<string, string>> {
  return {
    "RateLimit-Limit": String(decision.limit),
    "RateLimit-Remaining": String(decision.remaining),
    "RateLimit-Reset": String(decision.resetSeconds),
  }
}

/**
 * `Retry-After` for 429s from other layers. Exhausted quotas are excluded: waiting a few seconds does not help.
 * `space_busy` is a 409 but also clears after a short wait.
 */
const RETRY_AFTER_SECONDS: Readonly<Record<string, number>> = { rate_limited: 1, ingest_backlog: 30, space_busy: 1, too_many_waiters: 1, too_many_jobs: 30 }

function retryAfterOf(error: unknown, auth: AuthContext): number | undefined {
  // A queue-full 429 uses the estimated wait (30 to 600 seconds, `usage-counters.ts`); narrowed credentials get a fixed
  // value; other codes use the table above.
  if (error instanceof IngestBacklogError) return authContentNarrowed(auth) ? error.forNarrowedCaller().retryAfterSeconds : error.retryAfterSeconds
  if (error instanceof TaskRecordLimitError) return error.retryAfterSeconds
  return error instanceof EngineError ? RETRY_AFTER_SECONDS[error.code] : undefined
}

/**
 * Runs after tenant scoping, which resolves the identity. Requests without an identity are not counted; the route
 * returns 401 and there is nothing to key a bucket by. Headers are written after the response is final, because
 * `app.onError` builds a new response for route errors.
 */
export function developerRequestLimit(
  limiter: DeveloperLimiter,
  plans?: {
    readonly limits: DeveloperApiLimits
    readonly cache: TenantPlanCache
    /** Prepaid tokens (hosted build): the rates of a prepaid tenant follow its balance tier. */
    readonly prepaidLimits?: (limits: DeveloperApiLimits, tenant: string, keyId: string | undefined) => Promise<DeveloperApiLimits>
  },
): MiddlewareHandler<CloudHonoEnv> {
  return async (context, next) => {
    const auth = context.get("cloudAuth")
    if (auth === undefined) {
      await next()
      return undefined
    }
    const rateClass = rateClassOf(context.req.method, context.req.path)
    // Console sessions (cookie recognized by the session gate) use their own bucket and do not consume the plan's API
    // limit.
    const session = context.get("consoleSession")
    // Rates depend on the plan, cached in the process for a minute. If the plan cannot be read, the deployment-level
    // limits apply: a database hiccup must not reject requests.
    const effectiveLimits = async (): Promise<DeveloperApiLimits | undefined> => {
      if (plans === undefined) return undefined
      const plan = await plans.cache.planOf(auth.tenant_id).catch(() => "standard" as const)
      // Prepaid tokens: the rate depends on the balance tier (purchased tokens left, only granted tokens left, none
      // left), cached for 30 seconds (`billing/metering.ts`).
      if (plans.prepaidLimits !== undefined && isPrepaidPlan(plans.limits, plan)) {
        return plans.prepaidLimits(plans.limits, auth.tenant_id, auth.api_key?.key_id)
      }
      return planLimits(plans.limits, plan)
    }
    // Resolved at most once per request; retrieval routes read the plan's slot count from the context.
    let resolvedLimits: Promise<DeveloperApiLimits | undefined> | undefined
    const planLimitsOnce = (): Promise<DeveloperApiLimits | undefined> => {
      resolvedLimits ??= effectiveLimits().then((limits) => {
        if (limits !== undefined) context.set("developerPlanLimits", limits)
        return limits
      })
      return resolvedLimits
    }
    let decision: RateDecision
    if (session !== undefined) {
      decision = await takeConsoleRequestDecision(limiter, { sessionId: session.sessionId, tenant: session.tenant }, rateClass)
      // Retrieval playground calls (search, context, answer) and the knowledge and memory views also count against the
      // plan's API read rate. A script can send the session cookie with the console `Origin` (a GET is not checked for
      // it at all), and the console bucket must not become a way around the plan limit. Other console pages are
      // unaffected.
      if (decision.retryAfterSeconds === undefined && isSessionPlanRead(context.req.method, context.req.path)) {
        const api = await takeRequestDecision(limiter, auth, "read", await planLimitsOnce())
        if (api.retryAfterSeconds !== undefined) decision = api
      }
    } else {
      decision = await takeRequestDecision(limiter, auth, rateClass, await planLimitsOnce())
    }
    const headers = rateLimitHeaders(decision)
    if (decision.retryAfterSeconds !== undefined) {
      return context.json(
        errorBody("rate_limited", 429, "request rate limit exceeded", context.get("requestId")),
        429,
        { ...headers, "Retry-After": String(decision.retryAfterSeconds) },
      )
    }
    await next()
    // A 429 for a full concurrency slot carries no `RateLimit-*` headers: they describe the rate bucket, which may
    // still have tokens, and would suggest no wait is needed. `limit: "concurrency"` in the envelope and `Retry-After`
    // apply instead. The same holds for the hourly task record limit (`limit: "task_records"`).
    const concurrency = context.error instanceof EngineError && context.error.code === "rate_limited"
      && rateLimitKind(context.error.message) !== "request_rate"
    if (!concurrency) for (const [name, value] of Object.entries(headers)) context.res.headers.set(name, value)
    const retryAfter = retryAfterOf(context.error, auth)
    if (retryAfter !== undefined) context.res.headers.set("Retry-After", String(retryAfter))
    return undefined
  }
}

function outsideKeyNarrowing(auth: AuthContext, spaceId: string): boolean {
  return auth.api_key?.allowed_space_ids?.includes(spaceId) === false
}

/**
 * Runs a write while holding a write slot of the Space (4 by default). Writes to a Space are serialized anyway, so
 * extra requests would only hold connections while waiting on the same lock. They first wait in the process
 * (`limits.slotWaitMs`, 1 second by default, holding no connection and no lock) and get a 429 if no slot frees up.
 *
 * Called by the handler after the body is read and before a connection is taken. A slot is never held while the body is
 * read, or a few slow requests from a key without access to the Space could block all its writes. Writes without a
 * Space in the path (`/v2/uploads/{id}/...`, `/v2/entries/{id}/...`) learn the Space from the ledger or the entry and
 * check visibility before calling.
 *
 * Spaces outside the caller's narrowing take no slot: the handler returns 404, whereas a 429 here would reveal that the
 * Space exists and is busy.
 */
export async function withSpaceWriteSlot<T>(
  limiter: DeveloperLimiter,
  auth: AuthContext,
  spaceId: string,
  work: () => Promise<T>,
): Promise<T> {
  if (outsideKeyNarrowing(auth, spaceId)) return work()
  const slot = await limiter.waitForSpaceWrite(auth.tenant_id, spaceId)
  try {
    return await work()
  } finally {
    slot.release()
  }
}

/**
 * Runs work that calls other commands while holding the Space's slot. Slots are not reentrant: a path command that
 * calls an id command, or a batch that runs several commands, would reject itself with 429 at concurrency 1 if both
 * levels took a slot. The outer level takes one and passes down a limiter that treats this Space as held, so an inner
 * `withSpaceWriteSlot` takes no second slot.
 *
 * Only the held Space is exempt; inner writes to other Spaces take those Spaces' slots as usual.
 */
export async function withHeldSpaceWriteSlot<T>(
  limiter: DeveloperLimiter,
  auth: AuthContext,
  spaceId: string,
  work: (held: DeveloperLimiter) => Promise<T>,
): Promise<T> {
  const mine = (tenantId: string, target: string): boolean => tenantId === auth.tenant_id && target === spaceId
  const held: DeveloperLimiter = {
    ...limiter,
    acquireSpaceWrite: (tenantId, target) => mine(tenantId, target) ? { release() {} } : limiter.acquireSpaceWrite(tenantId, target),
    waitForSpaceWrite: async (tenantId, target) => mine(tenantId, target) ? { release() {} } : limiter.waitForSpaceWrite(tenantId, target),
  }
  return withSpaceWriteSlot(limiter, auth, spaceId, () => work(held))
}

/** Sets the total body read timeout for `/v2`; `readCloudJson` and `readCloudBytes` read it from the context. */
export function developerBodyReadTimeout(limits: DeveloperApiLimits): MiddlewareHandler<CloudHonoEnv> {
  return async (context, next) => {
    context.set("bodyReadTimeoutMs", limits.bodyReadTimeoutSeconds * 1000)
    await next()
  }
}
