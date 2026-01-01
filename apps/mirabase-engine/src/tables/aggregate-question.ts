import { AggregateBudget, MAX_AGGREGATE_QUESTION_CHARS } from "./aggregate-budget.js"
import { cellDate, validDate } from "./aggregate-decimal.js"
import {
  ALL_LEXICON_WORDS, CLASSIFIERS, CONJUNCTION_WORDS, DIMENSION_GROUPS, ENGLISH_FUNCTION_WORDS, HOW_MANY_PREFIXES, HOW_MANY_WORDS, LEADING_PARTICLES, MEASURE_WORDS, OPERATION_WORDS, RECORD_WORDS,
  ROW_SCOPE_LEADS_EN, ROW_SCOPE_LEADS_ZH, ROW_SCOPE_NOUNS, ROW_SCOPE_TAILS_ZH, SALES_CONCEPTS, SALES_NOUN_WORDS, SALES_VERB_WORDS, SINGLE_ROW_WORDS, STOP_WORDS, WEAK_SUM_WORDS, WHICH_DAY_WORDS, WHICH_WORDS, type MeasureConcept, type Operation,
} from "./aggregate-lexicon.js"
import { cellPresent, matchKey, rowCell, type ColumnProfile, type TableProfile } from "./aggregate-profile.js"

/**
 * Reads a question as an aggregation over a known table, by rules and without a model.
 *
 * The method is claiming: every character of the question must be claimed as a date, a value of this table, a header,
 * or a lexicon word. Longer matches are claimed first and a span is claimed once. If any character stays unclaimed the
 * question is not computed: the residue may be a negation, a comparison or a value the table does not have, and
 * computing from the recognized part would answer a different question.
 *
 * A computed number is served as authoritative evidence, so an incomplete reading fails closed:
 * - Punctuation counts. Only commas, colons, quotes, parentheses and sentence-final marks may stay unclaimed. `!`, `-`,
 *   `/`, `#`, `;` and a mid-sentence question mark are unrecognized, so `region != x`, `-x` and `units / orders` are
 *   refused. An equals sign counts only between a header and a value of that column.
 * - Several values of one column must be adjacent (`新加坡和柔佛`) to mean all of them; separated by other words they are two
 *   questions. Conjunctions count only in that position.
 * - Two- and three-letter values (`MY`, `US`, `OR`) filter only when written exactly as in the table, case included. A
 *   month name that is also a table value has two readings and is refused.
 * - `总`, `共` and classifiers count only next to a measure (see `aggregate-lexicon.ts`).
 * - A sum must say what is added (a named column, a measure word, a sales verb); a single number column is not summed
 *   by default.
 *
 * Everything read must be used: each mentioned header is the measure, the X of "which X", or the column of a filter
 * value. One unused header is a refusal.
 */

/**
 * Date in a question: `2026 年 10 月`, `10 月`, `October 2026`, `2026-10-05`. Without a year, `year` is resolved from the
 * table data.
 */
export type DateConstraint = { readonly year?: number; readonly month?: number; readonly day?: number }

export type AggregatePlan = {
  /** `argmax`, `argmin`: group by `groupBy`, compute `groupOp` per group and pick the largest or smallest group. */
  readonly op: Operation | "argmax" | "argmin"
  readonly groupOp?: "sum" | "count"
  /** Column to compute. Absent for `count`. */
  readonly measure?: number
  readonly groupBy?: number
  /** Value filters: values of one column are ORed, columns are ANDed. `values` are in match form. */
  readonly equals: readonly { readonly column: number; readonly values: readonly string[] }[]
  readonly date?: { readonly column: number; readonly year: number | undefined; readonly month: number | undefined; readonly day: number | undefined; readonly yearInferred: boolean }
}

/** Reason a question cannot be read. Reported in `route.rules_fired`, so only these fixed strings are allowed. */
export type QuestionSkip =
  | "question_too_long" | "unrecognized_words" | "multiple_dates" | "ambiguous_date" | "ambiguous_filter" | "ambiguous_value" | "ambiguous_column" | "unknown_column" | "unused_column"
  | "duplicate_record_ids"
  | "ambiguous_operation" | "ambiguous_measure" | "no_measure_column" | "malformed_column" | "non_additive_column"
  | "no_group_column" | "ambiguous_group" | "no_date_column" | "ambiguous_date_column" | "unparseable_dates" | "ambiguous_year"

export type QuestionReading =
  | { readonly kind: "none" }
  | { readonly kind: "skip"; readonly reason: QuestionSkip }
  | { readonly kind: "plan"; readonly plan: AggregatePlan }

const ASCII_WORD = /[a-z0-9]/u
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")

/**
 * Pattern for a term in a question: spaces are optional (`Merlion 渠道`, `Merlion渠道`), and a Latin letter or digit at
 * either end must not touch another one.
 */
function termPattern(term: string): RegExp {
  const body = term.split(" ").map(escapeRegExp).join(" ?")
  const head = ASCII_WORD.test(term[0] ?? "") ? "(?<![a-z0-9])" : ""
  const tail = ASCII_WORD.test(term.at(-1) ?? "") ? "(?![a-z0-9])" : ""
  return new RegExp(`${head}${body}${tail}`, "gu")
}

