import type { KnowledgeRepoLimits } from "../developer-api/knowledge-repos-config.js"

/**
 * In-process limits for public knowledge repositories. Like `developer-limits.ts` they are a per-process load guard, so
 * N replicas allow N times the limit. Spending is bounded elsewhere: the inner `/v2` rate-limits by the curator key's
 * per-minute limit, and the answer tool is off by default.
 *
 * - Requests per minute per source IP (token bucket whose capacity is the per-minute limit and refills in a minute);
 * - Tool calls per day (UTC) per source IP;
 * - Tool calls per minute per repository (token bucket);
 * - Answers generated per day (UTC) across all repositories.
 *
 * The clock is injectable for tests.
 */
export type KnowledgeRepoDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly retryAfterSeconds: number; readonly reason: "ip_rate" | "ip_daily" | "repo_rate" | "answer_daily" | "worker_ceiling" }

export type KnowledgeRepoLimiter = {
  /** One HTTP request (any JSON-RPC method). */
  takeRequest(ip: string): KnowledgeRepoDecision
  /** One tool call. A token is taken from both limits only if both have one. */
  takeCall(ip: string, repo: string): KnowledgeRepoDecision
  /** One answer. Charged only when the answer tool is actually called. */
  takeAnswer(): KnowledgeRepoDecision
  /**
   * Returns the client name used as the counter key for this network prefix today. The name comes from the caller's
   * `User-Agent` and is self-declared, so a new name per request would create a new counter key per request. Within one
   * prefix and day, `MAX_PRODUCTS_PER_PREFIX` distinct names are counted separately (two clients behind one egress
   * remain two) and all others count as `OVERFLOW_PRODUCT`. `prefix` is the counter key of the network prefix, not the
   * address.
   */
  clientProduct(prefix: string, product: string): string
  /** For tests: number of IP records held in memory. */
  readonly trackedClients: () => number
}

type Bucket = { tokens: number; updatedAtMs: number }
type DayCount = { day: string; count: number }

const MS_PER_MINUTE = 60_000
const MS_PER_DAY = 86_400_000
/**
 * Memory cap per table (minute buckets, daily counts, client names per prefix). A full table first drops its own
 * expired records (full buckets, counts from other days) and, if still full, the oldest records down to `TRIM_TO`.
 *
 * The tables are capped separately so that one full table never evicts records of another: evicting minute buckets to
 * make room for daily counts would disable the per-minute limit, and clearing a whole table would reset everyone's
 * daily counts.
 *
 * Trimming to 90% at once avoids scanning the whole table for every new address once the cap is reached.
 */
const MAX_TRACKED_PER_TABLE = 50_000
const TRIM_TO = Math.floor(MAX_TRACKED_PER_TABLE * 0.9)

/** Number of client names counted separately per network prefix per day. */
export const MAX_PRODUCTS_PER_PREFIX = 8
/** All client names beyond that count under this one. */
export const OVERFLOW_PRODUCT = "other"

type DayProducts = { day: string; readonly products: Set<string> }

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

function secondsToNextUtcDay(ms: number): number {
  return Math.max(1, Math.ceil((MS_PER_DAY - (ms % MS_PER_DAY)) / 1000))
}

export function createKnowledgeRepoLimiter(limits: KnowledgeRepoLimits, now: () => number = () => Date.now()): KnowledgeRepoLimiter {
  const ipBuckets = new Map<string, Bucket>()
  const repoBuckets = new Map<string, Bucket>()
  const ipDays = new Map<string, DayCount>()
  const prefixProducts = new Map<string, DayProducts>()
  let answers: DayCount = { day: "", count: 0 }

  /**
   * Prunes a full table: its own expired records first, then the oldest down to `TRIM_TO` (`Map` iterates in insertion
   * order). Other tables are untouched.
   */
  const pruneTable = <T>(pool: Map<string, T>, expired: (value: T) => boolean): void => {
    if (pool.size < MAX_TRACKED_PER_TABLE) return
    for (const [key, value] of pool) if (expired(value)) pool.delete(key)
    if (pool.size < MAX_TRACKED_PER_TABLE) return
    for (const key of pool.keys()) {
      if (pool.size <= TRIM_TO) return
      pool.delete(key)
    }
  }
  const pruneBuckets = (atMs: number): void => pruneTable(ipBuckets, (bucket) => atMs - bucket.updatedAtMs >= MS_PER_MINUTE)
  const pruneDays = (atMs: number): void => {
    const today = utcDay(atMs)
    pruneTable(ipDays, (count) => count.day !== today)
  }

  const refilled = (pool: Map<string, Bucket>, key: string, limit: number, atMs: number): Bucket => {
    const bucket = pool.get(key) ?? { tokens: limit, updatedAtMs: atMs }
    const elapsed = Math.max(0, atMs - bucket.updatedAtMs)
    bucket.tokens = Math.min(limit, bucket.tokens + elapsed / (MS_PER_MINUTE / limit))
    bucket.updatedAtMs = atMs
    pool.set(key, bucket)
    return bucket
  }

  const waitFor = (bucket: Bucket, limit: number): number => Math.max(1, Math.ceil((1 - bucket.tokens) * (MS_PER_MINUTE / limit) / 1000))

  const dayCount = (key: string, atMs: number): DayCount => {
    const today = utcDay(atMs)
    const current = ipDays.get(key)
    if (current !== undefined && current.day === today) return current
    const fresh = { day: today, count: 0 }
    ipDays.set(key, fresh)
    return fresh
  }

  return {
    takeRequest(ip) {
      const atMs = now()
      pruneBuckets(atMs)
      const bucket = refilled(ipBuckets, ip, limits.ipRequestsPerMinute, atMs)
      if (bucket.tokens < 1) return { allowed: false, reason: "ip_rate", retryAfterSeconds: waitFor(bucket, limits.ipRequestsPerMinute) }
      bucket.tokens -= 1
      return { allowed: true }
    },

    takeCall(ip, repo) {
      const atMs = now()
      pruneDays(atMs)
      const daily = dayCount(ip, atMs)
      if (daily.count >= limits.ipCallsPerDay) return { allowed: false, reason: "ip_daily", retryAfterSeconds: secondsToNextUtcDay(atMs) }
      const bucket = refilled(repoBuckets, repo, limits.repoCallsPerMinute, atMs)
      if (bucket.tokens < 1) return { allowed: false, reason: "repo_rate", retryAfterSeconds: waitFor(bucket, limits.repoCallsPerMinute) }
      bucket.tokens -= 1
      daily.count += 1
      return { allowed: true }
    },

    takeAnswer() {
      const atMs = now()
      const today = utcDay(atMs)
      if (answers.day !== today) answers = { day: today, count: 0 }
      if (answers.count >= limits.answersPerDay) return { allowed: false, reason: "answer_daily", retryAfterSeconds: secondsToNextUtcDay(atMs) }
      answers.count += 1
      return { allowed: true }
    },

    clientProduct(prefix, product) {
      const today = utcDay(now())
      pruneTable(prefixProducts, (seen) => seen.day !== today)
      let seen = prefixProducts.get(prefix)
      if (seen === undefined || seen.day !== today) {
        seen = { day: today, products: new Set() }
        prefixProducts.set(prefix, seen)
      }
      if (seen.products.has(product)) return product
      if (seen.products.size >= MAX_PRODUCTS_PER_PREFIX) return OVERFLOW_PRODUCT
      seen.products.add(product)
      return product
    },

    trackedClients: () => ipBuckets.size + ipDays.size,
  }
}
