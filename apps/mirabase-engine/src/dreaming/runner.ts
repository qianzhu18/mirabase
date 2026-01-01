import type { Transaction } from "@mirabase/database"

import { lockSuppressionScopeExclusiveIn } from "../consolidation/fact-suppressions.js"
import { withEngineTenant, type Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { runClaimLanes } from "../jobs/claim-lanes.js"
import { log } from "../observability/logger.js"
import { runAsAccountWork, runWithRequestAttribution } from "../observability/provider-calls.js"
import { isDreamCell, suppressionScopeOfCell } from "./cells.js"
import {
  applyD1Marks, computeD1Chunk, countRemaining, measureCellGroups, measureCellView, type D1Candidate, type D1Scope,
} from "./d1-quotes.js"
import { d4ModelGate, d4OpenProposalsGate, d4PausedGate, d4SpentTokensSql, d4StartGate } from "./d4-gates.js"
import { isModelQuotaExceeded } from "../processing-contracts/quota-exceeded.js"
import type { DreamJudgeResult, DreamUsage } from "./d4-judge.js"
import { landD4FromShadow, landD4Group, type D4LandOutcome } from "./d4-land.js"
import {
  contentDigestOf, loadD4Members, nominateD4Pairs, quotesSupported, readD4Cache, type D4LoadedMember, type D4Pair,
} from "./d4-nominate.js"
import { buildDreamJudgePrompt, dreamPromptTokens } from "./d4-prompt.js"
import {
  isOutputDiscard, judgeConclusion, parseJudgeOutput, type D4Conclusion, type D4Discard, type D4Relation,
} from "./d4-validate.js"
import { applyDormancy, computeDormancyChunk, DORMANCY_KEEP_PER_KIND, DORMANCY_RUN_LIMIT } from "./dormancy.js"
import { staleChangedProposals } from "./proposals.js"
import {
  attemptsExhausted, claimDreamRun, countsOf, DREAM_CHUNK_FACTS, DREAM_MAX_ATTEMPTS, DREAM_RUN_FACT_LIMIT, DreamLeaseLost,
  finishRun, lockLeasedRun, renewDreamLease, requeueRun, viewOf, advanceRun, type D4SkipReason, type DreamCounts,
  type DreamD4Counts, type DreamView, type LeasedDreamRun,
} from "./runs-store.js"
import { readMemorySettings, type MemorySettingsRecord } from "./settings.js"

/**
 * Runner of one dream run. Three phases in order: D1 (quote verification), dormancy (`dormant(unused)`) and D4 (model
 * judgment, applied per group; the model is asked with no transaction or lock held, and only the proposals table is
 * written, never a fact).
 *
 * Each chunk of the first two phases is computed in a `REPEATABLE READ` read-only transaction without locks, then
 * applied in a short transaction: `lock_timeout` of 2 seconds, Space row `FOR KEY SHARE`, the cell's exclusive
 * suppression lock (the one forget takes), the run row (lease checked), Space still exists and its setting is not
 * `off`, re-check and write marks and actions, advance cursor and counts. The apply transaction never takes the Space
 * `FOR UPDATE` or entry locks, which keeps the lock order free of deadlocks. It does not rebuild an identity: the only
 * actions are dormant marks and dormancy report rows, which timed runs perform as the system anyway.
 *
 * Cursor: during D1 the `cursor` column is D1's progress. When D1 completes it becomes the resume point D1 leaves for
 * the next run (the last id when the limit was reached, NULL at the end) and stays until the terminal state
 * (`resumeSeedSql` reads it). Dormancy needs no cursor: handled facts are excluded by this run's action rows.
 */

export const D1_PHASE = "d1"
export const DORMANCY_PHASE = "dormancy"
export const D4_PHASE = "d4"

/**
 * Total time limit per group for the model call, attached to the caller's signal. The adapter's own idle and total
 * timeouts still apply.
 */
const D4_GROUP_TIMEOUT_MS = 120_000
/**
 * Lease renewal interval while asking the model and during the compute phases of D1 and dormancy (the lease is 60
 * seconds).
 */
const LEASE_HEARTBEAT_MS = 20_000
/** Most proposals marked `stale` per run. */
const D4_STALE_LIMIT = 200

export type DreamHooks = {
  /**
   * Called after D1 phase 1, before the phase 2 transaction. Tests interleave forget, confirm and re-distillation here.
   */
  readonly afterCompute?: (info: { readonly runId: string; readonly chunk: number }) => void | Promise<void>
  readonly afterDormancyCompute?: (info: { readonly runId: string; readonly chunk: number }) => void | Promise<void>
  /**
   * Called after D4 nomination and the cache lookup, before the first group's members are read. Tests rewrite members
   * here.
   */
  readonly afterD4Nominate?: (info: { readonly runId: string }) => void | Promise<void>
  /**
   * Called after a D4 judgment and before it is applied, once per group (not for cached shadow judgments turned into
   * proposals).
   */
  readonly afterJudge?: (info: { readonly runId: string; readonly memberIds: readonly string[] }) => void | Promise<void>
  /** Called after each chunk commits. A thrown error propagates; the run row and lease are left as after a crash. */
  readonly afterChunk?: (info: { readonly runId: string; readonly chunk: number }) => void | Promise<void>
}

const LOCK_NOT_AVAILABLE = "55P03"
const DEADLOCK_DETECTED = "40P01"

function spaceBusy(): EngineError {
  return new EngineError("space_busy", 409, "another write holds this memory cell", undefined, true)
}

/**
 * Transaction of the apply phase: waits at most 2 seconds for locks. A timeout is `space_busy`: the run is requeued
 * with backoff and not counted as a failure.
 */
async function dreamWriteTransaction<T>(engine: Engine, work: (tx: Transaction) => Promise<T>): Promise<T> {
  try {
    return await engine.db.transaction(async (tx) => {
      await tx.exec("SET LOCAL lock_timeout = '2s'")
      return work(tx)
    })
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error
      && (error.code === LOCK_NOT_AVAILABLE || error.code === DEADLOCK_DETECTED)) {
      throw spaceBusy()
    }
    throw error
  }
}

