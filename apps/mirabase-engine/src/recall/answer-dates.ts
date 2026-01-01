import type { AnswerHistoryTurn } from "../adapters/llm.js"
import { parseTimeHint, type TimeHint } from "../consolidation/timeparse.js"
import { followUpAntecedents } from "./answer-history.js"

/**
 * Dates in answers: what today is, when each piece of evidence was saved, and finding entries by save time for
 * questions such as "the one I just saved" or "what did I save last week".
 *
 * Time zone: the request may carry `timezone` (an IANA name); otherwise the deployment setting
 * `MIRABASE_ANSWER_TIMEZONE` applies, then UTC. The engine never assumes a location.
 */
export const DEFAULT_ANSWER_TIMEZONE = "UTC"

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone })
    return true
  } catch {
    return false
  }
}

export function resolveAnswerTimezone(
  requested: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (requested !== undefined && isValidTimeZone(requested)) return requested
  const configured = env["MIRABASE_ANSWER_TIMEZONE"]?.trim()
  return configured !== undefined && configured !== "" && isValidTimeZone(configured) ? configured : DEFAULT_ANSWER_TIMEZONE
}

type WallParts = { readonly year: number; readonly month: number; readonly day: number; readonly hour: number; readonly minute: number; readonly second: number; readonly weekday: number }

const WEEKDAYS: Readonly<Record<string, number>> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }

function wallParts(instant: Date, timeZone: string): WallParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    weekday: "short", hourCycle: "h23",
  }).formatToParts(instant)
  const get = (type: Intl.DateTimeFormatPartTypes): string => parts.find((part) => part.type === type)?.value ?? "0"
  return {
    year: Number(get("year")), month: Number(get("month")), day: Number(get("day")),
    hour: Number(get("hour")), minute: Number(get("minute")), second: Number(get("second")),
    weekday: WEEKDAYS[get("weekday")] ?? 0,
  }
}

const pad = (value: number): string => String(value).padStart(2, "0")
const WEEKDAY_NAMES = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"] as const

