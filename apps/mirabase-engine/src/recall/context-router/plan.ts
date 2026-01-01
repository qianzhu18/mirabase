import { MAX_NAME_BYTES, nameKey } from "../../paths/normalize.js"
import type { TaskKind } from "./planner.js"

/**
 * The planner of the context router. A pure function: the same input gives the same plan, with no model, no I/O and no
 * clock, so it can be replayed.
 *
 * It can only affect budgets and how data is fetched, never permissions: the router resolves `allowedSpaces` before
 * planning, this module only reads how many there are, and nothing in the task can change them. The task does two
 * things: it selects a row of the share table and it supplies file names for the `files` source. `rules_fired` contains
 * only strings fixed in this file; task text never enters `route`.
 */

export const CONTEXT_PURPOSES = ["task", "coding", "research", "audit"] as const
export type ContextPurpose = (typeof CONTEXT_PURPOSES)[number]

export const CONTEXT_TIERS = ["fast", "standard", "deep"] as const
export type ContextTier = (typeof CONTEXT_TIERS)[number]

/** Also the order of sources in the response: stable ones first, which suits a prompt cache prefix. */
export const CONTEXT_SOURCES = ["memory", "agent_profile", "skills", "files", "changes", "knowledge"] as const
export type ContextSource = (typeof CONTEXT_SOURCES)[number]

export type SourceTable = Readonly<Record<ContextSource, number>>

/**
 * Order of items in the pack. Differs from `CONTEXT_SOURCES` in one place: recent changes go last. They are nominated
 * by recency, not by the task, so in a freshly filled Space (where every file is a recent change) they took the first
 * slots of every pack and pushed the evidence down (2026-11-29 simulation: 6/25 facts in the first three items).
 */
export const ITEM_ORDER: readonly ContextSource[] = ["memory", "agent_profile", "skills", "files", "knowledge", "changes"]

/**
 * How much text each item carries.
 * - `graded` (default under compact metering): the first few items of the pack (`fullItems`) carry their excerpt; the
 *   rest are pointers, one sentence plus the path or entry id and version to read the whole text with existing read
 *   tools. Recent changes are always pointers outside an audit.
 * - `full`: every item carries its excerpt (default under JSON metering, and what `/v2/retrieval/answer` uses: the
 *   answer model reads only what is in the pack).
 * - `card`: as `graded`, but an item below the full-text cutoff whose Entry has a summary is a card (the summary and
 *   the outline's top headings, `graded-detail.ts`) instead of a pointer. Only when requested: no default chooses it.
 */
export const CONTEXT_DETAILS = ["graded", "full", "card"] as const
export type ContextDetail = (typeof CONTEXT_DETAILS)[number]

/**
 * What the task says about time. Read from fixed word lists, never echoed: `rules_fired` gets only `time:<mode>`.
 * - `current`: the task asks for the present state. Older dated items on the same topic as a newer one are marked
 *   `newer_source` (the compact text says "older than [cN]").
 * - `timeline`: the task asks how something changed. Dated items are kept in date order and more items carry text.
 * - `as_of`: the request gave `as_of`; only versions of that moment are read (route-context).
 * - `none`: no time reading.
 */
export const CONTEXT_TIME_MODES = ["none", "current", "timeline", "as_of"] as const
export type ContextTimeMode = (typeof CONTEXT_TIME_MODES)[number]

const TIMELINE_TERMS = /\b(?:history|over time|timeline|evolv(?:e|ed|ing)|changed? (?:over|since)|previous(?:ly)? (?:values?|versions?)|all (?:the )?(?:values|versions))\b|历史|演变|变化过程|经历了|时间线|历次|以前是|变过/iu
const CURRENT_TERMS = /\b(?:now|currently|current|right now|today|latest|at the moment|still|as of today|these days)\b|现在|目前|当前|最新|如今|眼下|还在|仍然/iu

const HOW_DID = /\bhow (?:did|has|have) /iu
const CHANGED = /chang(?:e|ed)\b/iu

/**
 * "how did/has/have … change(d)" within one question (no `?` between), the `how (?:did|has|have) [^?]*chang(?:e|ed)\b`
 * of the timeline terms, checked per question so a long task without the verb is not rescanned from every "how".
 */
