import type { DurableExtractionBatch } from "./consolidation-extraction.js"
import type { MemoryFactInput } from "../memory-model/facts.js"

/**
 * Dates the model computed from the storage time of a document that has no date of its own.
 *
 * The field test (D3) stored a fictional story whose text gives no date at all; its “昨天晚上我家被偷窃”
 * became “孙家于夜间被窃”: the day before the upload. The extraction prompt counts relative times from the event's
 * capturedAt, which for a document without `occurred_at` is only when it was stored. `DOCUMENT_MEMORY_RULES` now says so;
 * this is the deterministic backstop for what the model writes anyway.
 *
 * It runs only on developer API documents without `occurred_at` whose text states no date in any form this module
 * recognises (`statesDocumentDate`: with or without a year, numeric, Chinese numerals, English month names). It acts on
 * a fact only when the fact's own quote contains a relative expression (“昨天”, “上周五”, “last week”): then a full date
 * in the statement can only have been counted from capturedAt, so it is replaced by that expression as the quote words
 * it (a weekday stays: “上周五”), and a `validFrom` other than the storage day is removed.
 *
 * It never drops a fact and never guesses (an earlier version deleted facts whose date
 * the document gave in a form it did not recognise, such as “12月3日”). A fact whose quote has no relative expression is
 * kept exactly as the model wrote it, date and `validFrom` included: losing a decision is worse than a possibly wrong
 * year.
 */

const MONTHS_EN = "january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec"
const CN_DIGITS = "〇零一二三四五六七八九十两"
/** Full calendar dates as a model writes them into a statement: ISO and slashed forms, Chinese with 年月日, English month names. */
const FULL_DATE = new RegExp(
  [
    String.raw`\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b`,
    String.raw`\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*[日号]`,
    String.raw`\b(?:${MONTHS_EN})\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}\b`,
    String.raw`\b\d{1,2}(?:st|nd|rd|th)?\s+(?:${MONTHS_EN})\.?,?\s+\d{4}\b`,
  ].join("|"),
  "giu",
)
/**
 * Any date a document can state, with or without a year: the full forms above, month and day (“12月3日”, “三月五日”),
 * numeric with the year last (“12/01/2026”, “1.12.2026”), Chinese numerals (“二〇二五年三月五日”), English month and day
 * (“Dec 3”, “3rd December”). A document with any of them has an anchor the model may have used.
 */
const DOCUMENT_DATE = new RegExp(
  [
    FULL_DATE.source,
    String.raw`\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b`,
    String.raw`\d{1,2}\s*月\s*\d{1,2}\s*[日号]`,
    String.raw`[${CN_DIGITS}]{1,4}\s*年\s*[${CN_DIGITS}]{1,3}\s*月(?:\s*[${CN_DIGITS}]{1,3}\s*[日号])?`,
    String.raw`[${CN_DIGITS}]{1,3}月[${CN_DIGITS}]{1,3}[日号]`,
    String.raw`\b(?:${MONTHS_EN})\.?\s+\d{1,2}(?:st|nd|rd|th)?\b`,
    String.raw`\b\d{1,2}(?:st|nd|rd|th)?\s+(?:${MONTHS_EN})\b`,
  ].join("|"),
  "iu",
)

/**
 * Relative day and period expressions, longest first. The wording put into the statement is the quote's own text,
 * except that a time of day after a day word is left out (“昨天晚上” becomes “昨天”): the statement keeps its own time of
 * day. A weekday is part of the expression and stays (“上周五”).
 */
const RELATIVE_EXPRESSIONS: readonly (readonly [RegExp, ((matched: string) => string) | undefined])[] = [
  [/(?:昨天|昨日)(?:晚上|夜里|上午|下午|早上)|昨晚|昨夜/u, () => "昨天"],
  [/(?:今天)(?:晚上|夜里|上午|下午|早上)|今晚|今夜/u, () => "今天"],
  [/(?:明天)(?:晚上|夜里|上午|下午|早上)|明晚/u, () => "明天"],
  [/昨天|昨日|前天|今天|今日|明天|明日|后天/u, undefined],
  [/(?:上|下|这|本)个?(?:星期|周|礼拜)[一二三四五六日天]?/u, undefined],
  [/上个月|下个月|这个月|本月|去年|前年|今年|明年/u, undefined],
  [/\blast night\b/iu, () => "yesterday"],
  [/\b(?:last|next|this) (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|week|month|year)\b/iu, undefined],
  [/\b(?:yesterday|today|tomorrow|tonight)\b/iu, undefined],
]

