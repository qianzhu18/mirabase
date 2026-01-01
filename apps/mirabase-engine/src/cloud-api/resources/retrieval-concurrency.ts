import { resolveDeveloperLimits, tenantRetrievalConcurrency, type DeveloperApiLimits } from "../../developer-api/config.js"
import { EngineError } from "../../engine-error.js"
import { planPolicy } from "../../hosted-seam/plan-policy.js"
import { AGENT_ROLE, type AuthContext } from "../../access/auth/model.js"
import { createWaitQueues, waitInLine, waitingIn, wakeHead, type WaitQueues } from "../wait-in-line.js"
import { noteSharedLimitFallback, sharedLimits, waitForSharedSlots } from "../shared-limits.js"

export const MAX_CLOUD_RETRIEVALS_PER_PRINCIPAL = 2
export const MAX_CLOUD_ANSWERS_PER_PRINCIPAL = 1

type LeasePool = Map<string, Map<string, number>>

const activeRetrievals: LeasePool = new Map()
const activeAnswers: LeasePool = new Map()
/**
 * Retrieval slots in use per tenant, for callers with a tenant limit. Callers without one (the App) are not counted.
 */
const tenantRetrievals = new Map<string, number>()
/**
 * Requests queued for a slot (`wait-in-line.ts`). Only the developer API retrieval routes queue; `/v1` retrieval does
 * not.
 */
const answerWaiters = createWaitQueues()
const retrievalWaiters = createWaitQueues()

function waitersOf(pool: LeasePool): WaitQueues {
  return pool === activeAnswers ? answerWaiters : retrievalWaiters
}

function waiterKey(tenantId: string, principalId: string): string {
  return JSON.stringify([tenantId, principalId])
}

export type CloudOperationLease = {
  /** Keeps the slot held until the underlying work settles when the deadline only stops the wait. */
  holdUntil(settled: Promise<void>): void
  release(): void
}
export type CloudRetrievalLease = CloudOperationLease

function activeCount(pool: LeasePool, tenantId: string, principalId: string): number {
  return pool.get(tenantId)?.get(principalId) ?? 0
}

function decrement(pool: LeasePool, tenantId: string, principalId: string): void {
  const principals = pool.get(tenantId)
  if (principals === undefined) return
  const next = (principals.get(principalId) ?? 1) - 1
  if (next <= 0) principals.delete(principalId)
  else principals.set(principalId, next)
  if (principals.size === 0) pool.delete(tenantId)
  wakeHead(waitersOf(pool), waiterKey(tenantId, principalId))
}

function acquireLease(options: {
  readonly pool: LeasePool
  readonly tenantId: string
  readonly principalId: string
  readonly limit: number
  readonly message: string
  /** Tenant limit. Only developer API keys have one; by default no tenant total is counted. */
  readonly tenantLimit?: number
}): CloudOperationLease {
  const { pool, tenantId, principalId, limit, message, tenantLimit } = options
  const active = activeCount(pool, tenantId, principalId)
  if (active >= limit) throw new EngineError("rate_limited", 429, message)
  if (tenantLimit !== undefined && (tenantRetrievals.get(tenantId) ?? 0) >= tenantLimit) {
    throw new EngineError("rate_limited", 429, message)
  }
  if (tenantLimit !== undefined) tenantRetrievals.set(tenantId, (tenantRetrievals.get(tenantId) ?? 0) + 1)
  const free = (): void => {
    decrement(pool, tenantId, principalId)
    if (tenantLimit === undefined) return
    const next = (tenantRetrievals.get(tenantId) ?? 1) - 1
    if (next <= 0) tenantRetrievals.delete(tenantId)
    else tenantRetrievals.set(tenantId, next)
  }
  const principals = pool.get(tenantId) ?? new Map<string, number>()
  principals.set(principalId, active + 1)
  pool.set(tenantId, principals)

  let released = false
  let deferredUntil: Promise<void> | undefined
  return {
    holdUntil(settled) {
      if (released || deferredUntil !== undefined) return
      deferredUntil = settled
    },
    release() {
      if (released) return
      released = true
      if (deferredUntil === undefined) {
        free()
        return
      }
      void deferredUntil.then(free, free)
    },
  }
}

