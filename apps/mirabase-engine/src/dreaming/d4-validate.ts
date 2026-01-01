import { z } from "zod"

import { dateAppearsIn, dateMatchesEntryTime, parseJudgeDate } from "./d4-dates.js"
import type { MemoryLayer } from "./layers.js"

/**
 * Validation and conclusion of D4. Model output is untrusted: only structured JSON is accepted, verbatim quotes and
 * times pass deterministic checks, and any failure discards the whole group, recording which check in `discard_reason`
 * and keeping no model text. All functions are pure: the caller looks up beforehand whether quotes are found in the
 * text (`support`), so evaluations run on fixtures. The suppression check runs under the exclusive lock in the apply
 * phase (`d4-land.ts`).
 *
 * Four checks:
 * 1. Quotes are verifiable (`quote_unverified`): every `evidence[].quote` is found in the text or a chunk of that
 *    member's ledger version.
 * 2. Times and guards (`time_unverified`, `guard_*`): `times[].date` appears in some spelling in its own `quote`, which
 *    passed check 1, or equals the time of that entry. `same` also passes three guards (numbers, negation, entities).
 * 3. Quotes come from source quotes (`quote_not_in_sources`): every `evidence[].quote` is a substring of one of that
 *    member's `facts.sources[].quote`.
 * 4. Suppression (`suppressed`): see `suppressedAmong` in `consolidation/fact-suppressions.ts`.
 */

export const D4_DISCARD_REASONS = [
  "too_large", "model_output", "model_failed", "unrelated", "both_confirmed", "quote_unverified", "quote_not_in_sources",
  "time_unverified", "guard_number", "guard_negation", "guard_entity", "suppressed",
] as const
export type D4DiscardReason = (typeof D4_DISCARD_REASONS)[number]

export const D4_OUTPUT_MAX_BYTES = 4096
const QUOTE_MAX = 500

export const D4_RELATIONS = ["same", "supersede", "conflict", "unrelated"] as const
export type D4Relation = (typeof D4_RELATIONS)[number]

const EvidenceItem = z.object({ memory_id: z.string().min(1), quote: z.string().min(1).max(QUOTE_MAX) }).strict()
const TimeItem = z.object({ memory_id: z.string().min(1), date: z.string().min(1), quote: z.string().min(1).max(QUOTE_MAX) }).strict()

const OutputSchema = z.object({
  relation: z.enum(D4_RELATIONS),
  newer: z.string().min(1).optional(),
  evidence: z.array(EvidenceItem),
  times: z.array(TimeItem),
}).strict()

export type D4Output = {
  readonly relation: D4Relation
  readonly newer?: string
  readonly evidence: readonly { readonly memory_id: string; readonly quote: string }[]
  readonly times: readonly { readonly memory_id: string; readonly date: string; readonly quote: string }[]
}

/**
 * A member as validation and conclusion need it. `sourceTime` is the time of the source entry:
 * `COALESCE(occurred_at, created_at)` as UTC text.
 */
export type D4Member = {
  readonly id: string
  readonly entryId: string
  readonly versionId: string
  readonly factDigest: string
  readonly reviewState: string | null
  readonly kind: string | null
  readonly layer: MemoryLayer
  readonly statement: string
  readonly sourceQuotes: readonly string[]
  readonly sourceTime: string
  readonly createdAt: string
  readonly confirmed: boolean
  readonly predicate: string | null
  readonly polarity: string | null
  readonly entityIds: readonly string[]
  readonly served: number
}

export type D4EvidenceRow = { readonly memory_id: string; readonly entry_id: string; readonly version_id: string; readonly quote: string }
export type D4TimeRow = { readonly memory_id: string; readonly entry_id: string; readonly date: string; readonly quote: string }
export type D4Plan = { readonly keep: string; readonly close: readonly string[] }

export type D4Conclusion =
  | { readonly outcome: "discard"; readonly reason: D4DiscardReason }
  | {
    readonly outcome: "proposal"
    readonly kind: "merge" | "supersede" | "conflict"
    readonly plan?: D4Plan
    readonly evidence: readonly D4EvidenceRow[]
    readonly times: readonly D4TimeRow[]
    readonly relation: D4Relation
  }

export type D4Discard = Extract<D4Conclusion, { readonly outcome: "discard" }>

function discard(reason: D4DiscardReason): D4Discard {
  return { outcome: "discard", reason }
}