/** Punctuation without meaning that may stay unclaimed. All other punctuation and symbols count as characters. */
const NEUTRAL_PUNCTUATION = /[,，、:："'“”‘’「」『』()（）]/u
/**
 * Sentence-final punctuation. It may stay unclaimed only at the very end: a question mark followed by more text starts
 * a second question.
 */
const TERMINAL_PUNCTUATION = /[?？.。!！]/u
const LIST_PUNCTUATION = /[,，、&]/u

/** Records which characters of the question are claimed and by which class (`tag`). */
class Claims {
  private readonly tags: (string | undefined)[]
  /**
   * The question aligned character by character with `text` but with case preserved. Undefined when lower-casing
   * changed the length.
   */
  readonly cased: string | undefined
  constructor(readonly text: string, original: string) {
    this.tags = Array.from({ length: text.length }, () => undefined)
    const cased = original.normalize("NFKC").replace(/\s+/gu, " ").trim()
    this.cased = cased.length === text.length ? cased : undefined
  }

  private free(start: number, end: number): boolean {
    for (let index = start; index < end; index++) if (this.tags[index] !== undefined) return false
    return true
  }

  /** Claims every unclaimed occurrence of `pattern` that passes `accept` and returns those occurrences. */
  take(pattern: RegExp, tag: string, accept: (start: number, end: number) => boolean = () => true): RegExpExecArray[] {
    const found: RegExpExecArray[] = []
    for (const match of this.text.matchAll(pattern)) {
      const start = match.index, end = start + match[0].length
      if (match[0].length === 0 || !this.free(start, end) || !accept(start, end)) continue
      this.tags.fill(tag, start, end)
      found.push(match)
    }
    return found
  }

  /** Claims a given span, or nothing if any character in it is already claimed. */
  takeSpan(start: number, length: number, tag: string): boolean {
    if (length === 0 || !this.free(start, start + length)) return false
    this.tags.fill(tag, start, start + length)
    return true
  }

  release(start: number, end: number): void { this.tags.fill(undefined, start, end) }
  tagAt(index: number): string | undefined { return this.tags[index] }

  spans(tag: string): { readonly start: number; readonly end: number }[] {
    const spans: { start: number; end: number }[] = []
    for (let index = 0; index < this.tags.length; index++) {
      if (this.tags[index] !== tag) continue
      const start = index
      while (index + 1 < this.tags.length && this.tags[index + 1] === tag) index += 1
      spans.push({ start, end: index + 1 })
    }
    return spans
  }

  /**
   * Tells whether unclaimed characters remain. Whitespace, neutral punctuation and final punctuation are ignored; an
   * equals sign is ignored only between a header and a value of that column.
   */
  residue(): boolean {
    let last = this.text.length
    while (last > 0 && this.tags[last - 1] === undefined && (/\s/u.test(this.text[last - 1] ?? "") || TERMINAL_PUNCTUATION.test(this.text[last - 1] ?? ""))) last -= 1
    for (let index = 0; index < last; index++) {
      if (this.tags[index] !== undefined) continue
      const char = this.text[index] ?? ""
      if (/\s/u.test(char) || NEUTRAL_PUNCTUATION.test(char)) continue
      if (char === "=") {
        const before = this.tags[this.previous(index)], after = this.tags[this.next(index + 1)]
        if (before?.startsWith("header:") === true && after === `value:${before.slice("header:".length)}`) continue
      }
      return true
    }
    return false
  }

  /** First non-whitespace position at or after `from`. */
  next(from: number): number {
    let index = from
    while (index < this.text.length && /\s/u.test(this.text[index] ?? "")) index += 1
    return index
  }

  /** Last non-whitespace position before `from`, or -1. */
  previous(from: number): number {
    let index = from - 1
    while (index >= 0 && /\s/u.test(this.text[index] ?? "")) index -= 1
    return index
  }

  /**
   * Tells whether the gap between two positions holds only whitespace, list punctuation and claims accepted by
   * `allowed`.
   */
  joined(from: number, to: number, allowed: (tag: string) => boolean): boolean {
    for (let index = from; index < to; index++) {
      const tag = this.tags[index], char = this.text[index] ?? ""
      if (tag === undefined ? !(/\s/u.test(char) || LIST_PUNCTUATION.test(char)) : !allowed(tag)) return false
    }
    return true
  }
}

const MONTH_NAMES: Readonly<Record<string, number>> = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4, may: 5, june: 6, jun: 6, july: 7, jul: 7, august: 8, aug: 8,
  september: 9, sept: 9, sep: 9, october: 10, oct: 10, november: 11, nov: 11, december: 12, dec: 12,
}
const CHINESE_MONTHS: Readonly<Record<string, number>> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 十二: 12 }
const MONTH_NAME = Object.keys(MONTH_NAMES).sort((a, b) => b.length - a.length).join("|")

type DateForm = {
  readonly pattern: RegExp
  readonly read: (match: RegExpExecArray) => DateConstraint | undefined
  readonly ambiguous?: (match: RegExpExecArray) => boolean
  readonly monthName?: boolean
}
const number = (text: string | undefined): number | undefined => text === undefined ? undefined : Number(text)
const compact = (value: { year?: number | undefined; month?: number | undefined; day?: number | undefined }): DateConstraint => ({
  ...(value.year === undefined ? {} : { year: value.year }), ...(value.month === undefined ? {} : { month: value.month }), ...(value.day === undefined ? {} : { day: value.day }),
})