type D4WorkItem = {
  readonly pair: D4Pair
  readonly shadowId?: string
}

type RunState = {
  phase: typeof D1_PHASE | typeof DORMANCY_PHASE | typeof D4_PHASE
  /** D1's progress during D1; from dormancy on, the resume point D1 leaves for the next run. */
  cursor: string | null
  counts: DreamCounts
  view: DreamView | undefined
  /**
   * Facts this runner computed in the dormancy phase, including those that failed the re-check, capped at
   * `DORMANCY_RUN_LIMIT`.
   */
  dormancyHandled: number
  /**
   * D4 work queue of this runner, in memory only. After a crash pairs are nominated again; judged ones are excluded by
   * this run's judgment rows.
   */
  d4Queue: D4WorkItem[] | undefined
}

function add(counts: DreamCounts, key: Exclude<keyof DreamCounts, "d4">, amount: number): DreamCounts {
  return amount === 0 && counts[key] !== undefined ? counts : { ...counts, [key]: (counts[key] ?? 0) + amount }
}

function tally(counts: DreamCounts, candidates: readonly D1Candidate[]): DreamCounts {
  const of = (category: D1Candidate["category"]): number => candidates.filter((fact) => fact.category === category).length
  let next = add(counts, "checked", candidates.length)
  next = add(next, "skipped_confirmed", of("confirmed"))
  next = add(next, "skipped_not_ready", of("not_ready"))
  return add(next, "skipped_no_quote", of("no_quote"))
}

/**
 * First lock of the apply phase: the Space row `FOR KEY SHARE`. Marks and vetoes have a foreign key to `collections`,
 * so PostgreSQL takes this lock on insert anyway. Taken late, it would be awaited while holding the exclusive
 * suppression lock, while forget or undo holds the Space `FOR UPDATE` and waits for the suppression lock: a deadlock.
 * Taking it first gives the same order as forget, Space row then suppression lock. `KEY SHARE` conflicts only with
 * `FOR UPDATE`; other reads and writes are unaffected.
 */
async function lockSpaceForMarks(tx: Transaction, scope: D1Scope): Promise<void> {
  const space = await tx.query(
    "SELECT 1 FROM collections WHERE tenant = $1 AND id = $2 AND deleted = FALSE AND state = 'active' FOR KEY SHARE",
    [scope.tenant, scope.spaceId],
  )
  if (space.rows.length === 0) throw new EngineError("not_found", 404, "the Space is gone", "space_id")
}

/**
 * Locks and preconditions of the apply phase, in the same order for D1, dormancy and D4: Space row `FOR KEY SHARE`,
 * exclusive suppression lock, run row, settings. A Space switched to `off` mid-run is not a failure: the caller checks
 * `settings.mode`, the chunk is not applied and the run stops gracefully (as `stopped` in `d4-land.ts` for `d4=off`).
 */
async function lockChunk(tx: Transaction, run: LeasedDreamRun, scope: D1Scope): Promise<MemorySettingsRecord> {
  await lockSpaceForMarks(tx, scope)
  await lockSuppressionScopeExclusiveIn(tx, run.tenant, suppressionScopeOfCell(run.space_id, scope.cell))
  await lockLeasedRun(tx, run)
  return readMemorySettings(tx, { tenantId: scope.tenant, spaceId: scope.spaceId })
}

/**
 * Last chunk of a run: records the `*_after` numbers and the D2 group counts and writes the terminal state. The cursor
 * is the one D1 left (`state.cursor`).
 */
async function finishSucceeded(
  tx: Transaction,
  run: LeasedDreamRun,
  scope: D1Scope,
  state: RunState,
  counts: DreamCounts,
  view: DreamView,
  first: boolean,
): Promise<void> {
  const after = await measureCellView(tx, scope)
  const groups = await measureCellGroups(tx, scope)
  state.counts = { ...counts, groups: groups.groups, grouped_facts: groups.groupedFacts }
  state.view = { ...view, live_after: after.live, tokens_after: after.tokens }
  await finishRun(tx, run, { status: "succeeded", counts: state.counts, view: state.view, recordWatermark: first, resumeAfter: state.cursor })
}

