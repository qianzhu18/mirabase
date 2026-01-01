import type { Transaction } from "@mirabase/database"

import { topicPromptTokens, type TopicNamerResult, type TopicNamerUsage } from "../../adapters/topic-namer.js"
import { developerAccountBlockedSql } from "../../developer-api/account-state.js"
import { resolveDeveloperLimits } from "../../developer-api/config.js"
import { knowledgeTopicsEnabled, knowledgeTopicsRatePerHour } from "../../developer-api/knowledge-topics-config.js"
import { modelBudgetExhausted } from "../../developer-api/model-budget.js"
import { withEngineTenant, type Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { newId } from "../../ids.js"
import { autoDistillEnabled } from "../../ingest/auto-distill-switch.js"
import { runClaimLanes } from "../../jobs/claim-lanes.js"
import { log } from "../../observability/logger.js"
import { runAsAccountWork, runWithRequestAttribution } from "../../observability/provider-calls.js"
import { isModelQuotaExceeded } from "../../processing-contracts/quota-exceeded.js"
import { buildTopicNamingPrompt, parseTopicNaming, type TopicNamingFact } from "../../adapters/topic-naming-prompt.js"
import { readSpaceDirectives, type SpaceDirective } from "../../consolidation/directive-retirement.js"
import { directiveMode } from "../../memory/capability-switches.js"
import { coveredByRequests } from "../../memory/directive-keywords.js"
import {
  advanceKnowledgeRun, claimKnowledgeRun, countsOf, finishKnowledgeRun, KnowledgeLeaseLost, knowledgeAttemptsExhausted,
  KNOWLEDGE_MAX_ATTEMPTS, lockLeasedKnowledgeRun, renewKnowledgeLease, requeueKnowledgeRun, type KnowledgeRunCounts,
  type LeasedKnowledgeRun, type NamingSkipReason,
} from "../runs-store.js"
import { readKnowledgeSettings, topicsOnSql } from "../settings.js"
import { DEFAULT_CLUSTER_SETTINGS, planLane, representativesOf, type ClusterSettings, type TopicUnit } from "./cluster.js"
import { landLane, type LandingLabel, type LandingMember, type LandingTopic } from "./land.js"
import { readLiveTopics, readNamingMaterial, readSpaceInputs, type LiveTopic, type NamingMaterial } from "./load.js"
import { keepsLabel, labelKeyOf, type FactInput } from "./naming.js"
import { dot } from "./vectors.js"
import { embedMissingVectors, EMBED_PER_RUN } from "./vectors-cache.js"

/**
 * Runner of one topics run. A topic is a group of facts. Four steps:
 *
 * 0. Embed, with no transaction open: the statements of input facts that have no cached vector yet
 *    (`vectors-cache.ts`, at most `EMBED_PER_RUN` per run, through the engine's embedder).
 * 1. Compute, in one `REPEATABLE READ` read-only transaction without locks: the Space's units by label lane (inputs are
 *    never mixed across lanes, §8.1 rule 1), its live topics, the plan of every lane (`cluster.ts`), which topics need
 *    a name, and the naming material of their representatives. The lease is renewed meanwhile.
 * 2. Name, per lane, with no transaction open: one model call per topic that needs one, through `engine.topicNamer`
 *    (the provider reservation path, so the free plan's monthly quota and daily spend ceiling apply), behind the cost
 *    gates checked before every call. Usage goes to `llm_usage_events` with `stage = 'knowledge'` as soon as a reply
 *    arrives. A lost lease drops the lane's results.
 * 3. Land, per lane, in a short transaction (`land.ts`): `lock_timeout` 2 seconds, Space row `FOR KEY SHARE`, run row
 *    (lease checked), Space still live with topics on, then topics and members; the lane key is the checkpoint, and the
 *    last lane writes the terminal state in the same transaction.
 *
 * A run only writes its own tables (and the vector cache), never `entries`, `versions`, `facts` or provenance. Logs carry ids and counts,
 * never titles, summaries, prompts or model output.
 */

export const TOPICS_PHASE_LANES = "lanes"
/** Facts read per run (most recent first); the rest wait for a later run. */
export const TOPICS_RUN_ENTRY_LIMIT = 20_000
/** Topics named per run; the rest keep their previous or a neutral label until the next run. */
export const TOPICS_NAMING_PER_RUN = 50
const NAMING_TIMEOUT_MS = 120_000
const LEASE_HEARTBEAT_MS = 20_000
const LOCK_NOT_AVAILABLE = "55P03"
const DEADLOCK_DETECTED = "40P01"

export type TopicsHooks = {
  readonly afterCompute?: (info: { readonly runId: string }) => void | Promise<void>
  /** After a lane's names are in and before it lands. Tests purge, trash or rename here. */
  readonly beforeLand?: (info: { readonly runId: string; readonly laneKey: string }) => void | Promise<void>
  readonly afterLane?: (info: { readonly runId: string; readonly laneKey: string }) => void | Promise<void>
}

export type TopicsRunOptions = {
  readonly hooks?: TopicsHooks | undefined
  readonly signal?: AbortSignal | undefined
  readonly settings?: ClusterSettings | undefined
  readonly heartbeatMs?: number | undefined
  readonly namingPerRun?: number | undefined
  /** Statements embedded per run (default `EMBED_PER_RUN`). */
  readonly embedPerRun?: number | undefined
}

type NamingTask = {
  readonly topicId: string
  readonly representatives: readonly FactInput[]
  readonly material: NamingMaterial
}

type LaneWork = {
  readonly laneKey: string
  readonly topics: LandingTopic[]
  readonly retired: readonly string[]
  readonly naming: NamingTask[]
  /** Topics that needed a name beyond the run's naming cap. */
  readonly overCap: number
  readonly mode: "full" | "incremental"
  readonly unassigned: number
  readonly units: number
}

function spaceBusy(): EngineError {
  return new EngineError("space_busy", 409, "another write holds this Space", undefined, true)
}

async function writeTransaction<T>(engine: Engine, work: (tx: Transaction) => Promise<T>): Promise<T> {
  try {
    return await engine.db.transaction(async (tx) => {
      await tx.exec("SET LOCAL lock_timeout = '2s'")
      return work(tx)
    })
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error
      && (error.code === LOCK_NOT_AVAILABLE || error.code === DEADLOCK_DETECTED)) throw spaceBusy()
    throw error
  }
}

