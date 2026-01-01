import { MAX_DUPLICATE_OF } from "../../contracts/context-contract.js"
import { COMPUTED_TABLE_MARKER } from "../../tables/aggregate.js"
import { focusScores, focusTerms } from "../passage-focus.js"
import type { RoutedItem } from "./assemble.js"
import type { ContextPlan } from "./plan.js"

/**
 * The last step of packing (pure functions): removes repeated text, marks older items in a current-state task and
 * grades detail.
 *
 * Detail grading ("resolution as attention"): an agent reads the top of a pack and fetches more when it needs it, so
 * only the first `plan.fullItems` evidence items carry their excerpt and the rest become pointers: one sentence, plus
 * the path (or URL, or entry id) and version that existing read tools take. In the 2026-11-29 simulation the pack held
 * every fact but put six of 25 in its first three blocks, and 58–70% of its tokens were noise; pointers keep the
 * evidence findable at a fraction of the tokens.
 */

/** Sources whose items are graded. Memories, the skill index and profiles are short and stay as they are. */
const GRADED_SOURCES = new Set<RoutedItem["source"]>(["files", "knowledge", "changes"])

/** Longest pointer sentence, in characters. Longer ones are cut at a word boundary with an ellipsis. */
const POINTER_CHARS = 160

/** Normalized text for the duplicate test: case, whitespace and the leading ellipsis of a trimmed passage ignored. */
export function normalized(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/^…/u, "").replace(/\s+/gu, " ").trim()
}

/**
 * Drops an item whose text repeats an earlier one: the same content at two paths (a copied file), the same passage
 * reached twice, or a memory item restating the memory already attached to an earlier passage. The kept item gets a
 * `duplicate` flag naming the dropped entries, unless it already has one. Returns the kept items and how many went.
 */
export function withoutRepeats(items: readonly RoutedItem[]): { readonly items: readonly RoutedItem[]; readonly dropped: number } {
  const seen = new Map<string, number>()
  const kept: RoutedItem[] = []
  const attached = new Set(items.flatMap((item) => item.memory === undefined ? [] : [normalized(item.memory.text)]))
  let dropped = 0
  for (const item of items) {
    const key = normalized(item.text)
    if (key === "") { kept.push(item); continue }
    if (item.source === "memory" && attached.has(key)) { dropped += 1; continue }
    // Contained in an earlier item of the same version: the same passage reached through two chunks.
    const container = kept.findIndex((other) => other.entry_id === item.entry_id && other.version_id === item.version_id && normalized(other.text).includes(key))
    const first = seen.get(key) ?? (container >= 0 ? container : undefined)
    if (first === undefined) {
      seen.set(key, kept.length)
      kept.push(item)
      continue
    }
    dropped += 1
    const target = kept[first]
    if (target === undefined || target.entry_id === item.entry_id) continue
    const existing = target.flags?.find((flag) => flag.type === "duplicate")
    if (existing !== undefined && existing.type === "duplicate") {
      if (!existing.duplicate_of.includes(item.entry_id) && existing.duplicate_of.length < MAX_DUPLICATE_OF) {
        kept[first] = { ...target, flags: (target.flags ?? []).map((flag) => flag === existing ? { ...existing, duplicate_of: [...existing.duplicate_of, item.entry_id] } : flag) }
      }
    } else {
      kept[first] = { ...target, flags: [...(target.flags ?? []), { type: "duplicate", duplicate_of: [item.entry_id] }] }
    }
  }
  return { items: kept, dropped }
}

/** The date an item reflects: the source's own time, else the date stated in the content. Write times do not count. */
export function itemDate(item: Pick<RoutedItem, "occurred_at" | "stated_date">): string | undefined {
  return item.occurred_at?.slice(0, 10) ?? item.stated_date
}

function onTopic(text: string, terms: readonly string[]): ReadonlySet<string> {
  const lowered = text.toLowerCase()
  return new Set(terms.filter((term) => lowered.includes(term)))
}

