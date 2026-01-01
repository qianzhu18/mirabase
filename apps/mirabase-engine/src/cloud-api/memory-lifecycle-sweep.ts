import type { Transaction } from "@mirabase/database"

import { retireStaleEntryMemories } from "../consolidation/entry-distillation.js"
import type { Engine } from "../engine.js"
import { withEngineTenant } from "../engine.js"
import {
  deadTombstoneSql, findDeadTombstones, findSupersededEntries, findUnusedMemories, resolveForgettingPolicy, type ForgettingPolicy,
} from "../memory/forgetting.js"
import { dropAgedRetiredProvenance } from "../memory/provenance.js"
import { log } from "../observability/logger.js"
import { reviveMembersOfLostKeepers } from "./memory-dream-landing.js"
import { eraseFacts } from "./memory-governance.js"
import { sweepExpiredForgottenMemories } from "./forgotten-retention.js"
import { developerApiEnabled } from "../developer-api/config.js"
import { engineInTransaction } from "../access/tenant-scope.js"

/**
 * The background half of keeping memories consistent with their sources. The write path does everything it can decide
 * on the spot (publish re-anchors, the next distillation replaces, trash suspends, restore resumes, purge deletes);
 * this sweep does what only the passage of time decides, or what must not run inside those transactions:
 *
 * 1. Facts closed by a dreaming approval whose kept fact no longer stands are brought back
 *    (`reviveMembersOfLostKeepers`).
 * 2. The three forgetting rules of `memory/forgetting.ts`. `superseded` is applied; `sources_gone` erases only in
 *    `apply` mode and otherwise lists what is due; `unused` only ever lists.
 *
 * Every step works in small batches, one short transaction per entry or tenant, and skips rows another write holds:
 * the next round takes them. It never calls a model.
 */

export const MEMORY_LIFECYCLE_INTERVAL_MS = 60_000

const BATCH = 100

/** A memory a rule would forget, and why. Ids only, never text. */
export type ForgettingCandidate = {
  readonly tenant: string
  readonly memoryId: string
  readonly rule: "sources_gone" | "unused"
  readonly reason: string
}

export type MemoryLifecycleReport = {
  readonly revived: number
  /** Stale memories retired because the grace passed. */
  readonly superseded: number
  /** Tombstones erased (`apply` mode only). */
  readonly erased: number
  /** What the reporting rules found without changing anything. */
  readonly reported: { readonly unused: number; readonly erased: number }
  readonly candidates: readonly ForgettingCandidate[]
}

/** Locks the entry if nobody holds it; a held entry is being written and is left for the next round. */
async function lockEntryIfFree(tx: Transaction, tenant: string, entryId: string): Promise<boolean> {
  const locked = await tx.query(
    "SELECT 1 FROM entries WHERE tenant = $1 AND id = $2 AND deleted = FALSE FOR UPDATE SKIP LOCKED",
    [tenant, entryId],
  )
  return locked.rows.length > 0
}

function byTenant<T extends { readonly tenant: string }>(rows: readonly T[]): ReadonlyMap<string, readonly T[]> {
  const grouped = new Map<string, T[]>()
  for (const row of rows) grouped.set(row.tenant, [...(grouped.get(row.tenant) ?? []), row])
  return grouped
}

async function sweepSuperseded(engine: Engine, policy: ForgettingPolicy, signal: AbortSignal | undefined): Promise<number> {
  let retired = 0
  for (const due of await findSupersededEntries(engine.db, policy, BATCH)) {
    if (signal?.aborted === true) break
    const scoped = withEngineTenant(engine, due.tenant)
    retired += await scoped.db.transaction(async (tx) => {
      if (!await lockEntryIfFree(tx, due.tenant, due.entryId)) return 0
      // Read again under the lock, with the same grace: a distillation that landed since discovery made the rows live.
      return (await retireStaleEntryMemories(engineInTransaction(scoped, tx), due.entryId, "superseded_version", policy.staleGraceSeconds)).length
    })
  }
  return retired
}