function startHeartbeat(engine: Engine, run: LeasedKnowledgeRun, intervalMs: number, onLost: () => void): { readonly stop: () => void; readonly lost: () => boolean } {
  const db = withEngineTenant(engine, run.tenant).db
  let lost = false
  const timer = setInterval(() => {
    void renewKnowledgeLease(db, run).then((held) => {
      if (!held) {
        lost = true
        onLost()
      }
    }, (error: unknown) => {
      log.error("knowledge.renew_error", { run_id: run.id }, error)
    })
  }, intervalMs)
  timer.unref()
  return { stop: () => { clearInterval(timer) }, lost: () => lost }
}

function add(counts: KnowledgeRunCounts, key: Exclude<keyof KnowledgeRunCounts, "naming_skipped">, amount: number): KnowledgeRunCounts {
  return amount === 0 ? counts : { ...counts, [key]: (counts[key] ?? 0) + amount }
}

/** Step 1. Returns the work of every lane, sorted by lane key. */
async function compute(engine: Engine, run: LeasedKnowledgeRun, settings: ClusterSettings, namingPerRun: number): Promise<{
  readonly lanes: LaneWork[]
  readonly changeSeq: string | null
  readonly pendingUnits: number
  readonly entries: number
  readonly distillMarkMs: number | undefined
}> {
  const scoped = withEngineTenant(engine, run.tenant)
  return scoped.db.transaction(async (tx) => {
    await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
    const inputs = await readSpaceInputs(tx, {
      tenantId: run.tenant, spaceId: run.space_id, model: engine.embedder.model, limit: TOPICS_RUN_ENTRY_LIMIT,
    })
    const live = await readLiveTopics(tx, { tenantId: run.tenant, spaceId: run.space_id })
    const liveByLane = new Map<string, LiveTopic[]>()
    for (const topic of live) liveByLane.set(topic.laneKey, [...(liveByLane.get(topic.laneKey) ?? []), topic])
    const unitsByLane = new Map(inputs.lanes.map((lane) => [lane.laneKey, lane.units]))
    const laneKeys = [...new Set([...unitsByLane.keys(), ...liveByLane.keys()])].sort()
    const lanes: LaneWork[] = []
    let namingBudget = namingPerRun
    for (const laneKey of laneKeys) {
      const units = unitsByLane.get(laneKey) ?? []
      const previous = liveByLane.get(laneKey) ?? []
      const previousById = new Map(previous.map((topic) => [topic.id, topic]))
      const plan = planLane(units, previous.map((topic) => ({ id: topic.id, unitKeys: topic.unitKeys })), settings)
      const byKey = new Map<string, TopicUnit>(units.map((unit) => [unit.key, unit]))
      const topics: LandingTopic[] = []
      const naming: NamingTask[] = []
      let overCap = 0
      for (const planned of plan.topics) {
        const old = planned.id === undefined ? undefined : previousById.get(planned.id)
        const id = old?.id ?? newId("kt")
        const textKeyOf = new Map<string, string>()
        const members: LandingMember[] = planned.unitKeys.flatMap((key) => {
          const unit = byKey.get(key)
          if (unit === undefined) return []
          const score = dot(unit.vector, planned.centroid)
          return unit.members.map((member) => {
            textKeyOf.set(member.factId, member.textKey)
            return { factId: member.factId, entryId: member.entryId, unitKey: key, score }
          })
        })
        const memberKey = (list: readonly { factId: string; unitKey: string }[]): string =>
          list.map((member) => `${member.factId}@${member.unitKey}`).sort().join(",")
        const membershipChanged = old === undefined || old.fileEra || memberKey(old.members) !== memberKey(members)
        const representatives = representativesOf(planned, byKey).map((unit) => {
          const first = unit.members[0] as { factId: string; textKey: string }
          return { factId: first.factId, textKey: first.textKey }
        })
        let label: LandingLabel = { kind: "keep" }
        const keeps = old !== undefined && keepsLabel(old, representatives, textKeyOf, engine.topicNamer.promptVersion, engine.topicNamer.model)
        if (!keeps) {
          if (namingBudget > 0) {
            namingBudget -= 1
            naming.push({ topicId: id, representatives, material: await readNamingMaterial(tx, { tenantId: run.tenant, representatives }) })
          } else {
            overCap += 1
          }
          // Until a name lands, an existing label stays only while every input is still a member with its statement.
          // (A label of the file era has no fact inputs; it stays until the first fact name lands, and the read path
          // checks its file inputs as before.)
          if (old !== undefined && old.labelSource === "model" && !old.derivedFrom.every((factId) => textKeyOf.has(factId))) {
            label = { kind: "clear" }
          }
        }
        topics.push({ id, isNew: old === undefined, members, centroid: planned.centroid, label, membershipChanged })
      }
      lanes.push({ laneKey, topics, retired: plan.retired, naming, overCap, mode: plan.mode, unassigned: plan.unassigned.length, units: units.length })
    }
    return { lanes, changeSeq: inputs.changeSeq, pendingUnits: inputs.pendingUnits, entries: inputs.entries, distillMarkMs: inputs.distillMarkMs }
  })
}

