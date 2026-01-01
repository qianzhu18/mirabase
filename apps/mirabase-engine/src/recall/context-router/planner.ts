import { createHash } from "node:crypto"

import { z } from "zod"

import { CONTEXT_SOURCES, fileNamesIn, type ContextSource, type ContextTier } from "./plan.js"
import type { PlannerOutcome } from "./planner-run.js"

/**
 * The planning step of the context compiler (`standard` and `deep` tiers): before retrieval, a fast and cheap model is
 * asked once what information the task needs (including what is implied, such as the authentication configuration for
 * "fix the login failure"), which source each need comes from, how budget is split among sources, whether there is a
 * time window, whether it is an aggregate question, and which files are named.
 *
 * This file is pure: the prompt, validation and narrowing of the output, the cache key and the cache. The
 * implementation that sends the request is in `adapters/context-planner.ts`; orchestration is in `route-context.ts`.
 *
 * Planning cannot affect permissions. The model sees only the task the caller wrote (plus the caller's sources and
 * today's date), never retrieved content. Its output can only become three things: additional queries (through the same
 * `CandidateFilter` and the same authorization rehydration), the split of budget among sources (only among enabled
 * ones; disabled ones stay disabled), and additional file names (looked up by name within the same Spaces). Text from
 * the task or the model never enters `rules_fired`, traces or request logs; `rules_fired` contains only strings fixed
 * in this file.
 */

/**
 * Increment whenever the prompt or the interpretation of the output changes: the cache key includes it and recorded
 * eval fixtures are keyed by it.
 */
export const CONTEXT_PLANNER_PROMPT_VERSION = 3

/**
 * Task kinds. Finer than the four purposes: questions about the current state, a timeline, an aggregate or a personal
 * preference need different sources. `purpose` in the response is mapped back to its four values (`purposeOfKind` in
 * `plan.ts`), so the response values are unchanged.
 */
export const TASK_KINDS = [
  "lookup", "howto", "coding", "debugging", "research", "audit", "current_state", "timeline", "aggregate", "personal",
] as const
export type TaskKind = (typeof TASK_KINDS)[number]

/** Each additional need costs one more embedding and one more rerank. `deep` gets one more. */
export const MAX_PLANNED_NEEDS: Readonly<Record<Exclude<ContextTier, "fast">, number>> = { standard: 3, deep: 4 }
/**
 * Maximum hits merged from each need's retrieval pass (by rerank score). The whole-task pass is not limited. Without a
 * limit, every hit above the floor would come in and fill the budget, and precision drops far more than recall gains.
 */
export const MAX_HITS_PER_NEED = 2
const MAX_NEED_CHARS = 160
const MAX_PLANNED_FILES = 8
const MAX_PLANNED_ENTITIES = 8

/**
 * The system prompt. The output must be short, since the time of this step is almost entirely generation: one line,
 * with inapplicable fields omitted. Documents are the default source; otherwise the model tends to assign policy
 * questions to `memory` and shift share to an empty source. The number of needs is described per task kind, because a
 * blanket "one need for simple questions" also yields one need for coding tasks and loses implied needs. The examples
 * are from domains other than the eval corpus. The model does not write weights; they are derived from the sources each
 * need names (`plan.ts`).
 */