function asksHowItChanged(task: string): boolean {
  return task.split("?").some((question) => {
    const how = HOW_DID.exec(question)
    return how !== null && CHANGED.test(question.slice(how.index + how[0].length))
  })
}

export function timeModeOf(task: string, asOf: boolean): ContextTimeMode {
  if (asOf) return "as_of"
  if (TIMELINE_TERMS.test(task) || asksHowItChanged(task)) return "timeline"
  return CURRENT_TERMS.test(task) ? "current" : "none"
}
export type ContextWeights = { readonly [source in ContextSource]?: number | undefined }

/** Percentages. `task` is the default; the agent profile and the skill index split 10% evenly. */
const PURPOSE_SHARES: Readonly<Record<ContextPurpose, SourceTable>> = {
  task: { memory: 20, agent_profile: 5, skills: 5, files: 10, changes: 10, knowledge: 50 },
  coding: { memory: 15, agent_profile: 5, skills: 5, files: 25, changes: 10, knowledge: 40 },
  research: { memory: 10, agent_profile: 5, skills: 5, files: 5, changes: 5, knowledge: 70 },
  audit: { memory: 10, agent_profile: 5, skills: 5, files: 5, changes: 35, knowledge: 40 },
}

/**
 * Share tables (percentages) chosen by task kind after planning, used only for packs whose planning succeeded; the rule
 * path (including `fast` and planning fallbacks) uses the table above. These are a starting point derived from those
 * four rows and have not been tuned on data: tuning needs cases where the budget is tight, or production feedback.
 */
const KIND_SHARES: Readonly<Record<TaskKind, SourceTable>> = {
  lookup: { memory: 15, agent_profile: 5, skills: 3, files: 10, changes: 5, knowledge: 62 },
  howto: { memory: 10, agent_profile: 5, skills: 10, files: 10, changes: 5, knowledge: 60 },
  coding: { memory: 10, agent_profile: 5, skills: 5, files: 30, changes: 10, knowledge: 40 },
  debugging: { memory: 10, agent_profile: 5, skills: 5, files: 30, changes: 15, knowledge: 35 },
  research: { memory: 10, agent_profile: 5, skills: 5, files: 5, changes: 5, knowledge: 70 },
  audit: { memory: 5, agent_profile: 5, skills: 2, files: 5, changes: 40, knowledge: 43 },
  current_state: { memory: 15, agent_profile: 5, skills: 3, files: 7, changes: 15, knowledge: 55 },
  timeline: { memory: 10, agent_profile: 5, skills: 2, files: 5, changes: 20, knowledge: 58 },
  aggregate: { memory: 5, agent_profile: 2, skills: 2, files: 10, changes: 5, knowledge: 76 },
  personal: { memory: 40, agent_profile: 10, skills: 5, files: 5, changes: 5, knowledge: 35 },
}

/**
 * Strength of the model's weights: a weight w (0–1) multiplies the source's share by `MODEL_WEIGHT_FLOOR + w`, and the
 * shares are then normalized over the enabled sources to the original total. With 0.5, the least important source keeps
 * half of its table share (unused budget is still redistributed) and the most important gets one and a half times.
 */
const MODEL_WEIGHT_FLOOR = 0.5

type TierRule = {
  /** `false`: no model call, lexical only, and the relevance floor uses `ftsMatch` coverage. */
  readonly semantic: boolean
  readonly breadth: number
  /**
   * Items that carry their excerpt under `detail: "graded"` at a small budget; the rest are pointers. A larger budget
   * raises the count (`fullItemsFor`). `fast` orders by lexical score alone (no rerank), so its fourth item is still
   * often the evidence; `deep` reads twice as wide and hands over twice as much text at any budget: it is the tier for
   * "spend more tokens, miss less".
   */
  readonly fullItems: number
  /** A hard limit, not a target. */
  readonly deadlineMs: number
}

const DEFAULT_TIER: ContextTier = "standard"

const TIER_RULES: Readonly<Record<ContextTier, TierRule>> = {
  fast: { semantic: false, breadth: 1, fullItems: 4, deadlineMs: 5_000 },
  standard: { semantic: true, breadth: 1, fullItems: 3, deadlineMs: 15_000 },
  deep: { semantic: true, breadth: 2, fullItems: 6, deadlineMs: 30_000 },
}