/** Dates, times (09:00) and version strings (1.4.0) are not values of the thing asked about. */
// A version string starts where a digit run starts (`(?<!\d)`), so a long run of digits is not rescanned from each digit.
const NOT_A_VALUE = /\d{4}-\d{2}-\d{2}|\d{1,2}:\d{2}|(?<!\d)\d+(?:\.\d+){2,}/gu
const VALUE = /(?<![\w.])\d+(?:\.\d+)?(?![\w.]*\d)/gu

/** The numbers a sentence states, without dates, clock times and version strings. */
export function statedValues(sentence: string): ReadonlySet<string> {
  return new Set(sentence.replace(NOT_A_VALUE, " ").match(VALUE) ?? [])
}

/**
 * Current-state tasks: marks items that state a different value than the newest dated item on the same topic.
 *
 * The reference is the newest dated item (source time, else stated date) whose best-matching sentence states a value.
 * Another item on the same topic (both texts contain at least two of the task's content terms, all of them when the
 * task has fewer) whose best sentence states values, none of them the reference's, gets `newer_source` = the
 * reference. Undated items are judged too: a copy of an old config states its old value with no date. An item that
 * repeats the reference's value ("TTL 120 s (was 300 s)") is consistent and not marked; items without values are never
 * marked. Lexical and number-based by design: it cannot tell a different attribute stated with the same words, so it
 * only marks, it never removes.
 */
export function markSuperseded(items: readonly RoutedItem[], task: string, terms: readonly string[]): readonly RoutedItem[] {
  if (terms.length === 0) return items
  const need = Math.min(2, terms.length)
  const facts = items.map((item) => {
    const graded = GRADED_SOURCES.has(item.source) && item.memory_kind === undefined
    return {
      item, graded, date: graded ? itemDate(item) : undefined,
      topic: onTopic(`${item.title}\n${item.text}`, terms),
      values: graded ? statedValues(pointerSentence(item.text, task)) : new Set<string>(),
    }
  })
  const reference = facts.filter((fact) => fact.graded && fact.date !== undefined && fact.values.size > 0 && fact.topic.size >= need)
    .toSorted((left, right) => (left.date === right.date ? 0 : (left.date ?? "") < (right.date ?? "") ? 1 : -1))[0]
  if (reference === undefined) return items
  return facts.map(({ item, graded, date, topic, values }) => {
    if (!graded || item === reference.item || values.size === 0 || topic.size < need) return item
    if (date !== undefined && reference.date !== undefined && date >= reference.date) return item
    if ([...topic].filter((term) => reference.topic.has(term)).length < need) return item
    if ([...values].some((value) => reference.values.has(value))) return item
    return { ...item, newer_source: reference.item.citation_id }
  })
}

/** Splits text into sentences and lines (a table row or list item is one). */
function sentencesOf(text: string): readonly string[] {
  return text.split(/\n+/u).flatMap((line) => line.split(/(?<=[.!?。！？；;])\s+/u)).map((part) => part.trim())
    .filter((part) => part !== "" && !/^[|\-\s:]+$/u.test(part))
}

