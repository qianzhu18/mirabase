/**
 * Knowledge items in the context pack (`MIRABASE_CONTEXT_KNOWLEDGE`).
 *
 * With the knowledge layer on (`MIRABASE_KNOWLEDGE_MAP`), a fact extracted from a document is a knowledge item: one
 * statement, the quote it rests on, the file and version, and how many independent sources state it
 * (`docs/knowledge-layer.md`). When a retrieved passage carries such a fact (`carried-facts.ts`) and the fact covers
 * what the passage contributes to the task, the pack gives the fact instead of the passage: the item's text becomes the
 * sentences of its quotes (from the first to the last, when several of the fact's quotes lie in the passage), read
 * verbatim from the same version (so the citation, the offsets and every later check
 * work as for any passage), and the attached memory carries the statement and its source counts. A passage no fact covers
 * stays a passage. Server-computed table aggregates and table rows are never replaced.
 *
 * This module is pure apart from the switch: which facts are document facts the caller can read, and their counts, are
 * read by the caller (`KnowledgeFactReader`) through the knowledge layer's own visibility.
 */
import { SOURCE_QUOTE_WHITESPACE } from "@mirabase/evidence"

import type { ChunkHit } from "../chunk-hit.js"
import { contextPassages } from "../context-passages.js"
import { focusTerms } from "../passage-focus.js"
import type { RoutedFactMemory } from "./assemble.js"

export const CONTEXT_KNOWLEDGE_ENV = "MIRABASE_CONTEXT_KNOWLEDGE"

type Env = Readonly<Record<string, string | undefined>>

/**
 * Whether the context pack uses knowledge items. Takes effect only where the knowledge layer is on (the developer API
 * and `MIRABASE_KNOWLEDGE_MAP=on`); elsewhere packing is unchanged whatever the value. Only `on` and `off` are accepted
 * and anything else fails at startup (`engine.ts`). Unset means `on` (`CONTEXT_KNOWLEDGE_DEFAULT`): in a real-model
 * evaluation of the distillation chain it answered every question the
 * passages answered, with about 17% fewer pack tokens; `off` is the rollback.
 */
export const CONTEXT_KNOWLEDGE_DEFAULT = "on"

export function contextKnowledgeEnabled(env: Env): boolean {
  const value = env[CONTEXT_KNOWLEDGE_ENV]?.trim().toLowerCase() ?? ""
  if (value !== "" && value !== "on" && value !== "off") throw new Error(`${CONTEXT_KNOWLEDGE_ENV}=${value} is invalid; expected on or off`)
  const on = (value === "" ? CONTEXT_KNOWLEDGE_DEFAULT : value) === "on"
  return on && env["MIRABASE_DEVELOPER_API"]?.trim() === "on" && env["MIRABASE_KNOWLEDGE_MAP"]?.trim() === "on"
}

/** A document fact the caller can read, as the knowledge layer counts it (`GET /v2/knowledge/items/{id}`). */
export type KnowledgeFact = {
  /** The fact's quotes from the entry it was distilled from, verbatim. */
  readonly quotes: readonly string[]
  /** Files the caller can read that state the same statement, and how many independent sources they are. */
  readonly files: number
  readonly independent: number
}

/**
 * Reads the document facts among `facts` (fact id with the entry it was distilled from). A fact that is not a document
 * fact of the project cell, or that the caller cannot read, is absent. Visibility is the knowledge layer's.
 */
export type KnowledgeFactReader = (facts: readonly { readonly factId: string; readonly entryId: string }[]) => Promise<ReadonlyMap<string, KnowledgeFact>>

/** What the pack shows of a knowledge item beside its quote: the fact and its source counts. */
export type KnowledgeMark = { readonly factId: string; readonly files: number; readonly independent: number }