/** The router starts the timer before planning: resolving Spaces counts toward this deadline. */
export function contextTierDeadlineMs(tier: ContextTier | undefined): number {
  return TIER_RULES[tier ?? DEFAULT_TIER].deadlineMs
}

/** Extra full items for a timeline task: a history needs several dated values, not the best few passages. */
export const TIMELINE_EXTRA_FULL_ITEMS = 3

/**
 * Budget per full item under `graded` detail: a larger budget hands over more items with their excerpt. The tier's
 * `fullItems` is the floor; above `FULL_ITEM_BUDGET_TOKENS * floor` of budget, every further `FULL_ITEM_BUDGET_TOKENS`
 * adds one full item, up to `MAX_SCALED_FULL_ITEMS`. The budget counted is in compact-text tokens: a JSON-metered
 * budget is first scaled by the ratio of the two defaults (2,500 / 4,000), as `candidateCount` is.
 *
 * Why: under the old fixed count, `standard` gave three full items at every budget, so 1,500, 2,500 and 4,000 produced
 * almost the same pack on a long-conversation test set, while `deep` with six full items at 4,000 answered more
 * questions (measurements in `docs/context-compiler.md`). Six full items fit a 4,000 budget.
 *
 * 625: the items bought beyond the tier's count are focused excerpts (`plan.wholeItems`,
 * `graded-detail.ts`), about a third of a whole one, and a pack with excerpts keeps two pointers instead of six, so the
 * default compact budget (2,500) now buys one: `standard` there is three whole items, one excerpt and two pointers, at
 * slightly fewer tokens than three whole items and six pointers and the same accuracy on the same test set.
 */
export const FULL_ITEM_BUDGET_TOKENS = 625
/**
 * Most full items the budget can buy (timeline extras come on top). `deep`'s own count: `deep` at 8,000 (still six
 * full items) was no better than at 4,000 on the same test set, so more full text was not shown to help.
 */
export const MAX_SCALED_FULL_ITEMS = 6

/**
 * Full items for a tier at a budget: the tier's count, or one per `FULL_ITEM_BUDGET_TOKENS` of the budget in
 * compact-text tokens when that is more, capped at `MAX_SCALED_FULL_ITEMS` (never below the tier's count).
 */
export function fullItemsFor(tierFullItems: number, budgetTokens: number, metering: ContextMetering): number {
  const compactTokens = metering === "compact" ? budgetTokens : budgetTokens * DEFAULT_COMPACT_CONTEXT_BUDGET_TOKENS / DEFAULT_CONTEXT_BUDGET_TOKENS
  return Math.max(tierFullItems, Math.min(MAX_SCALED_FULL_ITEMS, Math.floor(compactTokens / FULL_ITEM_BUDGET_TOKENS)))
}

export const DEFAULT_CONTEXT_BUDGET_TOKENS = 4_000
/**
 * Default budget under compact metering. On conversation and document test sets the compact text at 2,500 holds as
 * much gold evidence as the JSON pack at 4,000 and gives the model about 2,300 tokens instead of 3,800.
 *
 * `candidateCount` scales with the budget relative to the default of its own metering, so both defaults consider 60
 * candidates. Scaling the compact budget against 4,000 gave 38 at 2,500, which lost gold evidence on documents at the
 * same pack size; with 60 the loss is gone.
 */
export const DEFAULT_COMPACT_CONTEXT_BUDGET_TOKENS = 2_500
const MAX_CANDIDATES = 200
/**
 * The part of the response outside the items: `pack_id`, counts and `route`. The whole response counts against the
 * budget, as in `/v1`, so this is set aside first. It is slightly generous; when `scope_used` lists many Spaces, the
 * final check in `assemble.ts` covers the difference.
 */
export const ENVELOPE_TOKENS = 320
/**
 * Under compact metering (`metering: "compact"`) the only parts outside the items are the header line (`COMPACT_HEADER`
 * in `compact-render.ts`, about 20 tokens) and, when the pack has pointers, the closing `POINTER_NOTE` (about 25); this
 * leaves some slack. The JSON envelope (`pack_id`, `route`, counts) is
 * not in that text and takes none of this budget.
 */
export const COMPACT_ENVELOPE_TOKENS = 64
/** Set aside as well under `detail: "card"`: the closing `CARD_NOTE` (about 30 tokens). */
export const CARD_NOTE_TOKENS = 36

