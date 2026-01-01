import { createHash } from "node:crypto"

import { countContextTokens } from "../adapters/context-tokenizer.js"

/**
 * `/.mirabase/knowledge/INDEX.md`: the knowledge map as Markdown, for agents that read files before they call tools.
 * Only the map, never facts; at most `INDEX_MAX_TOKENS` tokens. Pure: equal input
 * gives equal bytes, and the ETag is a digest of the text. Over the budget, tables go first, then folders, then
 * topics, then the source distribution, and the last line says how to get the rest.
 */
export const INDEX_MAX_TOKENS = 800

/** The fields of the map this rendering reads (`KnowledgeMap` in `cloud-api/knowledge-view.ts`). */
export type IndexMap = {
  readonly map_id: string
  readonly as_of?: string
  readonly coverage: {
    readonly extraction: "on" | "off" | "unavailable"
    readonly sources: number
    readonly extracted: number
    readonly pending: number
    readonly failed: number
    readonly skipped: number
    readonly paused_until?: string
  }
  readonly sources: {
    readonly files: number
    readonly independent: number
    readonly kinds: Readonly<Partial<Record<string, number>>>
    readonly folders: readonly { readonly path: string; readonly count: number }[]
  }
  readonly facts: { readonly count: number }
  readonly tables: {
    readonly count: number
    readonly items: readonly { readonly id: string; readonly path?: string; readonly sheet?: string; readonly rows: number; readonly column_names: readonly string[]; readonly header_detected: boolean }[]
  }
  readonly attention: { readonly failed: number; readonly duplicate_groups: number; readonly superseded: number; readonly not_extracted: number }
  /** Present only when the deployment groups sources into topics. */
  readonly topics?: {
    readonly count: number
    readonly items: readonly { readonly label: string; readonly label_source: "model" | "owner" | "neutral"; readonly sources: number; readonly facts?: number }[]
  }
  readonly capped?: readonly string[]
}

export type RenderedIndex = { readonly markdown: string; readonly etag: string; readonly tokens: number; readonly truncated: boolean }

const KIND_LABELS: Readonly<Record<string, string>> = {
  document: "documents", table: "tables", web_page: "web pages", pdf: "PDFs", slides: "slides", image: "images", audio: "audio",
  video: "video", text: "texts",
}

const number = (value: number): string => value.toLocaleString("en-US")
const atLeast = (map: IndexMap, field: string, value: number): string => `${number(value)}${map.capped?.includes(field) === true ? "+" : ""}`
/**
 * Paths and names are user text: kept on one line and otherwise verbatim, as `MEMORY.md` does. They are never at the
 * start of a line, so they cannot open a heading or a list, and an agent passes them back as written (a column named
 * `incident_id`, a file named `orders_2026.csv`): escaping Markdown here would hand it names that match nothing.
 */
const inline = (text: string): string => [...text.replace(/\s+/gu, " ").trim()].slice(0, 160).join("")

function coverageLine(map: IndexMap): string {
  const files = `${atLeast(map, "sources.files", map.sources.files)} sources (${number(map.sources.independent)} independent)`
  const { coverage } = map
  if (coverage.extraction !== "on") return `Coverage: ${files}; fact extraction is ${coverage.extraction === "off" ? "off on this deployment" : "not available"}.`
  const parts = [
    `facts extracted from ${number(coverage.extracted)} of ${number(coverage.sources)}`,
    ...(coverage.pending > 0 ? [`${number(coverage.pending)} pending`] : []),
    ...(coverage.failed > 0 ? [`${number(coverage.failed)} failed`] : []),
    ...(coverage.skipped > 0 ? [`${number(coverage.skipped)} skipped`] : []),
    ...(coverage.paused_until === undefined ? [] : [`paused until ${coverage.paused_until}`]),
  ]
  return `Coverage: ${files}; ${parts.join("; ")}.`
}

/**
 * Where a topic's name comes from, on every line: a topic is a grouping the service computed and its name is not a
 * statement of any source, so an agent must never read it as a fact. Only a name the Space owner set is not generated.
 */
