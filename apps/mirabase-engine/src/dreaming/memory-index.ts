import { createHash } from "node:crypto"

import { countContextTokens } from "../adapters/context-tokenizer.js"

/**
 * Rendering of the new `MEMORY.md` format and `RECENT.md`, used when dreaming is on. Pure rendering only: reading
 * (visibility, confirmation, dormant, grouping, content-only ordering) is in `cloud-api/memory-index-read.ts`, which
 * computes per requester. Bytes and ETag therefore differ per requester, while the same input always gives the same
 * bytes: no dates, times or confidence, and citation numbers start at 1 in render order.
 *
 * Each item is one line with line breaks collapsed to spaces. Text is never truncated, since that could cut off a
 * negation or condition; an item that does not fit is skipped whole and counted in the overflow line.
 */

export const MEMORY_INDEX_BUDGET_TOKENS = 2_000
/** Distilled facts and their citation lines use at most 40%. */
export const MEMORY_INDEX_FACT_BUDGET_TOKENS = 800
export const RECENT_BUDGET_TOKENS = 1_000
export const RECENT_MAX_ITEMS = 50

export type IndexItem = {
  /** The requester passes it to `GET /v2/memories/{id}`. */
  readonly memoryId: string
  readonly kind: string
  readonly text: string
}

export type MemoryIndexInput = {
  readonly spaceId: string
  /**
   * Human-written items: account memories and memory entries, in the order given by the fusion layer (pinned first).
   */
  readonly human: readonly IndexItem[]
  /** Confirmed distilled facts, one per group, ordered by recency then id (served is ignored). */
  readonly facts: readonly IndexItem[]
  /**
   * Items visible to the requester but never passed in: those the fusion layer dropped for budget plus those beyond the
   * fact read limit.
   */
  readonly hiddenCount: number
}

type Section = { readonly title: string; readonly kinds: ReadonlySet<string> | undefined }

const SECTIONS: readonly Section[] = [
  { title: "Rules and preferences", kinds: new Set(["preference"]) },
  { title: "Decisions and progress", kinds: new Set(["decision", "progress"]) },
  { title: "Facts", kinds: undefined },
]

function sectionOf(kind: string): number {
  const index = SECTIONS.findIndex((section) => section.kinds?.has(kind) === true)
  return index < 0 ? SECTIONS.length - 1 : index
}

export function oneLine(text: string): string {
  return text.trim().replace(/\s+/gu, " ")
}

function overflowLine(count: number, spaceId: string): string {
  return `… ${String(count)} more: GET /v2/memories?space_id=${spaceId}`
}

type Picked = { readonly item: IndexItem; readonly fact: boolean }

type Rendered = { readonly body: string; readonly factTokens: number }

/**
 * Orders by section, numbers, and builds the whole text. The order of `picked` is priority; within a section
 * human-written items come before facts, each keeping its original order.
 */
function renderIndex(picked: readonly Picked[], hidden: number, spaceId: string): Rendered {
  const ordered = SECTIONS.flatMap((_section, index) => {
    const inSection = picked.filter((entry) => sectionOf(entry.item.kind) === index)
    return [...inSection.filter((entry) => !entry.fact), ...inSection.filter((entry) => entry.fact)]
      .map((entry) => ({ ...entry, section: index }))
  })
  const numbered = ordered.map((entry, index) => ({ ...entry, ref: `m${String(index + 1)}` }))
  const blocks: string[] = ["# Memory"]
  SECTIONS.forEach((section, index) => {
    const lines = numbered.filter((entry) => entry.section === index).map((entry) => `- ${oneLine(entry.item.text)} [${entry.ref}]`)
    if (lines.length > 0) blocks.push(`## ${section.title}\n\n${lines.join("\n")}`)
  })
  if (hidden > 0) blocks.push(overflowLine(hidden, spaceId))
  if (numbered.length > 0) {
    blocks.push(`## References\n\n${numbered.map((entry) => `[${entry.ref}]: ${entry.item.memoryId}`).join("\n")}`)
  }
  const facts = numbered.filter((entry) => entry.fact)
  const factText = [
    ...facts.map((entry) => `- ${oneLine(entry.item.text)} [${entry.ref}]`),
    ...facts.map((entry) => `[${entry.ref}]: ${entry.item.memoryId}`),
  ].join("\n")
  return { body: `${blocks.join("\n\n")}\n`, factTokens: factText === "" ? 0 : countContextTokens(factText) }
}