/**
 * Which form the budget is measured on. `json` (default): the whole JSON response, as in `/v1`. `compact`: the `render:
 * "compact"` text, which is what the caller puts into the prompt.
 */
export type ContextMetering = "json" | "compact"
const MAX_NAMED_FILES = 16

export type ContextPlanInput = {
  readonly task: string
  readonly purpose?: ContextPurpose
  readonly weights?: ContextWeights
  readonly tier?: ContextTier
  readonly budgetTokens?: number
  /**
   * The budget the candidate count is scaled from, when it differs from `budgetTokens`. The answer's smaller default
   * budget (`MIRABASE_DEVELOPER_ANSWER_BUDGET_TOKENS`) passes the old default here, so the answer still considers as many
   * candidates as before and only packs fewer tokens into the prompt.
   */
  readonly candidateBudgetTokens?: number
  /**
   * Which form the budget is measured on; defaults to `json`. With `compact` and no `budgetTokens`, the budget is
   * `DEFAULT_COMPACT_CONTEXT_BUDGET_TOKENS`.
   */
  readonly metering?: ContextMetering
  /** Defaults to `graded` under compact metering and `full` under JSON metering. */
  readonly detail?: ContextDetail
  /** The request gave `as_of` (time mode `as_of`). */
  readonly atMoment?: boolean
  /**
   * Sources this endpoint does not fetch by default. Applies only when the caller passes no `weights`; otherwise the
   * caller's weights decide. `/v2/retrieval/answer` uses it to turn off recent changes and the skill index: both only
   * nominate without regard to the question, so in answer evidence they only take budget and the first citation ids.
   */
  readonly defaultOff?: readonly ContextSource[]
  /** Identity facts computed by the server. No request field can influence them. */
  readonly capabilities: { readonly agentCaller: boolean }
  readonly allowedSpaces: readonly string[]
  /**
   * The planner's plan (`planner.ts`), present only for tiers that use a model and only when planning succeeded. It can
   * change only which share table row is used (task kind), how budget is split among the enabled sources, and which
   * additional file names are looked up. Disabled sources stay disabled and the total budget is unchanged. When
   * omitted, the result is unchanged.
   */
  readonly planned?: PlannedRouting
  /**
   * Source multipliers computed from the tenant's own feedback (`feedback-weights.ts`, each within 0.8–1.25). Used only
   * when the caller passes no `weights`, and redistributes only among the enabled sources. When omitted, the result is
   * unchanged.
   */
  readonly feedback?: Partial<Record<ContextSource, number>>
}

/** The parts of a plan that affect shares. */
export type PlannedRouting = {
  readonly kind: TaskKind
  readonly weights: Partial<Record<ContextSource, number>>
  /** The sources each need should be fetched from. Used to derive weights when none are given. */
  readonly needSources: readonly (readonly ContextSource[])[]
  /** File names, already normalized to `name_key`. */
  readonly files: readonly string[]
}

export type ContextPlan = {
  readonly purpose: ContextPurpose
  readonly tier: ContextTier
  readonly semantic: boolean
  readonly budgetTokens: number
  readonly metering: ContextMetering
  readonly detail: ContextDetail
  /**
   * Items that carry their excerpt under `graded` detail: the tier's count or more with a larger budget
   * (`fullItemsFor`), plus `TIMELINE_EXTRA_FULL_ITEMS` for a timeline.
   */
  readonly fullItems: number
  /**
   * How many of the `fullItems` keep their whole excerpt: the tier's own count (plus the timeline extras). The ones the
   * budget bought on top (`fullItemsFor`) carry only the part that matches the task (`graded-detail.ts`,
   * `focusedExcerpt`), and once a pack has any of those it holds at most `POINTERS_WITH_EXCERPTS` pointers.
   */
  readonly wholeItems: number
  readonly time: ContextTimeMode
  /** The part reserved outside the items: `ENVELOPE_TOKENS` or `COMPACT_ENVELOPE_TOKENS`. */
  readonly envelopeTokens: number
  /** Number of candidates to fetch, by the same formula as `/v1`. */
  readonly candidateCount: number
  /** Shares, summing to at most 1. A disabled source is 0. */
  readonly shares: SourceTable
  /** Base budget of each source. The sum is at most `budgetTokens - envelopeTokens`. */
  readonly budgets: SourceTable
  /** The sources to fetch from. */
  readonly sources: ReadonlySet<ContextSource>
  /** Files named in the task, already normalized to `name_key`. */
  readonly namedFiles: readonly string[]
  readonly rulesFired: readonly string[]
}