/** Specific forms first: `2026-10-05` must be claimed before `2026-10`. */
const DATE_FORMS: readonly DateForm[] = [
  { pattern: /(?<![\d.])(\d{4}) ?[-/.年] ?(\d{1,2}) ?[-/.月] ?(\d{1,2}) ?[日号]?(?![\d.])/gu, read: (m) => compact({ year: number(m[1]), month: number(m[2]), day: number(m[3]) }) },
  { pattern: /(?<![\d.])(\d{4}) ?年 ?(\d{1,2}) ?月份?/gu, read: (m) => compact({ year: number(m[1]), month: number(m[2]) }) },
  { pattern: /(?<![\d.])(\d{4})[-/](\d{1,2})(?![-/.\d])/gu, read: (m) => compact({ year: number(m[1]), month: number(m[2]) }) },
  { pattern: /(?<![\d.])(\d{1,2}) ?月 ?(\d{1,2}) ?[日号]/gu, read: (m) => compact({ month: number(m[1]), day: number(m[2]) }) },
  {
    pattern: new RegExp(`(?<![a-z0-9])(${MONTH_NAME})\\.?(?: (\\d{1,2})(st|nd|rd|th)?(?![\\d.]))?(?:,? ?(\\d{4})(?![\\d.]))?(?![a-z0-9])`, "gu"),
    // `may` alone is usually the modal verb; it is the month only when followed by a day or year.
    read: (m) => m[1] === "may" && m[2] === undefined && m[4] === undefined ? undefined
      : compact({ year: number(m[4]), month: MONTH_NAMES[m[1] ?? ""], day: number(m[2]) }),
    // `Oct 26` is ambiguous between the 26th and 2026: two digits, no ordinal suffix and no year after it.
    ambiguous: (m) => m[2] !== undefined && m[2].length === 2 && m[3] === undefined && m[4] === undefined,
    monthName: true,
  },
  { pattern: /(?<![\d.])(\d{4}) ?年度?/gu, read: (m) => compact({ year: number(m[1]) }) },
  { pattern: /(?<![\d.])(\d{1,2}) ?月份?(?!\d)/gu, read: (m) => compact({ month: number(m[1]) }) },
  { pattern: /(?<![一二三四五六七八九十])(十[一二]?|[一二三四五六七八九])月份?/gu, read: (m) => compact({ month: CHINESE_MONTHS[m[1] ?? ""] }) },
  { pattern: /(?<![\d.a-z-])((?:19|20)\d{2})(?![\d.a-z-])/gu, read: (m) => compact({ year: number(m[1]) }) },
]

/**
 * Reads the date in a question. Returns `"multiple_dates"` when two dates cannot be combined into one (`2026 年` and
 * `10 月` can). `values` are the values of the table: a month name that is also a table value has two readings and
 * returns `"ambiguous_value"`.
 */
function claimDates(claims: Claims, values: ReadonlySet<string>): DateConstraint | "multiple_dates" | "ambiguous_date" | "ambiguous_value" | undefined {
  const found: DateConstraint[] = []
  let problem: "ambiguous_date" | "ambiguous_value" | undefined
  for (const form of DATE_FORMS) {
    // Read before claiming, so a match that is not a date (`may`) does not hold its span.
    for (const match of claims.text.matchAll(form.pattern)) {
      const value = form.read(match)
      if (value === undefined || !validDate(value.year ?? 2000, value.month ?? 1, value.day)) continue
      if (!claims.takeSpan(match.index, match[0].length, "date")) continue
      if (values.has(match[0].trim()) || (form.monthName === true && values.has(match[1] ?? ""))) problem ??= "ambiguous_value"
      if (form.ambiguous?.(match) === true) problem ??= "ambiguous_date"
      found.push(value)
    }
  }
  if (problem !== undefined) return problem
  if (found.length === 0) return undefined
  if (found.length === 1) return found[0]
  const [first, second] = found
  if (found.length === 2 && first !== undefined && second !== undefined) {
    const yearOnly = (value: DateConstraint): boolean => value.year !== undefined && value.month === undefined
    const noYear = (value: DateConstraint): boolean => value.year === undefined && value.month !== undefined
    if (yearOnly(first) && noYear(second)) return { ...second, year: first.year as number }
    if (yearOnly(second) && noYear(first)) return { ...first, year: second.year as number }
  }
  return "multiple_dates"
}

type Mention = { readonly column: ColumnProfile; readonly start: number }

type TermKind =
  | { readonly kind: "operation"; readonly operation: Operation }
  | { readonly kind: "which" | "which_day" | "how_many" | "sales_verb" | "sales_noun" | "record" | "stop" | "conjunction" | "single_row" }
  | { readonly kind: "measure"; readonly concept: MeasureConcept }
  /**
   * "How many" with a classifier (`多少台`): also names the measure class. `classifier` is matched against units written
   * in cells.
   */
  | { readonly kind: "how_many_measure"; readonly concept: MeasureConcept; readonly classifier: string }
  | { readonly kind: "dimension"; readonly group: readonly string[] }
type Term = TermKind & { readonly word: string; readonly pattern: RegExp }