export function isOutputDiscard(value: D4Output | D4Discard): value is D4Discard {
  return "outcome" in value
}

/**
 * Accepts only structured JSON: oversized output, a `JSON.parse` failure, unknown keys or an id that is not a member
 * all give `model_output`.
 */
export function parseJudgeOutput(text: string, memberIds: readonly string[]): D4Output | D4Discard {
  if (Buffer.byteLength(text, "utf8") > D4_OUTPUT_MAX_BYTES) return discard("model_output")
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return discard("model_output")
  }
  const parsed = OutputSchema.safeParse(raw)
  if (!parsed.success) return discard("model_output")
  const output = parsed.data
  const known = new Set(memberIds)
  const refsKnown = [...output.evidence, ...output.times].every((item) => known.has(item.memory_id))
  if (!refsKnown) return discard("model_output")
  if (output.relation === "supersede") {
    if (output.newer === undefined || !known.has(output.newer)) return discard("model_output")
  } else if (output.newer !== undefined) {
    return discard("model_output")
  }
  return {
    relation: output.relation,
    ...(output.newer === undefined ? {} : { newer: output.newer }),
    evidence: output.evidence.map((item) => ({ memory_id: item.memory_id, quote: item.quote })),
    times: output.times.map((item) => ({ memory_id: item.memory_id, date: item.date, quote: item.quote })),
  }
}

export type D4Support = (memberId: string, quote: string) => boolean

const NUMBER = /[0-9]+(?:\.[0-9]+)?/gu
const CJK_DIGIT: Readonly<Record<string, number>> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
const CJK_UNIT: Readonly<Record<string, number>> = { 十: 10, 百: 100, 千: 1000, 万: 10_000, 亿: 100_000_000 }
/**
 * Single characters that are numbers only when followed by a measure word: not in `统一` or `十分`, but in `一次` or `十天`.
 */
const CJK_AMBIGUOUS = /^[一两十百千万亿零〇]$/u
const CJK_NUMBER = /[零〇一二两三四五六七八九十百千万亿]+/gu
const COUNTER = /^(?:秒|分钟?|小?时|点|天|日|周|星期|个|月|季度?|年|次|条|位|人|元|块|倍|台|项|层|级|版|成|折|毫秒|刻)/u

function cjkNumberValue(text: string): number {
  if (!/[十百千万亿]/u.test(text)) {
    // Without units the digits are read one by one: `二〇二六` is 2026.
    return Number([...text].map((char) => String(CJK_DIGIT[char] ?? 0)).join(""))
  }
  let total = 0
  let section = 0
  let digit = 0
  let lastUnit = 1
  for (const char of text) {
    const unit = CJK_UNIT[char]
    if (unit === undefined) {
      digit = CJK_DIGIT[char] ?? 0
      continue
    }
    if (unit >= 10_000) {
      section = (section + digit) * unit
      total += section
      section = 0
    } else {
      section += (digit === 0 ? 1 : digit) * unit
    }
    digit = 0
    lastUnit = unit
  }
  // `三千五` is 3500 and `一万二` is 12000: a final digit without a unit takes the place below the previous unit.
  return total + section + (digit !== 0 && lastUnit > 1 && !/[零〇][一二两三四五六七八九]$/u.test(text) ? digit * (lastUnit / 10) : digit)
}

/**
 * Normalizes numbers in a statement: NFKC (full-width to half-width), thousands separators, `百分之`, Chinese numerals to
 * Arabic, and Arabic digits with a Chinese unit (`3万`) expanded. The guard is the last defense against a wrong model
 * judgment and errs toward discarding.
 */
function normalizeNumbers(statement: string): string {
  const folded = statement.normalize("NFKC")
    .replace(/(?<=[0-9]),(?=[0-9]{3})/gu, "")
    .replace(/百分之/gu, "")
    .replace(/(?<![0-9])([0-9]+(?:\.[0-9]+)?)([十百千万亿]+)/gu, (_match, value: string, units: string) =>
      String([...units].reduce((total, unit) => total * (CJK_UNIT[unit] ?? 1), Number(value))))
  return folded.replace(CJK_NUMBER, (match, offset: number) => {
    if (CJK_AMBIGUOUS.test(match) && !COUNTER.test(folded.slice(offset + match.length))) return match
    return ` ${String(cjkNumberValue(match))} `
  })
}