const AUDIT_TERMS = /\b(?:audit|compliance|who (?:changed|edited|deleted|wrote)|change ?log|history of)\b|审计|合规|谁改|谁动|谁删|变更记录|改动记录|操作记录/iu
const CODING_TERMS = /\b(?:bug|fix|refactor|implement|stack ?trace|compile|function|endpoint|pull request|unit test)\b|`|报错|修复|重构|实现|函数|编译|单测|代码/iu
const RESEARCH_TERMS = /\b(?:research|compare|survey|summari[sz]e|literature|analy[sz]e|overview|pros and cons)\b|调研|对比|比较|综述|总结|分析|研究/iu
const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|swift|rb|php|cs|c|cc|cpp|h|hpp|sql|sh|ya?ml|toml|tsp)$/iu

/**
 * Chinese and English punctuation and quotes all separate tokens. Characters that can occur in file names are not
 * included; a name written outside the path rules is simply not found.
 */
const TOKEN_SEPARATOR = /[\s"'`“”‘’「」『』《》（）()[\]{}<>,，。;；:：!！?？、]+/u
/**
 * Chinese sentences often have no spaces, so an ASCII path can sit directly against Chinese characters; such runs are
 * extracted separately.
 */
const ASCII_PATH_RUN = /[A-Za-z0-9_\-./]+/gu
const FILE_NAME = /^.+\.[A-Za-z0-9]{1,10}$/u

export function fileNamesIn(task: string): readonly string[] {
  const keys = new Set<string>()
  for (const token of [...task.split(TOKEN_SEPARATOR), ...task.match(ASCII_PATH_RUN) ?? []]) {
    const trimmed = token.replace(/^[./]+|(?<![./])[./]+$/gu, "")
    const base = trimmed.split("/").at(-1) ?? ""
    if (base === "" || Buffer.byteLength(base, "utf8") > MAX_NAME_BYTES) continue
    // Without an extension, only the last segment of a path counts (`/docs/plan`). A token with a dot that is not a
    // file name is a sentence stuck to it.
    if (!FILE_NAME.test(base) && (base.includes(".") || !trimmed.includes("/"))) continue
    const key = nameKey(base)
    if (key !== "") keys.add(key)
  }
  return [...keys].slice(0, MAX_NAMED_FILES)
}

/** The order of tests is fixed: audit is the narrowest, then coding, and research is the broadest. */
function inferPurpose(task: string, namedFiles: readonly string[]): ContextPurpose {
  if (AUDIT_TERMS.test(task)) return "audit"
  if (CODING_TERMS.test(task) || namedFiles.some((name) => CODE_FILE.test(name))) return "coding"
  return RESEARCH_TERMS.test(task) ? "research" : "task"
}

function sourceRecord(value: (source: ContextSource) => number): Record<ContextSource, number> {
  return {
    memory: value("memory"), agent_profile: value("agent_profile"), skills: value("skills"),
    files: value("files"), changes: value("changes"), knowledge: value("knowledge"),
  }
}

/**
 * Without `weights`, the table values apply: the share of a disabled source is not added to other base budgets but
 * redistributed by water-filling, so callers see the documented defaults. Given `weights` are normalized together with
 * the remaining table values, so `{knowledge: 1}` raises knowledge and does not make it exclusive.
 */
function resolvedShares(
  table: SourceTable,
  weights: ContextWeights | undefined,
  off: ReadonlySet<ContextSource>,
): SourceTable {
  const raw = sourceRecord((source) => off.has(source) ? 0 : weights?.[source] ?? table[source] / 100)
  if (weights === undefined) return raw
  const total = CONTEXT_SOURCES.reduce((sum, source) => sum + raw[source], 0)
  return sourceRecord((source) => total === 0 ? 0 : raw[source] / total)
}

/** Maps a task kind back to the four purposes of the response. */
export function purposeOfKind(kind: TaskKind): ContextPurpose {
  return kind === "coding" || kind === "debugging" ? "coding" : kind === "research" ? "research" : kind === "audit" ? "audit" : "task"
}