/** Byte range of `quote` inside the chunk's range of the version text, or undefined when it is not there verbatim. */
function quoteRange(hit: ChunkHit, quote: string): { readonly start: number; readonly end: number } | undefined {
  const content = hit.context?.content
  const from = hit.locator?.charStart
  const to = hit.locator?.charEnd
  if (content === undefined || from == null || to == null || to <= from) return undefined
  const trimmed = trimQuote(quote)
  if (trimmed === "") return undefined
  const bytes = Buffer.from(content)
  const needle = Buffer.from(trimmed)
  const at = bytes.indexOf(needle, from)
  if (at < 0 || at + needle.length > to) return undefined
  return { start: at, end: at + needle.length }
}

const QUOTE_WHITESPACE = new Set([...SOURCE_QUOTE_WHITESPACE])

/** The quote without leading and trailing whitespace, as the projection branch trims it (`btrim`). A scan, no regex. */
function trimQuote(quote: string): string {
  let start = 0
  let end = quote.length
  while (start < end && QUOTE_WHITESPACE.has(quote[start] ?? "")) start += 1
  while (end > start && QUOTE_WHITESPACE.has(quote[end - 1] ?? "")) end -= 1
  return quote.slice(start, end)
}

function matched(terms: readonly string[], text: string): ReadonlySet<string> {
  const lowered = text.normalize("NFKC").toLowerCase()
  return new Set(terms.filter((term) => lowered.includes(term)))
}