/** Cost gates checked before each naming call. Returns the reason to stop, or undefined. */
async function namingGate(engine: Engine, run: LeasedKnowledgeRun, promptTokens: number, dailyTokenCap: number): Promise<NamingSkipReason | undefined> {
  if (!engine.topicNamer.configured) return "model_not_configured"
  if (!autoDistillEnabled(engine.env)) return "distill_disabled"
  const db = withEngineTenant(engine, run.tenant).db
  const row = (await db.query<{ paused: boolean; off: boolean; recent: number; today: string }>(
    `SELECT (EXISTS (SELECT 1 FROM tenant_distill_settings WHERE tenant = $1 AND paused_until > now())
             OR ${developerAccountBlockedSql("$1")}) AS paused,
            NOT ${topicsOnSql("$1", "$2")} AS off,
            (SELECT count(*)::int FROM llm_usage_events
              WHERE tenant = $1 AND stage = 'knowledge' AND created_at > now() - interval '1 hour') AS recent,
            (SELECT COALESCE(sum(usage.estimated_tokens), 0)::bigint FROM llm_usage_events AS usage
               JOIN knowledge_runs AS run ON run.tenant = usage.tenant AND run.id = usage.job_id
              WHERE usage.tenant = $1 AND usage.stage = 'knowledge' AND run.space_id = $2
                AND usage.created_at >= date_trunc('day', now(), 'UTC'))::text AS today`,
    [run.tenant, run.space_id],
  )).rows[0]
  if (row?.paused === true) return "distill_paused"
  if (row?.off === true) return "space_off"
  if (await modelBudgetExhausted(db, resolveDeveloperLimits(engine.env), run.tenant)) return "distill_paused"
  if ((row?.recent ?? 0) >= knowledgeTopicsRatePerHour(engine.env)) return "rate_limited"
  if (Number(row?.today ?? 0) + promptTokens > dailyTokenCap) return "token_budget"
  return undefined
}