/**
 * Lexicon terms, longest first. A spelling keeps only its first class, in the order operation, which, how many,
 * measure, sales, dimension, stop word. Patterns are compiled once.
 */
const TERMS: readonly Term[] = (() => {
  const all: (TermKind & { readonly word: string })[] = [
    ...(Object.keys(OPERATION_WORDS) as Operation[]).flatMap((operation) => OPERATION_WORDS[operation].map((word) => ({ word, kind: "operation" as const, operation }))),
    ...WHICH_DAY_WORDS.map((word) => ({ word, kind: "which_day" as const })),
    ...WHICH_WORDS.map((word) => ({ word, kind: "which" as const })),
    ...HOW_MANY_PREFIXES.flatMap((many) => Object.entries(CLASSIFIERS).map(([classifier, concept]) => ({ word: `${many}${classifier}`, kind: "how_many_measure" as const, concept, classifier }))),
    ...HOW_MANY_WORDS.map((word) => ({ word, kind: "how_many" as const })),
    ...(Object.keys(MEASURE_WORDS) as MeasureConcept[]).flatMap((concept) => MEASURE_WORDS[concept].map((word) => ({ word, kind: "measure" as const, concept }))),
    ...SALES_VERB_WORDS.map((word) => ({ word, kind: "sales_verb" as const })),
    ...SALES_NOUN_WORDS.map((word) => ({ word, kind: "sales_noun" as const })),
    ...DIMENSION_GROUPS.flatMap((group) => group.map((word) => ({ word, kind: "dimension" as const, group }))),
    ...RECORD_WORDS.map((word) => ({ word, kind: "record" as const })),
    ...SINGLE_ROW_WORDS.map((word) => ({ word, kind: "single_row" as const })),
    ...CONJUNCTION_WORDS.map((word) => ({ word, kind: "conjunction" as const })),
    ...STOP_WORDS.map((word) => ({ word, kind: "stop" as const })),
  ]
  const seen = new Set<string>()
  return all.filter((term) => !seen.has(term.word) && seen.add(term.word) !== undefined).sort((a, b) => b.word.length - a.word.length)
    .map((term) => ({ ...term, pattern: termPattern(term.word) }))
})()
const WEAK_SUM_PATTERNS: readonly RegExp[] = WEAK_SUM_WORDS.map(termPattern)
const LEADING_PARTICLE_PATTERNS: readonly RegExp[] = LEADING_PARTICLES.map(termPattern)

/**
 * Detects aggregation intent from the question alone, so the table need not be read otherwise (`aggregateIntent` in
 * `aggregate.ts`). Single-character words are ignored: they occur inside unrelated words, and a real aggregation
 * question almost always contains a longer cue.
 */
const INTENT_PATTERNS: readonly RegExp[] = TERMS
  .filter((term) => (term.kind === "operation" || term.kind === "how_many" || term.kind === "how_many_measure") && term.word.length >= 2)
  .map((term) => new RegExp(termPattern(term.word).source, "u"))

export function questionHasAggregateWords(question: string): boolean {
  if (question.length > MAX_AGGREGATE_QUESTION_CHARS) return false
  const text = matchKey(question)
  return INTENT_PATTERNS.some((pattern) => pattern.test(text))
}

const numeric = (column: ColumnProfile): boolean => (column.kind === "number" || column.kind === "number_malformed") && !column.identifier
const dated = (column: ColumnProfile): boolean => column.kind === "date" || column.kind === "date_malformed"

type Heard = {
  readonly operations: Set<Operation>
  which: boolean
  whichDay: boolean
  howMany: boolean
  salesVerb: boolean
  salesNoun: boolean
  record: boolean
  singleRow: boolean
  readonly concepts: Set<MeasureConcept>
  /** Classifiers as written in the question, matched against units in cells. */
  readonly measureWords: Set<string>
  readonly mentions: Mention[]
  readonly whatEnds: number[]
  readonly values: Map<number, Set<string>>
}

function skip(reason: QuestionSkip): QuestionReading {
  return { kind: "skip", reason }
}

const SHORT_ASCII_VALUE = /^[a-z]{2,3}$/u

/**
 * Claims table values: values of text columns with at least two characters that are not purely numeric. A value found
 * in two columns, or equal to a lexicon word, has two readings.
 *
 * Two- and three-letter values (`MY`, `US`, `OR`, `CA`) look like English function words, so the question must write
 * them exactly as the table does, case included; values the table itself writes as lower-case function words are never
 * filters. An occurrence written differently is left for the lexicon: a stop word (`in`) passes, anything else (`my`,
 * `us`) stays unrecognized and the question is refused.
 */
