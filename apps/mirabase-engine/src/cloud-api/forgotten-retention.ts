import { runAcrossAllTenants, type Queryable } from "@mirabase/database"

import type { AuthContext } from "../access/auth/index.js"
import { withEngineTenant, type Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { entryIdOfDistilledFact } from "../consolidation/entry-distillation.js"
import { resolveDeveloperLimits } from "../developer-api/config.js"
import { dropForgotten, forgetHolderId, forgetHolderIdSql, forgottenByOf, FORGOTTEN_RELATION, readForgottenWith } from "../memory/provenance.js"
import { log } from "../observability/logger.js"
import { createDeveloperLimiter } from "./developer-limits.js"
import type { EntryCommandContext } from "./entry-commands.js"
import { eraseMemory } from "./memory-governance.js"
import { jobAuth } from "./tree-jobs/auth.js"

/**
 * Forgotten memories are erased after a retention (security review 1129 #5): `DELETE /v2/memories/{id}` hides a memory
 * and keeps its text so `POST /v2/memories/{id}/restore` can bring it back, for
 * `MIRABASE_DEVELOPER_FORGOTTEN_RETENTION_DAYS` (1 to 365, 30 by default); after that the memory lifecycle sweep
 * (`memory-lifecycle-sweep.ts`, hourly) erases it as `DELETE …?mode=erase` would (`eraseMemory`), with what was forgotten
 * with it. Before, `DELETE` erased at once, and integrations that use it for deletion requests rely on the text
 * going: now it goes within the retention.
 *
 * What is erased is what the forget recorded (`readForgottenWith`), not fresh copies of the sentence that are in effect
 * now. A source entry moved to the trash since does not stop it: privacy wins over
 * the trash (R1).
 *
 * The erase runs as the owner of the memory's Space, rebuilt from the directory as for a background job (`jobAuth`),
 * whether or not the developer account is suspended; when the Space has no owner or the owner principal is gone, as the
 * principal who forgot (`ForgottenBy`). The audit row of the erase names that principal.
 *
 * One stuck memory must not hold up the others:
 * - each run takes at most `PER_TENANT` memories of a tenant, oldest first, and fills the batch round-robin across
 *   tenants;
 * - a failed erase is recorded on the memory's own `forgotten` row (`erase_attempts`, `erase_retry_at`, migration 0141),
 *   which waits `retryDelay` (one hour, doubling up to a day) before it is selected again;
 * - a record whose memory and everything it hid are gone already (the entry was purged) is dropped;
 * - every run logs `memory.forgotten_retention_overdue` (an error, for the operator's alarm) while any forgotten memory
 *   is more than a day past its erase time, with the count, the number of tenants and the age of the oldest.
 */

const MAX_RETENTION_DAYS = 365
export const DEFAULT_FORGOTTEN_RETENTION_DAYS = 30
export const FORGOTTEN_RETENTION_ENV = "MIRABASE_DEVELOPER_FORGOTTEN_RETENTION_DAYS"

export function forgottenRetentionDays(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env[FORGOTTEN_RETENTION_ENV]?.trim()
  if (raw === undefined || raw === "") return DEFAULT_FORGOTTEN_RETENTION_DAYS
  const days = /^\d{1,3}$/u.test(raw) ? Number(raw) : Number.NaN
  if (!(days >= 1 && days <= MAX_RETENTION_DAYS)) {
    throw new Error(`${FORGOTTEN_RETENTION_ENV} must be an integer between 1 and ${String(MAX_RETENTION_DAYS)}`)
  }
  return days
}

/** When a memory forgotten now is erased: the instant the receipt of `DELETE /v2/memories/{id}` reports. */
export function forgottenErasesAt(env: Readonly<Record<string, string | undefined>>, now = new Date()): string {
  return new Date(now.getTime() + forgottenRetentionDays(env) * 86_400_000).toISOString()
}

const SWEEP_BATCH = 200
/** At most this many memories of one tenant per run, so one tenant's backlog cannot fill the batch. */
const PER_TENANT = 50
const RETRY_BASE_MINUTES = 60
const RETRY_MAX_MINUTES = 24 * 60
/** A forgotten memory this long past its erase time is overdue: the operator is alerted. */
export const OVERDUE_GRACE_DAYS = 1

/** How long a memory waits after its `attempts`-th failed erase: one hour, doubling, at most a day. */
export function retryDelayMinutes(attempts: number): number {
  return Math.min(RETRY_MAX_MINUTES, RETRY_BASE_MINUTES * 2 ** Math.max(0, Math.min(attempts - 1, 10)))
}

type Expired = {
  readonly tenant: string
  readonly memory_id: string
  readonly owner: string | null
  readonly reason: string | null
  readonly attempts: number
}

const DUE_SQL = `
  SELECT due.tenant, due.memory_id, due.owner, due.reason, due.attempts FROM (
    SELECT r.tenant, r.related_memory_id AS memory_id, space.owner_principal_id AS owner, r.reason, r.created_at,
           COALESCE(r.erase_attempts, 0) AS attempts,
           row_number() OVER (PARTITION BY r.tenant ORDER BY r.created_at, r.related_memory_id) AS turn
      FROM memory_relations r
      LEFT JOIN entries e ON e.tenant = r.tenant
       AND e.id = CASE WHEN r.related_memory_id LIKE 'distill:%' THEN split_part(r.related_memory_id, ':', 2) ELSE r.related_memory_id END
      LEFT JOIN collections space ON space.tenant = e.tenant AND space.id = e.collection_id
     WHERE r.relation = '${FORGOTTEN_RELATION}' AND r.memory_id = ${forgetHolderIdSql("r.related_memory_id")}
       AND r.created_at < now() - make_interval(days => $1)
       AND (r.erase_retry_at IS NULL OR r.erase_retry_at <= now())
       AND NOT EXISTS (SELECT 1 FROM tenant_lifecycle_state AS state WHERE state.tenant = r.tenant AND state.state <> 'active')
  ) AS due
  WHERE due.turn <= $3
  ORDER BY due.turn, due.created_at, due.tenant
  LIMIT $2`

const OVERDUE_SQL = `
  SELECT count(*)::int AS count, count(DISTINCT r.tenant)::int AS tenants,
         COALESCE(floor(extract(epoch FROM now() - min(r.created_at)) / 86400), 0)::int AS oldest_days
    FROM memory_relations r
   WHERE r.relation = '${FORGOTTEN_RELATION}' AND r.memory_id = ${forgetHolderIdSql("r.related_memory_id")}
     AND r.created_at < now() - make_interval(days => $1)
     AND NOT EXISTS (SELECT 1 FROM tenant_lifecycle_state AS state WHERE state.tenant = r.tenant AND state.state <> 'active')`

export type ForgottenRetentionOverdue = { readonly count: number; readonly tenants: number; readonly oldest_days: number }

/** Forgotten memories more than `OVERDUE_GRACE_DAYS` past their erase time, across tenants. */
export async function readOverdueForgotten(engine: Engine, retentionDays = forgottenRetentionDays(engine.env)): Promise<ForgottenRetentionOverdue> {
  const row = (await runAcrossAllTenants("forgotten-memory-retention-overdue", () => engine.db.query<ForgottenRetentionOverdue>(
    OVERDUE_SQL, [retentionDays + OVERDUE_GRACE_DAYS],
  ))).rows[0]
  return row ?? { count: 0, tenants: 0, oldest_days: 0 }
}

/** Whether the forgotten memory and everything its forget hid are gone already (the source entry was purged). */
async function nothingLeft(db: Queryable, tenant: string, memoryId: string): Promise<boolean> {
  const ids = [...new Set([memoryId, ...await readForgottenWith(db, tenant, memoryId)])]
  const rows = await db.query(
    `SELECT 1 FROM facts WHERE tenant = $1 AND id = ANY($2::text[])
     UNION ALL SELECT 1 FROM entries WHERE tenant = $1 AND id = ANY($2::text[])
     LIMIT 1`,
    [tenant, ids],
  )
  return rows.rows.length === 0
}

/** Who erases: the Space owner, else the principal who forgot; undefined when neither exists any more. */
async function eraserOf(db: Queryable, row: Expired): Promise<AuthContext | undefined> {
  const forgotBy = forgottenByOf(row.reason)?.principal_id
  for (const principal of [...new Set([row.owner, forgotBy].filter((id): id is string => typeof id === "string"))]) {
    try {
      return await jobAuth(db, { tenant: row.tenant, principal_id: principal, key_id: null }, { evenIfSuspended: true })
    } catch (error) {
      if (!(error instanceof EngineError && error.status === 404)) throw error
    }
  }
  return undefined
}

async function recordFailure(db: Queryable, row: Expired): Promise<void> {
  const attempts = row.attempts + 1
  await db.query(
    `UPDATE memory_relations SET erase_attempts = $4, erase_retry_at = now() + make_interval(mins => $5)
      WHERE tenant = $1 AND memory_id = $2 AND related_memory_id = $3 AND relation = '${FORGOTTEN_RELATION}'`,
    [row.tenant, forgetHolderId(row.memory_id), row.memory_id, attempts, retryDelayMinutes(attempts)],
  )
}

/**
 * Erases the memories forgotten longer ago than the retention, across tenants; returns how many were erased. One erase
 * per memory, each its own transaction (the same command as the route). A failure is logged and recorded on the
 * memory, which then waits before it is tried again (see above).
 */
export async function sweepExpiredForgottenMemories(
  engine: Engine,
  input: { readonly signal?: AbortSignal; readonly retentionDays?: number } = {},
): Promise<number> {
  const days = input.retentionDays ?? forgottenRetentionDays(engine.env)
  // The record of a forget is the memory's own `forgotten` row (`recordForgotten`); its age is the forget's.
  const expired = await runAcrossAllTenants("forgotten-memory-retention", () => engine.db.query<Expired>(DUE_SQL, [days, SWEEP_BATCH, PER_TENANT]))
  let erased = 0
  if (expired.rows.length > 0) {
    const limits = resolveDeveloperLimits(engine.env)
    const context = { limiter: createDeveloperLimiter(limits), limits }
    for (const row of expired.rows) {
      if (input.signal?.aborted === true) break
      erased += await eraseExpired(engine, context, row)
    }
  }
  const overdue = await readOverdueForgotten(engine, days)
  if (overdue.count > 0) log.error("memory.forgotten_retention_overdue", { ...overdue })
  return erased
}

async function eraseExpired(engine: Engine, context: EntryCommandContext, row: Expired): Promise<number> {
  const db = withEngineTenant(engine, row.tenant).db
  try {
    if (await nothingLeft(db, row.tenant, row.memory_id)) {
      await dropForgotten(db, row.tenant, row.memory_id)
      return 1
    }
    if (row.memory_id.startsWith("distill:") && entryIdOfDistilledFact(row.memory_id) === undefined) {
      throw new EngineError("not_found", 404, "not the id of a distilled memory")
    }
    const auth = await eraserOf(db, row)
    if (auth === undefined) throw new EngineError("not_found", 404, "neither the Space owner nor the principal who forgot exists")
    await eraseMemory(engine, auth, context, row.memory_id, { retention: true })
    return 1
  } catch (error) {
    log.warn("memory.forgotten_retention_failed", {
      tenant: row.tenant, memory_id: row.memory_id, attempts: row.attempts + 1,
      code: error instanceof EngineError ? error.code : "internal_error",
    })
    await recordFailure(db, row).catch((failure: unknown) => log.error("memory.forgotten_retention_record_failed", { tenant: row.tenant }, failure))
    return 0
  }
}