/** The pointer sentence: the sentence that matches the task best, else the first that is not a heading. */
export function pointerSentence(text: string, task: string): string {
  const sentences = sentencesOf(text)
  if (sentences.length === 0) return text.trim().slice(0, POINTER_CHARS)
  const scores = focusScores(focusTerms(task), sentences)
  let best = sentences.findIndex((sentence) => !sentence.startsWith("#"))
  if (best < 0) best = 0
  scores.forEach((score, index) => { if (score > (scores[best] ?? 0)) best = index })
  const sentence = (sentences[best] ?? "").replace(/^#+\s*/u, "").replace(/^[-*]\s+/u, "")
  if (sentence.length <= POINTER_CHARS) return sentence
  const cut = sentence.slice(0, POINTER_CHARS)
  const space = cut.lastIndexOf(" ")
  return `${space > POINTER_CHARS / 2 ? cut.slice(0, space) : cut}…`
}

export function asPointer(item: RoutedItem, task: string): RoutedItem {
  return { ...item, text: pointerSentence(item.text, task), detail: "pointer" }
}

/**
 * What a card is made of (`detail: "card"`): the Entry's summary and the titles of its outline, both stored by
 * processing (`entries.summary`, `documents.meta.outline`). Read only for authorized Entries, and only when the
 * summary describes the version the item is from.
 */
export type EntryCard = {
  readonly versionId: string
  readonly summary: string
  /** Outline titles, shallow levels first, in document order. */
  readonly headings: readonly string[]
}

/** Longest summary on a card, in characters; longer ones are cut at a sentence or word boundary. */
export const CARD_SUMMARY_CHARS = 400
/** Most outline titles on a card. */
export const CARD_HEADINGS = 8

function cut(text: string, max: number): string {
  if (text.length <= max) return text
  const head = text.slice(0, max)
  const sentence = Math.max(head.lastIndexOf(". "), head.lastIndexOf("。"), head.lastIndexOf("\n"))
  if (sentence > max / 2) return head.slice(0, sentence + 1).trimEnd()
  const space = head.lastIndexOf(" ")
  return `${space > max / 2 ? head.slice(0, space) : head}…`
}

/** The card text: the summary, then `Outline: A · B · C` when there are headings. */
export function cardText(card: EntryCard): string {
  const summary = cut(card.summary.split("\n").map((line) => line.trim()).filter((line) => line !== "").join(" "), CARD_SUMMARY_CHARS)
  const headings = card.headings.slice(0, CARD_HEADINGS).map((title) => title.replace(/\s+/gu, " ").trim()).filter((title) => title !== "")
  return headings.length === 0 ? summary : `${summary}\nOutline: ${headings.join(" · ")}`
}

/** A card for an item whose Entry has one for this version, else a pointer. */
export function asCardOrPointer(item: RoutedItem, task: string, cards: ReadonlyMap<string, EntryCard> | undefined): RoutedItem {
  const card = cards?.get(item.entry_id)
  if (card === undefined || card.versionId !== item.version_id || item.is_current_version === false) return asPointer(item, task)
  return { ...item, text: cardText(card), detail: "card" }
}


/** Most pointers in one pack, change pointers included; the rest are counted in `omitted`. */
export const MAX_POINTERS = 6

/**
 * Most pointers in a graded pack that has focused excerpts (`focusedExcerpt`). On a long-conversation test set correct
 * answers rarely cited a pointer when the pack also had six passages, while the six pointers cost about an eighth of
 * a 4,000 budget; with two the accuracy did not change measurably. Without
 * excerpts the pack keeps `MAX_POINTERS`: next to only three passages a pointer still carries evidence more often.
 */
export const POINTERS_WITH_EXCERPTS = 2

/**
 * On a full item the budget bought (past `plan.wholeItems`) and `focusedExcerpt` handled: the passage its `text` was
 * cut from, which is the text itself when the passage was short enough to stay whole. Absent on a bought item in which
 * nothing matched: that one is handed over exactly as without excerpts. In-process only: a symbol key is copied by
 * object spread and left out by `JSON.stringify`, so it follows the item through packing and never reaches a response.
 * Served-memory recording and `explain` match on it (`route-context.ts`), because an excerpt that starts after the
 * first paragraph no longer contains the first sentence of its passage.
 */
export const WHOLE_TEXT: unique symbol = Symbol("wholeText")

/** The text an item was packed with: the passage behind an excerpt, else its own text. */
export function wholeTextOf(item: { readonly text: string; readonly [WHOLE_TEXT]?: string }): string {
  return item[WHOLE_TEXT] ?? item.text
}

/**
 * After a forget request masked an item's text, the passage it was cut from no longer stands for what the response
 * shows: drop `WHOLE_TEXT`, so served-memory recording and `explain` match the masked text, as for a whole item.
 * Items whose text masking left alone keep it.
 */
export function withoutWholeTextWhereMasked<T extends { readonly text: string; readonly [WHOLE_TEXT]?: string }>(
  before: readonly { readonly text: string }[],
  after: readonly T[],
): T[] {
  return after.map((item, index) => {
    if (item[WHOLE_TEXT] === undefined || before[index]?.text === item.text) return item
    const { [WHOLE_TEXT]: _whole, ...rest } = item
    return rest as T
  })
}

/**
 * The pointer slots of a graded pack: fewer once the budget has bought it a focused excerpt (`WHOLE_TEXT`). A bought
 * item in which nothing matched does not count: it took no less room than a whole item, and the pack around it is the
 * one without excerpts. `detail: "card"` keeps `MAX_POINTERS`: its cards take pointer slots, and the smaller count was
 * measured only for pointers.
 */
export function pointerSlots(plan: Pick<GradingPlan, "detail">, items: readonly RoutedItem[]): number {
  return plan.detail !== "card" && items.some((item) => item[WHOLE_TEXT] !== undefined) ? POINTERS_WITH_EXCERPTS : MAX_POINTERS
}

type GradingPlan = Pick<ContextPlan, "fullItems" | "purpose" | "time"> & { readonly wholeItems?: number | undefined; readonly detail?: ContextPlan["detail"] | undefined }

/** Words that say nothing about what a message is about. `focusTerms` already drops some of them. */
const EXCERPT_STOP = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "in", "is", "it", "of", "on", "or", "the", "to", "was", "what",
  "when", "which", "with", "did", "does", "do", "how", "who", "whom", "whose", "why", "where", "has", "have", "had",
  "would", "could", "should", "will", "can", "her", "his", "their", "they", "he", "she", "you", "we", "my", "our",
  "your", "this", "that", "from", "been", "being", "about", "into", "over", "also", "just", "very", "really", "so",
])
/** Latin words compare on their first five letters, so "research" matches "researching" and "painted" "painting". */
const STEM_CHARS = 5
const LATIN_WORD = /[a-z0-9]+/gu
/** The head of a conversation message as `renderConversation` writes it: its time, or that the time is unknown. */
const TURN_HEAD = /^\[(?:\d{4}-\d{2}-\d{2} \((?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\) \d{2}:\d{2}|message time unknown)\] /u
/**
 * A conversation message's own timestamp and speaker label are not what it is about. The label is taken off only
 * behind a message head: in a document, `Budget: 40k USD` is content and `Budget` is the word the task asks for.
 */
const MESSAGE_LEAD = /^\[(?:\d{4}-\d{2}-\d{2} \((?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\) \d{2}:\d{2}|message time unknown)\] (?:[^\s:：]{1,40}[:：] )?/u
const LINE_STAMP = /^\[\d{4}-\d{2}-\d{2} \((?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\) \d{2}:\d{2}\] /u
const FENCE = /^ {0,3}(?:```|~~~)/u
/** Paragraphs kept on each side of the anchor. */
const EXCERPT_WINDOW = 1
const OMITTED = "…"

function stem(word: string): string {
  return word.length > STEM_CHARS ? word.slice(0, STEM_CHARS) : word
}

/** Inflection endings taken off a task word before it is compared, so "camped" finds "camping" and "games" "game". */
const ENDING = /(?:ing|ed|es|s)$/u
/** Shortest task word left after taking an ending off; shorter ones ("used" → "us") keep their ending. */
const MIN_ROOT_CHARS = 3

/** A task word as it is compared with a paragraph's words (which must start with it): without its ending, then `stem`. */
function taskStem(word: string): string {
  const root = word.replace(ENDING, "")
  return stem(root.length >= MIN_ROOT_CHARS ? root : word)
}

function wordsOf(text: string): readonly string[] {
  return text.normalize("NFKC").toLowerCase().match(LATIN_WORD) ?? []
}

/**
 * For each paragraph inside a fenced code block that blank lines split into several paragraphs: the first and last
 * paragraph of that block. A fence left open runs to the end of the text.
 */
function fenceSpans(paragraphs: readonly string[]): ReadonlyMap<number, readonly [number, number]> {
  const spans = new Map<number, readonly [number, number]>()
  let opened: number | undefined
  const close = (from: number, to: number): void => {
    if (to > from) for (let at = from; at <= to; at += 1) spans.set(at, [from, to])
  }
  paragraphs.forEach((paragraph, index) => {
    for (const line of paragraph.split("\n")) {
      if (!FENCE.test(line)) continue
      if (opened === undefined) opened = index
      else { close(opened, index); opened = undefined }
    }
  })
  if (opened !== undefined) close(opened, paragraphs.length - 1)
  return spans
}

/**
 * The time to write in front of an excerpt whose first paragraph has none: the nearest message head before it, when
 * that head has a time. Nothing when the paragraph opens the passage, starts with `[` itself, or follows a message whose
 * time is unknown: the passage's first timestamp may belong to another message.
 */
function stampBefore(paragraphs: readonly string[], first: number): string {
  if ((paragraphs[first] ?? "").startsWith("[")) return ""
  for (let at = first - 1; at >= 0; at -= 1) {
    const head = TURN_HEAD.exec(paragraphs[at] ?? "")?.[0]
    if (head !== undefined) return LINE_STAMP.test(head) ? head : ""
  }
  return ""
}

/**
 * A focused excerpt of a passage, for the full items the budget bought beyond the tier's own count: the paragraph
 * (a conversation message) the attached memory was read from, else the one that matches the task best, with one
 * paragraph on each side; `…` marks what was left out, and when the excerpt starts inside a message the time of that
 * message (the nearest message head before it) is written in front. A passage of at most three paragraphs is returned
 * as is. So is one in which nothing matches (`matchedExcerpt` then gives `undefined`): cutting it to its beginning
 * would hand over a part chosen for no reason under a `full` label. A fenced code block is kept whole or left out whole.
 *
 * What is kept: the paragraph sharing the most words (two at least) with the attached memory's statement, with its
 * neighbours; and, whether or not a memory is attached, the paragraphs that match the task's terms (`focusTerms`,
 * without the words of the title, which name the participants of a conversation and say nothing about a single message;
 * an inflection ending is taken off, `taskStem`), each term weighted by one over the number of paragraphs containing
 * it: every paragraph scoring the best, or at least half of it and one whole term, with its neighbours, and every other
 * paragraph that matches a term at all on its own. Until 2026-12-04 a memory anchor replaced the task's terms, and a
 * memory attached to a passage often states a fact other than the one asked for; with one paragraph per passage a
 * question that collects several mentions lost most of them. Lexical and deterministic, no model. Measurements are in
 * `docs/context-compiler.md`.
 */
export function focusedExcerpt(text: string, task: string, title: string, memory?: string): string {
  return matchedExcerpt(text, task, title, memory) ?? text
}

/** `focusedExcerpt`, or `undefined` when the passage is long and nothing in it matches the memory or the task. */
function matchedExcerpt(text: string, task: string, title: string, memory?: string): string | undefined {
  const paragraphs = text.trim().split(/\n[ \t]*\n/u).map((paragraph) => paragraph.trim()).filter((paragraph) => paragraph !== "")
  if (paragraphs.length <= 2 * EXCERPT_WINDOW + 1) return text
  const titled = new Set(wordsOf(title))
  const bodies = paragraphs.map((paragraph) => paragraph.replace(MESSAGE_LEAD, "").normalize("NFKC").toLowerCase())
  const stems = bodies.map((body) => new Set((body.match(LATIN_WORD) ?? []).map(stem)))
  const keep = new Set<number>()
  const around = (index: number): void => {
    for (let at = Math.max(0, index - EXCERPT_WINDOW); at <= Math.min(paragraphs.length - 1, index + EXCERPT_WINDOW); at += 1) keep.add(at)
  }
  const memoryStems = [...new Set(wordsOf(memory ?? "").filter((word) => word.length > 2 && !EXCERPT_STOP.has(word) && !titled.has(word)).map(stem))]
  const overlaps = stems.map((set) => memoryStems.filter((word) => set.has(word)).length)
  const anchor = Math.max(0, ...overlaps)
  if (anchor >= 2) around(overlaps.indexOf(anchor))
  // The task's own terms are always looked for, also next to the memory's paragraph: a memory attached to a passage
  // states one fact of it, which is often not what the task asks about, and a question that collects several mentions
  // ("what activities…", "which places…") needs each paragraph that names one.
  const terms = focusTerms(task).filter((term) => !EXCERPT_STOP.has(term) && !titled.has(term)).map((term) => /^[a-z0-9]/u.test(term) ? taskStem(term) : term)
  const has = (index: number, term: string): boolean => /^[a-z0-9]/u.test(term)
    ? [...(stems[index] ?? [])].some((word) => word.startsWith(term))
    : (bodies[index] ?? "").includes(term)
  const spread = new Map(terms.map((term) => [term, paragraphs.filter((_, index) => has(index, term)).length]))
  const scores = paragraphs.map((_, index) => terms.reduce((total, term) => total + (has(index, term) ? 1 / (spread.get(term) ?? 1) : 0), 0))
  const best = Math.max(0, ...scores)
  if (best === 0 && keep.size === 0) return undefined
  // The best paragraphs come with a neighbour on each side; any other paragraph that names a task term comes alone (a
  // conversation message carries its own time and speaker), so a question that collects mentions from across a long
  // passage keeps each of them without paying for their neighbours.
  if (best > 0) {
    scores.forEach((score, index) => {
      if (score >= best * 0.999 || (score >= 0.5 * best && score >= 1)) around(index)
      else if (score > 0) keep.add(index)
    })
  }
  const fences = fenceSpans(paragraphs)
  for (const index of [...keep]) {
    const span = fences.get(index)
    if (span !== undefined) for (let at = span[0]; at <= span[1]; at += 1) keep.add(at)
  }
  if (keep.size === paragraphs.length) return text
  const kept = [...keep].toSorted((left, right) => left - right)
  const parts: string[] = []
  let last = -1
  for (const index of kept) {
    const paragraph = paragraphs[index] ?? ""
    if (index !== last + 1) parts.push(OMITTED)
    parts.push(last === -1 ? `${stampBefore(paragraphs, index)}${paragraph}` : paragraph)
    last = index
  }
  if (last < paragraphs.length - 1) parts.push(OMITTED)
  return parts.join("\n\n")
}

/**
 * Grades detail. Evidence items (files, knowledge, changes) are handed over in this order: the first
 * `plan.fullItems` of them with their excerpt (past `plan.wholeItems` only the focused part, `focusedExcerpt`, with the
 * passage kept under `WHOLE_TEXT`), then the others as pointers (at most `pointerSlots`), change pointers last. Other
 * items (memories, skill index, profiles) stay in front as they are.
 *
 * Pointers: recent changes outside an audit (they are listed for "this file changed", not for the task), and in a
 * current-state task an item marked `newer_source` (the newer item on its topic is in the pack). Computed table
 * results and table rows (`keepWhole`: rows selected for the question, or a whole sheet; one row says nothing alone)
 * always keep their text and do not take a slot.
 */
export function gradeDetail(
  plan: GradingPlan, task: string, items: readonly RoutedItem[], keepWhole: (item: RoutedItem) => boolean = () => false,
  /** With `detail: "card"`: the cards of the packed Entries. Items below the cutoff with a card become cards. */
  cards?: ReadonlyMap<string, EntryCard>,
): readonly RoutedItem[] {
  const front: RoutedItem[] = []
  const full: RoutedItem[] = []
  const pointers: RoutedItem[] = []
  const changes: RoutedItem[] = []
  for (const item of items) {
    if (!GRADED_SOURCES.has(item.source) || item.text.startsWith(COMPUTED_TABLE_MARKER) || keepWhole(item)) {
      (GRADED_SOURCES.has(item.source) ? full : front).push({ ...item, detail: "full" })
      continue
    }
    if (item.source === "changes" && plan.purpose !== "audit") changes.push(asPointer(item, task))
    else if (plan.time === "current" && item.newer_source !== undefined) pointers.push(asPointer(item, task))
    else if (full.length >= plan.fullItems) pointers.push(asCardOrPointer(item, task, cards))
    else if (full.length >= (plan.wholeItems ?? plan.fullItems)) {
      const excerpt = matchedExcerpt(item.text, task, item.title, item.memory?.text)
      full.push(excerpt === undefined ? { ...item, detail: "full" } : { ...item, text: excerpt, detail: "full", [WHOLE_TEXT]: item.text })
    } else full.push({ ...item, detail: "full" })
  }
  return [...front, ...full, ...[...pointers, ...changes].slice(0, pointerSlots(plan, full))]
}

/** Number of pointers (and cards, which take a pointer's slot) in a graded pack. */
export function pointerCount(items: readonly RoutedItem[]): number {
  return items.filter((item) => item.detail === "pointer" || item.detail === "card").length
}