function claimValues(claims: Claims, profile: TableProfile, heard: Heard, budget: AggregateBudget): QuestionSkip | undefined {
  const owners = new Map<string, ColumnProfile[]>()
  for (const column of profile.columns) {
    for (const key of column.values.keys()) {
      if (key.length < 2 || key.length > claims.text.length || /^[\d\s.,+-]+$/u.test(key)) continue
      owners.set(key, [...(owners.get(key) ?? []), column])
    }
  }
  for (const [key, columns] of [...owners].sort((a, b) => b[0].length - a[0].length)) {
    budget.tick()
    if (!key.split(" ").every((part) => claims.text.includes(part))) continue
    const [column, ...others] = columns
    if (column === undefined) continue
    let accept: ((start: number, end: number) => boolean) | undefined
    if (SHORT_ASCII_VALUE.test(key)) {
      const written = columns.map((owner) => (owner.values.get(key) ?? "").normalize("NFKC"))
      const { cased } = claims
      if (cased === undefined || written.some((text) => text === text.toLowerCase() && ENGLISH_FUNCTION_WORDS.has(key))) accept = () => false
      else accept = (start, end) => written.includes(cased.slice(start, end))
    }
    if (claims.take(termPattern(key), `value:${String(column.index)}`, accept).length === 0) continue
    if (ALL_LEXICON_WORDS.has(key)) return "ambiguous_value"
    if (others.length > 0) return "ambiguous_filter"
    heard.values.set(column.index, (heard.values.get(column.index) ?? new Set()).add(key))
  }
  return undefined
}

function claimHeaders(claims: Claims, profile: TableProfile, heard: Heard): void {
  for (const column of [...profile.columns].sort((a, b) => b.key.length - a.key.length)) {
    if (column.key.length < 2) continue
    for (const match of claims.take(termPattern(column.key), `header:${String(column.index)}`)) heard.mentions.push({ column, start: match.index })
  }
}

/**
 * Particles valid only at the end of a sentence. A `呢` followed by more text joins two questions into one sentence;
 * reading that as one filter over both values would be wrong, so it is left unclaimed and the question is refused.
 */
const SENTENCE_FINAL_PARTICLES: ReadonlySet<string> = new Set(["呢"])
const TRAILING = /^[\s\p{P}]*$/u

function claimTerms(claims: Claims, profile: TableProfile, heard: Heard): QuestionSkip | undefined {
  let problem: QuestionSkip | undefined
  for (const term of TERMS) {
    const finalOnly = term.kind === "stop" && SENTENCE_FINAL_PARTICLES.has(term.word)
    const matches = claims.take(term.pattern, term.kind, finalOnly ? (_start, end) => TRAILING.test(claims.text.slice(end)) : undefined)
    if (matches.length === 0) continue
    if (term.kind === "operation") heard.operations.add(term.operation)
    else if (term.kind === "which") heard.which = true
    else if (term.kind === "which_day") heard.whichDay = true
    else if (term.kind === "how_many") heard.howMany = true
    else if (term.kind === "sales_verb") heard.salesVerb = true
    else if (term.kind === "sales_noun") heard.salesNoun = true
    else if (term.kind === "record") heard.record = true
    else if (term.kind === "single_row") heard.singleRow = true
    else if (term.kind === "measure") { heard.concepts.add(term.concept); heard.measureWords.add(term.word) }
    else if (term.kind === "how_many_measure") { heard.howMany = true; heard.concepts.add(term.concept); heard.measureWords.add(term.classifier) }
    else if (term.kind === "dimension") {
      const columns = profile.columns.filter((column) => term.group.includes(column.key))
      const [column, ...others] = columns
      // Keep claiming after a problem: the claimed operation words later decide whether this is an aggregation
      // question.
      if (column === undefined) problem ??= "unknown_column"
      else if (others.length > 0) problem ??= "ambiguous_column"
      else for (const match of matches) { heard.mentions.push({ column, start: match.index }); claims.release(match.index, match.index + match[0].length); claims.takeSpan(match.index, match[0].length, `header:${String(column.index)}`) }
    } else if (term.kind === "stop" && term.word === "what") for (const match of matches) heard.whatEnds.push(match.index + match[0].length)
  }
  // `总` and `共` mean a total only directly before a measure (`总销量`, `共多少台`, `共卖了`).
  const quantityTags = new Set(["measure", "how_many", "how_many_measure", "sales_verb"])
  const measureHeaders = new Set(profile.columns.filter(numeric).map((column) => `header:${String(column.index)}`))
  for (const pattern of WEAK_SUM_PATTERNS) {
    const taken = claims.take(pattern, "operation", (_start, end) => {
      const tag = claims.tagAt(claims.next(end))
      return tag !== undefined && (quantityTags.has(tag) || measureHeaders.has(tag))
    })
    if (taken.length > 0) heard.operations.add("sum")
  }
  for (const pattern of LEADING_PARTICLE_PATTERNS) {
    claims.take(pattern, "stop", (start, end) => {
      const tag = claims.tagAt(claims.next(end))
      return start === 0 && tag !== undefined && (tag === "date" || tag.startsWith("value:"))
    })
  }
  return problem
}

/**
 * Several values of one column must be adjacent, separated only by conjunctions, list punctuation or that column's own
 * header, to mean all of them. A conjunction anywhere else is unrecognized.
 */
function checkValueLists(claims: Claims, heard: Heard): QuestionSkip | undefined {
  const joining = new Set<number>()
  for (const column of heard.values.keys()) {
    const tag = `value:${String(column)}`
    const spans = claims.spans(tag)
    for (let index = 1; index < spans.length; index++) {
      const from = spans[index - 1]?.end ?? 0, to = spans[index]?.start ?? 0
      if (!claims.joined(from, to, (between) => between === "conjunction" || between === `header:${String(column)}`)) return "ambiguous_filter"
      for (let at = from; at < to; at++) if (claims.tagAt(at) === "conjunction") joining.add(at)
    }
  }
  for (const span of claims.spans("conjunction")) if (!joining.has(span.start)) return "unrecognized_words"
  return undefined
}

