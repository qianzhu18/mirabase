import { z } from "zod"

import type { Engine } from "../../engine.js"
import { log } from "../../observability/logger.js"
import { CONTEXT_SOURCES, FEEDBACK_MAX, FEEDBACK_MIN, type ContextSource } from "./plan.js"

/**
 * Turns pack feedback (`POST /v2/retrieval/context/{pack_id}/feedback`, table `context_pack_feedback`) into per-tenant
 * source multipliers: a source whose delivered items are reported as used more often than the tenant's average over all
 * sources gets slightly more budget, and one below the average slightly less.
 *
 * Deployment flag `MIRABASE_CONTEXT_FEEDBACK_WEIGHTS` (`on` / `off`, default `off`): when off, no row is read and
 * shares are unchanged.
 *
 * Rules (all in this file; computed from two existing tables and cached in process):
 * - Only the tenant's own signal: the SQL selects by `tenant` (RLS also applies), the cache is per tenant and nothing
 *   is aggregated across tenants.
 * - Never computed on the request path: a request only reads the cached value (none means no adjustment). A missing or
 *   expired value is recomputed in the background, one computation per tenant at a time, with a statement timeout
 *   (`FEEDBACK_STATEMENT_TIMEOUT_MS`).
 * - Only recent rows: the latest `MAX_RECENT_ROWS` rows through the existing `(tenant, created_at DESC)` index, then
 *   capped per principal; the table is never sorted in full.
 * - Bounded: multipliers are clamped to `FEEDBACK_MIN`–`FEEDBACK_MAX` (0.8–1.25). `plan.ts` clamps again and normalizes
 *   over the enabled sources, so the total budget is unchanged and a disabled source is never enabled.
 * - One principal cannot steer the tenant: each principal's deviation is computed first, and the tenant's deviation is
 *   their average weighted by share of signal, with one principal's weight capped at `MAX_PRINCIPAL_SHARE` (25%). A
 *   single reporting principal moves at most a quarter of the range. Only the latest `MAX_PACKS_PER_PRINCIPAL` packs of
 *   each principal count.
 * - Minimum sample: with fewer than `MIN_PACKS` packs that have feedback, every multiplier is 1; a source with fewer
 *   than `MIN_SOURCE_ITEMS` weighted delivered items stays at 1.
 * - Decay over time: weights have a half-life of `HALF_LIFE_DAYS` days from the time of the first feedback
 *   (`created_at`); feedback on the same pack again does not make it newer.
 *
 * Packs without feedback do not count: no feedback does not mean unused. A failed read never fails the request and
 * counts as no feedback.
 */

export const CONTEXT_FEEDBACK_WEIGHTS_ENV = "MIRABASE_CONTEXT_FEEDBACK_WEIGHTS"
export const MIN_PACKS = 20
export const MIN_SOURCE_ITEMS = 15
export const MAX_PRINCIPAL_SHARE = 0.25
const PRIOR_ITEMS = 10
const HALF_LIFE_DAYS = 14
const WINDOW_DAYS = 90
const MAX_RECENT_ROWS = 5_000
const MAX_PACKS_PER_PRINCIPAL = 200
const MAX_PACKS = 2_000
const CACHE_TTL_MS = 10 * 60_000
const CACHE_CAPACITY = 5_000
export const FEEDBACK_STATEMENT_TIMEOUT_MS = 2_000

/**
 * Reads the flag; an invalid value fails at startup (`engine.ts` checks once when it builds the engine for the
 * developer API).
 */
export function contextFeedbackWeightsEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  const value = env[CONTEXT_FEEDBACK_WEIGHTS_ENV]?.trim().toLowerCase() ?? ""
  if (value === "" || value === "off") return false
  if (value === "on") return true
  throw new Error(`${CONTEXT_FEEDBACK_WEIGHTS_ENV}=${value} is invalid; expected on or off`)
}

export type FeedbackMultipliers = Partial<Record<ContextSource, number>>

export type FeedbackPack = {
  readonly principal: string
  readonly ageDays: number
  /** The citation ids this pack delivered and the source of each (`citations` in the trace). */
  readonly citations: readonly { readonly citation_id: string; readonly source: string }[]
  readonly used: readonly string[]
}