/**
 * Returns this caller's retrieval concurrency slots. Without a key it is 2: OIDC and delegated callers do not read the
 * config. The Agent tier is wider because an Agent issues tool calls in parallel. Answer slots have no tiers: they
 * guard against burning tokens in parallel, which applies to Agents too.
 */
export function retrievalLeaseLimit(
  env: Readonly<Record<string, string | undefined>>,
  auth: AuthContext,
  /**
   * The limits of the caller's plan (`developerPlanLimits` of the request, set on `/v2` and `/mcp`). Without it the
   * plan is not known and a key without the agent role gets what the build's plan policy gives an unknown plan
   * (`PlanPolicy.unknownPlanConcurrency`: the deployment's figure in the open build, which has one plan).
   */
  planLimits?: Pick<DeveloperApiLimits, "retrievalConcurrency" | "agentRetrievalConcurrency">,
): number {
  if (auth.api_key === undefined) return MAX_CLOUD_RETRIEVALS_PER_PRINCIPAL
  const limits = planLimits ?? planUnknownLimits(resolveDeveloperLimits(env))
  return auth.roles.includes(AGENT_ROLE) ? limits.agentRetrievalConcurrency : limits.retrievalConcurrency
}

function planUnknownLimits(limits: DeveloperApiLimits): Pick<DeveloperApiLimits, "retrievalConcurrency" | "agentRetrievalConcurrency"> {
  return {
    retrievalConcurrency: planPolicy().unknownPlanConcurrency(limits).retrievalConcurrency,
    agentRetrievalConcurrency: limits.agentRetrievalConcurrency,
  }
}

/**
 * Returns this tenant's total retrieval concurrency. Per-principal slots can be multiplied by creating more principals
 * in an open-signup tenant, so key callers get a tenant-wide limit as well. Without a key it is `undefined`.
 */
export function retrievalTenantLimit(
  env: Readonly<Record<string, string | undefined>>,
  auth: AuthContext,
): number | undefined {
  return auth.api_key === undefined ? undefined : tenantRetrievalConcurrency(resolveDeveloperLimits(env))
}

/**
 * Single-process load protection, not billing or a distributed rate limit. A timed-out job keeps its slot until it
 * really settles.
 */
export function acquireCloudRetrievalLease(
  tenantId: string,
  principalId: string,
  limit: number = MAX_CLOUD_RETRIEVALS_PER_PRINCIPAL,
  tenantLimit?: number,
): CloudRetrievalLease {
  return acquireLease({
    pool: activeRetrievals,
    tenantId,
    principalId,
    limit,
    message: "too many concurrent retrieval requests",
    ...(tenantLimit === undefined ? {} : { tenantLimit }),
  })
}

/** Answers are counted separately so generation does not use up retrieval slots or burn tokens in parallel. */
export function acquireCloudAnswerLease(
  tenantId: string,
  principalId: string,
  limit: number = MAX_CLOUD_ANSWERS_PER_PRINCIPAL,
): CloudOperationLease {
  return acquireLease({
    pool: activeAnswers,
    tenantId,
    principalId,
    limit,
    message: "too many concurrent answer requests",
  })
}

/**
 * Queues briefly when answer slots are busy instead of returning 429 at once.
 *
 * Bounded: it waits at most `maxWaitMs` (0 disables queueing; the route default is 10 seconds, set by
 * `MIRABASE_ANSWER_LEASE_WAIT_MS`), with at most `MAX_CLOUD_ANSWER_WAITERS_PER_PRINCIPAL` waiters per principal; beyond
 * that it is still 429.
 *
 * First come, first served: a release wakes only the head of the queue, and new requests queue behind existing waiters.
 * A client that disconnects while queued leaves the queue, holds no slot and gets 499. Like `acquireLease`, this is
 * single-process load protection, not a distributed queue.
 */
export const MAX_CLOUD_ANSWER_WAITERS_PER_PRINCIPAL = 2