async function recordUsage(engine: Engine, run: LeasedKnowledgeRun, topicId: string, usage: TopicNamerUsage): Promise<void> {
  if (usage.modelCalls === 0) return
  await withEngineTenant(engine, run.tenant).db.query(
    `INSERT INTO llm_usage_events (id, tenant, stage, job_id, model_calls, prompt_chars, completion_chars, estimated_tokens)
     VALUES ($1, $2, 'knowledge', $3, $4, $5, $6, $7)
     ON CONFLICT (id) DO NOTHING`,
    [
      `usage_knowledge_${run.id}_${run.lease_token.slice(0, 8)}_${topicId}`, run.tenant, run.id,
      usage.modelCalls, usage.promptChars, usage.completionChars, usage.estimatedTokens,
    ],
  )
}

async function askNamer(engine: Engine, run: LeasedKnowledgeRun, prompt: string, options: TopicsRunOptions): Promise<{ result: TopicNamerResult; leaseLost: boolean; stopped: boolean }> {
  const controller = new AbortController()
  const abort = (): void => { controller.abort() }
  const timeout = AbortSignal.timeout(NAMING_TIMEOUT_MS)
  timeout.addEventListener("abort", abort, { once: true })
  options.signal?.addEventListener("abort", abort, { once: true })
  if (options.signal?.aborted === true) controller.abort()
  const heartbeat = startHeartbeat(engine, run, options.heartbeatMs ?? LEASE_HEARTBEAT_MS, abort)
  try {
    const result = await engine.topicNamer.name(prompt, controller.signal)
    return { result, leaseLost: heartbeat.lost(), stopped: options.signal?.aborted === true }
  } finally {
    heartbeat.stop()
    timeout.removeEventListener("abort", abort)
    options.signal?.removeEventListener("abort", abort)
  }
}

/**
 * The naming material without what a forget request in effect covers: a statement or a file name
 * the request covers is dropped (a fact a request withdrew is no input at all; this covers requests that match by
 * keyword). A name the model makes is checked again after the call. Without requests the material is unchanged, so the
 * prompt and its label key are what they were.
 */
function withoutForgotten(material: NamingMaterial, forgotten: readonly SpaceDirective[]): { readonly facts: readonly TopicNamingFact[]; readonly files: readonly string[] } {
  if (forgotten.length === 0) return { facts: material.facts, files: material.files }
  return {
    facts: material.facts.filter((fact) => !coveredByRequests(fact.statement, forgotten)),
    files: material.files.filter((file) => !coveredByRequests(file, forgotten)),
  }
}