/**
 * The Space was switched to `off` mid-run: the chunk is not applied, the run ends as `succeeded` and the report has
 * `d4.skipped = space_off`. No watermark is recorded: the cursor (`state.cursor`) stays on the terminal state, and the
 * next run resumes there and records the watermark. If D1 did not finish, `remaining` keeps the unverified count.
 */
async function finishStopped(tx: Transaction, run: LeasedDreamRun, scope: D1Scope, state: RunState): Promise<boolean> {
  let view = state.view
  if (view === undefined) {
    const before = await measureCellView(tx, scope)
    view = { live_before: before.live, tokens_before: before.tokens }
  }
  const counts: DreamCounts = {
    ...state.counts,
    ...(state.phase === D1_PHASE ? { remaining: await countRemaining(tx, scope, state.cursor) } : {}),
    d4: state.counts.d4 ?? { ...emptyD4(), status: "skipped", skipped: "space_off" },
  }
  await finishSucceeded(tx, run, scope, state, counts, view, false)
  return true
}

type ChunkOptions = {
  readonly hooks?: DreamHooks | undefined
  readonly signal?: AbortSignal | undefined
  readonly factLimit: number
  readonly dormancyKeep: number
  readonly dormancyLimits: { readonly chunk: number; readonly run: number }
  readonly leaseHeartbeatMs: number
  readonly d4NominateLimit?: number | undefined
}

/**
 * Renews the lease during compute phases and model calls. Returns `stop`, which the caller invokes when the phase ends;
 * `lost` reports that the lease is no longer held.
 */
function startLeaseHeartbeat(engine: Engine, run: LeasedDreamRun, intervalMs: number, onLost: () => void): { readonly stop: () => void; readonly lost: () => boolean } {
  const db = withEngineTenant(engine, run.tenant).db
  let lost = false
  const timer = setInterval(() => {
    void renewDreamLease(db, run).then((held) => {
      if (!held) {
        lost = true
        onLost()
      }
    }, (error: unknown) => {
      log.error("memory_dream.renew_error", { dream_id: run.id }, error)
    })
  }, intervalMs)
  timer.unref()
  return { stop: () => { clearInterval(timer) }, lost: () => lost }
}

/**
 * Covers the hooks after `compute` too: a slow cell that ran out its lease would be taken over by another runner and
 * waste an attempt.
 */
async function withComputeHeartbeat<T>(engine: Engine, run: LeasedDreamRun, intervalMs: number, compute: () => Promise<T>): Promise<T> {
  const heartbeat = startLeaseHeartbeat(engine, run, intervalMs, () => {})
  try {
    const result = await compute()
    if (heartbeat.lost()) throw new DreamLeaseLost()
    return result
  } finally {
    heartbeat.stop()
  }
}

async function runChunk(
  engine: Engine,
  run: LeasedDreamRun,
  state: RunState,
  chunk: number,
  options: ChunkOptions,
): Promise<boolean> {
  if (state.phase === D4_PHASE) return runD4Chunk(engine, run, state, options)
  return state.phase === DORMANCY_PHASE ? runDormancyChunk(engine, run, state, chunk, options) : runD1Chunk(engine, run, state, chunk, options)
}

/** One D1 chunk. When D1 completes, the run moves to the dormancy phase in the same transaction and does not end. */
async function runD1Chunk(
  engine: Engine,
  run: LeasedDreamRun,
  state: RunState,
  chunk: number,
  options: ChunkOptions,
): Promise<boolean> {
  const hooks = options.hooks
  if (!isDreamCell(run.cell)) throw new EngineError("internal_error", 500, "the run names no memory cell")
  const scoped = withEngineTenant(engine, run.tenant)
  const scope: D1Scope = { tenant: run.tenant, spaceId: run.space_id, cell: run.cell }
  const checked = state.counts.checked ?? 0
  const limit = Math.min(DREAM_CHUNK_FACTS, options.factLimit - checked)
  const candidates = await withComputeHeartbeat(engine, run, options.leaseHeartbeatMs, async () => {
    const computed = await computeD1Chunk(scoped.db, scope, { afterFactId: state.cursor, limit })
    await hooks?.afterCompute?.({ runId: run.id, chunk })
    return computed
  })
  return dreamWriteTransaction(scoped, async (tx) => {
    const settings = await lockChunk(tx, run, scope)
    if (settings.mode === "off") return finishStopped(tx, run, scope, state)
    const first = state.view === undefined
    let view = state.view
    if (view === undefined) {
      const before = await measureCellView(tx, scope)
      view = { live_before: before.live, tokens_before: before.tokens }
    }
    const applied = await applyD1Marks(tx, { ...scope, runId: run.id }, candidates.filter((fact) => fact.category === "quote_missing"))
    let counts = tally(state.counts, candidates)
    counts = add(counts, "dormant_marked", applied.marked)
    counts = add(counts, "stale_skipped", applied.stale)
    counts = add(counts, "vetoed", applied.vetoed)
    counts = add(counts, "already_dormant", applied.already)
    const cursor = candidates.at(-1)?.factId ?? state.cursor
    const exhausted = candidates.length < limit
    const done = exhausted || (counts.checked ?? 0) >= options.factLimit
    if (done) {
      const remaining = exhausted ? 0 : await countRemaining(tx, scope, cursor)
      counts = { ...counts, remaining, dormancy_candidates: counts.dormancy_candidates ?? 0 }
      // Limit reached with facts left: the cursor stays on the terminal state and the cell's next run resumes from it
      // (`resumeSeedSql`).
      const resumeAfter = remaining > 0 ? cursor : null
      await advanceRun(tx, run, { phase: DORMANCY_PHASE, cursor: resumeAfter, counts, view, recordWatermark: first })
      state.phase = DORMANCY_PHASE
      state.cursor = resumeAfter
    } else {
      await advanceRun(tx, run, { phase: D1_PHASE, cursor, counts, view, recordWatermark: first })
      state.cursor = cursor
    }
    state.counts = counts
    state.view = view
    return false
  })
}