const SourceName = z.enum(CONTEXT_SOURCES)

type Tally = { served: Map<ContextSource, number>; used: Map<ContextSource, number>; weight: number }

function tallyOf(packs: readonly FeedbackPack[]): Tally {
  const tally: Tally = { served: new Map(), used: new Map(), weight: 0 }
  for (const pack of packs) {
    const weight = 0.5 ** (Math.max(0, pack.ageDays) / HALF_LIFE_DAYS)
    tally.weight += weight
    const usedIds = new Set(pack.used)
    for (const citation of pack.citations) {
      const source = SourceName.safeParse(citation.source)
      if (!source.success) continue
      tally.served.set(source.data, (tally.served.get(source.data) ?? 0) + weight)
      if (usedIds.has(citation.citation_id)) tally.used.set(source.data, (tally.used.get(source.data) ?? 0) + weight)
    }
  }
  return tally
}

const sum = (values: Iterable<number>): number => [...values].reduce((total, value) => total + value, 0)

/** A pure function: computes the multipliers from packs that have feedback. See the rules in the file header. */
export function feedbackMultipliers(packs: readonly FeedbackPack[]): FeedbackMultipliers {
  if (packs.length < MIN_PACKS) return {}
  const tenant = tallyOf(packs)
  const totalServed = sum(tenant.served.values())
  const totalUsed = sum(tenant.used.values())
  if (totalServed === 0 || totalUsed === 0 || tenant.weight === 0) return {}
  const average = totalUsed / totalServed
  const byPrincipal = new Map<string, FeedbackPack[]>()
  for (const pack of packs) byPrincipal.set(pack.principal, [...(byPrincipal.get(pack.principal) ?? []), pack])
  const principals = [...byPrincipal.values()].map(tallyOf)
  const shares = cappedShares(principals.map((own) => own.weight))
  const result: FeedbackMultipliers = {}
  for (const source of CONTEXT_SOURCES) {
    if ((tenant.served.get(source) ?? 0) < MIN_SOURCE_ITEMS) continue
    // Each principal's own deviation (shrunk toward the tenant average), weighted by share of signal, with one
    // principal capped at `MAX_PRINCIPAL_SHARE`.
    let deviation = 0
    principals.forEach((own, index) => {
      const rate = ((own.used.get(source) ?? 0) + PRIOR_ITEMS * average) / ((own.served.get(source) ?? 0) + PRIOR_ITEMS)
      const clamped = Math.min(FEEDBACK_MAX, Math.max(FEEDBACK_MIN, rate / average))
      deviation += (shares[index] ?? 0) * (clamped - 1)
    })
    const multiplier = Math.min(FEEDBACK_MAX, Math.max(FEEDBACK_MIN, 1 + deviation))
    const rounded = Math.round(multiplier * 1_000) / 1_000
    if (rounded !== 1) result[source] = rounded
  }
  return result
}

/**
 * Each principal's share of the signal: proportional to its decayed pack count and capped at `MAX_PRINCIPAL_SHARE`,
 * with the excess spread proportionally over those below the cap (water-filling). With fewer than 1 /
 * `MAX_PRINCIPAL_SHARE` principals the shares sum to less than 1, which discounts the signal as intended.
 */
export function cappedShares(weights: readonly number[]): readonly number[] {
  const shares = weights.map(() => 0)
  let open = weights.map((_, index) => index).filter((index) => (weights[index] ?? 0) > 0)
  let mass = 1
  while (open.length > 0 && mass > 1e-12) {
    const total = open.reduce((sum, index) => sum + (weights[index] ?? 0), 0)
    const over = open.filter((index) => mass * (weights[index] ?? 0) / total > MAX_PRINCIPAL_SHARE)
    if (over.length === 0) {
      for (const index of open) shares[index] = mass * (weights[index] ?? 0) / total
      break
    }
    for (const index of over) shares[index] = MAX_PRINCIPAL_SHARE
    mass -= over.length * MAX_PRINCIPAL_SHARE
    open = open.filter((index) => !over.includes(index))
  }
  return shares
}

