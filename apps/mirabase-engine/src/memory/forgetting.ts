import type { Db } from "@mirabase/database"
import { runAcrossAllTenants } from "@mirabase/database"

import { CANDIDATE_REVIEW_STATE, DISTILLED_FACT_ID_PREFIX } from "../consolidation/entry-distillation.js"
import { maySleepSql } from "../dreaming/layers.js"

/**
 * The forgetting policy: three rules, each a query over `memory_provenance` (plus `memory_served` for the second).
 *
 * | Rule | A memory is due when | What happens |
 * |---|---|---|
 * | `superseded` | every row of it on its entry has been `stale` longer than the grace: a newer version of the source no longer carries its quote and no distillation replaced it | retired: marked deleted, rows `retired`. Always applied; nothing is erased |
 * | `unused` | it is in effect, not confirmed, not in the `rule` layer, older than the window and was not served within it | reported only. Unused memories are never retired or erased here; letting them decay is a matter of ranking |
 * | `sources_gone` | it is a tombstone whose rows have all been `retired` longer than the retention: nothing supports it and nothing will bring it back | reported by default; erased (statement, quotes, claims, user state) only in `apply` mode |
 *
 * The first rule closes the loop of "edit, then replace on the next distillation": while the distillation is on its
 * way the old memories stay in effect, and the grace bounds how long they may outlive the text they came from when
 * that distillation never arrives (paused account, rate used up, switch turned off later). It is not optional: before
 * this table an edit retired those memories at once. The third is what removes text of edited-away content from the
 * memory tables, and is the only rule that deletes; a purge does the same at once for a deleted source.
 *
 * Not decided by these rules, and reserved in `PROVENANCE_REASONS`: a withdrawal the user asked for (`user_request`)
 * and one a disclosure or retention policy requires (`policy`).
 *
 * This module holds the policy and the queries that find what is due. Applying a rule changes facts and is done by
 * the caller (`cloud-api/memory-lifecycle-sweep.ts`).
 */

import type { ForgettingPolicy } from "./forgetting-policy.js"

export * from "./forgetting-policy.js"

const ACTIVE_TENANT = (alias: string): string =>
  `NOT EXISTS (SELECT 1 FROM tenant_lifecycle_state AS gone WHERE gone.tenant = ${alias}.tenant AND gone.state <> 'active')`

export type DueEntry = { readonly tenant: string; readonly entryId: string }

/** `superseded`: entries holding distilled facts whose rows went `stale` longer ago than the grace. */
export async function findSupersededEntries(db: Db, policy: ForgettingPolicy, limit: number): Promise<readonly DueEntry[]> {
  return runAcrossAllTenants("memory-forgetting-superseded", async () => (await db.query<{ readonly tenant: string; readonly entry_id: string }>(
    `SELECT DISTINCT p.tenant, p.entry_id
       FROM memory_provenance AS p
      WHERE p.state = 'stale' AND p.memory_kind = 'fact' AND p.origin = 'source'
        AND p.state_changed_at <= now() - make_interval(secs => $1)
        AND left(p.memory_id, ${String(DISTILLED_FACT_ID_PREFIX.length)}) = '${DISTILLED_FACT_ID_PREFIX}'
        AND ${ACTIVE_TENANT("p")}
      ORDER BY p.tenant, p.entry_id
      LIMIT $2`,
    [policy.staleGraceSeconds, limit],
  )).rows.map((row) => ({ tenant: row.tenant, entryId: row.entry_id })))
}

export type DueMemory = { readonly tenant: string; readonly memoryId: string; readonly entryId: string }

/**
 * `unused`: distilled facts in effect that nobody was served within the window. Confirmed facts and the `rule` layer
 * (preferences, profile, workflow, lessons, commitments) are never due: rare use does not make a standing rule
 * obsolete. Only tenants that have served counts at all are considered, so a deployment or tenant without the signal
 * forgets nothing.
 */
export async function findUnusedMemories(db: Db, policy: ForgettingPolicy, limit: number): Promise<readonly DueMemory[]> {
  return runAcrossAllTenants("memory-forgetting-unused", async () => (await db.query<{
    readonly tenant: string; readonly id: string; readonly entry_id: string
  }>(
    `SELECT f.tenant, f.id, ledger.entry_id
       FROM entry_distillations AS ledger
       JOIN entries AS e ON e.tenant = ledger.tenant AND e.id = ledger.entry_id AND e.deleted = FALSE
       JOIN facts AS f ON f.tenant = ledger.tenant AND f.id = ANY(ledger.fact_ids)
       LEFT JOIN memory_served AS served ON served.tenant = f.tenant AND served.fact_id = f.id
      WHERE f.status <> 'deleted' AND f.review_state IS DISTINCT FROM 'confirmed' AND ${maySleepSql("f")}
        AND f.created_at <= now() - make_interval(days => $1)
        AND ledger.distilled_at <= now() - make_interval(days => $1)
        AND (served.last_served_at IS NULL OR served.last_served_at <= now() - make_interval(days => $1))
        AND EXISTS (SELECT 1 FROM memory_served AS tracked WHERE tracked.tenant = f.tenant)
        AND ${ACTIVE_TENANT("f")}
      ORDER BY f.tenant, ledger.entry_id, f.id
      LIMIT $2`,
    [policy.unused.days, limit],
  )).rows.map((row) => ({ tenant: row.tenant, memoryId: row.id, entryId: row.entry_id })))
}