/**
 * One dormancy chunk. The Space's `dormancy` setting is read in the apply phase: `apply` writes marks, `report` writes
 * only `reported` actions. The phase is complete when fewer than a chunk were computed or this runner reached
 * `DORMANCY_RUN_LIMIT`.
 */
async function runDormancyChunk(
  engine: Engine,
  run: LeasedDreamRun,
  state: RunState,
  chunk: number,
  options: ChunkOptions,
): Promise<boolean> {
  if (!isDreamCell(run.cell)) throw new EngineError("internal_error", 500, "the run names no memory cell")
  const scoped = withEngineTenant(engine, run.tenant)
  const scope = { tenant: run.tenant, spaceId: run.space_id, cell: run.cell, runId: run.id }
  const limit = Math.max(0, Math.min(options.dormancyLimits.chunk, options.dormancyLimits.run - state.dormancyHandled))
  const candidates = await withComputeHeartbeat(engine, run, options.leaseHeartbeatMs, async () => {
    const computed = limit === 0 ? [] : await computeDormancyChunk(scoped.db, scope, { limit, keepPerKind: options.dormancyKeep })
    await options.hooks?.afterDormancyCompute?.({ runId: run.id, chunk })
    return computed
  })
  return dreamWriteTransaction(scoped, async (tx) => {
    const settings = await lockChunk(tx, run, scope)
    if (settings.mode === "off") return finishStopped(tx, run, scope, state)
    const first = state.view === undefined
    let view = state.view
    if (view === undefined) {
      const before = await measureCellView(tx, scope)
      view = { live_before: before.live, tokens_before: before.tokens }
    }
    const applied = await applyDormancy(tx, scope, settings.dormancy, candidates)
    let counts = add(state.counts, "dormancy_candidates", applied.candidates)
    counts = add(counts, "dormant_unused", applied.marked)
    counts = add(counts, "stale_skipped", applied.stale)
    state.dormancyHandled += candidates.length
    counts = { ...counts, dormancy_handled: state.dormancyHandled }
    const done = candidates.length < limit || limit === 0 || state.dormancyHandled >= options.dormancyLimits.run
    // After dormancy the run moves to the D4 phase; the terminal state is written by D4's last chunk.
    await advanceRun(tx, run, { phase: done ? D4_PHASE : DORMANCY_PHASE, cursor: state.cursor, counts, view, recordWatermark: first })
    state.counts = counts
    state.view = view
    if (done) state.phase = D4_PHASE
    return false
  })
}

function emptyD4(): DreamD4Counts {
  return {
    status: "ran", nominated: 0, judged: 0, cached: 0, proposed: 0, shadow: 0, discarded: 0, stale_skipped: 0, failed: 0, remaining: 0,
    tokens: 0,
  }
}

function withD4(state: RunState, next: DreamD4Counts): void {
  state.counts = { ...state.counts, d4: next }
}

function d4CountsOf(state: RunState): DreamD4Counts {
  return state.counts.d4 ?? emptyD4()
}

/**
 * First D4 chunk: passes the start gates, nominates, reads the cache and builds the work queue. Returns false when a
 * gate fails; the caller writes the terminal state.
 */