/** Lines of a passage that carry its content: headings are context the item's path and title already give. */
function bodyOf(text: string): string {
  return text.split("\n").filter((line) => !/^\s*#/u.test(line)).join("\n")
}

/** Sentences and lines of a text (a list item or table row is one), whitespace collapsed. */
function sentencesOf(text: string): readonly string[] {
  return text.split(/\n+/u).flatMap((line) => line.split(/(?<=[.!?。！？；;])\s*/u))
    .map((part) => part.replace(/\s+/gu, " ").trim()).filter((part) => part !== "")
}

/** Whether a line only restates the item's label (title or path): its words, or its characters for CJK, are all there. */
function restatesLabel(sentence: string, label: string): boolean {
  const plain = (text: string): string => text.normalize("NFKC").toLowerCase()
  const line = plain(sentence).replace(/[\p{P}\p{S}\s]+/gu, "")
  if (line === "") return true
  const lab = plain(label)
  if (lab.replace(/[\p{P}\p{S}\s]+/gu, "").includes(line)) return true
  const words = plain(sentence).match(/[\p{L}\p{N}]+/gu) ?? []
  const labelWords = new Set(lab.match(/[\p{L}\p{N}]+/gu) ?? [])
  return words.length > 0 && words.every((word) => labelWords.has(word))
}

/**
 * Whether the fact covers what the passage contributes to the task. Three tests, all on the verbatim text:
 * - every task term the passage's body states is in the quote's sentences or the item's title or path;
 * - every sentence of the body that matches the task best (by task terms) is inside the quote: when two sentences
 *   tie ("备用集群是 atlas-dr-2" and "备用集群也无法恢复时……" for "备用集群是哪个"), a quote holding one of them is no
 * evidence that it holds the answer;
 * - no sentence of the body outside the quote states a task term the quote does not, unless the sentence only restates
 *   the label (the label never stands in for a sentence that says something about what it names; 2026-12-04, the docs
 *   quickstart's two-line file lost its launch date this way);
 * - the quote matches the task by at least one term, or the fact was itself found by the task (its projection was the
 *   hit).
 * Otherwise replacing the passage could drop the part of it that answers the task.
 *
 * Only the quote counts, never the statement: the statement is the model's wording and may bring in words of the
 * sentences around the quote ("switch traffic to the fallback provider" for a quote that names only the flag), which
 * would let it stand in for a passage whose answering sentence it does not quote (same run).
 */
export function factCoversPassage(input: {
  readonly task: string
  readonly passage: string
  readonly quoted: string
  readonly label: string
  readonly projected: boolean
}): boolean {
  const terms = focusTerms(input.task)
  if (terms.length === 0) return input.projected
  const body = bodyOf(input.passage)
  const needed = matched(terms, body)
  const quoted = matched(terms, input.quoted)
  const covered = new Set([...quoted, ...matched(terms, input.label)])
  if (![...needed].every((term) => covered.has(term))) return false
  const sentences = sentencesOf(body)
  const scores = sentences.map((sentence) => matched(terms, sentence).size)
  const best = Math.max(0, ...scores)
  const inQuote = input.quoted.replace(/\s+/gu, " ")
  // A sentence left out of the quote that states a task term the quote does not state answers part of the task ("The
  // launch is on March 14." beside a quote "Tina owns the checklist." for "When is the launch, and who owns the
  // checklist?"). The label does not excuse it: that the path names the launch says nothing about its date. Only a line
  // that does no more than restate the label (a bare title line) is context.
  if (sentences.some((sentence) => !inQuote.includes(sentence) && !restatesLabel(sentence, input.label)
      && [...matched(terms, sentence)].some((term) => !quoted.has(term)))) return false
  if (best > 0 && sentences.some((sentence, index) => scores[index] === best && !inQuote.includes(sentence))) return false
  return quoted.size > 0 || input.projected
}

/**
 * Replaces each eligible hit by its knowledge item: the hit narrowed to the quote of the fact it carries (text and
 * locator), so packing reads the quote's whole sentences from the version text. Returns the hits in the same order and,
 * per replaced chunk, the mark to put on its item. `eligible` says which hits may be replaced (task hits that are
 * passages of a current version, not table rows).
 */
export function knowledgeHits(input: {
  readonly task: string
  readonly hits: readonly ChunkHit[]
  readonly factMemories: ReadonlyMap<string, RoutedFactMemory>
  readonly facts: ReadonlyMap<string, KnowledgeFact>
  readonly eligible: (hit: ChunkHit) => boolean
  readonly label: (hit: ChunkHit) => string
}): { readonly hits: readonly ChunkHit[]; readonly marks: ReadonlyMap<string, KnowledgeMark> } {
  const marks = new Map<string, KnowledgeMark>()
  const hits = input.hits.map((hit) => {
    if (!input.eligible(hit)) return hit
    const memory = input.factMemories.get(hit.chunk_id)
    const fact = memory === undefined ? undefined : input.facts.get(memory.id)
    if (memory === undefined || fact === undefined) return hit
    const passage = contextPassages([hit])[0]?.text ?? hit.text
    // A fact may rest on several quotes ("虎爪山王马天豹" and, two sentences on, "他那孽子马雄……"). Narrowed to the
    // first one alone, the item would drop the sentence that holds the rest of the statement, and the coverage test
    // below cannot see what a different wording hides (the question says 儿子, the text 孽子). So the item spans from
    // the first to the last of the fact's quotes that lie in this chunk. A quote elsewhere in the entry is not shown.
    const located = fact.quotes.flatMap((quote) => { const range = quoteRange(hit, quote); return range === undefined ? [] : [range] })
    if (located.length === 0 || hit.locator == null) return hit
    const start = Math.min(...located.map((range) => range.start))
    const end = Math.max(...located.map((range) => range.end))
    const content = hit.context?.content
    if (content === undefined) return hit
    const narrowed: ChunkHit = { ...hit, text: Buffer.from(content).subarray(start, end).toString("utf8"), locator: { ...hit.locator, charStart: start, charEnd: end } }
    const quoted = contextPassages([narrowed])[0]?.text ?? narrowed.text
    const projected = hit.projection?.kind === "fact" && hit.projection.fact_id === memory.id
    if (!factCoversPassage({ task: input.task, passage, quoted, label: input.label(hit), projected })) return hit
    marks.set(hit.chunk_id, { factId: memory.id, files: fact.files, independent: fact.independent })
    return narrowed
  })
  return { hits, marks }
}