/** Step 2 for one lane. Mutates the lane's topics' labels and the run counts; returns false when the run must stop. */
async function nameLane(
  engine: Engine,
  run: LeasedKnowledgeRun,
  lane: LaneWork,
  state: { counts: KnowledgeRunCounts; skipped: NamingSkipReason | undefined },
  dailyTokenCap: number,
  options: TopicsRunOptions,
  forgotten: readonly SpaceDirective[],
): Promise<"continue" | "stopped"> {
  for (let index = 0; index < lane.naming.length; index += 1) {
    const task = lane.naming[index] as NamingTask
    if (state.skipped !== undefined) {
      state.counts = add(state.counts, "naming_remaining", 1)
      continue
    }
    const material = withoutForgotten(task.material, forgotten)
    if (material.facts.length === 0) {
      // Everything the name would be made from is covered: no call, and the topic shows its neutral label.
      const at = lane.topics.findIndex((topic) => topic.id === task.topicId)
      const topic = lane.topics[at]
      if (topic !== undefined) lane.topics[at] = { ...topic, label: { kind: "clear" } }
      state.counts = add(state.counts, "naming_discarded", 1)
      continue
    }
    const prompt = buildTopicNamingPrompt(task.material.language, material.facts, material.files)
    const gate = await namingGate(engine, run, topicPromptTokens(prompt), dailyTokenCap)
    if (gate !== undefined) {
      state.skipped = gate
      state.counts = add({ ...state.counts, naming_skipped: gate }, "naming_remaining", 1)
      continue
    }
    let asked: Awaited<ReturnType<typeof askNamer>>
    try {
      asked = await askNamer(engine, run, prompt, options)
    } catch (error) {
      if (!isModelQuotaExceeded(error)) throw error
      state.skipped = "distill_paused"
      state.counts = add({ ...state.counts, naming_skipped: "distill_paused" }, "naming_remaining", 1)
      continue
    }
    if (asked.result.kind !== "not_configured") await recordUsage(engine, run, task.topicId, asked.result.usage)
    if (asked.leaseLost) throw new KnowledgeLeaseLost()
    if (asked.stopped) return "stopped"
    if (asked.result.kind === "not_configured") {
      state.skipped = "model_not_configured"
      state.counts = add({ ...state.counts, naming_skipped: "model_not_configured" }, "naming_remaining", 1)
      continue
    }
    state.counts = add(state.counts, "tokens", asked.result.usage.estimatedTokens)
    if (asked.result.kind === "failed") {
      state.counts = add(state.counts, "naming_failed", 1)
      log.info("knowledge.topic_naming_failed", { run_id: run.id, topic_id: task.topicId })
      continue
    }
    const outcome = parseTopicNaming(asked.result.json)
    if (outcome.kind === "discard") {
      state.counts = add(state.counts, "naming_discarded", 1)
      log.info("knowledge.topic_naming_discarded", { run_id: run.id, topic_id: task.topicId, reason: outcome.reason })
      continue
    }
    const at = lane.topics.findIndex((topic) => topic.id === task.topicId)
    const topic = lane.topics[at]
    if (topic === undefined) continue
    // A name that still says what a forget request covers (a title can carry it) is not kept, and the old name goes
    // with it: the topic shows its neutral label until a later name passes.
    if (coveredByRequests(outcome.label, forgotten) || coveredByRequests(outcome.description ?? "", forgotten)) {
      lane.topics[at] = { ...topic, label: { kind: "clear" } }
      state.counts = add(state.counts, "naming_discarded", 1)
      log.info("knowledge.topic_naming_discarded", { run_id: run.id, topic_id: task.topicId, reason: "forget_request" })
      continue
    }
    lane.topics[at] = {
      ...topic,
      label: {
        kind: "set", label: outcome.label, description: outcome.description, language: task.material.language,
        key: labelKeyOf(engine.topicNamer.promptVersion, engine.topicNamer.model, task.material.language, task.representatives),
        inputs: task.representatives,
      },
    }
    state.counts = add(state.counts, "named", 1)
  }
  return "continue"
}

/** Step 3 for one lane, writing the terminal state when it is the last. Returns false when the Space went away or turned topics off. */
async function landOne(engine: Engine, run: LeasedKnowledgeRun, lane: LaneWork, state: { counts: KnowledgeRunCounts }, last: boolean, meta: {
  readonly changeSeq: string | null
  readonly pendingUnits: number
}): Promise<boolean> {
  return writeTransaction(withEngineTenant(engine, run.tenant), async (tx) => {
    const space = (await tx.query<{ live: boolean; on: boolean }>(
      `SELECT (space.deleted = FALSE AND space.state = 'active') AS live, ${topicsOnSql("space.tenant", "space.id")} AS on
         FROM collections AS space WHERE space.tenant = $1 AND space.id = $2 FOR KEY SHARE`,
      [run.tenant, run.space_id],
    )).rows[0]
    await lockLeasedKnowledgeRun(tx, run)
    if (space?.live !== true || !space.on) {
      await finishKnowledgeRun(tx, run, { status: "succeeded", counts: { ...state.counts, naming_skipped: "space_off" }, changeSeq: meta.changeSeq, pendingUnits: meta.pendingUnits })
      return false
    }
    const landed = await landLane(tx, {
      tenantId: run.tenant, spaceId: run.space_id, runId: run.id, laneKey: lane.laneKey, topics: lane.topics, retired: lane.retired,
    })
    let counts = state.counts
    for (const key of ["created", "updated", "retired", "stale_skipped"] as const) counts = add(counts, key, landed[key])
    counts = add(counts, "lanes_done", 1)
    state.counts = counts
    if (last) {
      await finishKnowledgeRun(tx, run, { status: "succeeded", counts, changeSeq: meta.changeSeq, pendingUnits: meta.pendingUnits })
    } else {
      await advanceKnowledgeRun(tx, run, { phase: TOPICS_PHASE_LANES, cursor: lane.laneKey, counts, changeSeq: meta.changeSeq, pendingUnits: meta.pendingUnits })
    }
    return true
  })
}