async function prepareD4(engine: Engine, run: LeasedDreamRun, scope: D1Scope, state: RunState, nominateLimit?: number): Promise<boolean> {
  const scoped = withEngineTenant(engine, run.tenant)
  const previous = state.counts.d4
  const settings = await readMemorySettings(scoped.db, { tenantId: run.tenant, spaceId: run.space_id })
  const startGate = d4StartGate(engine, engine.dreamJudge, settings.mode === "off" ? "off" : settings.d4) ?? await d4PausedGate(scoped.db, run.tenant)
  if (startGate !== undefined) {
    withD4(state, { ...(previous ?? emptyD4()), status: previous === undefined ? "skipped" : previous.status, skipped: startGate })
    state.d4Queue = []
    return false
  }
  const pairs = await nominateD4Pairs(scoped.db, scope, engine.dreamJudge.promptVersion, {
    flipShadow: settings.d4 === "propose", ...(nominateLimit === undefined ? {} : { limit: nominateLimit }),
  })
  const cache = await readD4Cache(scoped.db, scope, pairs.map((pair) => pair.contentDigest))
  const counts = previous ?? { ...emptyD4(), nominated: pairs.length }
  const queue: D4WorkItem[] = []
  const flips: D4WorkItem[] = []
  let cached = 0
  for (const pair of pairs) {
    const hit = cache.get(pair.contentDigest)
    if (hit === undefined) {
      queue.push({ pair })
    } else if (hit.dream_run_id === run.id) {
      // Crash retry: this run already judged the group.
      continue
    } else if (hit.state === "shadow" && settings.d4 === "propose") {
      flips.push({ pair, shadowId: hit.id })
    } else {
      cached += 1
    }
  }
  withD4(state, { ...counts, status: "ran", cached: previous === undefined ? counts.cached + cached : counts.cached })
  state.d4Queue = [...flips, ...queue]
  return true
}

/**
 * Asks the model about one group with no transaction or lock held, renewing the lease every 20 seconds, with a
 * 120-second timeout.
 */
async function askJudge(
  engine: Engine,
  run: LeasedDreamRun,
  prompt: string,
  options: ChunkOptions,
): Promise<{ readonly result: DreamJudgeResult; readonly leaseLost: boolean; readonly stopped: boolean }> {
  const controller = new AbortController()
  const abort = (): void => { controller.abort() }
  const timeout = AbortSignal.timeout(D4_GROUP_TIMEOUT_MS)
  timeout.addEventListener("abort", abort, { once: true })
  options.signal?.addEventListener("abort", abort, { once: true })
  if (options.signal?.aborted === true) controller.abort()
  const heartbeat = startLeaseHeartbeat(engine, run, options.leaseHeartbeatMs, abort)
  try {
    const result = await engine.dreamJudge.judge(prompt, controller.signal)
    return { result, leaseLost: heartbeat.lost(), stopped: options.signal?.aborted === true }
  } finally {
    heartbeat.stop()
    timeout.removeEventListener("abort", abort)
    options.signal?.removeEventListener("abort", abort)
  }
}

/**
 * Usage ledger: recorded as soon as a reply arrives, auto-committed outside the apply transaction. One row per model
 * call in a run.
 */
async function recordJudgeUsage(engine: Engine, run: LeasedDreamRun, seq: number, usage: DreamUsage): Promise<void> {
  if (usage.modelCalls === 0) return
  await withEngineTenant(engine, run.tenant).db.query(
    `INSERT INTO llm_usage_events (id, tenant, stage, job_id, model_calls, prompt_chars, completion_chars, estimated_tokens)
     VALUES ($1, $2, 'dream', $3, $4, $5, $6, $7)
     ON CONFLICT (id) DO NOTHING`,
    [
      `usage_dream_${run.id}_${run.lease_token.slice(0, 8)}_${String(seq)}`, run.tenant, run.id,
      usage.modelCalls, usage.promptChars, usage.completionChars, usage.estimatedTokens,
    ],
  )
}

const MODEL_FAILED: D4Discard = { outcome: "discard", reason: "model_failed" }
const TOO_LARGE: D4Discard = { outcome: "discard", reason: "too_large" }

async function concludeResult(
  db: Engine["db"],
  result: Extract<DreamJudgeResult, { readonly kind: "generated" }>,
  members: readonly [D4LoadedMember, D4LoadedMember],
): Promise<D4Conclusion> {
  const parsed = parseJudgeOutput(result.json, members.map((member) => member.id))
  if (isOutputDiscard(parsed)) return parsed
  const byId = new Map(members.map((member) => [member.id, member]))
  const items = [...parsed.evidence, ...parsed.times].flatMap((item) => {
    const member = byId.get(item.memory_id)
    return member === undefined ? [] : [{ memberId: member.id, entryId: member.entryId, versionId: member.versionId, quote: item.quote }]
  })
  const supported = await quotesSupported(db, items)
  return judgeConclusion(parsed, members, (memberId, quote) => supported.has(`${memberId}\n${quote}`))
}

function bumpD4(counts: DreamD4Counts, outcome: D4LandOutcome, cached: boolean): DreamD4Counts {
  switch (outcome) {
    case "proposed": return { ...counts, proposed: counts.proposed + 1, cached: cached ? counts.cached + 1 : counts.cached }
    case "shadow": return { ...counts, shadow: counts.shadow + 1, cached: cached ? counts.cached + 1 : counts.cached }
    case "discarded": return { ...counts, discarded: counts.discarded + 1 }
    case "stale": return { ...counts, stale_skipped: counts.stale_skipped + 1 }
    case "stopped": return counts
  }
}