export const CONTEXT_PLANNER_SYSTEM_PROMPT = [
  "You plan retrieval for an AI agent's context window. You see only the task. Never answer it.",
  "Reply with ONE compact single-line JSON object, no spaces or line breaks, no other text:",
  "{\"kind\":K,\"needs\":[{\"q\":Q,\"src\":[S],\"implicit\":true}],\"time\":{\"from\":D,\"to\":D},\"aggregate\":true,\"current\":true,\"files\":[F]}",
  "Omit implicit, time, aggregate, current and files when false or empty.",
  "K: lookup (a fact from documents) | howto | coding | debugging | research | audit (who changed what) | current_state | timeline | aggregate (totals, counts, rankings over data) | personal (about the user's own preferences).",
  "needs: what a good context must contain, 1 to 3 items, each a different piece of information.",
  "A factual question (lookup, current_state, timeline, aggregate) gets ONE need.",
  "A task that changes, debugs, writes, plans, books or compares something gets 2 or 3 needs: the thing named, plus what it depends on but does not name, marked implicit (code needs its configuration and the design decision behind a recent change; an outage needs the runbook; writing in 'my style' or booking for 'me' needs the user's preferences and the relevant policy; a procedure needs the matching skill).",
  "q: a 3 to 8 word search query in the task's language, using words likely to appear in the documents.",
  "S: knowledge (documents, code, configs, policies, notes, data tables; the default), files (only files the task names), changes (recently changed files; for audits and 'what changed'), skills (reusable procedures, e.g. writing release notes or incident reviews), memory (short facts remembered about the user, not documents).",
  "time: a date window (YYYY-MM-DD) only when the task asks about a period; resolve relative dates against today.",
  "files: file names or paths written in the task.",
  "Examples:",
  "Task: Fix the checkout error after the payment refactor => {\"kind\":\"debugging\",\"needs\":[{\"q\":\"checkout handler code\",\"src\":[\"knowledge\"]},{\"q\":\"payment service configuration\",\"src\":[\"knowledge\"],\"implicit\":true},{\"q\":\"payment refactor design decision\",\"src\":[\"knowledge\"],\"implicit\":true}]}",
  "Task: What is our refund window => {\"kind\":\"lookup\",\"needs\":[{\"q\":\"refund window policy\",\"src\":[\"knowledge\"]}]}",
  "Task: Order lunch for me tomorrow => {\"kind\":\"personal\",\"needs\":[{\"q\":\"my food preferences\",\"src\":[\"memory\",\"knowledge\"],\"implicit\":true},{\"q\":\"meal expense policy\",\"src\":[\"knowledge\"],\"implicit\":true}],\"time\":{\"from\":\"2026-01-02\",\"to\":\"2026-01-02\"}}",
].join("\n")

export type PlannerSourceAvailability = readonly ContextSource[]

export type PlannerInput = {
  readonly task: string
  /** The sources enabled for this request. The model splits only among these. */
  readonly sources: PlannerSourceAvailability
  /** `YYYY-MM-DD`, computed from the caller's reference time and time zone. */
  readonly today: string
  readonly timeZone: string
}

/** The user prompt: the task text, the enabled sources and today's date. No retrieved content. */
export function plannerUserPrompt(input: PlannerInput): string {
  return [
    `Today: ${input.today} (${input.timeZone})`,
    `Available sources: ${input.sources.join(", ")}`,
    "Task:",
    input.task,
  ].join("\n")
}

export type PlannedNeed = {
  readonly query: string
  readonly sources: readonly ContextSource[]
  readonly implicit: boolean
}

/**
 * A validated and narrowed plan. Its strings come from the model: they go only into retrieval queries, never into
 * `rules_fired`, traces or logs.
 */
export type ContextNeedsPlan = {
  readonly kind: TaskKind
  readonly needs: readonly PlannedNeed[]
  /** Source weights from the model (0–1), enabled sources only. Empty means none were given. */
  readonly weights: Partial<Record<ContextSource, number>>
  readonly window?: { readonly from?: string; readonly to?: string }
  readonly aggregate: boolean
  readonly current: boolean
  /** Already normalized to `name_key`. */
  readonly files: readonly string[]
  readonly entities: readonly string[]
}

const SourceName = z.enum(CONTEXT_SOURCES)
const DAY = /^\d{4}-\d{2}-\d{2}$/u

/**
 * The shape of the model output. Lenient on input: unknown sources and extra keys are not errors, since `narrowPlan`
 * below narrows them; only a wrong shape is invalid.
 */
const ModelPlanSchema = z.object({
  kind: z.enum(TASK_KINDS),
  needs: z.array(z.object({
    q: z.string(),
    src: z.array(z.string()).optional(),
    implicit: z.boolean().optional(),
  }).loose()).min(1).max(12),
  weights: z.record(z.string(), z.number().finite()).optional(),
  time: z.object({ from: z.string().optional(), to: z.string().optional() }).loose().nullable().optional(),
  aggregate: z.boolean().optional(),
  current: z.boolean().optional(),
  files: z.array(z.string()).max(32).optional(),
  entities: z.array(z.string()).max(32).optional(),
}).loose()

export type PlanParseResult =
  | { readonly kind: "planned"; readonly plan: ContextNeedsPlan }
  | { readonly kind: "invalid"; readonly reason: "not_json" | "schema" | "no_needs" }