const CitationsSchema = z.array(z.object({ citation_id: z.string(), source: z.string() }).loose())

/**
 * Reads the tenant's recent packs that have feedback. Only citation ids and sources are read, never text. The latest
 * `MAX_RECENT_ROWS` rows come through `context_pack_feedback_tenant_ix` (`(tenant, created_at DESC)`); the
 * per-principal cap applies within those rows.
 */
export async function readFeedbackPacks(engine: Pick<Engine, "db">, tenant: string): Promise<readonly FeedbackPack[]> {
  return await engine.db.transaction(async (tx) => {
    await tx.query(`SET LOCAL statement_timeout = ${String(FEEDBACK_STATEMENT_TIMEOUT_MS)}`)
    const rows = await tx.query<{ readonly principal_id: string; readonly age_days: number | string; readonly used_citation_ids: readonly string[]; readonly citations: unknown }>(
      `WITH recent AS (
         SELECT f.pack_id, f.principal_id, f.used_citation_ids, f.created_at
           FROM context_pack_feedback f
          WHERE f.tenant = $1 AND f.created_at > now() - make_interval(days => $2::int)
          ORDER BY f.created_at DESC
          LIMIT $3
       ), capped AS (
         SELECT recent.*, row_number() OVER (PARTITION BY recent.principal_id ORDER BY recent.created_at DESC, recent.pack_id) AS nth
           FROM recent
       )
       SELECT capped.principal_id, EXTRACT(EPOCH FROM (now() - capped.created_at)) / 86400 AS age_days, capped.used_citation_ids, t.citations
         FROM capped
         JOIN recall_traces t ON t.id = capped.pack_id AND t.tenant = $1 AND t.mode = 'context'
        WHERE capped.nth <= $4
        ORDER BY capped.created_at DESC, capped.pack_id
        LIMIT $5`,
      [tenant, WINDOW_DAYS, MAX_RECENT_ROWS, MAX_PACKS_PER_PRINCIPAL, MAX_PACKS],
    )
    return rows.rows.flatMap((row) => {
      const citations = CitationsSchema.safeParse(row.citations)
      return citations.success ? [{ principal: row.principal_id, ageDays: Number(row.age_days), citations: citations.data, used: row.used_citation_ids }] : []
    })
  })
}

const cache = new Map<string, { readonly value: FeedbackMultipliers; readonly until: number }>()
const refreshing = new Map<string, Promise<void>>()

/**
 * Recomputes one tenant's multipliers in the background; at most one computation per tenant runs at a time. Tests may
 * await it.
 */
export function refreshTenantFeedback(engine: Pick<Engine, "db">, tenant: string): Promise<void> {
  const running = refreshing.get(tenant)
  if (running !== undefined) return running
  const work = (async () => {
    let value: FeedbackMultipliers
    try {
      value = feedbackMultipliers(await readFeedbackPacks(engine, tenant))
    } catch (error) {
      log.warn("context.feedback_weights_failed", { error: error instanceof Error ? error.name : "unknown" })
      value = {}
    }
    cache.delete(tenant)
    cache.set(tenant, { value, until: Date.now() + CACHE_TTL_MS })
    while (cache.size > CACHE_CAPACITY) {
      const oldest = cache.keys().next()
      if (oldest.done === true) break
      cache.delete(oldest.value)
    }
  })().finally(() => { refreshing.delete(tenant) })
  refreshing.set(tenant, work)
  return work
}

/**
 * For the request path: returns the cached value (an expired one is still used) without waiting for any SQL. A missing
 * or expired value starts one background refresh that is not awaited.
 */
export function cachedFeedbackMultipliers(engine: Pick<Engine, "db">, tenant: string, now = Date.now()): FeedbackMultipliers | undefined {
  const hit = cache.get(tenant)
  if (hit === undefined || hit.until <= now) void refreshTenantFeedback(engine, tenant)
  return hit?.value
}

/** For tests: clears the cache so that changed data takes effect without waiting for it to expire. */
export function clearFeedbackWeightCache(): void {
  cache.clear()
}
