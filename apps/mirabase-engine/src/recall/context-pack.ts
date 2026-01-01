import { createContextTokenMeter, type ContextTokenMeter } from "../adapters/context-token-meter.js"
import { CONTEXT_TOKENIZER } from "../adapters/context-tokenizer.js"
import type { ContextFlag, ContextItem, ContextRequest, ContextResponse } from "../contracts/context-contract.js"
import type { ChunkHit } from "./chunk-hit.js"
import { contextLocations, contextPassages, type ContextPassage } from "./context-passages.js"
import { deduplicateContext } from "./context-dedup.js"
import type { EvidenceLedger } from "./evidence-ledger.js"
import type { RelatedCandidate } from "./context-related.js"
import { relatedCards } from "./context-related-pack.js"
import { focusSentence, focusTerms } from "./passage-focus.js"

export type ContextSource = {
  readonly summary?: string
  readonly memoryWhy?: "matches_task" | "pinned" | "recent_decision"
  readonly memoryPinned?: boolean
  readonly recentDecision?: boolean
  readonly noteOf?: { readonly entry_id: string }
  readonly content: string
  readonly meta: unknown
  readonly currentVersionId: string | null
  readonly supersededBy: string | null
  readonly canonicalUrl: string | null
  readonly folderIds: readonly string[]
  readonly memoryKind?: "preference" | "decision" | "progress" | null
  readonly memoryScope?: string | null
  readonly sources?: readonly { entry_id: string; version_id: string }[]
  readonly staleSources?: boolean
  readonly grantId: string | null
}

const sentences = new Intl.Segmenter("und", { granularity: "sentence" })

/**
 * The whole JSON response counts against the budget, including titles, citations, locators and the count itself, not
 * only the text.
 */
function measure(response: ContextResponse, count: ContextTokenMeter): ContextResponse {
  let tokens = 0
  for (let iteration = 0; iteration < 8; iteration++) {
    const next = count(JSON.stringify({ ...response, tokens_used: tokens }))
    if (next <= tokens) return { ...response, tokens_used: tokens }
    tokens = next
  }
  return { ...response, tokens_used: tokens }
}

/**
 * The developer API context router packs each source separately (`recall/context-router/assemble.ts`); one call is one
 * source's budget. `/v1` does not pass it, and its shares and whole-pack metering are unchanged.
 */
export type ContextPackSlice = {
  /** Share of this pack one entry may take; defaults to 0.4. */
  readonly entryShare?: number
  /** Share of this pack memories may take; defaults to 0.2. Pass 1 when the pack holds only memories. */
  readonly memoryShare?: number
  /**
   * The shape of an item as the caller sees it. When given, all metering measures this shape and `tokens_used` counts
   * items only.
   */
  readonly itemView: (item: ContextItem) => unknown
  /**
   * The shape measured for the per-entry share; defaults to `itemView`. The share keeps one long text from filling the
   * pack, so attachments on an item (a carried distilled memory) must not count: with a small source budget, a
   * one-sentence item would otherwise not fit because its envelope grew. The pack budget still measures `itemView`.
   */
  readonly shareView?: (item: ContextItem) => unknown
  /**
   * When a passage does not fit, keeps the sentences most relevant to this query instead of always the beginning
   * (`passage-focus.ts`). Hits for which `keepHead` is true still keep the beginning: a hit that carries a distilled
   * memory is matched back by the first sentence of its passage (`factPassagesOf` in `assemble.ts`, `servedFactsOf` in
   * the router). `/v1` does not pass it.
   */
  readonly focus?: { readonly query: string; readonly keepHead?: (hit: ChunkHit) => boolean }
  /**
   * Per-entry share override (undefined falls back to `entryShare`): a table given whole may fill the knowledge source.
   * `/v1` does not pass it.
   */
  readonly entryShareOf?: (entryId: string) => number | undefined
}