async function runTopicsSteps(engine: Engine, run: LeasedKnowledgeRun, options: TopicsRunOptions): Promise<void> {
  const scoped = withEngineTenant(engine, run.tenant)
  const settings = await readKnowledgeSettings(scoped.db, { tenantId: run.tenant, spaceId: run.space_id })
  const heartbeat = startHeartbeat(engine, run, options.heartbeatMs ?? LEASE_HEARTBEAT_MS, () => {})
  let work: Awaited<ReturnType<typeof compute>>
  let embedded = { embedded: 0, failed: false }
  try {
    // Step 0 (only on a fresh start; a resumed run computes from what is cached).
    if (run.cursor === null && settings.topics !== "off") {
      embedded = await embedMissingVectors(scoped.db, engine.embedder, {
        tenantId: run.tenant, spaceId: run.space_id, limit: options.embedPerRun ?? EMBED_PER_RUN, signal: options.signal,
      })
    }
    work = await compute(engine, run, options.settings ?? DEFAULT_CLUSTER_SETTINGS, options.namingPerRun ?? TOPICS_NAMING_PER_RUN)
    await options.hooks?.afterCompute?.({ runId: run.id })
  } finally {
    heartbeat.stop()
  }
  if (heartbeat.lost()) throw new KnowledgeLeaseLost()
  const resumed = countsOf(run)
  const state: { counts: KnowledgeRunCounts; skipped: NamingSkipReason | undefined } = {
    counts: run.cursor === null ? {
      lanes: work.lanes.length, units: work.lanes.reduce((total, lane) => total + lane.units, 0), entries: work.entries,
      ...(embedded.embedded > 0 ? { embedded: embedded.embedded } : {}), ...(embedded.failed ? { embed_failed: 1 } : {}),
      ...(work.distillMarkMs === undefined ? {} : { distill_mark_ms: work.distillMarkMs }),
      pending_units: work.pendingUnits,
      topics: work.lanes.reduce((total, lane) => total + lane.topics.length, 0),
      unassigned: work.lanes.reduce((total, lane) => total + lane.unassigned, 0),
      full: work.lanes.filter((lane) => lane.mode === "full").length,
      incremental: work.lanes.filter((lane) => lane.mode === "incremental").length,
      ...(work.lanes.some((lane) => lane.overCap > 0)
        ? { naming_remaining: work.lanes.reduce((total, lane) => total + lane.overCap, 0), naming_skipped: "run_limit" as const }
        : {}),
    } : resumed,
    skipped: resumed.naming_skipped,
  }
  if (settings.topics === "off") {
    await writeTransaction(scoped, async (tx) => {
      await lockLeasedKnowledgeRun(tx, run)
      await finishKnowledgeRun(tx, run, { status: "succeeded", counts: { ...state.counts, naming_skipped: "space_off" }, changeSeq: work.changeSeq, pendingUnits: work.pendingUnits })
    })
    return
  }
  const lanes = work.lanes.filter((lane) => run.cursor === null || lane.laneKey > run.cursor)
  // Forget requests in effect in the Space, for the naming material and the names.
  const forgotten = directiveMode(engine.env) === "apply" && lanes.some((lane) => lane.naming.length > 0)
    ? await readSpaceDirectives(scoped.db, run.tenant, run.space_id) : []
  if (lanes.length === 0) {
    await writeTransaction(scoped, async (tx) => {
      await lockLeasedKnowledgeRun(tx, run)
      await finishKnowledgeRun(tx, run, { status: "succeeded", counts: state.counts, changeSeq: work.changeSeq, pendingUnits: work.pendingUnits })
    })
    return
  }
  for (let index = 0; index < lanes.length; index += 1) {
    const lane = lanes[index] as LaneWork
    if (options.signal?.aborted === true) {
      await requeueKnowledgeRun(scoped.db, run, { delaySeconds: 0, refund: true })
      return
    }
    if (await nameLane(engine, run, lane, state, settings.dailyTokenCap, options, forgotten) === "stopped") {
      await requeueKnowledgeRun(scoped.db, run, { delaySeconds: 0, refund: true })
      return
    }
    await options.hooks?.beforeLand?.({ runId: run.id, laneKey: lane.laneKey })
    const landed = await landOne(engine, run, lane, state, index === lanes.length - 1, { changeSeq: work.changeSeq, pendingUnits: work.pendingUnits })
    await options.hooks?.afterLane?.({ runId: run.id, laneKey: lane.laneKey })
    if (!landed) return
  }
  log.info("knowledge.topics_run", {
    run_id: run.id, lanes: state.counts.lanes ?? 0, topics: state.counts.topics ?? 0, created: state.counts.created ?? 0,
    retired: state.counts.retired ?? 0, named: state.counts.named ?? 0, tokens: state.counts.tokens ?? 0,
  })
}