async function sweepDeadTombstones(
  engine: Engine,
  due: Awaited<ReturnType<typeof findDeadTombstones>>,
  policy: ForgettingPolicy,
  signal: AbortSignal | undefined,
): Promise<number> {
  let erased = 0
  for (const [tenant, memories] of byTenant(due)) {
    if (signal?.aborted === true) break
    const scoped = withEngineTenant(engine, tenant)
    erased += await scoped.db.transaction(async (tx) => {
      const ids = memories.map((memory) => memory.memoryId)
      // Locked and checked again with every condition of discovery: since then a distillation may have
      // brought a fact back under the same id, a review may have confirmed it, or a new source row may have appeared.
      // Facts that are gone are matched by id only; present ones are locked.
      const dead = (await tx.query<{ readonly id: string }>(
        `SELECT f.id FROM facts AS f
          WHERE f.tenant = $1 AND f.id = ANY($2::text[])
            AND ${deadTombstoneSql({ tenant: "$1", memoryId: "f.id", secs: "$3", fact: "f" })}
          ORDER BY f.id FOR UPDATE SKIP LOCKED`,
        [tenant, ids, policy.tombstoneRetentionSeconds],
      )).rows.map((row) => row.id)
      if (dead.length > 0) await eraseFacts(tx, tenant, dead)
      // Rows whose fact was already deleted by a path that predates this table, and that still have no live source.
      const gone = (await tx.query<{ readonly id: string }>(
        `SELECT due.id FROM unnest($2::text[]) AS due (id)
           LEFT JOIN facts AS f ON f.tenant = $1 AND f.id = due.id
          WHERE f.id IS NULL AND ${deadTombstoneSql({ tenant: "$1", memoryId: "due.id", secs: "$3", fact: "f" })}`,
        [tenant, ids, policy.tombstoneRetentionSeconds],
      )).rows.map((row) => row.id)
      await dropAgedRetiredProvenance(tx, tenant, gone, policy.tombstoneRetentionSeconds)
      return dead.length
    })
  }
  return erased
}

/**
 * One round. `policy` defaults to the environment's; tests pass their own. `candidates` lists what the reporting rules
 * found (at most one batch per rule).
 */
export async function sweepMemoryLifecycle(
  engine: Engine,
  options: {
    readonly signal?: AbortSignal
    readonly policy?: ForgettingPolicy
    /** Leaves `sources_gone` and `unused` out of this round (the worker runs them hourly: their clocks count days). */
    readonly skipSlowRules?: boolean
  } = {},
): Promise<MemoryLifecycleReport> {
  const policy = options.policy ?? resolveForgettingPolicy(engine.env)
  const { signal } = options
  const revived = await reviveMembersOfLostKeepers(engine)
  const superseded = await sweepSuperseded(engine, policy, signal)
  const candidates: ForgettingCandidate[] = []
  const reported = { unused: 0, erased: 0 }
  let erased = 0
  if (options.skipSlowRules !== true) {
    if (policy.unused.mode === "report") {
      const unused = await findUnusedMemories(engine.db, policy, BATCH)
      reported.unused = unused.length
      candidates.push(...unused.map((memory) => ({
        tenant: memory.tenant, memoryId: memory.memoryId, rule: "unused" as const, reason: `not served for ${String(policy.unused.days)} days`,
      })))
    }
    // Memories forgotten through `DELETE /v2/memories/{id}` are restorable for a retention, then erased
    // (`forgotten-retention.ts`). Only the developer API forgets that way.
    if (developerApiEnabled(engine.env)) {
      const forgotten = await sweepExpiredForgottenMemories(engine, signal === undefined ? {} : { signal })
      if (forgotten > 0) log.info("memory.forgotten_retention_swept", { erased: forgotten })
    }
    if (policy.mode !== "off") {
      const dead = await findDeadTombstones(engine.db, policy, BATCH)
      if (policy.mode === "apply") erased = await sweepDeadTombstones(engine, dead, policy, signal)
      else {
        const listed = dead.filter((memory) => memory.exists)
        reported.erased = listed.length
        candidates.push(...listed.map((memory) => ({
          tenant: memory.tenant, memoryId: memory.memoryId, rule: "sources_gone" as const, reason: "no source supports it and the retention has passed",
        })))
      }
    }
  }
  if (revived + superseded + erased + reported.unused + reported.erased > 0) {
    log.info("memory_lifecycle.swept", { revived, superseded, erased, reported_unused: reported.unused, reported_erased: reported.erased })
  }
  return { revived, superseded, erased, reported, candidates }
}

/** How often a worker runs the rules whose clocks count days. */
export const SLOW_RULES_INTERVAL_MS = 60 * 60 * 1000

/**
 * Hook group of the worker pool, shared by the `server.ts` and `runtime/index.ts` wiring. Reviving and `superseded`
 * run every round; the other two rules run on the first round and then hourly, and again on the next round while a
 * full batch was erased.
 */
export function memoryLifecycleWorkerOptions(engine: Engine): {
  readonly sweepMemoryLifecycle: (signal: AbortSignal) => Promise<void>
  readonly memoryLifecycleIntervalMs: number
} {
  let slowRulesAt: number | undefined
  return {
    sweepMemoryLifecycle: async (signal) => {
      const now = performance.now()
      const due = slowRulesAt === undefined || now - slowRulesAt >= SLOW_RULES_INTERVAL_MS
      const report = await sweepMemoryLifecycle(engine, { signal, skipSlowRules: !due })
      if (due && report.erased < BATCH) slowRulesAt = now
    },
    memoryLifecycleIntervalMs: MEMORY_LIFECYCLE_INTERVAL_MS,
  }
}
