/**
 * The date a passage states for itself (`stated_date` on developer API search hits, context pack entries and answer
 * citations).
 *
 * Documents uploaded together can describe the same thing on different days. With equal write times and no
 * `occurred_at`, the only time that orders them is written in the text (a dated heading, `modified:` in the document
 * head). This module reads it.
 *
 * Pure function, computed at read time, never stored. Only full year-month-day dates count: dates without a year,
 * relative dates and digits in file names are ignored, because a wrong date is worse than none.
 *
 * The result is the date the passage is as of, not a date it mentions. In “自 迁移之后，API 跑在 B 集群” the date is
 * history; so are birthdays, contract start dates and cited past events. A date in the text therefore counts only when
 * it dates the passage, in one of two forms:
 * - Marked: “截至 ”, “as of Nov 12, 2026”, “updated: ”, “ 更新”.
 * - Leading: a line, list item or clause starts with the date.
 * A date mentioned mid-sentence never counts. Four places are checked in order and the first with a date wins:
 * 1. `text`: a marked date in the text.
 * 2. `heading`: the enclosing section headings, level by level (the level-1 heading is excluded).
 * 3. `text`: a leading date in the text.
 * 4. `document`: the document head (front matter `modified` / `updated` / `date` / `created`, or the level-1 heading).
 * The section heading precedes a leading date: the heading dates the section, and a sentence that starts with a date
 * may be a look back. A leading date precedes the document head: the head of a running log holds its last modification,
 * while each line has its own day.
 * When one place has several dates, the latest one not after `notAfter` wins: a date after the write time is most
 * likely a plan or a deadline. When none of the four places has a date, there is none.
 */

import { atxHeading } from "@mirabase/evidence"

export type StatedDate = { readonly date: string; readonly from: "text" | "heading" | "document" }

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"]
const MONTH_NAMES = MONTHS.map((month) => `${month}|${month.slice(0, 3)}`).join("|")
/**
 * `2026-11-12`, `2026/11/12`, `2026.11.12`, `2026年11月12日`. No digit may be adjacent on either side: `12026-11-121` is
 * not a date.
 */
const NUMERIC_DATE = /(?<![\d.])(\d{4})(?:\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]|([-/.])(\d{1,2})\4(\d{1,2}))(?!\d)/gu
/** `Nov 12, 2026`, `November 12 2026`, `12 Nov 2026`. */
const MONTH_FIRST = new RegExp(`\\b(${MONTH_NAMES})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, "giu")
const DAY_FIRST = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_NAMES})\\.?,?\\s+(\\d{4})\\b`, "giu")

/**
 * Maximum characters scanned; a longer text is read only this far. Date extraction runs on every retrieval and must not
 * grow with document size.
 */
const MAX_SCAN_CHARS = 20_000
const HEAD_CHARS = 2_000
/** Maximum distance to look back for a section heading. */
const HEADING_LOOKBACK_CHARS = 40_000

function validDate(year: number, month: number, day: number): string | undefined {
  if (year < 1900 || year > 2200 || month < 1 || month > 12 || day < 1 || day > 31) return undefined
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
}

function monthOf(name: string): number {
  return MONTHS.findIndex((month) => month.startsWith(name.toLowerCase().slice(0, 3))) + 1
}

type DatedSpan = { readonly at: number; readonly end: number; readonly date: string }

/** All full dates in the text with their positions, in order of appearance. */
function datedSpans(text: string): { readonly scanned: string; readonly spans: readonly DatedSpan[] } {
  const scanned = text.length > MAX_SCAN_CHARS ? text.slice(0, MAX_SCAN_CHARS) : text
  const found: DatedSpan[] = []
  const push = (match: RegExpExecArray, date: string | undefined): void => {
    if (date !== undefined) found.push({ at: match.index, end: match.index + match[0].length, date })
  }
  for (const match of scanned.matchAll(NUMERIC_DATE)) {
    push(match, validDate(Number(match[1]), Number(match[2] ?? match[5]), Number(match[3] ?? match[6])))
  }
  for (const match of scanned.matchAll(MONTH_FIRST)) push(match, validDate(Number(match[3]), monthOf(match[1] ?? ""), Number(match[2])))
  for (const match of scanned.matchAll(DAY_FIRST)) push(match, validDate(Number(match[3]), monthOf(match[2] ?? ""), Number(match[1])))
  return { scanned, spans: found.toSorted((left, right) => left.at - right.at) }
}

/** All full dates in the text as `YYYY-MM-DD`, in order of appearance, possibly repeated. */
export function fullDatesIn(text: string): readonly string[] {
  return datedSpans(text).spans.map(({ date }) => date)
}