/** Turns the model's weight into a multiplier. Without weights, it depends on how many needs name the source. */
function modelFactor(planned: PlannedRouting, source: ContextSource): number {
  const given = Object.keys(planned.weights).length > 0
  if (given) return MODEL_WEIGHT_FLOOR + (planned.weights[source] ?? 0)
  const asked = planned.needSources.filter((sources) => sources.includes(source)).length
  return planned.needSources.length === 0 ? 1 : 0.75 + 0.75 * asked / planned.needSources.length
}

/**
 * Plan and feedback redistribute only among the enabled sources: each source is multiplied by its own factor and all
 * are scaled back to the original total. A disabled source has share 0 and stays 0. The total is unchanged, so base
 * budgets never add up to one token more. With neither present, the same object is returned.
 */
function adjustedShares(
  base: SourceTable,
  planned: PlannedRouting | undefined,
  feedback: Partial<Record<ContextSource, number>> | undefined,
  rulesFired: string[],
): SourceTable {
  const usableFeedback = feedback !== undefined && CONTEXT_SOURCES.some((source) => (feedback[source] ?? 1) !== 1) ? feedback : undefined
  if (planned === undefined && usableFeedback === undefined) return base
  if (planned !== undefined) rulesFired.push(Object.keys(planned.weights).length > 0 ? "plan:weights:model" : "plan:weights:needs")
  if (usableFeedback !== undefined) rulesFired.push("weights:feedback")
  const scaled = sourceRecord((source) => base[source]
    * (planned === undefined ? 1 : modelFactor(planned, source))
    * Math.min(FEEDBACK_MAX, Math.max(FEEDBACK_MIN, usableFeedback?.[source] ?? 1)))
  const before = CONTEXT_SOURCES.reduce((sum, source) => sum + base[source], 0)
  const after = CONTEXT_SOURCES.reduce((sum, source) => sum + scaled[source], 0)
  return after === 0 ? base : sourceRecord((source) => scaled[source] * before / after)
}

/**
 * Bounds of the feedback multipliers. `feedback-weights.ts` already clamps to them; they are clamped again here so that
 * the share table does not depend on the caller.
 */
export const FEEDBACK_MIN = 0.8
export const FEEDBACK_MAX = 1.25