async function finishD4(engine: Engine, run: LeasedDreamRun, scope: D1Scope, state: RunState): Promise<boolean> {
  return dreamWriteTransaction(withEngineTenant(engine, run.tenant), async (tx) => {
    await lockChunk(tx, run, scope)
    const first = state.view === undefined
    let view = state.view
    if (view === undefined) {
      const before = await measureCellView(tx, scope)
      view = { live_before: before.live, tokens_before: before.tokens }
    }
    await staleChangedProposals(tx, { tenantId: run.tenant, spaceId: run.space_id, cell: scope.cell }, D4_STALE_LIMIT)
    const previous = state.counts.d4
    if (previous !== undefined) {
      // `model_tokens` uses the same measure as the cost gate: the ledger total, which includes chunks lost to retries.
      const spent = (await tx.query<{ readonly spent: string }>(`SELECT ${d4SpentTokensSql("$1", "$2")} AS spent`, [run.tenant, run.id])).rows[0]
      withD4(state, { ...previous, tokens: Number(spent?.spent ?? previous.tokens) })
    }
    await finishSucceeded(tx, run, scope, state, state.counts, view, first)
    return true
  })
}

async function landD4Item(
  engine: Engine,
  run: LeasedDreamRun,
  scope: D1Scope,
  state: RunState,
  input: {
    readonly pair: D4Pair
    readonly members: readonly [D4LoadedMember, D4LoadedMember]
    readonly action:
      | { readonly kind: "judged"; readonly conclusion: D4Conclusion; readonly relation?: D4Relation; readonly tokens: number }
      | { readonly kind: "from_shadow"; readonly shadowId: string }
  },
): Promise<D4LandOutcome | "dreaming_off"> {
  const scoped = withEngineTenant(engine, run.tenant)
  const landScope = { ...scope, runId: run.id }
  const { action } = input
  return dreamWriteTransaction(scoped, async (tx) => {
    const settings = await lockChunk(tx, run, scope)
    if (settings.mode === "off") return "dreaming_off"
    const outcome = action.kind === "judged"
      ? await landD4Group(tx, scoped, settings, {
        scope: landScope, pair: input.pair, members: input.members, conclusion: action.conclusion,
        judgment: {
          ...(action.relation === undefined ? {} : { relation: action.relation }),
          ...(engine.dreamJudge.model === undefined ? {} : { model: engine.dreamJudge.model }),
          prompt_version: engine.dreamJudge.promptVersion, tokens: action.tokens, cached: false,
        },
      })
      : await landD4FromShadow(tx, scoped, settings, { scope: landScope, pair: input.pair, members: input.members, shadowId: action.shadowId })
    const counts = bumpD4(d4CountsOf(state), outcome, action.kind === "from_shadow")
    withD4(state, counts)
    await advanceRun(tx, run, { phase: D4_PHASE, cursor: state.cursor, counts: state.counts, ...(state.view === undefined ? {} : { view: state.view }) })
    return outcome
  })
}

/**
 * Records why D4 stopped and how many groups remain. The queue is cleared and the next chunk writes the terminal state.
 */
function stopD4(state: RunState, reason: D4SkipReason, remaining: number): void {
  const counts = d4CountsOf(state)
  withD4(state, {
    ...counts, status: counts.judged > 0 || counts.proposed > 0 || counts.shadow > 0 ? "ran" : "skipped", skipped: reason, remaining,
  })
  state.d4Queue = []
}