function numbersOf(statement: string): readonly string[] {
  return (normalizeNumbers(statement).match(NUMBER) ?? []).map((value) => String(Number(value))).toSorted()
}

function sameMultiset(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

const NEGATION = /[不没未无别禁非勿否]|停用|取消|关闭|废止|废弃|\b(?:not|no|never|cannot|without|none|neither|nor|unable|forbid(?:den)?|prohibit(?:ed)?|disabled?)\b|n't\b/iu

/**
 * Condition qualifiers (closed set). Two statements about the same entity under different conditions, such as test and
 * production environments, pass the other three guards when the model answers `same` or `supersede`, yet describe two
 * different things. This guard does not discard the judgment; it downgrades it to `conflict`, which is only shown to
 * people and changes no data.
 */
const CONDITION = /生产|线上|测试|预发|灰度|开发环境|内网|外网|工作日|周末|节假日|夜间|白天|移动端|桌面端|web端|\b(?:staging|production|prod|dev|test|ios|android|windows|macos|linux)\b/giu

function conditionsOf(statement: string): ReadonlySet<string> {
  return new Set((statement.normalize("NFKC").match(CONDITION) ?? []).map((word) => word.toLowerCase()))
}

function conditionsDiffer(left: string, right: string): boolean {
  const leftSet = conditionsOf(left)
  const rightSet = conditionsOf(right)
  return leftSet.size !== rightSet.size || [...leftSet].some((word) => !rightSet.has(word))
}

function negated(statement: string): boolean {
  return NEGATION.test(statement)
}

/**
 * Entity guard for `same`: when both sides mention entities, one side's set must be a subset of the other's. Sharing
 * one entity is not enough: two statements about the same project that each name a person the other lacks are not the
 * same thing.
 */
function entitiesAgree(left: readonly string[], right: readonly string[]): boolean {
  if (left.length === 0 || right.length === 0) return true
  const leftSet = new Set(left)
  const rightSet = new Set(right)
  const leftInRight = left.every((id) => rightSet.has(id))
  const rightInLeft = right.every((id) => leftSet.has(id))
  return leftInRight || rightInLeft
}

function guardSame(members: readonly [D4Member, D4Member]): D4DiscardReason | undefined {
  const [left, right] = members
  if (!sameMultiset(numbersOf(left.statement), numbersOf(right.statement))) return "guard_number"
  if (negated(left.statement) !== negated(right.statement)) return "guard_negation"
  if (left.polarity !== null && right.polarity !== null && left.polarity !== right.polarity) return "guard_negation"
  if (!entitiesAgree(left.entityIds, right.entityIds)) return "guard_entity"
  return undefined
}

/** Checks 1 to 3; check 4 runs in the apply phase. Returns `undefined` when all pass. */
export function validateOutput(
  output: D4Output,
  members: readonly [D4Member, D4Member],
  support: D4Support,
): D4DiscardReason | undefined {
  const byId = new Map(members.map((member) => [member.id, member]))
  for (const member of members) {
    const quotes = output.evidence.filter((item) => item.memory_id === member.id)
    if (quotes.length < 1 || quotes.length > 4) return "model_output"
  }
  if (!output.evidence.every((item) => support(item.memory_id, item.quote))) return "quote_unverified"
  for (const time of output.times) {
    const date = parseJudgeDate(time.date)
    if (date === undefined) return "time_unverified"
    const member = byId.get(time.memory_id)
    if (member === undefined) return "time_unverified"
    const quoted = dateAppearsIn(date, time.quote) && support(time.memory_id, time.quote)
    if (!quoted && !dateMatchesEntryTime(date, member.sourceTime)) return "time_unverified"
  }
  if (output.relation === "same") {
    const reason = guardSame(members)
    if (reason !== undefined) return reason
  }
  const inSources = output.evidence.every((item) => {
    const member = byId.get(item.memory_id)
    return member?.sourceQuotes.some((quote) => quote.includes(item.quote)) === true
  })
  if (!inSources) return "quote_not_in_sources"
  const covered = output.evidence.every((item) => byId.get(item.memory_id)?.sourceQuotes.some((quote) => evidenceCovers(item.quote, quote)) === true)
  return covered ? undefined : "quote_unverified"
}

/** Minimum length of an evidence quote; a complete source quote is exempt. */
const EVIDENCE_MIN_CHARS = 4

/**
 * Evidence must have substance: either the complete source quote, or long enough and covering more than half of it. A
 * substring test alone would let a single character or space pass checks 1 and 3.
 */
function evidenceCovers(quote: string, source: string): boolean {
  const excerpt = quote.trim()
  const whole = source.trim()
  if (excerpt === "" || !whole.includes(excerpt)) return false
  if (excerpt === whole) return true
  const length = [...excerpt].length
  return length >= EVIDENCE_MIN_CHARS && length * 2 >= [...whole].length
}

function compareKeep(left: D4Member, right: D4Member): number {
  if (left.served !== right.served) return right.served - left.served
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

function supersedeFitsTime(newer: D4Member, older: D4Member): boolean {
  return newer.sourceTime > older.sourceTime
}

function evidenceRows(output: D4Output, members: readonly D4Member[]): readonly D4EvidenceRow[] {
  const byId = new Map(members.map((member) => [member.id, member]))
  return output.evidence.flatMap((item) => {
    const member = byId.get(item.memory_id)
    return member === undefined ? [] : [{ memory_id: item.memory_id, entry_id: member.entryId, version_id: member.versionId, quote: item.quote }]
  })
}

function timeRows(output: D4Output, members: readonly D4Member[]): readonly D4TimeRow[] {
  const byId = new Map(members.map((member) => [member.id, member]))
  return output.times.flatMap((item) => {
    const member = byId.get(item.memory_id)
    return member === undefined ? [] : [{ memory_id: item.memory_id, entry_id: member.entryId, date: item.date, quote: item.quote }]
  })
}

export function concludeJudgment(output: D4Output, members: readonly [D4Member, D4Member]): D4Conclusion {
  if (output.relation === "unrelated") return discard("unrelated")
  const evidence = evidenceRows(output, members)
  const times = timeRows(output, members)
  if ((output.relation === "same" || output.relation === "supersede") && conditionsDiffer(members[0].statement, members[1].statement)) {
    return { outcome: "proposal", kind: "conflict", evidence, times, relation: output.relation }
  }
  if (output.relation === "same") {
    const confirmed = members.filter((member) => member.confirmed)
    if (confirmed.length === 2) return discard("both_confirmed")
    const keep = confirmed.length === 1 ? confirmed[0] : members.toSorted(compareKeep)[0]
    if (keep === undefined) return discard("both_confirmed")
    const close = members.filter((member) => member.id !== keep.id).map((member) => member.id)
    return { outcome: "proposal", kind: "merge", plan: { keep: keep.id, close }, evidence, times, relation: output.relation }
  }
  if (output.relation === "supersede") {
    const newer = members.find((member) => member.id === output.newer)
    const older = members.find((member) => member.id !== output.newer)
    if (newer !== undefined && older !== undefined) {
      const sameKind = newer.kind === older.kind && newer.layer !== "event" && older.layer !== "event"
      const predicateOk = newer.predicate === null || older.predicate === null || newer.predicate === older.predicate
      if (sameKind && predicateOk && supersedeFitsTime(newer, older)) {
        return { outcome: "proposal", kind: "supersede", plan: { keep: newer.id, close: [older.id] }, evidence, times, relation: output.relation }
      }
    }
    return { outcome: "proposal", kind: "conflict", evidence, times, relation: output.relation }
  }
  return { outcome: "proposal", kind: "conflict", evidence, times, relation: output.relation }
}

export function judgeConclusion(
  output: D4Output,
  members: readonly [D4Member, D4Member],
  support: D4Support,
): D4Conclusion {
  if (output.relation === "unrelated") return discard("unrelated")
  const reason = validateOutput(output, members, support)
  return reason === undefined ? concludeJudgment(withVerifiedTimes(output, support), members) : discard(reason)
}

/**
 * Keeps only the times whose quote passed validation. A row that passed by equaling the entry time has a model-written
 * `quote`, which must not be stored or shown to a reviewer. Only display is lost: supersession order always follows the
 * source times.
 */
function withVerifiedTimes(output: D4Output, support: D4Support): D4Output {
  return {
    ...output,
    times: output.times.filter((time) => {
      const date = parseJudgeDate(time.date)
      return date !== undefined && dateAppearsIn(date, time.quote) && support(time.memory_id, time.quote)
    }),
  }
}
