import { createHash } from "node:crypto"

import { fullDatesIn } from "../recall/passage-dates.js"

/**
 * Pure parts of the knowledge layer, phase 1 (`MIRABASE_KNOWLEDGE_MAP`): item and evidence ids, the folding of copies
 * into independent sources, stated dates, figures and source types. Reads with visibility live in
 * `cloud-api/knowledge-view.ts`; nothing here touches the database, and this directory must not import `cloud-api/`.
 */

/** Counts are exact up to this; a larger count reads as this number with the field listed in `capped`. */
export const KNOWLEDGE_COUNT_CAP = 10_000

export const ATTENTION_KINDS = ["failed", "duplicate", "superseded", "not_extracted"] as const
export type AttentionKind = (typeof ATTENTION_KINDS)[number]

export const ITEM_TYPES = ["fact", "table", "attention"] as const
export type ItemType = (typeof ITEM_TYPES)[number]

export type KnowledgeItemId =
  | { readonly type: "fact"; readonly memoryId: string }
  | { readonly type: "table"; readonly entryId: string; readonly sheet: number }
  | { readonly type: "attention"; readonly kind: AttentionKind; readonly entryId: string }

const ENTRY_ID = /^[A-Za-z0-9_-]{1,128}$/u

export function knowledgeItemId(id: KnowledgeItemId): string {
  switch (id.type) {
    case "fact": return `fact:${id.memoryId}`
    case "table": return `table:${id.entryId}:${String(id.sheet)}`
    case "attention": return `attention:${id.kind}:${id.entryId}`
  }
}

/** Parses an item id; undefined when it is not one this layer issues. */
export function parseKnowledgeItemId(raw: string): KnowledgeItemId | undefined {
  if (raw.length > 512) return undefined
  if (raw.startsWith("fact:")) {
    const memoryId = raw.slice("fact:".length)
    // Only distilled facts are knowledge items (`distill:<entry>:<id>`).
    return /^distill:[A-Za-z0-9_-]{1,128}:.+$/u.test(memoryId) ? { type: "fact", memoryId } : undefined
  }
  const parts = raw.split(":")
  if (parts[0] === "table" && parts.length === 3 && ENTRY_ID.test(parts[1] ?? "") && /^(?:0|[1-9]\d{0,2})$/u.test(parts[2] ?? "")) {
    return { type: "table", entryId: parts[1] ?? "", sheet: Number(parts[2]) }
  }
  if (parts[0] === "attention" && parts.length === 3 && ENTRY_ID.test(parts[2] ?? "")) {
    const kind = ATTENTION_KINDS.find((candidate) => candidate === parts[1])
    return kind === undefined ? undefined : { type: "attention", kind, entryId: parts[2] ?? "" }
  }
  return undefined
}

/**
 * Evidence id: `ev_` and the first 24 hex digits of SHA-256 over the entry id and the quote hash. It does not depend on
 * the version, so it stays the same when a new version still contains the quote, and a memory promoted from this
 * knowledge item (phase 2) keeps it.
 */
export function evidenceId(entryId: string, quoteHash: string): string {
  return `ev_${createHash("sha256").update(`${entryId}\u0000${quoteHash}`).digest("hex").slice(0, 24)}`
}

/** SHA-256 of a quote, the value `memory_provenance.quote_hash` stores. */
export { quoteHash as quoteHashOf } from "../memory/provenance.js"

export type FoldingSource = {
  readonly id: string
  /** `original_sha256` of the current version. */
  readonly sha: string | null
  /** The entry that superseded this one (`entries.superseded_by`). */
  readonly supersededBy: string | null
  /** The entry this one was copied from (`lineage.kind = copy` on its first version). */
  readonly copyOf: string | null
}

/**
 * Folds sources that are not independent: byte-identical current versions are one source; a copy and its
 * origin are one; an entry and the entry that superseded it are one; the versions of one entry are one (an entry is
 * the unit). Only the sources passed in take part: a copy whose origin the caller cannot read stays on its own, so the
 * count never depends on what the caller cannot see. Returns the representative (smallest id) of each source.
 */