/** A month without a year resolves only when exactly one year in the table has that month (or day). */
function resolveDate(profile: TableProfile, constraint: DateConstraint): NonNullable<AggregatePlan["date"]> | QuestionSkip {
  const columns = profile.columns.filter(dated)
  const [column, ...others] = columns
  if (column === undefined) return "no_date_column"
  if (others.length > 0) return "ambiguous_date_column"
  if (column.kind !== "date") return "unparseable_dates"
  const years = new Set<number>()
  for (const row of profile.rows) {
    const cell = rowCell(row, column.index)
    if (!cellPresent(cell)) continue
    const date = cellDate(cell)
    if (date === undefined || (constraint.day !== undefined && date.day === undefined)) return "unparseable_dates"
    if ((constraint.month === undefined || date.month === constraint.month) && (constraint.day === undefined || date.day === constraint.day)) years.add(date.year)
  }
  const base = { column: column.index, month: constraint.month, day: constraint.day }
  if (constraint.year !== undefined) return { ...base, year: constraint.year, yearInferred: false }
  const [year, ...more] = [...years]
  // The month is not in the table: no year is needed and the filter matches zero rows.
  if (year === undefined) return { ...base, year: undefined, yearInferred: false }
  if (more.length > 0) return "ambiguous_year"
  return { ...base, year, yearInferred: true }
}

/**
 * Resolves the measure column: a named header first, then the measure class in the question matched against headers or
 * units in cells, then a sales verb matched against a quantity or amount column. With no measure stated the question is
 * refused: a single number column is not necessarily what was asked.
 */
function resolveMeasure(profile: TableProfile, heard: Heard, named: readonly ColumnProfile[]): ColumnProfile | QuestionSkip {
  const candidates = profile.columns.filter(numeric)
  const one = (columns: readonly ColumnProfile[]): ColumnProfile | QuestionSkip => {
    const [column, ...others] = columns
    return column === undefined ? "no_measure_column" : others.length > 0 ? "ambiguous_measure" : column
  }
  if (named.length > 0) return one([...new Set(named)])
  if (heard.concepts.size > 0) {
    return one(candidates.filter((column) => [...heard.concepts].some((concept) => column.concepts.has(concept)) || (column.unit !== "" && heard.measureWords.has(column.unit))))
  }
  if (heard.salesVerb || heard.salesNoun) return one(candidates.filter((column) => SALES_CONCEPTS.some((concept) => column.concepts.has(concept))))
  return candidates.length === 0 ? "no_measure_column" : "ambiguous_measure"
}

/**
 * Columns that name the row: every data row has a value and no two rows share one (each row is one month, one run).
 * Only over such a column does "all of them" mean every row and nothing else.
 */
function rowKeyColumns(profile: TableProfile): readonly ColumnProfile[] {
  if (profile.rows.length < 2) return []
  return profile.columns.filter((column) => {
    if (column.kind === "empty") return false
    const seen = new Set<string>()
    for (const row of profile.rows) {
      const cell = rowCell(row, column.index)
      if (!cellPresent(cell)) return false
      const key = matchKey(cell[2])
      if (key === "" || seen.has(key)) return false
      seen.add(key)
    }
    return true
  })
}

/** English plural spellings of a header (`month` → `months`, `entry` → `entries`); none for other scripts. */
function headerForms(key: string): readonly string[] {
  if (!/^[a-z][a-z0-9_]*$/u.test(key)) return [key]
  if (/(?:s|x|z|ch|sh)$/u.test(key)) return [key, `${key}es`]
  if (/[^aeiou]y$/u.test(key)) return [key, `${key.slice(0, -1)}ies`]
  return [key, `${key}s`]
}

/** A title in a question: hyphens and underscores of a file name may be written as spaces (`load-test` → `load test`). */
function titleSource(name: string): string {
  return name.split(/[-_ ]+/u).filter((part) => part !== "").map(escapeRegExp).join("[-_ ]?")
}

/** `termPattern` for the file's own name, with `titleSource` spelling. */
function titlePattern(name: string): RegExp {
  const head = ASCII_WORD.test(name[0] ?? "") ? "(?<![a-z0-9])" : ""
  const tail = ASCII_WORD.test(name.at(-1) ?? "") ? "(?![a-z0-9])" : ""
  return new RegExp(`${head}${titleSource(name)}${tail}`, "gu")
}

/**
 * "Across all months", "across the load test runs", "所有月份": a phrase that names every row of the table adds no filter
 * and no grouping, so it is claimed whole (`scope`) and its header is not a mention. It is read so only when the header
 * names the row (`rowKeyColumns`): over a column with repeated values, "across all regions" may ask for one number per
 * region or for the largest region total, so it is left to the usual reading, which refuses it (`unused_column`).
 * `rows`, `records`, `entries`, `行` and `记录` always name the rows; a number column only next to another named number
 * column (see below). Grouping words (`each`, `every`, `per`, `每个`, `各`) are not
 * accepted here.
 */