export async function waitForCloudAnswerLease(
  tenantId: string,
  principalId: string,
  /**
   * `limit` is passed only by the developer API answer route (`developerAnswerLeaseLimit`). The default is 1 slot and 2
   * waiters per principal.
   */
  options: { readonly maxWaitMs: number; readonly signal?: AbortSignal; readonly limit?: number },
): Promise<CloudOperationLease> {
  const limit = options.limit ?? MAX_CLOUD_ANSWERS_PER_PRINCIPAL
  return waitInLine({
    queues: answerWaiters,
    key: waiterKey(tenantId, principalId),
    free: () => activeCount(activeAnswers, tenantId, principalId) < limit,
    take: () => acquireCloudAnswerLease(tenantId, principalId, limit),
    maxWaitMs: options.maxWaitMs,
    // The queue limit scales with the slot limit: 2 waiters per slot.
    maxWaiters: MAX_CLOUD_ANSWER_WAITERS_PER_PRINCIPAL * limit,
    busy: () => new EngineError("rate_limited", 429, "too many concurrent answer requests"),
    aborted: () => new EngineError("request_aborted", 499, "client closed the request while waiting for an answer slot"),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
}

/**
 * Returns how many answers this caller may run at once. Key callers use the figure of their plan (6 by default), since
 * one backend key often asks for several users. Callers without a key (console sessions) get 1, like the App. Without
 * the plan's limits (`developerPlanLimits` of the request) the plan is not known and the caller gets the plan policy's
 * figure for an unknown plan, as for retrieval slots (`retrievalLeaseLimit`).
 */
export function developerAnswerLeaseLimit(
  env: Readonly<Record<string, string | undefined>>,
  auth: AuthContext,
  planLimits?: Pick<DeveloperApiLimits, "answerConcurrency">,
): number {
  if (auth.api_key === undefined) return MAX_CLOUD_ANSWERS_PER_PRINCIPAL
  if (planLimits !== undefined) return planLimits.answerConcurrency
  return planPolicy().unknownPlanConcurrency(resolveDeveloperLimits(env)).answerConcurrency
}

/**
 * Takes an answer slot for the developer API answer route (`developerAnswerLeaseLimit`). With shared limits on, slots
 * are tracked in the database; otherwise it behaves exactly like `waitForCloudAnswerLease`.
 */
export async function waitForDeveloperAnswerLease(
  env: Readonly<Record<string, string | undefined>>,
  auth: AuthContext,
  options: { readonly maxWaitMs: number; readonly signal?: AbortSignal; readonly planLimits?: Pick<DeveloperApiLimits, "answerConcurrency"> | undefined },
): Promise<CloudOperationLease> {
  const limit = developerAnswerLeaseLimit(env, auth, options.planLimits)
  const store = sharedLimits()
  if (store !== undefined) {
    const busy = (): EngineError => new EngineError("rate_limited", 429, "too many concurrent answer requests")
    try {
      const outcome = await waitForSharedSlots({
        store, queues: answerWaiters, queueKey: waiterKey(auth.tenant_id, auth.principal_id),
        slots: [{ key: ["answer", "principal", auth.tenant_id, auth.principal_id], limit }],
        waitFor: () => true,
        maxWaitMs: options.maxWaitMs,
        maxWaiters: MAX_CLOUD_ANSWER_WAITERS_PER_PRINCIPAL * limit,
        busy,
        aborted: () => new EngineError("request_aborted", 499, "client closed the request while waiting for an answer slot"),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      if (outcome.kind === "full") throw busy()
      return outcome.lease
    } catch (error) {
      if (error instanceof EngineError) throw error
      noteSharedLimitFallback("answer_lease", error)
    }
  }
  return waitForCloudAnswerLease(auth.tenant_id, auth.principal_id, {
    maxWaitMs: options.maxWaitMs, limit, ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
}

/** Maximum queued retrievals per principal: four times the slot limit, at least 4. */
export function retrievalWaitersLimit(limit: number): number {
  return Math.max(4, limit * 4)
}

/**
 * Queues when retrieval slots are busy (developer API search and context) instead of an immediate 429 with a 1 second
 * retry. A slot is held for one retrieval: tens of milliseconds on the `fast` tier, 0.5 to 1 second with embedding and
 * reranking, so the wait (`retrievalSlotWaitMs`) has to cover a few of those.
 *
 * Waits only for the principal's own slots. A full tenant limit still rejects at once: the tenant is overloaded and
 * queueing would make it worse. `/v1` does not call this.
 */
export async function waitForCloudRetrievalLease(
  tenantId: string,
  principalId: string,
  options: { readonly limit: number; readonly tenantLimit?: number; readonly maxWaitMs: number; readonly signal?: AbortSignal },
): Promise<CloudRetrievalLease> {
  return waitInLine({
    queues: retrievalWaiters,
    key: waiterKey(tenantId, principalId),
    free: () => activeCount(activeRetrievals, tenantId, principalId) < options.limit,
    take: () => acquireCloudRetrievalLease(tenantId, principalId, options.limit, options.tenantLimit),
    maxWaitMs: options.maxWaitMs,
    maxWaiters: retrievalWaitersLimit(options.limit),
    busy: () => new EngineError("rate_limited", 429, "too many concurrent retrieval requests"),
    aborted: () => new EngineError("request_aborted", 499, "client closed the request while waiting for a retrieval slot"),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
}

/**
 * Takes a retrieval slot for developer API routes; slot limit, tenant limit and wait time come from deployment config.
 * With `MIRABASE_DEVELOPER_SHARED_LIMITS=on` slots are tracked in the database (`shared-limits.ts`) and shared across
 * replicas. The rules are the same: a full principal limit queues, a full tenant limit rejects at once. On a database
 * error it falls back to in-process slots.
 */
export async function waitForDeveloperRetrievalLease(
  env: Readonly<Record<string, string | undefined>>,
  auth: AuthContext,
  signal?: AbortSignal,
  planLimits?: DeveloperApiLimits,
): Promise<CloudRetrievalLease> {
  // The account total stays the deployment's figure: only the per-principal slots follow the plan.
  const tenantLimit = retrievalTenantLimit(env, auth)
  const limit = retrievalLeaseLimit(env, auth, planLimits)
  const maxWaitMs = resolveDeveloperLimits(env).retrievalSlotWaitMs
  const store = sharedLimits()
  if (store !== undefined) {
    const busy = (): EngineError => new EngineError("rate_limited", 429, "too many concurrent retrieval requests")
    try {
      const outcome = await waitForSharedSlots({
        store, queues: retrievalWaiters, queueKey: waiterKey(auth.tenant_id, auth.principal_id),
        slots: [
          { key: ["retrieval", "principal", auth.tenant_id, auth.principal_id], limit },
          ...(tenantLimit === undefined ? [] : [{ key: ["retrieval", "tenant", auth.tenant_id], limit: tenantLimit }]),
        ],
        // Wait only for the principal's own slots; a full tenant limit rejects at once.
        waitFor: (index) => index === 1,
        maxWaitMs,
        maxWaiters: retrievalWaitersLimit(limit),
        busy,
        aborted: () => new EngineError("request_aborted", 499, "client closed the request while waiting for a retrieval slot"),
        ...(signal === undefined ? {} : { signal }),
      })
      if (outcome.kind === "full") throw busy()
      return outcome.lease
    } catch (error) {
      if (error instanceof EngineError) throw error
      noteSharedLimitFallback("retrieval_lease", error)
    }
  }
  return waitForCloudRetrievalLease(auth.tenant_id, auth.principal_id, {
    limit,
    maxWaitMs,
    ...(tenantLimit === undefined ? {} : { tenantLimit }),
    ...(signal === undefined ? {} : { signal }),
  })
}

/** For tests: the number of retrievals this principal has queued. */
export function queuedCloudRetrievals(tenantId: string, principalId: string): number {
  return waitingIn(retrievalWaiters, waiterKey(tenantId, principalId))
}