async function runD4Chunk(engine: Engine, run: LeasedDreamRun, state: RunState, options: ChunkOptions): Promise<boolean> {
  if (!isDreamCell(run.cell)) throw new EngineError("internal_error", 500, "the run names no memory cell")
  const scope: D1Scope = { tenant: run.tenant, spaceId: run.space_id, cell: run.cell }
  if (state.d4Queue === undefined) {
    if (!await prepareD4(engine, run, scope, state, options.d4NominateLimit)) return finishD4(engine, run, scope, state)
    await options.hooks?.afterD4Nominate?.({ runId: run.id })
  }
  const queue = state.d4Queue ?? []
  const item = queue.shift()
  if (item === undefined) return finishD4(engine, run, scope, state)
  const scoped = withEngineTenant(engine, run.tenant)
  const members = await loadD4Members(scoped.db, scope, item.pair.ids)
  // The content digest is compared with the one at nomination: an old judgment must not be applied to new content
  // (cache to proposal), nor a new judgment stored under the old cache key.
  if (members === undefined || contentDigestOf(members, engine.dreamJudge.promptVersion) !== item.pair.contentDigest) {
    withD4(state, bumpD4(d4CountsOf(state), "stale", false))
    return false
  }
  if (item.shadowId !== undefined) {
    const full = await d4OpenProposalsGate(scoped.db, { tenant: run.tenant, spaceId: run.space_id, cell: run.cell })
    if (full !== undefined) {
      stopD4(state, full, queue.length + 1)
      return false
    }
    const outcome = await landD4Item(engine, run, scope, state, { pair: item.pair, members, action: { kind: "from_shadow", shadowId: item.shadowId } })
    if (outcome === "dreaming_off") stopD4(state, "space_off", queue.length + 1)
    else if (outcome === "stopped") withD4(state, { ...d4CountsOf(state), cached: d4CountsOf(state).cached + 1 })
    return false
  }
  const prompt = buildDreamJudgePrompt(members.map((member) => ({
    id: member.id, kind: member.kind, layer: member.layer, statement: member.statement, quotes: member.sourceQuotes,
    sourceTime: member.sourceTime, windows: member.windows,
  })))
  if (prompt === undefined) {
    const outcome = await landD4Item(engine, run, scope, state, { pair: item.pair, members, action: { kind: "judged", conclusion: TOO_LARGE, tokens: 0 } })
    if (outcome === "dreaming_off") stopD4(state, "space_off", queue.length + 1)
    return false
  }
  const counts = d4CountsOf(state)
  const gate = await d4ModelGate(scoped.db, {
    env: engine.env, tenant: run.tenant, spaceId: run.space_id, cell: run.cell, runId: run.id,
    promptTokens: dreamPromptTokens(prompt), judged: counts.judged,
  })
  if (gate !== undefined) {
    stopD4(state, gate, queue.length + 1)
    return false
  }
  let asked: Awaited<ReturnType<typeof askJudge>>
  try {
    asked = await askJudge(engine, run, prompt, options)
  } catch (error) {
    // The free plan's model quota cannot fit this group (reserved before the call, `developer-api/model-budget.ts`):
    // same outcome as the gate, D4 stops and the report says `distill_paused`. The run does not fail.
    if (!isModelQuotaExceeded(error)) throw error
    stopD4(state, "distill_paused", queue.length + 1)
    return false
  }
  const seq = counts.judged + 1
  const usage = asked.result.kind === "not_configured" ? undefined : asked.result.usage
  if (usage !== undefined) await recordJudgeUsage(engine, run, seq, usage)
  if (asked.leaseLost) throw new DreamLeaseLost()
  // Shutdown: the result is dropped and the run goes back to the queue (`runDream` sees the signal next round). Billed
  // usage is already recorded above.
  if (asked.stopped) return false
  if (asked.result.kind === "not_configured") {
    stopD4(state, "model_not_configured", queue.length + 1)
    return false
  }
  const tokens = asked.result.usage.estimatedTokens
  const failed = asked.result.kind === "failed"
  let conclusion: D4Conclusion
  if (asked.result.kind === "failed") {
    conclusion = MODEL_FAILED
    // `reason` is not logged: it comes from the provider's error and may contain context. The adapter's
    // `llm.json_chat_failed` already logged the reason code.
    log.info("memory_dream.d4_model_failed", { dream_id: run.id, seq, tokens })
  } else {
    conclusion = await concludeResult(scoped.db, asked.result, members)
  }
  withD4(state, { ...counts, judged: counts.judged + 1, failed: failed ? counts.failed + 1 : counts.failed, tokens: counts.tokens + tokens })
  await options.hooks?.afterJudge?.({ runId: run.id, memberIds: item.pair.ids })
  const outcome = await landD4Item(engine, run, scope, state, {
    pair: item.pair, members,
    action: { kind: "judged", conclusion, tokens, ...(conclusion.outcome === "proposal" ? { relation: conclusion.relation } : {}) },
  })
  if (outcome === "stopped" || outcome === "dreaming_off") stopD4(state, "space_off", queue.length + 1)
  log.info("memory_dream.d4_group", {
    dream_id: run.id, seq, members: 2, outcome, tokens, content_digest: item.pair.contentDigest,
    ...(conclusion.outcome === "discard" ? { discard_reason: conclusion.reason } : { kind: conclusion.kind }),
  })
  return false
}

const BACKOFF_CODES: ReadonlySet<string> = new Set(["space_busy"])

async function handleFailure(engine: Engine, run: LeasedDreamRun, error: unknown, attempts: number): Promise<void> {
  if (error instanceof DreamLeaseLost) return
  const db = withEngineTenant(engine, run.tenant).db
  if (error instanceof EngineError) {
    if (BACKOFF_CODES.has(error.code)) {
      await requeueRun(db, run, { refund: true })
      return
    }
    await finishRun(db, run, { status: "failed", code: error.code, field: error.field })
    log.info("memory_dream.failed", { dream_id: run.id, error_code: error.code })
    return
  }
  log.error("memory_dream.chunk_error", { dream_id: run.id, attempts }, error)
  if (attempts >= DREAM_MAX_ATTEMPTS) await finishRun(db, run, { status: "failed", code: "internal_error" })
  else await requeueRun(db, run, { refund: false })
}

type DreamRunOptions = {
  readonly hooks?: DreamHooks | undefined
  readonly signal?: AbortSignal | undefined
  readonly factLimit?: number | undefined
  readonly dormancyKeep?: number | undefined
  readonly dormancyLimits?: { readonly chunk: number; readonly run: number } | undefined
  readonly d4HeartbeatMs?: number | undefined
  readonly d4NominateLimit?: number | undefined
}