function claimRowScopes(claims: Claims, profile: TableProfile, titles: readonly string[]): void {
  const keys = rowKeyColumns(profile).filter((column) => column.key.length >= 2)
  const title = titles.length === 0 ? "" : `(?:(?:${titles.map(titleSource).join("|")}) ?)?`
  const patterns = (refs: readonly string[]): readonly RegExp[] => {
    const sortedRefs = [...refs].sort((a, b) => b.length - a.length).map((ref) => ref.split(" ").map(escapeRegExp).join(" ?")).join("|")
    return [
      new RegExp(`(?<![a-z0-9])(?:(?:${ROW_SCOPE_LEADS_EN.join("|")})(?: all)?(?: of)?(?: the)?|all(?: of)?(?: the)?) ${title}(?:${sortedRefs})(?![a-z0-9])`, "gu"),
      new RegExp(`(?:${ROW_SCOPE_LEADS_ZH.join("|")}) ?(?:的 ?)?${title}(?:的 ?)?(?:${sortedRefs})(?: ?(?:${ROW_SCOPE_TAILS_ZH.join("|")}))?`, "gu"),
    ]
  }
  // A text or date column (`month`) and the row nouns: the phrase only names the rows.
  const plain = [...new Set([...keys.filter((column) => !numeric(column)).flatMap((column) => headerForms(column.key)), ...ROW_SCOPE_NOUNS])]
  for (const pattern of patterns(plain)) claims.take(pattern, "scope")
  // A number column whose values happen to differ on every row (`run` 1–4, but also `refunds` 310, 280, …) names the rows
  // only when the question names another number column outside the phrase, the one to compute: in "total of all
  // refunds" the phrase is the measure itself and is left to the usual reading (`all` is a stop word).
  const measured = keys.filter(numeric)
  if (measured.length === 0) return
  const numbers = profile.columns.filter(numeric)
  for (const pattern of patterns([...new Set(measured.flatMap((column) => headerForms(column.key)))])) {
    claims.take(pattern, "scope", (start, end) => {
      const phrase = claims.text.slice(start, end)
      const inPhrase = new Set(measured.filter((column) => headerForms(column.key).some((form) => termPattern(form).test(phrase))).map((column) => column.index))
      return numbers.some((column) => !inPhrase.has(column.index)
        && [...claims.text.matchAll(termPattern(column.key))].some((match) => match.index + match[0].length <= start || match.index >= end))
    })
  }
}

/**
 * "Amount of refunds" in `refunds.csv`, where `refunds` is also a header: after `of` or `for`, next to another named
 * number column, the table's own name refers to the table, not to a second measure. Without another named number column
 * it stays a header (`total of refunds` sums that column).
 */
function preferTitleAfterOf(claims: Claims, heard: Heard, titles: readonly string[]): void {
  for (const name of titles) {
    for (const match of claims.text.matchAll(termPattern(name))) {
      const start = match.index, end = start + match[0].length
      const tag = claims.tagAt(start)
      if (tag === undefined || !tag.startsWith("header:")) continue
      let whole = true
      for (let index = start; index < end; index++) if (claims.tagAt(index) !== tag) whole = false
      if (!whole || (end < claims.text.length && claims.tagAt(end) === tag)) continue
      if (!/(?:^|[^a-z0-9])(?:of|for)(?: the)? $/u.test(claims.text.slice(0, start))) continue
      const column = Number(tag.slice("header:".length))
      const others = heard.mentions.filter((mention) => mention.column.index !== column && numeric(mention.column))
      if (others.length === 0) continue
      claims.release(start, end)
      claims.takeSpan(start, end - start, "title")
      const at = heard.mentions.findIndex((mention) => mention.start === start)
      if (at >= 0) heard.mentions.splice(at, 1)
    }
  }
}