export function packContext(input: ContextRequest, hits: readonly ChunkHit[], partial = false, ledger?: EvidenceLedger,
  supplements: { readonly related?: readonly RelatedCandidate[]; readonly reserveRelated?: boolean; readonly slice?: ContextPackSlice } = {}): ContextResponse {
  const budget = input.budget_tokens ?? 4_000
  const { slice } = supplements
  const ceiling = budget - (supplements.reserveRelated === true ? Math.floor(budget * 0.15) : 0)
  const singleEntry = new Set(input.scope?.entry_ids).size === 1
  const entryBudget = singleEntry ? budget : Math.floor(budget * (slice?.entryShare ?? 0.4))
  const entryBudgetOf = (entryId: string): number => {
    const share = singleEntry ? undefined : slice?.entryShareOf?.(entryId)
    return share === undefined ? entryBudget : Math.floor(budget * share)
  }
  const memoryBudget = Math.floor(budget * (slice?.memoryShare ?? 0.2))
  // Every attempt to add an item measures the whole pack, and only the tail of the text changes each time, so a meter
  // that recounts only the changed part is used (equal to a full recount, see `context-token-meter.ts`). Otherwise
  // metering grows with the square of the item count. Each kind of text has its own meter: alternating texts on one
  // meter would recount from the start every time.
  const packMeter = createContextTokenMeter()
  const memoryMeter = createContextTokenMeter()
  const responseMeter = createContextTokenMeter()
  const tokensOf = (items: readonly ContextItem[], count: ContextTokenMeter): number =>
    count(JSON.stringify(slice === undefined ? items : items.map(slice.itemView)))
  const shareView = slice?.shareView ?? slice?.itemView
  // An entry's share is measured before and after adding it, usually on identical text, and each trimming attempt is a
  // prefix of the previous one. The share has its own meter so identical text is not recounted and a trimmed text only
  // counts the part after the cut.
  const shareMeter = createContextTokenMeter()
  const shareTokensOf = (items: readonly ContextItem[]): number =>
    shareMeter(JSON.stringify(shareView === undefined ? items : items.map(shareView)))
  const picked: { item: ContextItem; hit: ChunkHit; chunkIds: readonly string[] }[] = []
  const omitted: number[] = []
  let nextCitation = 1
  const conflictPairs = ledger?.conflictPairs ?? []
  // Without conflict pairs no item gains a conflict flag: copies are still returned, but the pairwise comparison
  // (quadratic in items, twice per attempt) is skipped.
  const items = (): ContextItem[] => conflictPairs.length === 0 ? picked.map(({ item }) => ({ ...item, flags: [...item.flags] })) : picked.map(({ item, chunkIds }) => {
    const peers = new Set(conflictPairs.flatMap(([a, b]) => chunkIds.includes(a) ? [b] : chunkIds.includes(b) ? [a] : []))
    return { ...item, flags: [...item.flags, ...picked.filter((other) => other.item.citation_id !== item.citation_id && other.chunkIds.some((id) => peers.has(id)))
      .map((other): ContextFlag => ({ type: "conflict", citation_id: other.item.citation_id }))] }
  })
  const response = (): ContextResponse => {
    const packed = items()
    // Citation id to hit, built once; a lookup from the start per item would also be quadratic. For duplicate ids the
    // first wins, as a linear search would.
    const hitByCitation = new Map<string, ChunkHit>()
    for (const { item, hit } of picked) if (!hitByCitation.has(item.citation_id)) hitByCitation.set(item.citation_id, hit)
    const hitFor = (item: ContextItem): ChunkHit => hitByCitation.get(item.citation_id)!
    const passages = packed.filter(item => hitFor(item).context?.memoryKind == null && hitFor(item).source_type !== "agent_profile")
    const related = relatedCards(passages, supplements.related ?? [], budget)
    const coveredHits = [...picked.map(({ hit }) => hit), ...related.flatMap(card => {
      const candidate = supplements.related?.find(({ hit }) => hit.entry_id === card.entry_id && hit.version_id === card.version_id)
      return candidate === undefined ? [] : [candidate.hit]
    })]
    const packedResponse: ContextResponse = {
      related, items: passages,
      ...(input.include?.includes("memory") === true ? { memory: packed.flatMap(item => {
        const context = hitFor(item).context
        return context?.memoryKind == null ? [] : [{ ...item, kind: context.memoryKind, scope: context.memoryScope!,
          memory_kind: context.memoryKind, memory_scope: context.memoryScope!, why: context.memoryWhy ?? "matches_task",
          sources: [...(context.sources ?? [])] }]
      }) } : {}),
      ...(input.include?.includes("agent_profile") === true ? { agent_profile: packed.filter(item => hitFor(item).source_type === "agent_profile").map(item => ({ ...item, grant_id: hitFor(item).context!.memoryScope!.slice(6), name: item.title })) } : {}),
      budget_tokens: budget, tokens_used: 0, tokenizer: CONTEXT_TOKENIZER, partial,
      omitted: { count: omitted.length, max_score: omitted.length === 0 ? null : Math.max(...omitted) },
      scope_used: {
        space_ids: [...new Set(coveredHits.flatMap(hit => hit.space_id === null ? [] : [hit.space_id]))],
        folder_ids: [...new Set(coveredHits.flatMap(hit => hit.context?.folderIds ?? []))],
      },
    }
    return slice === undefined ? measure(packedResponse, responseMeter) : { ...packedResponse, tokens_used: tokensOf(packed, packMeter) }
  }
  const priority = (hit: ChunkHit): number => hit.context?.memoryKind == null ? 0 : hit.context.memoryWhy === "pinned" ? 1 : hit.context.memoryWhy === "recent_decision" ? 2 : 0
  const include = input.include ?? ["passages"]
  const visibleHits = hits.filter(hit => include.includes(hit.context?.memoryKind != null ? "memory" : hit.source_type === "agent_profile" ? "agent_profile" : "passages"))
  // In per-source packing, equal scores keep input order: the router's candidates are already ordered (newest changes
  // first) and random entry ids must not decide.
  const inputRank = new Map<string, number>()
  if (slice !== undefined) hits.forEach((hit, index) => { if (!inputRank.has(hit.chunk_id)) inputRank.set(hit.chunk_id, index) })
  const rankOf = (passage: ContextPassage): number => Math.min(...(passage.chunkIds ?? [passage.hit.chunk_id]).map((id) => inputRank.get(id) ?? hits.length))
  const passages = deduplicateContext(contextPassages(visibleHits), conflictPairs,
    slice === undefined ? undefined : (a, b) => rankOf(a) - rankOf(b))
  const memory = passages.filter(p => p.hit.context?.memoryKind != null).sort((a, b) => priority(a.hit) - priority(b.hit) || b.hit.score - a.hit.score)
  const ordinary = passages.filter(p => p.hit.context?.memoryKind == null)
  /** Terms of the query, computed on first use, once per pack. */
  let focusQueryTerms: readonly string[] | undefined
  /**
   * A candidate has already failed to fit whole, so the pack is nearly full; see the shortest-prefix attempt in `add`.
   * Cleared before each packing round.
   */
  let tight = false
  const add = (passage: ContextPassage, maxTokens: number): boolean => {
    const { hit } = passage
    const chunkIds = passage.chunkIds ?? [hit.chunk_id]
    const flags: ContextFlag[] = []
    if (hit.context?.staleSources === true || (hit.context?.currentVersionId != null && hit.context.currentVersionId !== hit.version_id) ||
        ledger?.excluded.some((item) => chunkIds.includes(item.chunkId) && item.reason === "stale_or_superseded")) flags.push({ type: "stale" })
    if (hit.context?.supersededBy != null) flags.push({ type: "superseded" })
    if (hit.context?.grantId != null) flags.push({ type: "agent_written", grant_id: hit.context.grantId })
    // Header plus matched rows is the smallest unit the parser provides; sentence trimming must not cut the header.
    const table = hit.evidence?.locators.some((locator) => (locator.type === "table_cell" || locator.type === "table-cell")) === true
    const segments = table ? [] : [...sentences.segment(passage.text)]
    const ends = table ? [passage.text.length] : segments.map((sentence) => sentence.index + sentence.segment.trimEnd().length)
    /**
     * Tries the passage trimmed to sentence `index`: returns the item if it fits, `undefined` if it does not, and
     * `"empty"` if nothing remains. `from` and `fromEnds` default to the passage and its sentence boundaries; with a
     * shifted window they are the part starting at a later sentence.
     */
    const attempt = (index: number, from: ContextPassage = passage, fromEnds: readonly number[] = ends): ContextItem | "empty" | undefined => {
      const end = fromEnds[index]!
      const text = from.text.slice(0, end).trimEnd()
      if (text === "") return "empty"
      const locators = contextLocations(from, text)
      const item: ContextItem = {
        entry_id: hit.entry_id, version_id: hit.version_id,
        is_current_version: hit.context?.currentVersionId === hit.version_id,
        title: hit.title ?? "", text, citation_id: `c${nextCitation}`, locator: locators[0]!, locators, flags,
        ...(hit.context?.noteOf === undefined ? {} : { note_of: hit.context.noteOf }),
      }
      const entryItems = [...picked.filter((value) => value.hit.entry_id === hit.entry_id).map((value) => value.item), item]
      if (shareTokensOf(entryItems) > entryBudgetOf(hit.entry_id)) return undefined
      picked.push({ item, hit, chunkIds })
      // Reserves room for the digits of `omitted` for candidates not yet processed; the exact count comes at the end.
      const proposed = response()
      const fits = proposed.tokens_used + 16 <= maxTokens && tokensOf(proposed.memory ?? [], memoryMeter) <= memoryBudget &&
        shareTokensOf(items().filter((value) => value.entry_id === hit.entry_id)) <= entryBudgetOf(hit.entry_id)
      picked.pop()
      return fits ? item : undefined
    }
    // A passage merged from several chunks of one document is ranked by its best chunk but starts at its earliest
    // one. When it does not fit whole, trimming from the start would keep the lower-ranked chunks and cut the chunk the
    // passage is ranked by (in a long document where many chunks hit, the merged passage can span most of the file, and
    // its best chunk lies anywhere in it). So the part before the best chunk is dropped and the rest is packed as any
    // passage: it starts with the best chunk's first sentence, which is also what a carried memory is matched back by
    // (`keepHead`). Still one item per merged passage. Only in per-source packing; memories and profiles as before.
    if (slice !== undefined && !table && passage.anchorStart !== undefined && passage.start !== undefined && passage.anchorStart > passage.start
        && hit.context?.memoryKind == null && hit.source_type !== "agent_profile" && ends.length > 0 && attempt(ends.length - 1) === undefined) {
      tight = true
      const offset = passage.anchorStart - passage.start
      const { anchorStart: _anchor, ...rest } = passage
      return add({ ...rest, text: passage.text.slice(offset), start: passage.anchorStart }, maxTokens)
    }
    // Once the pack is nearly full, most remaining candidates cannot fit even one sentence, but finding that out would
    // tokenize the whole text. So the shortest prefix is tried first: if the first sentence does not fit, nothing
    // longer does. Only in per-source packing (developer API); the `/v1` attempts and their order are unchanged.
    if (slice !== undefined && tight && ends.length > 1) {
      const shortest = ends.findIndex((end) => passage.text.slice(0, end).trimEnd() !== "")
      if (shortest >= 0 && shortest < ends.length - 1 && attempt(shortest) === undefined) return false
    }
    let lower = 0
    let upper = ends.length - 1
    let best: ContextItem | undefined
    /** Index of the last sentence kept when trimming from the beginning; -1 when none was kept. */
    let bestIndex = -1
    let tryWhole = true
    while (lower <= upper) {
      // Most candidates fit whole; binary search trimming runs only when the full passage exceeds the budget.
      const whole = tryWhole
      const middle = whole ? upper : Math.floor((lower + upper) / 2)
      tryWhole = false
      const tried = attempt(middle)
      if (tried === "empty") { lower = middle + 1; continue }
      if (tried === undefined) {
        upper = middle - 1
        if (whole) tight = true
      } else { best = tried; bestIndex = middle; lower = middle + 1 }
    }
    // The passage does not fit whole: if the sentence most relevant to the query was cut, keep from the sentence before
    // it (for context) or from the sentence itself, as much as fits. Only in per-source packing with a query; tables go
    // in whole, and memories and profiles are never cut in the middle.
    const focus = slice?.focus
    if (focus !== undefined && !table && bestIndex < ends.length - 1 && hit.context?.memoryKind == null && hit.source_type !== "agent_profile"
        && focus.keepHead?.(hit) !== true) {
      focusQueryTerms ??= focusTerms(focus.query)
      const anchor = focusSentence(focusQueryTerms, segments.map((sentence) => sentence.segment), bestIndex)
      for (const first of anchor === undefined ? [] : anchor > 0 ? [anchor - 1, anchor] : [anchor]) {
        const segment = segments[first]!
        const offset = segment.index + segment.segment.length - segment.segment.trimStart().length
        const shifted: ContextPassage = { ...passage, text: passage.text.slice(offset), ...(passage.start === undefined ? {} : { start: passage.start + offset }) }
        const shiftedEnds = ends.slice(first).map((end) => end - offset)
        // The window must reach at least that sentence; if it does not fit, the next start is tried.
        let low = (anchor ?? first) - first
        let high = shiftedEnds.length - 1
        let focused: ContextItem | undefined
        while (low <= high) {
          const middle = focused === undefined ? low : Math.floor((low + high + 1) / 2)
          const tried = attempt(middle, shifted, shiftedEnds)
          if (tried === undefined || tried === "empty") {
            if (focused === undefined) break
            high = middle - 1
          } else { focused = tried; low = middle + 1 }
        }
        if (focused !== undefined) { best = focused; break }
      }
    }
    if (best === undefined) return false
    picked.push({ item: best, hit, chunkIds }); nextCitation++
    return true
  }
  if (memory.length > 0) {
    // Establish passage seeds first with the memory share reserved. Then choose
    // memory under its own serialized cap, and repack passages using the true
    // remainder. This expands clipped passages too, not just omitted candidates.
    for (const passage of ordinary) add(passage, ceiling - memoryBudget)
    tight = false
    for (const passage of memory) if (!add(passage, ceiling)) omitted.push(passage.hit.score)
    for (let index = picked.length - 1; index >= 0; index--) if (picked[index]!.hit.context?.memoryKind == null) picked.splice(index, 1)
    tight = false
  }
  for (const passage of ordinary) if (!add(passage, ceiling)) omitted.push(passage.hit.score)
  let result = response()
  // A conflict endpoint added later adds flags to earlier items; the final check covers both the pack budget and each
  // entry's budget.
  while ((result.tokens_used > ceiling || tokensOf(result.memory ?? [], memoryMeter) > memoryBudget || [...new Set([...result.items, ...(result.memory ?? []), ...(result.agent_profile ?? [])].map((item) => item.entry_id))].some((entry) =>
    shareTokensOf([...result.items, ...(result.memory ?? []), ...(result.agent_profile ?? [])].filter((item) => item.entry_id === entry)) > entryBudgetOf(entry))) && picked.length > 0) {
    omitted.push(picked.pop()!.hit.score)
    result = response()
  }
  return result
}