const TOPIC_NAME_ORIGIN: Readonly<Record<"model" | "owner" | "neutral", string>> = {
  model: "system-generated name", neutral: "system-generated name", owner: "named by the owner",
}
const TOPICS_HEADING = "## Topics (system-generated groupings of facts; the names are not facts)"

type Keep = { readonly tables: number; readonly folders: number; readonly topics: number; readonly kinds: boolean }

function lines(map: IndexMap, keep: Keep): readonly string[] {
  const kinds = Object.entries(map.sources.kinds).filter(([, count]) => (count ?? 0) > 0)
    .map(([kind, count]) => `${KIND_LABELS[kind] ?? kind} ${number(count ?? 0)}`)
  const folders = map.sources.folders.slice(0, keep.folders).map((folder) => `${inline(folder.path)} (${number(folder.count)})`)
  const tables = map.tables.items.slice(0, keep.tables).map((table) => {
    const where = `${inline(table.path ?? "(no path)")}${table.sheet === undefined ? "" : ` · ${inline(table.sheet)}`}`
    const columns = table.header_detected ? table.column_names.map(inline).join(", ") : "header not detected"
    return `- ${table.id}  ${where} · ${number(table.rows)} rows · ${columns}`
  })
  const topics = (map.topics?.items ?? []).slice(0, keep.topics)
    .map((topic) => `- ${inline(topic.label)} (${TOPIC_NAME_ORIGIN[topic.label_source]}) · ${topic.facts === undefined ? ""
      : `${number(topic.facts)} ${topic.facts === 1 ? "fact" : "facts"} · `}${number(topic.sources)} ${topic.sources === 1 ? "source" : "sources"}`)
  const { attention } = map
  return [
    "# Knowledge map",
    `map_id: ${map.map_id}${map.as_of === undefined ? "" : ` · as_of: ${map.as_of}`}`,
    coverageLine(map),
    `Facts: ${atLeast(map, "facts.count", map.facts.count)} statements · Tables: ${atLeast(map, "tables.count", map.tables.count)}`,
    "",
    "## Sources",
    ...(keep.kinds && kinds.length > 0 ? [`- ${kinds.join(" · ")}`] : []),
    ...(folders.length > 0 ? [`- largest folders: ${folders.join(", ")}`] : []),
    ...(map.sources.files === 0 ? ["- none yet"] : []),
    ...(topics.length > 0 ? ["", TOPICS_HEADING, ...topics] : []),
    ...(tables.length > 0 ? ["", "## Tables (aggregate with mira.knowledge.aggregate)", ...tables] : []),
    "",
    "## Needs attention",
    `- ${number(attention.failed)} failed · ${number(attention.duplicate_groups)} duplicate groups · ${number(attention.superseded)} superseded · ${number(attention.not_extracted)} not extracted`,
    "",
    "## Next",
    "- Find facts: mira.knowledge.search {type: \"fact\", query: \"…\"}",
    "- Read the quote and its version: mira.knowledge.get {id, view: \"evidence\"}",
  ]
}

export function renderKnowledgeIndex(map: IndexMap, maxTokens: number = INDEX_MAX_TOKENS): RenderedIndex {
  const truncatedLine = "truncated: call mira.knowledge.map with budget_tokens"
  let keep: Keep = { tables: map.tables.items.length, folders: map.sources.folders.length, topics: map.topics?.items.length ?? 0, kinds: true }
  const full = map.tables.count > map.tables.items.length || (map.topics !== undefined && map.topics.count > map.topics.items.length)
  const render = (cut: boolean): string => `${[...lines(map, keep), ...(cut ? [truncatedLine] : [])].join("\n")}\n`
  let markdown = render(full)
  let truncated = full
  while (countContextTokens(markdown) > maxTokens) {
    truncated = true
    if (keep.tables > 0) keep = { ...keep, tables: keep.tables - 1 }
    else if (keep.folders > 0) keep = { ...keep, folders: keep.folders - 1 }
    else if (keep.topics > 0) keep = { ...keep, topics: keep.topics - 1 }
    else if (keep.kinds) keep = { ...keep, kinds: false }
    else break
    markdown = render(true)
  }
  return { markdown, etag: `"ki1.${createHash("sha256").update(markdown, "utf8").digest("hex")}"`, tokens: countContextTokens(markdown), truncated }
}