async function handleFailure(engine: Engine, run: LeasedKnowledgeRun, error: unknown): Promise<void> {
  if (error instanceof KnowledgeLeaseLost) return
  const db = withEngineTenant(engine, run.tenant).db
  if (error instanceof EngineError && error.code === "space_busy") {
    await requeueKnowledgeRun(db, run, { refund: true })
    return
  }
  log.error("knowledge.run_error", { run_id: run.id, attempts: run.attempts }, error)
  if (run.attempts >= KNOWLEDGE_MAX_ATTEMPTS) await finishKnowledgeRun(db, run, { status: "failed", code: "internal_error" })
  else await requeueKnowledgeRun(db, run, { refund: false })
}

/**
 * Executes one claimed run. Model calls are charged to the key that started a manual run, and to the account for a
 * scheduled run (`scheduled_knowledge` account work), like dreaming.
 */
export async function runKnowledgeRun(engine: Engine, run: LeasedKnowledgeRun, options: TopicsRunOptions = {}): Promise<void> {
  if (knowledgeAttemptsExhausted(run)) {
    await finishKnowledgeRun(withEngineTenant(engine, run.tenant).db, run, { status: "failed", code: "internal_error" })
    log.error("knowledge.attempts_exhausted", { run_id: run.id, attempts: run.attempts })
    return
  }
  const steps = async (): Promise<void> => {
    try {
      await runTopicsSteps(engine, run, options)
    } catch (error) {
      await handleFailure(engine, run, error)
    }
  }
  if (run.key_id === null && run.principal_id === null) {
    await runAsAccountWork(run.tenant, "scheduled_knowledge", steps)
    return
  }
  await runWithRequestAttribution(
    {
      tenant: run.tenant,
      ...(run.principal_id === null ? {} : { principalId: run.principal_id }),
      ...(run.key_id === null ? {} : { apiKeyId: run.key_id }),
      spaceId: run.space_id,
    },
    steps,
  )
}

export type RunKnowledgeOptions = TopicsRunOptions & {
  readonly maxRuns?: number
  readonly concurrency?: number
  readonly beforeClaim?: () => Promise<void>
}

/** Concurrent runs per worker process. */
export const KNOWLEDGE_CONCURRENCY = 1

/** Claims and executes runs until none is claimable. Does nothing unless both switches are on. */
export async function claimAndRunKnowledge(engine: Engine, options: RunKnowledgeOptions = {}): Promise<number> {
  if (!knowledgeTopicsEnabled(engine.env)) return 0
  return runClaimLanes({
    concurrency: options.concurrency ?? KNOWLEDGE_CONCURRENCY,
    ...(options.maxRuns === undefined ? {} : { budget: options.maxRuns }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    claim: async () => {
      await options.beforeClaim?.()
      return claimKnowledgeRun(engine.db)
    },
    run: (run) => runKnowledgeRun(engine, run, options),
  })
}