/** Markers right before a date that make it the passage's as-of date. Only a short span before the date is checked. */
const AS_OF_BEFORE = /(?:截至|截止|更新于|更新时间|更新日期|最后更新|最近更新|修订于|数据日期|统计日期|as of|as at|last updated|last modified|updated|modified|revised)(?:\s+(?:on|at))?[\s:：(（\[]*$/iu
/** Markers right after a date: “ 更新”, “（2026 年 11 月 12 日修订）”. */
const AS_OF_AFTER = /^(?:[ \t]+\d{1,2}:\d{2}(?::\d{2})?)?[ \t]*(?:更新|修订|updated|revised)(?![\p{L}\p{N}])/iu
const MARKER_LOOKBEHIND_CHARS = 32
/**
 * What may stand between the start of a line, list item or clause and the date: indentation, list markers, heading
 * hashes, quote markers, brackets, bold markers.
 */
const LEADING_PREFIX = /[\n；;。][ \t>*+\-•·#\[(（【_\d.、]*$/u
const LEAD_LOOKBEHIND_CHARS = 24

/** The dates in the text that date the passage: `marked` have a marker, `leading` start a line or clause. */
function passageDates(passage: string): { readonly marked: readonly string[]; readonly leading: readonly string[] } {
  const { scanned, spans } = datedSpans(passage)
  const marked: string[] = [], leading: string[] = []
  for (const span of spans) {
    const before = scanned.slice(Math.max(0, span.at - MARKER_LOOKBEHIND_CHARS), span.at)
    if (AS_OF_BEFORE.test(before) || AS_OF_AFTER.test(scanned.slice(span.end, span.end + MARKER_LOOKBEHIND_CHARS))) { marked.push(span.date); continue }
    // A list number is part of the prefix, but the digits must not be the tail of another date.
    const lead = scanned.slice(Math.max(0, span.at - LEAD_LOOKBEHIND_CHARS), span.at)
    // This span starts at the first character of the text, and the start of the text is also the start of a line.
    const atStart = span.at <= LEAD_LOOKBEHIND_CHARS ? `\n${lead}` : lead
    if (LEADING_PREFIX.test(atStart) && !/\d[-/年月]\s*$|\d\.\d*$/u.test(lead)) leading.push(span.date)
  }
  return { marked, leading }
}

/**
 * Up to one day after the write time still counts as not later: dates in the text have no time zone and the write time
 * is UTC.
 */
function ceilingOf(notAfter: string | undefined): string | undefined {
  if (notAfter === undefined) return undefined
  const at = Date.parse(notAfter)
  return Number.isNaN(at) ? undefined : new Date(at + 86_400_000).toISOString().slice(0, 10)
}

function latestWithin(dates: readonly string[], ceiling: string | undefined): string | undefined {
  const eligible = ceiling === undefined ? dates : dates.filter((date) => date <= ceiling)
  return eligible.length === 0 ? undefined : eligible.reduce((left, right) => (left >= right ? left : right))
}

const FRONT_MATTER = /^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u
/**
 * Document-head keys that date the document, in order of trust: modification time before creation time. Indented keys
 * also count (the lines under `metadata:`).
 */
const FRONT_MATTER_KEYS = ["modified", "updated", "last_modified", "lastmod", "date", "created"] as const
/**
 * Lines longer than this are not read as headings or as document-head key-value pairs; headings and `modified: …` lines
 * are short. The limit also bounds the regex worst case on stored content. Headings are read by `atxHeading`, which is
 * linear.
 */
const MAX_LINE_CHARS = 300

function headingOf(line: string): { readonly level: number; readonly title: string } | undefined {
  return line.length > MAX_LINE_CHARS ? undefined : atxHeading(line)
}

/**
 * Level of an empty heading line (`# #`, `##`, `#`). `atxHeading` returns only headings with text, but empty ones are
 * still section boundaries: a paragraph after `# #` does not belong to the section before it and must not inherit its
 * date. Follows CommonMark: at most 3 spaces of indentation, 1–6 `#`, then nothing or whitespace followed only by `#`
 * and whitespace.
 */
function emptyHeading(line: string): { readonly level: number; readonly title: string } | undefined {
  if (line.length > MAX_LINE_CHARS) return undefined
  let at = 0
  while (at < 3 && line[at] === " ") at += 1
  let level = 0
  while (line[at + level] === "#") level += 1
  if (level < 1 || level > 6) return undefined
  const rest = line.slice(at + level)
  return rest === "" || /^[ \t][ \t#]*$/u.test(rest) ? { level, title: "" } : undefined
}

function frontMatterDate(head: string, ceiling: string | undefined): string | undefined {
  const block = FRONT_MATTER.exec(head)?.[1]
  if (block === undefined) return undefined
  const lines = block.split(/\r?\n/u)
  for (const key of FRONT_MATTER_KEYS) {
    const pattern = new RegExp(`^\\s*${key}\\s*:`, "iu")
    for (const line of lines) {
      if (line.length > MAX_LINE_CHARS) continue
      const match = pattern.exec(line)
      const date = match === null ? undefined : latestWithin(fullDatesIn(line.slice(match[0].length)), ceiling)
      if (date !== undefined) return date
    }
  }
  return undefined
}

function firstHeadingDate(head: string, ceiling: string | undefined): string | undefined {
  const body = head.replace(FRONT_MATTER, "")
  for (const line of body.split(/\r?\n/u)) {
    if (line.trim() === "") continue
    const heading = headingOf(line)
    // The first line is not a level-1 heading: the document has no title of its own, so nothing is guessed.
    return heading?.level === 1 ? latestWithin(fullDatesIn(heading.title), ceiling) : undefined
  }
  return undefined
}

/**
 * The date given by the document head: front matter first, then the level-1 heading. `head` needs only the first one or
 * two thousand characters of the document.
 */
export function documentStatedDate(head: string, notAfter?: string): string | undefined {
  const ceiling = ceilingOf(notAfter)
  const scanned = head.slice(0, HEAD_CHARS)
  return frontMatterDate(scanned, ceiling) ?? firstHeadingDate(scanned, ceiling)
}

/**
 * The date in the headings of the section that contains the passage. Walking back from the passage start, the first
 * heading is its own section; above that only higher-level (parent) headings count, not sibling sections. The level-1
 * heading is left to `document`.
 */
function headingStatedDate(document: string, passageStart: number, ceiling: string | undefined): string | undefined {
  const before = document.slice(Math.max(0, passageStart - HEADING_LOOKBACK_CHARS), passageStart)
  const lines = before.split(/\r?\n/u)
  let level = 7
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? ""
    const heading = headingOf(line) ?? emptyHeading(line)
    if (heading === undefined) continue
    const depth = heading.level
    if (depth >= level) continue
    level = depth
    if (depth === 1) return undefined
    const date = latestWithin(fullDatesIn(heading.title), ceiling)
    if (date !== undefined) return date
  }
  return undefined
}

/**
 * Where the passage starts in the document. Only its beginning is searched for: the passage may have been trimmed but
 * its start is unchanged. Not found means unknown.
 */
function locate(document: string, passage: string): number | undefined {
  const probe = passage.trimStart().slice(0, 120)
  if (probe.length < 8) return undefined
  const at = document.indexOf(probe)
  return at < 0 ? undefined : at
}

export type StatedDateContext = {
  /**
   * Text of the document that contains the passage. Section headings are checked only when it is given; otherwise only
   * the passage and `head`.
   */
  readonly document?: string
  /**
   * The first one or two thousand characters of the document. Defaults to the start of `document` when that is given.
   */
  readonly head?: string
  /** Start of the passage in `document` (UTF-16). When omitted, the passage is located by its text. */
  readonly start?: number
  /** Write time of this version. Later dates are ignored. */
  readonly notAfter?: string
}

export function statedDateOf(passage: string, context: StatedDateContext = {}): StatedDate | undefined {
  const ceiling = ceilingOf(context.notAfter)
  const inText = passageDates(passage)
  const marked = latestWithin(inText.marked, ceiling)
  if (marked !== undefined) return { date: marked, from: "text" }
  if (context.document !== undefined) {
    const start = context.start ?? locate(context.document, passage)
    const inHeading = start === undefined ? undefined : headingStatedDate(context.document, start, ceiling)
    if (inHeading !== undefined) return { date: inHeading, from: "heading" }
  }
  const leading = latestWithin(inText.leading, ceiling)
  if (leading !== undefined) return { date: leading, from: "text" }
  const head = context.head ?? context.document
  const inDocument = head === undefined ? undefined : documentStatedDate(head, context.notAfter)
  return inDocument === undefined ? undefined : { date: inDocument, from: "document" }
}

/** The two fields on an entry; nothing is added without a date. */
export function statedDateFields(stated: StatedDate | undefined): { readonly stated_date?: string; readonly stated_date_from?: StatedDate["from"] } {
  return stated === undefined ? {} : { stated_date: stated.date, stated_date_from: stated.from }
}