export function readAggregateQuestion(question: string, profile: TableProfile, context: { readonly title?: string; readonly budget?: AggregateBudget } = {}): QuestionReading {
  if (question.length > MAX_AGGREGATE_QUESTION_CHARS) return questionHasAggregateWords(question.slice(0, MAX_AGGREGATE_QUESTION_CHARS)) ? skip("question_too_long") : { kind: "none" }
  const budget = context.budget ?? new AggregateBudget()
  const claims = new Claims(matchKey(question), question)
  const heard: Heard = {
    operations: new Set(), which: false, whichDay: false, howMany: false, salesVerb: false, salesNoun: false, record: false, singleRow: false,
    concepts: new Set(), measureWords: new Set(), mentions: [], whatEnds: [], values: new Map(),
  }
  const valueKeys = new Set(profile.columns.flatMap((column) => [...column.values.keys()]))
  const spoken = claimDates(claims, valueKeys)
  const valueProblem = claimValues(claims, profile, heard, budget)
  // The file's own name, with or without extension, only refers to the table.
  const title = matchKey((context.title ?? "").slice(0, MAX_AGGREGATE_QUESTION_CHARS))
  const titles = [...new Set([title, title.replace(/\.[a-z0-9]{1,6}$/u, "")])].filter((name) => name.length >= 3)
  claimRowScopes(claims, profile, titles.filter((name) => !name.includes(".")))
  claimHeaders(claims, profile, heard)
  preferTitleAfterOf(claims, heard, titles)
  for (const name of titles) claims.take(titlePattern(name), "title")
  const termProblem = claimTerms(claims, profile, heard)

  const whatWhich = heard.whatEnds.some((end) => heard.mentions.some((mention) => mention.start === claims.next(end) && !numeric(mention.column)))
  const which = heard.which || heard.whichDay || (whatWhich && (heard.operations.has("max") || heard.operations.has("min")))
  if (heard.operations.size === 0 && !heard.howMany) return { kind: "none" }
  if (typeof spoken === "string") return skip(spoken)
  if (valueProblem !== undefined) return skip(valueProblem)
  if (termProblem !== undefined) return skip(termProblem)
  if (claims.residue()) return skip("unrecognized_words")
  const listProblem = checkValueLists(claims, heard)
  if (listProblem !== undefined) return skip(listProblem)

  const named: ColumnProfile[] = []
  const groups: ColumnProfile[] = []
  for (const column of new Set(heard.mentions.map((mention) => mention.column))) {
    if (numeric(column)) named.push(column)
    else if (column.kind === "text" && heard.values.has(column.index)) continue
    else if (dated(column) && spoken !== undefined && !heard.whichDay) continue
    else if ((column.kind === "text" || column.kind === "date") && which) groups.push(column)
    else if (column.kind === "text" || dated(column)) return skip("unused_column")
    else return skip("malformed_column")
  }
  if (heard.whichDay) {
    const dates = profile.columns.filter(dated)
    const [column, ...others] = dates
    if (column === undefined) return skip("no_date_column")
    if (others.length > 0) return skip("ambiguous_date_column")
    if (column.kind !== "date") return skip("unparseable_dates")
    if (!groups.includes(column)) groups.push(column)
  }

  const date = spoken === undefined ? undefined : resolveDate(profile, spoken)
  if (typeof date === "string") return skip(date)
  const equals = [...heard.values].map(([column, values]) => ({ column, values: [...values] }))
  const filters = { equals, ...(date === undefined ? {} : { date }) }

  const { operations } = heard
  const has = (operation: Operation): boolean => operations.has(operation)
  const extreme = has("max") !== has("min")
  // A record word with no measure named: "most orders" or "orders total" may mean a row count or a quantity.
  const measureNamed = named.length > 0 || heard.concepts.size > 0
  const recordOnly = heard.record && !measureNamed
  // When the id column has repeated values a row is not one order, so a row count is not an order count.
  const counting = (plan: AggregatePlan): QuestionReading =>
    profile.columns.some((column) => column.idRepeats) ? skip("duplicate_record_ids") : { kind: "plan", plan }
  if (which) {
    // "Which X has the most": group by X, sum or count, pick the largest. Extremes of averages are not supported.
    if (!extreme || has("average")) return skip("ambiguous_operation")
    const [group, ...others] = groups
    if (group === undefined) return skip("no_group_column")
    if (others.length > 0 || (date !== undefined && date.column === group.index)) return skip("ambiguous_group")
    const op = has("max") ? "argmax" : "argmin"
    if (has("count")) return measureNamed ? skip("ambiguous_operation") : counting({ op, groupOp: "count", groupBy: group.index, ...filters })
    // "Which channel has the most orders" counts rows; adding a sales verb makes it ambiguous.
    if (recordOnly) return heard.salesVerb || heard.salesNoun ? skip("ambiguous_operation") : counting({ op, groupOp: "count", groupBy: group.index, ...filters })
    const measure = resolveMeasure(profile, heard, named)
    if (typeof measure === "string") return skip(measure)
    if (measure.kind !== "number") return skip("malformed_column")
    if (measure.nonAdditive) return skip("non_additive_column")
    return { kind: "plan", plan: { op, groupOp: "sum", measure: measure.index, groupBy: group.index, ...filters } }
  }
  if (groups.length > 0) return skip("unused_column")

  let op: Operation
  if (has("count")) {
    // A row count cannot also name a number column or another operation; a sum word alongside is fine.
    if ([...operations].some((operation) => operation !== "count" && operation !== "sum") || measureNamed) return skip("ambiguous_operation")
    return counting({ op: "count", ...filters })
  } else if (has("average")) {
    if (operations.size > 1) return skip("ambiguous_operation")
    op = "average"
  } else if (has("max") || has("min")) {
    // A single-row maximum or minimum must name the measure. "What sold the most" asks which group, not which row.
    if (!extreme || has("sum") || !(measureNamed || heard.howMany)) return skip("ambiguous_operation")
    // A maximum with a sales verb may mean per row, per day or in total; only a single-row word settles it.
    if (heard.salesVerb && !heard.singleRow) return skip("ambiguous_operation")
    op = has("max") ? "max" : "min"
  } else if (has("sum")) op = "sum"
  // "How many" alone becomes a sum only with a measure (a named column, a measure word or a sales verb). With a sales
  // noun or record word it may ask for a row count, so it is refused.
  else if (measureNamed || heard.salesVerb) op = "sum"
  else if (heard.salesNoun || heard.record) return skip("ambiguous_operation")
  else return { kind: "none" }
  // "Total orders" may be a row count or a quantity; a sales verb or a named measure settles it.
  if (recordOnly && !heard.salesVerb) return skip("ambiguous_operation")

  const measure = resolveMeasure(profile, heard, named)
  if (typeof measure === "string") return skip(measure)
  if (measure.kind !== "number") return skip("malformed_column")
  if (op === "sum" && measure.nonAdditive) return skip("non_additive_column")
  return { kind: "plan", plan: { op, measure: measure.index, ...filters } }
}