/** `2026-10-09`: the calendar day in the time zone. */
export function zonedDate(instant: Date, timeZone: string): string {
  const parts = wallParts(instant, timeZone)
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`
}

/** `（星期五）`: "today" as given to the model. */
export function zonedToday(instant: Date, timeZone: string): string {
  return `${zonedDate(instant, timeZone)}（${WEEKDAY_NAMES[wallParts(instant, timeZone).weekday]}）`
}

/** `2026-10-09 15:02`: the save time of a piece of evidence. */
export function zonedDateTime(instant: Date, timeZone: string): string {
  const parts = wallParts(instant, timeZone)
  return `${zonedDate(instant, timeZone)} ${pad(parts.hour)}:${pad(parts.minute)}`
}

/** Offset of the time zone from UTC in milliseconds at this instant. */
function offsetMs(instant: Date, timeZone: string): number {
  const parts = wallParts(instant, timeZone)
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000
}

/**
 * `newest`: the most recently saved entries in scope, for questions such as `刚存的这篇` or `最近存了什么`. `window`: entries
 * saved within a period, for questions such as `上周存了哪些` or `今天收藏的`.
 *
 * `bypassFloor`: whether entries added by save time may bypass the rerank floor. Only when the question gives no topic
 * to judge relevance by: a deictic reference, or a bare listing of what was saved in a period (the reranker scores
 * every entry low for such a question, so the floor would drop the right ones). A question that names a topic
 * (`上个月我存过哪些菜谱`) keeps the floor: unrelated entries saved in that period must not reach the model.
 */
export type RecencyIntent =
  | { readonly kind: "newest"; readonly matched: string; readonly bypassFloor: boolean }
  | {
    readonly kind: "window"
    readonly matched: string
    readonly from: Date
    readonly to: Date | undefined
    readonly bypassFloor: boolean
  }

/**
 * The act of saving. Excludes words that share a character but do not mean saving, such as `存储`, `存在`, `存款`, `库存`,
 * `保存期限`, `记得`, `记忆`, `增加`, `参加` and `加班`.
 */
const SAVE_STEM =
  "(?:(?<![储保生库依共残温缓留封])存(?![储在款活量疑货折放])|收藏|保存(?!期)|(?<![日笔])记(?![得住忆者性号])|添加|上传|(?<![增参追])加(?![班油速快强入深重大])|转存|放进)"
/**
 * Away from a time word, the verb counts only in an explicit completed or attributive form: `存的`, `收藏的`, `记了`, `保存过`.
 */
const EXPLICIT_SAVE = new RegExp(`${SAVE_STEM}(?:了|的|过|下|进|到|起来)|收藏`, "u")
/**
 * A deictic reference to the entry just saved. In library Q&A without a current page, `这篇` can only mean the entry just
 * saved.
 */
const DEICTIC = /刚(?:刚|才)?(?:存|收藏|保存|加|放进|转存|记|拍|传|上传)|刚才那|这一?篇|这个链接/u
const NEWEST = new RegExp(`${DEICTIC.source}|最新${SAVE_STEM}|最近${SAVE_STEM}`, "u")
/**
 * Besides time words, a bare listing contains only these: pronouns, particles, question words, measure words, request
 * phrases, generic kinds of material and the save verb itself. If letters or digits remain after removing them, the
 * question names a topic.
 */
const LISTING_FILLER = new RegExp(
  [
    "[\\s\\p{P}\\p{S}]",
    // Nouns come before the verb so that `笔记` and `记录` match as whole words and `记` alone is not consumed as the verb.
    "东西|内容|资料|笔记|文章|链接|网页|网址|文件|图片|照片|截图|记录|条目|视频|录音|帖子|公众号",
    SAVE_STEM,
    "最近|最新|刚刚|刚才|刚|新|又|都|也|还|就|一共|总共|全部|所有",
    "我|你|自己|那|这",
    "的|了|过|着|有|是|在|里|中|到|进|下|起来",
    "哪些|哪几|哪个|哪|几|多少|什么|啥|吗|呢|吧|呀|么",
    "篇|条|个|些|份|张|次",
    "请|帮我|帮|给我|列出|列一下|列|看看|看|说说|讲讲|一下|告诉",
    // Request verbs (`总结我刚存的文章`, `刚存的这篇讲什么`) say what to do; they are not topics.
    "总结|概括|归纳|摘要|讲|说",
    // `解释一下我刚存的文章` and `刚存的那篇主要讲了什么` are requests too.
    "解释|介绍|分析|主要|要点|大意|意思|关于",
  ].join("|"),
  "gu",
)

/**
 * English: "What did I save last week?", "the article I just saved". Only save-type verbs count (save, bookmark, clip,
 * capture, upload), not add or store: "added to the budget" and "storage plan" are not about saving to the library.
 */
const EN_SAVE_VERB = "(?:sav(?:e|ed)|bookmark(?:ed)?|clip(?:ped)?|captur(?:e|ed)|upload(?:ed)?)"
const EN_SAVE_PAST = "(?:saved|bookmarked|clipped|captured|uploaded)"
/**
 * An explicit "I saved": past or perfect tense, "did I save", "I saved". A bare "save" ("save money") does not count.
 */
const EN_EXPLICIT_SAVE = new RegExp(
  `\\b${EN_SAVE_PAST}\\b|\\b(?:did|do|have|had)\\s+(?:I|we)\\s+(?:just\\s+|recently\\s+)?${EN_SAVE_VERB}\\b`,
  "iu",
)
/** A deictic reference to the entry just saved: "just saved", "I just bookmarked". */
const EN_DEICTIC = new RegExp(`\\bjust\\s+${EN_SAVE_VERB}\\b`, "iu")
const DEICTIC_ALL = new RegExp(DEICTIC.source, "gu")
const EN_DEICTIC_ALL = new RegExp(EN_DEICTIC.source, "giu")
const EN_NEWEST = new RegExp(
  [
    EN_DEICTIC.source,
    `\\b(?:recently|latest|newest|most\\s+recently|last)\\s+${EN_SAVE_PAST}\\b`,
    `\\b${EN_SAVE_PAST}\\b[^.?!]{0,24}\\b(?:recently|lately)\\b`,
    `\\bdid\\s+(?:I|we)\\s+${EN_SAVE_VERB}\\b[^.?!]{0,24}\\b(?:recently|lately)\\b`,
  ].join("|"),
  "iu",
)
/**
 * Filler words of an English bare listing: question words, pronouns, articles, request phrases, generic kinds of
 * material and the save verb itself.
 */
const EN_LISTING_FILLER = new RegExp(
  [
    "\\b(?:what|which|whats|did|do|does|have|has|had|i|me|my|mine|you|we|our|the|a|an|any|all|every|of|in|on|from|to|that|this|these|those|is|are|was|were|there|so|far)\\b",
    "\\b(?:list|show|tell|give|please|can|could|would|summari[sz]e|recap|everything|anything|things?|stuff|items?|articles?|notes?|links?|pages?|web\\s*pages?|websites?|files?|images?|pictures?|photos?|screenshots?|videos?|recordings?|posts?|documents?|docs?|entries|entry|ones?)\\b",
    `\\b(?:${EN_SAVE_VERB}|just|recently|lately|latest|newest|new|most|last)\\b`,
    // Request phrases ("Explain the article I just saved", "What does it say", "What is it about") say what to do, not
    // the topic; "Rust" in "about Rust" still remains.
    "\\b(?:explain|describe|say|says|said|mean|means|cover|covers|discuss|discusses|talk|talks|about|it|its|main|key|points?|gist|summary|ideas?)\\b",
    "[\\s\\p{P}\\p{S}]",
  ].join("|"),
  "giu",
)

/**
 * - Parameter timeWords: the time words (`上周`, "last week"), removed first. Not passed for newest-style questions such
 *   as `最近存的`: in English the whole match "saved … recently" encloses the topic ("saved about Rust recently"), and
 *   removing it would turn a topic question into a bare listing. The filler list removes save and recency words one by
 *   one.
 */
function bypassesFloor(question: string, timeWords?: string): boolean {
  // `刚存的那篇` and "just saved" are only deictic, not topics: they are removed and the rest is judged. A question that
  // names a topic ("Summarize the Rust articles I just saved") must not bypass the relevance floor.
  const withoutDeixis = question.replace(DEICTIC_ALL, " ").replace(EN_DEICTIC_ALL, " ")
  const withoutTime = timeWords === undefined ? withoutDeixis : withoutDeixis.replace(timeWords, " ")
  const residue = withoutTime.replace(EN_LISTING_FILLER, " ").replace(LISTING_FILLER, "")
  return !/[\p{L}\p{N}]/u.test(residue)
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * A time word asks by save time only together with a save verb: `上周讨论的方案` asks about event time, and `存` in `上周的存储方案`
 * is not saving. The verb must be next to the time word (`上周存`, `今天我新记`) or in an explicit form (`存的`, `收藏的`, `保存了`).
 */
function asksBySaveTime(question: string, matched: string): boolean {
  if (EXPLICIT_SAVE.test(question) || EN_EXPLICIT_SAVE.test(question)) return true
  return new RegExp(`${escapeRegExp(matched)}(?:我|你|都|又|新|刚)*${SAVE_STEM}`, "u").test(question)
}

/**
 * Parses relative time in the answer's time zone, reusing the word list and wall-clock boundary conversion of
 * `parseTimeHint`.
 */
export function parseTimeHintInZone(question: string, now: Date, timeZone: string): TimeHint | undefined {
  // `parseTimeHint` computes "today" and "last week" in process-local time: it is given an instant whose local wall
  // clock equals the target zone's wall clock, and its boundaries are converted back the same way.
  const wall = wallParts(now, timeZone)
  const localWall = new Date(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second)
  const hint = parseTimeHint(question, localWall)
  if (hint === undefined) return undefined
  return {
    matched: hint.matched,
    ...(hint.from === undefined ? {} : { from: localWallToInstant(new Date(hint.from), timeZone).toISOString() }),
    ...(hint.to === undefined ? {} : { to: localWallToInstant(new Date(hint.to), timeZone).toISOString() }),
  }
}

export function detectRecencyIntent(question: string, now: Date, timeZone: string): RecencyIntent | undefined {
  const hint = parseTimeHintInZone(question, now, timeZone)
  if (hint?.from !== undefined && asksBySaveTime(question, hint.matched)) {
    return {
      kind: "window",
      matched: hint.matched,
      from: new Date(hint.from),
      to: hint.to === undefined ? undefined : new Date(hint.to),
      bypassFloor: bypassesFloor(question, hint.matched),
    }
  }
  const newest = NEWEST.exec(question) ?? EN_NEWEST.exec(question)
  return newest === null ? undefined : { kind: "newest", matched: newest[0], bypassFloor: bypassesFloor(question) }
}

/**
 * A follow-up inherits the save-time intent of the question it follows: after "Explain the article I just saved.",
 * "Tell me more." still pins the entry just saved and bypasses the relevance floor. A question with its own intent uses
 * its own. The search walks back from the latest turn to the topic turn; an explicit topic switch or a self-contained
 * question does not inherit.
 */
export function followUpRecencyIntent(
  question: string,
  history: readonly AnswerHistoryTurn[] | undefined,
  now: Date,
  timeZone: string,
): RecencyIntent | undefined {
  const own = detectRecencyIntent(question, now, timeZone)
  if (own !== undefined) return own
  for (const asked of [...followUpAntecedents(question, history)].reverse()) {
    const inherited = detectRecencyIntent(asked, now, timeZone)
    if (inherited !== undefined) return inherited
  }
  return undefined
}

/**
 * The real instant of midnight on a calendar day (`YYYY-MM-DD`) in the time zone. Used for context-planning time
 * windows.
 */
export function zonedDayStart(day: string, timeZone: string): Date {
  const [year, month, date] = day.split("-").map(Number)
  return localWallToInstant(new Date(year ?? 1970, (month ?? 1) - 1, date ?? 1), timeZone)
}

/** Interprets the wall-clock fields of a process-local date in the target time zone and returns the real instant. */
function localWallToInstant(local: Date, timeZone: string): Date {
  const asUtc = Date.UTC(local.getFullYear(), local.getMonth(), local.getDate(), local.getHours(), local.getMinutes(), local.getSeconds())
  const corrected = asUtc - offsetMs(new Date(asUtc), timeZone)
  // UTC midnight and the target local midnight may fall on opposite sides of a DST change, so the offset is taken again
  // at the corrected instant.
  return new Date(asUtc - offsetMs(new Date(corrected), timeZone))
}