function fits(rendered: Rendered, budget: number): boolean {
  return countContextTokens(rendered.body) <= budget && rendered.factTokens <= MEMORY_INDEX_FACT_BUDGET_TOKENS
}

/**
 * Picks human-written items first, then facts. An item is skipped when adding it would push the whole (citation table
 * and worst-case overflow line included) over 2000 tokens or the fact part over 800. The result is rendered again with
 * the real overflow count; if that overflow line needs more tokens than estimated, the lowest-priority items are
 * dropped.
 */
export function renderMemoryIndex(input: MemoryIndexInput, budget = MEMORY_INDEX_BUDGET_TOKENS): string {
  const candidates: readonly Picked[] = [
    ...input.human.map((item) => ({ item, fact: false })),
    ...input.facts.map((item) => ({ item, fact: true })),
  ]
  const worstHidden = input.hiddenCount + candidates.length
  const picked: Picked[] = []
  for (const candidate of candidates) {
    if (fits(renderIndex([...picked, candidate], worstHidden, input.spaceId), budget)) picked.push(candidate)
  }
  for (;;) {
    const rendered = renderIndex(picked, input.hiddenCount + candidates.length - picked.length, input.spaceId)
    if (fits(rendered, budget) || picked.length === 0) return rendered.body
    picked.pop()
  }
}

export type RecentItem = IndexItem & { readonly status: "candidate" | "confirmed" }

export type RecentInput = {
  readonly spaceId: string
  readonly items: readonly RecentItem[]
  /** Total items in the window visible to the requester, after grouping. */
  readonly total: number
}

function renderRecentWith(picked: readonly RecentItem[], hidden: number, spaceId: string): string {
  const numbered = picked.map((item, index) => ({ item, ref: `r${String(index + 1)}` }))
  const blocks: string[] = ["# Recent memory"]
  if (numbered.length > 0) {
    blocks.push(numbered.map(({ item, ref }) => `- (${item.kind}, ${item.status}) ${oneLine(item.text)} [${ref}]`).join("\n"))
  }
  if (hidden > 0) blocks.push(overflowLine(hidden, spaceId))
  if (numbered.length > 0) blocks.push(`## References\n\n${numbered.map(({ item, ref }) => `[${ref}]: ${item.memoryId}`).join("\n")}`)
  return `${blocks.join("\n\n")}\n`
}

/** Tries items newest first, skips whole items that do not fit, with the same fallback rule. */
export function renderRecent(input: RecentInput, budget = RECENT_BUDGET_TOKENS): string {
  const items = input.items.slice(0, RECENT_MAX_ITEMS)
  const total = Math.max(input.total, items.length)
  const picked: RecentItem[] = []
  for (const item of items) {
    if (countContextTokens(renderRecentWith([...picked, item], total, input.spaceId)) <= budget) picked.push(item)
  }
  for (;;) {
    const body = renderRecentWith(picked, total - picked.length, input.spaceId)
    if (countContextTokens(body) <= budget || picked.length === 0) return body
    picked.pop()
  }
}

function digest(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex")
}

/**
 * The `mf2.` prefix differs from the old format (`mf1.`), so an ETag held by a client never matches after the
 * deployment switches format.
 */
export function memoryIndexEtag(body: string): string {
  return `"mf2.${digest(body)}"`
}

export function recentFileEtag(body: string): string {
  return `"rf1.${digest(body)}"`
}
