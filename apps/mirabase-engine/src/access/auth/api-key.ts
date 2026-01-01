import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { z } from "zod"

import type { Queryable } from "@mirabase/database"
import { runAcrossAllTenants } from "@mirabase/database"

import { developerAccountApprovalStatusSql, developerAccountBlockedSql, developerAccountSuspendedSql } from "../../developer-api/account-state.js"
import { log } from "../../observability/logger.js"
import { StoredMetadataScopeSchema } from "../../entries/entry-metadata.js"
import { unauthorized } from "./errors.js"
import {
  CapabilitySchema,
  type Capability,
  type IdentityTokenVerifier,
  type TokenVerificationResult,
  type VerifiedApiKey,
} from "./model.js"

/**
 * Each key has a row in `principal_identities` whose `subject` is the key id. The issuer must pass the URL check of
 * `VerifiedExternalIdentitySchema`; `.invalid` never resolves, so it cannot collide with a real IdP.
 */
export const API_KEY_ISSUER = "https://api-keys.mirabase.invalid"
export const API_KEY_TOKEN_PREFIX = "mb_live_"

const API_KEY_ENTROPY_BYTES = 32
// 32 bytes of base64url are always 43 characters. A malformed token is rejected without a database query.
const API_KEY_TOKEN = /^mb_live_[A-Za-z0-9_-]{43}$/

export function generateApiKeyToken(): string {
  return `${API_KEY_TOKEN_PREFIX}${randomBytes(API_KEY_ENTROPY_BYTES).toString("base64url")}`
}

export function hashApiKeyToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest()
}

type ApiKeyRow = {
  readonly id: string
  readonly tenant: string
  readonly principal_id: string
  readonly secret_hash: Uint8Array
  readonly capabilities: readonly string[]
  readonly allowed_space_ids: readonly string[] | null
  readonly metadata_scope: unknown
  /** Approval status of the team, stored on the owner's row. `NULL` means the tenant has no developer account. */
  readonly approval_status: "pending" | "approved" | "rejected" | null
  /** Not revoked, not expired and the account not suspended. A row that is not live is refused like a missing one. */
  readonly live: boolean
}

/** Resolution of `last_used_at`. Key verification runs on every request and must not write a row each time. */
const LAST_USED_RESOLUTION_MS = 60_000
/**
 * Maximum number of keys this process remembers. When reached the cache is cleared; the worst case is one extra write
 * per key.
 */
const LAST_USED_CACHE_KEYS = 10_000

/**
 * Records that the key was just used (`last_used_at`), with one-minute resolution.
 *
 * - The process skips a key it recorded within the last minute, and the statement only writes when the stored value is
 *   older than a minute, so concurrent replicas write once.
 * - `SKIP LOCKED`: a row held by another transaction (a write transaction reads the key back `FOR SHARE`) is skipped.
 *   Key verification must not wait for a lock to record a timestamp. A skipped attempt is not remembered, so the next
 *   request retries.
 * - A failure is not an error: authentication still succeeds and a log line is written.
 */
export async function touchApiKey(db: Queryable, touched: Map<string, number>, key: { readonly tenant: string; readonly id: string }): Promise<void> {
  const now = performance.now()
  const last = touched.get(key.id)
  if (last !== undefined && now - last < LAST_USED_RESOLUTION_MS) return
  try {
    // `fresh` means another replica wrote within the last minute, as of statement start. `written` means this statement
    // wrote. Neither means the row was locked.
    const result = await runAcrossAllTenants("api-key-last-used", () => db.query<{ readonly written: boolean; readonly fresh: boolean | null }>(
      `WITH due AS (
         SELECT tenant, id FROM api_keys
          WHERE tenant = $1 AND id = $2
            AND (last_used_at IS NULL OR last_used_at < clock_timestamp() - interval '1 minute')
            FOR NO KEY UPDATE SKIP LOCKED
       ), written AS (
         UPDATE api_keys SET last_used_at = clock_timestamp()
          WHERE (tenant, id) IN (SELECT tenant, id FROM due)
         RETURNING 1
       )
       SELECT EXISTS (SELECT 1 FROM written) AS written,
              (SELECT last_used_at >= clock_timestamp() - interval '1 minute' FROM api_keys WHERE tenant = $1 AND id = $2) AS fresh`,
      [key.tenant, key.id],
    ))
    const outcome = result.rows[0]
    if (outcome?.written === true || outcome?.fresh === true) {
      if (touched.size >= LAST_USED_CACHE_KEYS) touched.clear()
      touched.set(key.id, now)
    }
  } catch (error) {
    log.warn("api_key.last_used_not_recorded", { key_id: key.id }, error)
  }
}