export function foldIndependentSources(sources: readonly FoldingSource[]): ReadonlyMap<string, string> {
  const parent = new Map<string, string>(sources.map((source) => [source.id, source.id]))
  const find = (id: string): string => {
    let root = id
    while (parent.get(root) !== root) root = parent.get(root) ?? root
    let node = id
    while (node !== root) { const next = parent.get(node) ?? root; parent.set(node, root); node = next }
    return root
  }
  const union = (a: string, b: string): void => {
    if (!parent.has(a) || !parent.has(b)) return
    const [left, right] = [find(a), find(b)]
    if (left === right) return
    if (left < right) parent.set(right, left)
    else parent.set(left, right)
  }
  const bySha = new Map<string, string>()
  for (const source of sources) {
    if (source.sha !== null) {
      const first = bySha.get(source.sha)
      if (first === undefined) bySha.set(source.sha, source.id)
      else union(first, source.id)
    }
    if (source.supersededBy !== null) union(source.id, source.supersededBy)
    if (source.copyOf !== null) union(source.id, source.copyOf)
  }
  return new Map(sources.map((source) => [source.id, find(source.id)]))
}

/** Number of independent sources among `ids`, folded with the representatives of `foldIndependentSources`. */
export function independentCount(ids: Iterable<string>, folded: ReadonlyMap<string, string>): number {
  return new Set([...ids].map((id) => folded.get(id) ?? id)).size
}

/**
 * The stated date of a fact: the day of `valid_from`, only when that same day is written in the quote.
 * Distillation falls back to the write time when a text names no time, so `valid_from` alone may be when the file was
 * written; a day the quote does not contain is never shown as a stated date.
 */
export function statedDateOf(validFrom: string | null, quote: string | undefined): string | undefined {
  if (validFrom === null || quote === undefined || quote === "") return undefined
  const day = validFrom.slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/u.test(day) && fullDatesIn(quote).includes(day) ? day : undefined
}

const CHINESE_NUMERAL = /[零〇一二三四五六七八九十百千万亿两][个台人次天年月日小时分钟秒%％元]|[百千万亿]/u

/** Whether a statement carries a figure: an Arabic numeral, or a Chinese numeral with a counter (phase 1 heuristic). */
export function hasFigure(text: string): boolean {
  return /\p{Nd}/u.test(text) || CHINESE_NUMERAL.test(text)
}

export type SourceKind = "document" | "table" | "web_page" | "pdf" | "slides" | "image" | "audio" | "video" | "text"
export const SOURCE_KINDS: readonly SourceKind[] = ["document", "table", "web_page", "pdf", "slides", "image", "audio", "video", "text"]

/**
 * The kind of a source for the map's distribution, the same rule as the console's `modalityOf`, on the server so counts
 * come from every visible entry rather than the loaded page. Markdown and plain text files are documents; texts written
 * through `ingest` are `text`.
 */
export function sourceKindOf(input: { readonly sourceType: string; readonly mediaType: string | null; readonly path: string | null; readonly hasTable: boolean }): SourceKind {
  if (input.sourceType === "web") return "web_page"
  if (input.sourceType === "note") return "text"
  const type = (input.mediaType ?? "").toLowerCase()
  const name = (input.path ?? "").toLowerCase()
  if (type.startsWith("image/")) return "image"
  if (type.startsWith("audio/")) return "audio"
  if (type.startsWith("video/")) return "video"
  if (type === "application/pdf" || name.endsWith(".pdf")) return "pdf"
  if (type.includes("presentation") || /\.(pptx?|key)$/u.test(name)) return "slides"
  if (input.hasTable || type === "text/csv" || type.includes("spreadsheet") || /\.(csv|tsv|xlsx?)$/u.test(name)) return "table"
  return "document"
}

/** `min(count, cap)` and whether it was capped. */
export function cappedCount(count: number): { readonly value: number; readonly capped: boolean } {
  return count > KNOWLEDGE_COUNT_CAP ? { value: KNOWLEDGE_COUNT_CAP, capped: true } : { value: count, capped: false }
}

/** Code-point offsets of a UTF-8 byte range in `text`, or undefined when the range does not fall on characters. */
export function codePointRange(text: string, byteStart: number, byteEnd: number): { readonly start: number; readonly end: number } | undefined {
  if (!(byteStart >= 0 && byteEnd >= byteStart)) return undefined
  let bytes = 0, points = 0
  let start: number | undefined, end: number | undefined
  for (const char of text) {
    if (bytes === byteStart) start = points
    if (bytes === byteEnd) { end = points; break }
    bytes += Buffer.byteLength(char, "utf8")
    points += 1
  }
  if (bytes === byteStart) start ??= points
  if (bytes === byteEnd) end ??= points
  return start === undefined || end === undefined ? undefined : { start, end }
}

/** Token budget of the map (`GET /v2/spaces/{space_id}/knowledge`): the default and the most the route accepts. */
export const MAP_DEFAULT_TOKENS = 800
export const MAP_MAX_TOKENS = 4000