/** Whether the text states a full calendar date (year, month and day) in a form a model writes into a statement. */
export function statesFullDate(text: string): boolean {
  FULL_DATE.lastIndex = 0
  const found = FULL_DATE.test(text)
  FULL_DATE.lastIndex = 0
  return found
}

/** Whether a document states a date in any recognised form, with or without a year. */
export function statesDocumentDate(text: string): boolean {
  return DOCUMENT_DATE.test(text)
}

/** The relative expression of the fact's quotes, as the quote words it; undefined when there is none. */
export function relativeWording(fact: MemoryFactInput): string | undefined {
  const quotes = (fact.sources ?? []).map((source) => source.quote ?? "").join("\n")
  for (const [pattern, wording] of RELATIVE_EXPRESSIONS) {
    const matched = pattern.exec(quotes)?.[0]
    if (matched !== undefined) return wording === undefined ? matched : wording(matched)
  }
  return undefined
}

function withRelativeWording(statement: string, wording: string): string {
  if (!/^[a-z]/iu.test(wording)) return statement.replace(FULL_DATE, wording)
  // English: “on December 1, 2026” becomes “yesterday”, not “on yesterday”. The preposition is found by looking back
  // from each date rather than by a second regex built from FULL_DATE's source (the ReDoS gate cannot read that one).
  FULL_DATE.lastIndex = 0
  let out = ""
  let last = 0
  for (const match of statement.matchAll(FULL_DATE)) {
    out += withoutTrailingPreposition(statement.slice(last, match.index)) + wording
    last = match.index + match[0].length
  }
  FULL_DATE.lastIndex = 0
  return out + statement.slice(last)
}

/** `text` without a final “on” or “of” (a whole word) and the whitespace after it; unchanged when it has none. */
function withoutTrailingPreposition(text: string): string {
  const trimmed = text.trimEnd()
  if (trimmed.length === text.length) return text
  const word = trimmed.slice(-2).toLowerCase()
  if (word !== "on" && word !== "of") return text
  const before = trimmed.slice(-3, -2)
  if (before !== "" && /[\p{L}\p{N}_]/u.test(before)) return text
  return trimmed.slice(0, -2)
}

function utcDay(iso: string): string | undefined {
  const time = Date.parse(iso)
  return Number.isNaN(time) ? undefined : new Date(time).toISOString().slice(0, 10)
}

export type UndatedDocumentDates = {
  readonly batch: DurableExtractionBatch
  /** Facts whose computed date was replaced by the relative wording of their quote. */
  readonly rewritten: number
  /** Facts whose computed `validFrom` was removed (only facts whose quote has a relative expression). */
  readonly validFromCleared: number
}

/**
 * Applies the backstop to one document batch. `documentText` is the full text that was distilled, `storedAt` the
 * document's capturedAt (its storage time; the caller passes only documents without `occurred_at`). The batch keeps
 * every fact and relation.
 */
export function withoutComputedDocumentDates(batch: DurableExtractionBatch, documentText: string, storedAt: string): UndatedDocumentDates {
  if (statesDocumentDate(documentText)) return { batch, rewritten: 0, validFromCleared: 0 }
  const storedDay = utcDay(storedAt)
  let rewritten = 0
  let validFromCleared = 0
  const facts = batch.facts.map((fact): MemoryFactInput => {
    const wording = relativeWording(fact)
    if (wording === undefined) return fact
    let next = fact
    if (statesFullDate(fact.statement)) {
      next = { ...next, statement: withRelativeWording(fact.statement, wording) }
      rewritten += 1
    }
    if (next.validFrom !== undefined && utcDay(next.validFrom) !== storedDay) {
      const { validFrom: _computed, ...kept } = next
      next = kept
      validFromCleared += 1
    }
    return next
  })
  if (rewritten === 0 && validFromCleared === 0) return { batch, rewritten, validFromCleared }
  return { batch: { facts, relations: batch.relations }, rewritten, validFromCleared }
}