export async function runDream(engine: Engine, run: LeasedDreamRun, options: DreamRunOptions = {}): Promise<void> {
  if (attemptsExhausted(run)) {
    // Claimed this many times without progress and never reached failure handling (the runner died midway): stop
    // executing.
    await finishRun(withEngineTenant(engine, run.tenant).db, run, { status: "failed", code: "internal_error" })
    log.error("memory_dream.attempts_exhausted", { dream_id: run.id, attempts: run.attempts })
    return
  }
  // The key and principal that started the run: the D4 judge's model calls are charged to that key
  // and count against its limit, like any other work a request starts. A scheduled run has no key: the account pays.
  const chunks = () => runDreamChunks(engine, run, options)
  if (run.key_id === null && run.principal_id === null) {
    await runAsAccountWork(run.tenant, "scheduled_dream", chunks)
    return
  }
  await runWithRequestAttribution(
    {
      tenant: run.tenant,
      ...(run.principal_id === null ? {} : { principalId: run.principal_id }),
      ...(run.key_id === null ? {} : { apiKeyId: run.key_id }),
      spaceId: run.space_id,
    },
    chunks,
  )
}

async function runDreamChunks(engine: Engine, run: LeasedDreamRun, options: DreamRunOptions): Promise<void> {
  const counts = countsOf(run)
  const state: RunState = {
    phase: run.phase === D4_PHASE ? D4_PHASE : run.phase === DORMANCY_PHASE ? DORMANCY_PHASE : D1_PHASE,
    cursor: run.cursor, counts, view: viewOf(run), dormancyHandled: counts.dormancy_handled ?? counts.dormancy_candidates ?? 0, d4Queue: undefined,
  }
  let progressed = false
  for (let chunk = 1; ; chunk += 1) {
    if (options.signal?.aborted === true) {
      await requeueRun(withEngineTenant(engine, run.tenant).db, run, { delaySeconds: 0, refund: true })
      return
    }
    let done: boolean
    try {
      done = await runChunk(engine, run, state, chunk, {
        hooks: options.hooks, signal: options.signal, factLimit: options.factLimit ?? DREAM_RUN_FACT_LIMIT,
        dormancyKeep: options.dormancyKeep ?? DORMANCY_KEEP_PER_KIND,
        dormancyLimits: options.dormancyLimits ?? { chunk: DREAM_CHUNK_FACTS, run: DORMANCY_RUN_LIMIT },
        leaseHeartbeatMs: options.d4HeartbeatMs ?? LEASE_HEARTBEAT_MS, d4NominateLimit: options.d4NominateLimit,
      })
    } catch (error) {
      await handleFailure(engine, run, error, progressed ? 1 : run.attempts)
      return
    }
    progressed = true
    await options.hooks?.afterChunk?.({ runId: run.id, chunk })
    if (done) return
  }
}

export type RunDreamsOptions = {
  readonly signal?: AbortSignal
  readonly hooks?: DreamHooks
  /** Maximum runs this round. By default runs until nothing can be claimed. */
  readonly maxRuns?: number
  /** Concurrent lanes. Default 1; the worker pool passes `DREAM_CONCURRENCY`. */
  readonly concurrency?: number
  /** Called before every claim. The worker pool schedules timed runs here, because a round can last hours. */
  readonly beforeClaim?: () => Promise<void>
  /** Maximum facts verified per run. Defaults to `DREAM_RUN_FACT_LIMIT`; tests lower it. */
  readonly factLimit?: number
  /** Facts kept awake per kind. Defaults to `DORMANCY_KEEP_PER_KIND`; tests lower it. */
  readonly dormancyKeep?: number
  /**
   * Dormancy limits per run and per chunk. Default to `DORMANCY_RUN_LIMIT` and `DREAM_CHUNK_FACTS`; tests lower them.
   */
  readonly dormancyLimits?: { readonly chunk: number; readonly run: number }
  /** Lease renewal interval during model calls and compute phases (default 20 seconds); tests lower it. */
  readonly d4HeartbeatMs?: number
  /** Maximum pairs nominated per run. Defaults to `D4_NOMINATE_PAIR_LIMIT`; tests lower it. */
  readonly d4NominateLimit?: number
}

/**
 * Concurrent runs per worker process. A cell with D4 on can spend hours on model calls, and with one lane every other
 * run would wait. Each lane holds one connection in the apply phase, so the number stays small.
 */
export const DREAM_CONCURRENCY = 2

export function claimAndRunDreams(engine: Engine, options: RunDreamsOptions = {}): Promise<number> {
  return runClaimLanes({
    concurrency: options.concurrency ?? 1,
    ...(options.maxRuns === undefined ? {} : { budget: options.maxRuns }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    claim: async () => {
      await options.beforeClaim?.()
      return claimDreamRun(engine.db)
    },
    run: (run) => runDream(engine, run, options),
  })
}