// A revoked, expired or suspended key comes back as a row that is not `live`, instead of no row: "this hash was never
// issued" is then a separate answer, and the only one the verifier remembers.
export const FIND_API_KEY_SQL = `
SELECT id, tenant, principal_id, secret_hash, capabilities, allowed_space_ids, metadata_scope,
       ${developerAccountApprovalStatusSql("api_keys.tenant")} AS approval_status,
       (revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > clock_timestamp())
        AND NOT ${developerAccountSuspendedSql("api_keys.tenant")}) AS live
  FROM api_keys
 WHERE secret_hash = $1
`

/**
 * How long a hash with no key row is refused without asking the database again. A request with a bad key is verified
 * twice (tenant scoping, then the route), and a misconfigured client repeats the same bad key; both would otherwise
 * cost a query each time. Only "no such row" is remembered: tokens are generated by the server, so a hash that was
 * never issued does not become valid later, while revocation, expiry and suspension are still read on every request.
 */
const UNKNOWN_KEY_TTL_MS = 30_000
/** Maximum number of hashes remembered in each of the two sets below; when reached the set is cleared. */
const KEY_CACHE_HASHES = 10_000
/**
 * How many lookups for tokens this process has not yet seen verify may run at once. A flood of well-formed random
 * tokens then holds at most this many pooled connections; keys that verified before go straight to the database, so
 * signed-in traffic does not queue behind it. Must stay below the pool size.
 */
const UNPROVEN_LOOKUP_SLOTS = 3

/** Runs at most `slots` tasks at a time, the rest in arrival order. */
function createGate(slots: number): <T>(task: () => Promise<T>) => Promise<T> {
  let free = slots
  const waiting: (() => void)[] = []
  return async (task) => {
    if (free > 0) free -= 1
    else await new Promise<void>((resolve) => { waiting.push(resolve) })
    try {
      return await task()
    } finally {
      // The slot passes directly to the next waiter, so a newcomer cannot overtake the queue.
      const next = waiting.shift()
      if (next === undefined) free += 1
      else next()
    }
  }
}

/**
 * Queries the database on every request for every key that exists, so a revocation takes effect on the next request.
 * Only the absence of a key is remembered for a short time, and lookups for tokens not seen before are limited in
 * number (`UNKNOWN_KEY_TTL_MS`, `UNPROVEN_LOOKUP_SLOTS`): requests without a valid key are not rate limited, and this
 * bounds what they cost.
 *
 * The lookup crosses tenants because its purpose is to find the key's tenant. The lookup key is the hash of a 256-bit
 * random string and cannot be guessed, so locating by the hash index is not a side channel. A match is still compared
 * in constant time so database equality is not the only check.
 *
 * Account approval is checked in the same query, so approving or rejecting takes effect on the next request. Approval
 * is per team and read from the owner's row only; a tenant can have several account rows, and an unfiltered scalar
 * subquery would fail with multiple rows. Pending and rejected accounts are denied regardless of
 * `MIRABASE_DEVELOPER_ACCOUNT_APPROVAL`: the switch only decides whether a new account starts as pending.
 */