// Control characters and line breaks are kept out of queries: queries go to tokenization and embedding, not to any log,
// but there is no reason to keep them.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]+/gu

function cleanText(value: string, max: number): string {
  return [...value.replace(CONTROL, " ").replace(/\s+/gu, " ").trim()].slice(0, max).join("")
}

function validDay(value: string | undefined, today: string): string | undefined {
  if (value === undefined || !DAY.test(value)) return undefined
  const at = Date.parse(`${value}T00:00:00Z`)
  if (Number.isNaN(at)) return undefined
  // A date more than twenty years from today is most likely invented by the model and is dropped.
  const now = Date.parse(`${today}T00:00:00Z`)
  return Math.abs(at - now) > 20 * 366 * 86_400_000 ? undefined : value
}

/**
 * Parses and narrows the model output: only enabled sources remain, needs are truncated by tier, queries are stripped
 * of control characters, length-limited and deduplicated, file names go through the same normalization (`fileNamesIn`
 * in `plan.ts`), and both ends of a time window must be valid dates in order. A plan without a usable need is invalid.
 */
export function parsePlannerOutput(
  json: string,
  context: { readonly tier: Exclude<ContextTier, "fast">; readonly sources: PlannerSourceAvailability; readonly today: string },
): PlanParseResult {
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    return { kind: "invalid", reason: "not_json" }
  }
  const parsed = ModelPlanSchema.safeParse(raw)
  if (!parsed.success) return { kind: "invalid", reason: "schema" }
  const output = parsed.data
  const allowed = new Set(context.sources)
  const onlyAllowed = (names: readonly string[] | undefined): ContextSource[] =>
    [...new Set((names ?? []).flatMap((name) => {
      const source = SourceName.safeParse(name)
      return source.success && allowed.has(source.data) ? [source.data] : []
    }))]
  const seen = new Set<string>()
  const needs: PlannedNeed[] = []
  for (const need of output.needs) {
    const query = cleanText(need.q, MAX_NEED_CHARS)
    const key = query.toLowerCase()
    if ([...query].length < 2 || seen.has(key)) continue
    seen.add(key)
    const sources = onlyAllowed(need.src)
    needs.push({ query, sources: sources.length === 0 ? [] : sources, implicit: need.implicit === true })
    if (needs.length >= MAX_PLANNED_NEEDS[context.tier]) break
  }
  if (needs.length === 0) return { kind: "invalid", reason: "no_needs" }
  const weights: Partial<Record<ContextSource, number>> = {}
  for (const [name, value] of Object.entries(output.weights ?? {})) {
    const source = SourceName.safeParse(name)
    if (source.success && allowed.has(source.data)) weights[source.data] = Math.min(1, Math.max(0, value))
  }
  const from = validDay(output.time?.from, context.today)
  const to = validDay(output.time?.to, context.today)
  const window = from !== undefined && to !== undefined && from > to ? undefined
    : from === undefined && to === undefined ? undefined
      : { ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) }
  return {
    kind: "planned",
    plan: {
      kind: output.kind,
      needs,
      weights,
      ...(window === undefined ? {} : { window }),
      aggregate: output.aggregate === true,
      current: output.current === true,
      files: fileNamesIn((output.files ?? []).map((name) => cleanText(name, 512)).join(" ")).slice(0, MAX_PLANNED_FILES),
      entities: [...new Set((output.entities ?? []).map((name) => cleanText(name, 80)).filter((name) => name !== ""))].slice(0, MAX_PLANNED_ENTITIES),
    },
  }
}

/**
 * The cache key: the same caller, input, prompt version and model give the same plan.
 *
 * The key includes the tenant, the principal and the credential used. A plan depends only on the task text, so a shared
 * cache would never return a wrong plan, but a hit is fast and a miss slow, and `rules_fired` and `explain` report hits
 * directly: parties sharing a cache could learn whether the other has asked a given task. Two keys of one principal do
 * not share either (a key with a metadata scope could otherwise probe what an unnarrowed key of the same account
 * asked), so the credential (the key id plus a digest of its Space narrowing and metadata scope) is part of the key.
 * The cost is a lower hit rate; retries with the same key and `evidence_changed` rebuilds still hit.
 */