export function planContext(input: ContextPlanInput): ContextPlan {
  const metering = input.metering ?? "json"
  const defaultBudget = metering === "compact" ? DEFAULT_COMPACT_CONTEXT_BUDGET_TOKENS : DEFAULT_CONTEXT_BUDGET_TOKENS
  const budgetTokens = input.budgetTokens ?? defaultBudget
  const tier = input.tier ?? DEFAULT_TIER
  const rule = TIER_RULES[tier]
  const ruleFiles = fileNamesIn(input.task)
  const planned = input.planned
  const namedFiles = planned === undefined ? ruleFiles : [...new Set([...ruleFiles, ...planned.files])].slice(0, MAX_NAMED_FILES)
  const purpose = input.purpose ?? (planned === undefined ? inferPurpose(input.task, ruleFiles) : purposeOfKind(planned.kind))
  const rulesFired = [
    input.purpose === undefined ? `purpose:${planned === undefined ? "inferred" : "planned"}:${purpose}` : "purpose:explicit",
    ...(planned === undefined || input.purpose !== undefined ? [`budget:table:${purpose}`] : []),
    ...(rule.semantic ? [] : ["tier:fast:lexical_only"]),
  ]
  if (input.weights !== undefined) rulesFired.push("weights:caller")
  // Only an agent has its own profile. A human principal can see the profiles of all its agents, but those are not
  // context for this task.
  const off = new Set<ContextSource>(input.capabilities.agentCaller ? [] : ["agent_profile"])
  if (!input.capabilities.agentCaller) rulesFired.push("source:off:agent_profile:not_agent_caller")
  for (const source of CONTEXT_SOURCES) {
    if (input.weights?.[source] === 0) {
      off.add(source)
      rulesFired.push(`source:off:${source}:weight_zero`)
    }
  }
  if (input.weights === undefined) {
    for (const source of input.defaultOff ?? []) {
      if (off.has(source)) continue
      off.add(source)
      rulesFired.push(`source:off:${source}:answer_default`)
    }
  }
  if (input.allowedSpaces.length === 0) rulesFired.push("scope:no_visible_space")
  const detail = input.detail ?? (metering === "compact" ? "graded" : "full")
  rulesFired.push(`detail:${detail}${input.detail === undefined ? ":default" : ""}`)
  const time = timeModeOf(input.task, input.atMoment === true)
  if (time !== "none") rulesFired.push(`time:${time}`)
  const fullItems = fullItemsFor(rule.fullItems, budgetTokens, metering)
  if (detail !== "full" && fullItems > rule.fullItems) rulesFired.push("detail:full_items:budget")
  if (ruleFiles.length > 0) rulesFired.push("files:named_in_task")
  if (namedFiles.length > ruleFiles.length) rulesFired.push("files:named_by_plan")
  const envelopeTokens = metering === "compact" ? COMPACT_ENVELOPE_TOKENS + (detail === "card" ? CARD_NOTE_TOKENS : 0) : ENVELOPE_TOKENS
  if (metering === "compact") rulesFired.push("budget:metered_on_compact_text")
  const content = Math.max(0, budgetTokens - envelopeTokens)
  const kindTable = input.planned !== undefined && input.purpose === undefined ? KIND_SHARES[input.planned.kind] : undefined
  if (kindTable !== undefined && input.planned !== undefined) rulesFired.push(`budget:table:kind:${input.planned.kind}`)
  const base = resolvedShares(kindTable ?? PURPOSE_SHARES[purpose], input.weights, off)
  const shares = input.weights === undefined ? adjustedShares(base, input.planned, input.feedback, rulesFired) : base
  if (input.weights !== undefined && input.planned !== undefined) rulesFired.push("plan:weights_ignored:caller")
  return {
    purpose, tier, semantic: rule.semantic, budgetTokens, metering, envelopeTokens, detail, time,
    fullItems: fullItems + (time === "timeline" ? TIMELINE_EXTRA_FULL_ITEMS : 0),
    wholeItems: Math.min(fullItems, rule.fullItems) + (time === "timeline" ? TIMELINE_EXTRA_FULL_ITEMS : 0),
    candidateCount: Math.min(MAX_CANDIDATES, Math.ceil((input.candidateBudgetTokens ?? budgetTokens) * 60 / defaultBudget) * rule.breadth),
    shares,
    budgets: sourceRecord((source) => Math.floor(content * shares[source])),
    sources: new Set(CONTEXT_SOURCES.filter((source) => !off.has(source))),
    namedFiles,
    rulesFired,
  }
}

export type SourceDemand = {
  /** Tokens needed to pack everything from this source, including what is below the floor. */
  readonly total: number
  /** The part of it above the relevance floor. Redistribution looks only at this number. */
  readonly relevant: number
}

/**
 * Water-filling redistribution. Each source keeps its base budget; the unused parts (`base budget - demand`) form a
 * surplus that is split by share among the sources that exceed their base budget and have candidates above the floor.
 * The level rises round by round until the surplus is spent or nobody wants more. What cannot be given stays unused and
 * `route` reports it.
 *
 * Returns the limit each source may use, not what it will use: demand is an estimate, and the real amount is fixed at
 * packing.
 */
export function reflowBudgets(plan: ContextPlan, demand: Readonly<Record<ContextSource, SourceDemand>>): SourceTable {
  const caps = sourceRecord((source) => plan.budgets[source])
  const content = Math.max(0, plan.budgetTokens - plan.envelopeTokens)
  let spare = content - CONTEXT_SOURCES.reduce((sum, source) => sum + Math.min(plan.budgets[source], demand[source].total), 0)
  const wanting = (): ContextSource[] => CONTEXT_SOURCES.filter((source) =>
    plan.sources.has(source) && plan.shares[source] > 0 && caps[source] < demand[source].relevant)
  for (let active = wanting(); spare > 0 && active.length > 0; active = wanting()) {
    const weight = active.reduce((sum, source) => sum + plan.shares[source], 0)
    let given = 0
    for (const source of active) {
      const grant = Math.min(Math.floor(spare * plan.shares[source] / weight), demand[source].relevant - caps[source])
      caps[source] += grant
      given += grant
    }
    // When the surplus is smaller than the resolution of the shares, the first source gets it, which guarantees that
    // the loop terminates.
    const first = active[0]
    if (given === 0 && first !== undefined) {
      given = Math.min(spare, demand[first].relevant - caps[first])
      caps[first] += given
    }
    spare -= given
  }
  return caps
}