export function createApiKeyVerifier(db: Queryable, now: () => number = () => performance.now()): IdentityTokenVerifier {
  const touched = new Map<string, number>()
  /** Hashes with no key row, with the time each stops being trusted. */
  const unknown = new Map<string, number>()
  /** Hashes that verified in this process; their lookups skip the gate. Never a reason to skip the lookup itself. */
  const proven = new Set<string>()
  const unprovenLookup = createGate(UNPROVEN_LOOKUP_SLOTS)
  const isUnknown = (id: string): boolean => {
    const until = unknown.get(id)
    if (until === undefined) return false
    if (now() < until) return true
    unknown.delete(id)
    return false
  }
  return Object.freeze({
    async verifyAccessToken(token: string): Promise<TokenVerificationResult> {
      if (!API_KEY_TOKEN.test(token)) return { ok: false }
      const hash = hashApiKeyToken(token)
      const hashId = hash.toString("base64")
      if (isUnknown(hashId)) return { ok: false }
      // The absence is recorded before the gate's slot is released, so copies of one bad token that queued together
      // are answered from memory and need one query, not one each.
      const lookup = async (): Promise<ApiKeyRow | undefined> => {
        if (isUnknown(hashId)) return undefined
        const result = await runAcrossAllTenants("api-key-lookup", () => db.query<ApiKeyRow>(FIND_API_KEY_SQL, [hash]))
        const found = result.rows[0]
        if (found === undefined) {
          if (unknown.size >= KEY_CACHE_HASHES) unknown.clear()
          unknown.set(hashId, now() + UNKNOWN_KEY_TTL_MS)
        }
        return found
      }
      const row = proven.has(hashId) ? await lookup() : await unprovenLookup(lookup)
      if (row === undefined) return { ok: false }
      const stored = Buffer.from(row.secret_hash)
      if (stored.length !== hash.length || !timingSafeEqual(stored, hash)) return { ok: false }
      if (!row.live) {
        proven.delete(hashId)
        return { ok: false }
      }
      if (proven.size >= KEY_CACHE_HASHES) proven.clear()
      proven.add(hashId)
      if (row.approval_status === "rejected") return { ok: false, account_denied: "account_rejected" }
      if (row.approval_status === "pending") return { ok: false, account_denied: "account_pending_approval" }
      // A CHECK constraint guards the value domain. A parse failure means the data was corrupted past the constraint,
      // so it throws (500) instead of returning 401.
      const capabilities: readonly Capability[] = z.array(CapabilitySchema).parse(row.capabilities)
      const apiKey: VerifiedApiKey = {
        key_id: row.id,
        tenant_id: row.tenant,
        principal_id: row.principal_id,
        capabilities,
        ...(row.allowed_space_ids === null ? {} : { allowed_space_ids: row.allowed_space_ids }),
        // A CHECK constraint and validation at issuance guard the shape. A parse failure means corrupted data, so it
        // throws (500) instead of passing as unscoped.
        ...(row.metadata_scope === null ? {} : { metadata_scope: StoredMetadataScopeSchema.parse(row.metadata_scope) }),
      }
      await touchApiKey(db, touched, row)
      return { ok: true, identity: { issuer: API_KEY_ISSUER, subject: row.id }, api_key: apiKey }
    },
  })
}

/**
 * Routes `mb_live_` tokens to the key verifier and everything else to OIDC. The OIDC path returns the underlying
 * verifier's object unchanged, so identity, delegation and failure semantics stay the same.
 */
export function createCompositeTokenVerifier(input: {
  readonly apiKeys: IdentityTokenVerifier
  readonly oidc: IdentityTokenVerifier
}): IdentityTokenVerifier {
  const { apiKeys, oidc } = input
  return Object.freeze({
    verifyAccessToken: (token: string): Promise<TokenVerificationResult> =>
      token.startsWith(API_KEY_TOKEN_PREFIX) ? apiKeys.verifyAccessToken(token) : oidc.verifyAccessToken(token),
  })
}

export type LiveApiKey = {
  readonly capabilities: readonly string[]
  readonly allowed_space_ids: readonly string[] | null
  /** Raw JSONB of the metadata scope. Used only to tell whether the key has a scope; not parsed here. */
  readonly metadata_scope: unknown
  /** Text form, passed back to PostgreSQL for comparison only so the timestamp never goes through a JS Date. */
  readonly expires_text: string | null
}

/**
 * Authoritative re-check inside the write transaction. `FOR SHARE` conflicts with the `UPDATE` of a revocation, so only
 * two interleavings exist:
 *
 * - The revocation takes the row lock first: this query waits for its commit, READ COMMITTED re-evaluates the WHERE
 *   clause, the row no longer qualifies, and the result is 401.
 * - This query takes the row lock first: the revocation returns only after this write transaction ends.
 *
 * Once a revocation returns, no write made with the key can still commit. A check outside the transaction does not give
 * this guarantee. Uses `clock_timestamp()` because `now()` is the transaction start time and would treat a key that
 * expires while waiting for the lock as live.
 *
 * Suspended and rejected developer accounts (`developerAccountBlockedSql`) are blocked both at request entry and inside
 * the write transaction, including every chunk of an async job, so suspension and rejection apply to queued and running
 * jobs immediately. Where `developer_accounts` is empty the condition is always true.
 */
export async function lockLiveApiKey(
  queryable: Queryable,
  tenantId: string,
  principalId: string,
  keyId: string,
): Promise<LiveApiKey> {
  const row = (await queryable.query<LiveApiKey>(
    `SELECT capabilities, allowed_space_ids, metadata_scope, expires_at::text AS expires_text FROM api_keys
      WHERE tenant = $1 AND id = $2 AND principal_id = $3
        AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > clock_timestamp())
        AND NOT ${developerAccountBlockedSql("api_keys.tenant")}
      FOR SHARE OF api_keys`,
    [tenantId, keyId, principalId],
  )).rows[0]
  if (row === undefined) throw unauthorized()
  return row
}