export function plannerCacheKey(input: PlannerInput & {
  readonly tenant: string
  readonly principal: string
  /** Description of the credential (`plannerCredential`). */
  readonly credential: string
  readonly tier: Exclude<ContextTier, "fast">
  readonly model: string
}): string {
  return createHash("sha256").update(JSON.stringify([
    CONTEXT_PLANNER_PROMPT_VERSION, input.model, input.tenant, input.principal, input.credential, input.tier,
    [...input.sources].sort(), input.today, input.timeZone, input.task,
  ]), "utf8").digest("hex")
}

/**
 * The credential of this request, used to partition the cache: the key id plus a digest of its Space narrowing, its
 * metadata scope and the Spaces this request selects. Identities that are not keys (console session, OIDC) have only
 * the narrowing part. It is part of the cache key only, not an authorization check.
 */
export function plannerCredential(input: {
  readonly keyId?: string
  readonly keySpaces?: readonly string[]
  readonly metadataScope?: readonly (readonly string[])[]
  readonly requestSpaces: readonly string[]
}): string {
  return createHash("sha256").update(JSON.stringify([
    input.keyId ?? null,
    input.keySpaces === undefined ? null : [...input.keySpaces].sort(),
    input.metadataScope === undefined ? null : input.metadataScope.map((group) => [...group].sort()).sort(),
    [...input.requestSpaces].sort(),
  ]), "utf8").digest("hex").slice(0, 32)
}

/**
 * In-process plan cache: bounded (at most `capacity` entries, oldest inserted evicted first) and expiring. It stores
 * the narrowed plan, not the model's raw output. Invalid output is remembered briefly as invalid so that the same task
 * does not pay repeatedly within a minute; timeouts and errors are not remembered.
 */
/** An invalid output remembered in the cache, with its reason. */
export type InvalidPlan = { readonly invalid: "not_json" | "schema" | "no_needs" }
export type CachedPlan = ContextNeedsPlan | InvalidPlan

export function isInvalidPlan(value: CachedPlan): value is InvalidPlan {
  return "invalid" in value
}

export class PlannerCache {
  private readonly entries = new Map<string, { readonly value: CachedPlan; readonly until: number }>()
  /**
   * The in-flight model call for a key: identical concurrent requests wait for it instead of each calling the model. In
   * process only, bounded by the number of in-flight requests.
   */
  readonly inflight = new Map<string, Promise<PlannerOutcome>>()

  constructor(
    private readonly capacity = 2_000,
    private readonly ttlMs = 10 * 60_000,
    private readonly invalidTtlMs = 60_000,
  ) {}

  get(key: string, now = Date.now()): CachedPlan | undefined {
    const hit = this.entries.get(key)
    if (hit === undefined) return undefined
    if (hit.until <= now) {
      this.entries.delete(key)
      return undefined
    }
    return hit.value
  }

  set(key: string, value: CachedPlan, now = Date.now()): void {
    this.entries.delete(key)
    this.entries.set(key, { value, until: now + (isInvalidPlan(value) ? this.invalidTtlMs : this.ttlMs) })
    while (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next()
      if (oldest.done === true) break
      this.entries.delete(oldest.value)
    }
  }

  get size(): number {
    return this.entries.size
  }
}

/** The result of one planner call. Every `reason` is a fixed word that goes into `rules_fired`. */
export type PlannerCallResult =
  | { readonly kind: "generated"; readonly json: string }
  | { readonly kind: "failed"; readonly reason: "timeout" | "error" | "quota" | "aborted" }

/**
 * The planner port. `configured: false` is the null implementation (engines outside the developer API, no model
 * endpoint, or disabled by the deployment); the router never calls it. `tiers` are the tiers the deployment allows
 * planning for, `timeoutMs` is the hard deadline (including queueing), and `model` is used only in the cache key.
 */
export type ContextPlanner = {
  readonly configured: boolean
  readonly tiers: ReadonlySet<Exclude<ContextTier, "fast">>
  readonly timeoutMs: number
  readonly model: string
  readonly cache: PlannerCache
  plan(input: PlannerInput, signal: AbortSignal): Promise<PlannerCallResult>
}

export const NOOP_CONTEXT_PLANNER: ContextPlanner = {
  configured: false,
  tiers: new Set(),
  timeoutMs: 0,
  model: "none",
  cache: new PlannerCache(1),
  plan: () => Promise.resolve({ kind: "failed", reason: "error" }),
}