export type DueTombstone = { readonly tenant: string; readonly memoryId: string; readonly exists: boolean }

/**
 * `sources_gone`: memories whose rows have all been `retired` longer than the retention. `exists` is false when the
 * fact row is already gone and only the rows remain. A fact that is in effect again, a pending candidate, and a fact
 * closed by a correction, a rejection or a dreaming approval are not due: those tombstones are records of a decision
 * (an undo restores them, a correction shows what it replaced), not leftovers of an edit.
 */
/**
 * The tombstone conditions of `findDeadTombstones` for one memory, so the erase can check them again under the lock
 * `memoryId` and `tenant` are SQL expressions, `secs` the retention placeholder, `fact` the alias of a
 * LEFT JOINed `facts` row (NULL when the fact is already gone).
 */
export function deadTombstoneSql(input: { readonly tenant: string; readonly memoryId: string; readonly secs: string; readonly fact: string }): string {
  const { tenant, memoryId, secs, fact: f } = input
  return `NOT EXISTS (
        SELECT 1 FROM memory_provenance AS other
         WHERE other.tenant = ${tenant} AND other.memory_kind = 'fact' AND other.memory_id = ${memoryId}
           AND (other.state <> 'retired' OR other.state_changed_at > now() - make_interval(secs => ${secs})))
      AND (${f}.id IS NULL OR (
        ${f}.status = 'deleted'
        AND (${f}.review_state IS NULL OR (${f}.review_state <> '${CANDIDATE_REVIEW_STATE}' AND ${f}.review_state <> 'rejected'
          AND ${f}.review_state NOT LIKE 'superseded%'))
        AND NOT EXISTS (SELECT 1 FROM entry_distillations AS ledger WHERE ledger.tenant = ${f}.tenant AND ${f}.id = ANY(ledger.fact_ids))
      ))`
}

export async function findDeadTombstones(db: Db, policy: ForgettingPolicy, limit: number): Promise<readonly DueTombstone[]> {
  // No DISTINCT and no ORDER BY: the scan of aged `retired` rows stops at the first `limit` that qualify. A memory with
  // several rows can appear more than once and is deduplicated below.
  const rows = await runAcrossAllTenants("memory-forgetting-sources-gone", async () => (await db.query<{
    readonly tenant: string; readonly memory_id: string; readonly present: boolean
  }>(
    `SELECT aged.tenant, aged.memory_id, f.id IS NOT NULL AS present
       FROM memory_provenance AS aged
       LEFT JOIN facts AS f ON f.tenant = aged.tenant AND f.id = aged.memory_id
      WHERE aged.state = 'retired' AND aged.memory_kind = 'fact'
        AND aged.state_changed_at <= now() - make_interval(secs => $1)
        AND ${ACTIVE_TENANT("aged")}
        AND NOT EXISTS (
              SELECT 1 FROM memory_provenance AS other
               WHERE other.tenant = aged.tenant AND other.memory_kind = 'fact' AND other.memory_id = aged.memory_id
                 AND (other.state <> 'retired' OR other.state_changed_at > now() - make_interval(secs => $1)))
        AND (f.id IS NULL OR (
          f.status = 'deleted'
          AND (f.review_state IS NULL OR (f.review_state <> '${CANDIDATE_REVIEW_STATE}' AND f.review_state <> 'rejected'
            AND f.review_state NOT LIKE 'superseded%'))
          AND NOT EXISTS (SELECT 1 FROM entry_distillations AS ledger WHERE ledger.tenant = f.tenant AND f.id = ANY(ledger.fact_ids))
        ))
      LIMIT $2`,
    [policy.tombstoneRetentionSeconds, limit],
  )).rows)
  const seen = new Set<string>()
  return rows.flatMap((row) => {
    const key = JSON.stringify([row.tenant, row.memory_id])
    if (seen.has(key)) return []
    seen.add(key)
    return [{ tenant: row.tenant, memoryId: row.memory_id, exists: row.present }]
  })
}
