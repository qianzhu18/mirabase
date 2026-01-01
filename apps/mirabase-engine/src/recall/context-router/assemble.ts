import { createContextTokenMeter, type ContextTokenMeter } from "../../adapters/context-token-meter.js"
import { CONTEXT_TOKENIZER, countContextTokensMemoized } from "../../adapters/context-tokenizer.js"
import type { ContextItem, ContextRequest, ContextResponse, RoutedContextFlag } from "../../contracts/context-contract.js"
import type { MemoryContextSection } from "../../contracts/memory-context-contract.js"
import { passageTimeFields, type PassageTimes } from "../../entries/entry-times.js"
import { statedDateFields, type StatedDate } from "../passage-dates.js"
import type { EntryPath } from "../../paths/resolve.js"
import { packContext } from "../context-pack.js"
import type { EntryDuplicates } from "../entry-duplicates.js"
import { contextPassages, firstSentence } from "../context-passages.js"
import type { EvidenceLedger } from "../evidence-ledger.js"
import { freshHitPacked, type FreshTextHit } from "../fresh-text.js"
import type { ChunkHit } from "../chunk-hit.js"
import { compactItemBlock, compactMemoryBlock, compactTaskMemoryBlock, renderCompactContext } from "./compact-render.js"
import { needTerms } from "./coverage.js"
import { asCardOrPointer, gradeDetail, markSuperseded, normalized, pointerCount, pointerSlots, WHOLE_TEXT, withoutRepeats, type EntryCard } from "./graded-detail.js"
import { CONTEXT_SOURCES, ITEM_ORDER, reflowBudgets, type ContextPlan, type ContextSource, type SourceDemand, type SourceTable } from "./plan.js"
import type { ChangeFact } from "./sources.js"
import type { SkillSummary } from "./skill-index.js"

/**
 * Per-source packing: redistributes the budget between sources, calls `packContext` for each and attaches the `route`
 * explanation. A pure function: incoming hits have already passed authoritative rehydration and this module only
 * decides how much to pack, so the numbers in `route` reflect only what the caller can see.
 *
 * Each source is packed separately and shares `packContext`'s sentence trimming, deduplication and stale flags, so
 * `packContext` has no notion of sources and the `/v1` path gains no branch. Citation ids are assigned after packing;
 * conflict flags across sources are not produced.
 */

/**
 * The confirmed distilled memory behind a hit (evidence read path). Same id and text as the one returned by `GET
 * /v2/memories/{id}`.
 */
export type RoutedFactMemory = {
  readonly id: string
  readonly kind: string
  readonly text: string
  readonly valid_from?: string
  readonly valid_to?: string
  /**
   * On a knowledge item only (`selected_by: "knowledge"`): the files the caller can read that state this statement, and
   * how many independent sources they are (`docs/knowledge-layer.md`).
   */
  readonly sources?: { readonly files: number; readonly independent: number }
}

export type RoutedItem = {
  readonly entry_id: string
  readonly version_id: string
  readonly space_id?: string
  readonly title: string
  readonly text: string
  readonly citation_id: string
  readonly source: ContextSource
  readonly path?: string
  /** The URL of an entry written from a URL. Absent for files with a path. */
  readonly url?: string
  /** The source's own time, when known. */
  readonly occurred_at?: string
  /** When this version was written. */
  readonly modified_at?: string
  /** The date stated in this content itself (`recall/passage-dates.ts`), when one can be read. */
  readonly stated_date?: string
  readonly stated_date_from?: StatedDate["from"]
  readonly is_current_version?: boolean
  readonly flags?: readonly RoutedContextFlag[]
  readonly freshness?: "pending_index"
  readonly memory_kind?: string
  readonly change?: ChangeFact
  /** The distilled memory this source text supports. The source text is the evidence; this is the conclusion. */
  readonly memory?: RoutedFactMemory
  /**
   * `full`: `text` is the excerpt. `pointer`: `text` is one sentence; read the whole text by `path` (or `url`, or
   * `entry_id`) at `version_id`. Set on every item of a finished pack (`graded-detail.ts`).
   */
  readonly detail?: "full" | "pointer" | "card"
  /**
   * Why the item is here, from a fixed vocabulary (`SELECTION_REASONS`; the number is the planner need or task clause,
   * 1-based). Never contains task text.
   */
  readonly selected_by?: string
  /** Current-state tasks: a newer item on the same topic is in the pack, under this citation id. */
  readonly newer_source?: string
  /** In-process only, never serialized: the passage a full item the budget bought was cut from (`graded-detail.ts`). */
  readonly [WHOLE_TEXT]?: string
}

/**
 * Values of `selected_by`. `task`: whole-task retrieval; `clause:N` / `need:N`: the Nth task clause or planner need;
 * `coverage:N`: the `deep` fill pass for need N; `named_file`: a file named in the task; `suggested_file`: a file the
 * planner suggested (it passed the floor); `recent_change`: the change feed; `standing`: a standing rule or preference;
 * `fresh_buffer`: written but not yet indexed; `skill_index`, `agent_profile`; `whole_table` / `computed_table`: an
 * aggregate question's whole table or server-computed result; `knowledge`: a task passage packed as the document fact
 * that covers it (`knowledge-facts.ts`): `text` is the fact's quote, `memory` its statement with source counts;
 * `position`: a passage at the place the task names in a document ("chapter 4", 「第二段」; `positional.ts`).
 */
export const SELECTION_REASONS = [
  "task", "clause", "need", "coverage", "named_file", "suggested_file", "recent_change", "standing", "fresh_buffer",
  "skill_index", "agent_profile", "whole_table", "computed_table", "knowledge", "position",
] as const

export type RouteSourceReport = {
  readonly source: ContextSource
  readonly budget: number
  readonly used: number
  readonly picked: number
  readonly omitted: number
  readonly why: string
}

export type RoutedContext = {
  readonly memory_view_etag?: string
  readonly memory_view?: { readonly sections: readonly MemoryContextSection[] }
  /** The reader's memories that apply to this task and are not in the view (`TaskMemoryInput`). */
  readonly memory_for_task?: { readonly sections: readonly MemoryContextSection[] }
  readonly items: readonly RoutedItem[]
  readonly route: {
    readonly purpose: ContextPlan["purpose"]
    readonly tier: ContextPlan["tier"]
    readonly rules_fired: readonly string[]
    readonly sources: readonly RouteSourceReport[]
    readonly unused_tokens: number
  }
  readonly tokens_used: number
  readonly budget_tokens: number
  readonly tokenizer: typeof CONTEXT_TOKENIZER
  readonly omitted: { readonly count: number; readonly max_score: number | null }
  readonly scope_used: { readonly space_ids: readonly string[] }
  readonly partial: boolean
}

/**
 * The reader's memories that apply to this task (`recall/applicable-memory-read.ts`), strongest first. Unlike the view
 * they depend on the task, so they are a block of their own and the view stays a stable prefix. A memory already in the
 * view is left out (the caller has it); the rest go in after the view, as many as the memory budget holds, and they
 * count as relevant demand, so the memory source may take budget other sources leave unused.
 */
export type TaskMemoryInput = {
  readonly sections: readonly MemoryContextSection[]
  /** Chosen without the dense channel (the `fast` tier, or no embedding): reported in `route.rules_fired`. */
  readonly lexicalOnly: boolean
}

export type MemoryViewInput = {
  readonly sections: readonly MemoryContextSection[]
  readonly etag: string
  /** The request's `have_memory_etag` matched: the caller already holds this view and it is not sent. */
  readonly unchanged: boolean
}

/**
 * The whole-table form of a table: `hit` is the chunk replaced by the whole table (the table's first chunk among the
 * hits) and `covers` is all of the table's chunks among the hits.
 */
export type WholeSheetOption = {
  readonly hit: ChunkHit
  readonly covers: ReadonlySet<string>
}

/**
 * An aggregate the server computed over the whole table (`tables/aggregate.ts`). It is a separate evidence item: it
 * bypasses `packContext`, goes in or out whole and leads its source. `hit` is the table's first chunk among the hits:
 * the aggregate follows it into the same source and cites the same entry and version.
 */
export type ComputedTableOption = {
  readonly hit: ChunkHit
  /** Summary plus detail (matched rows, per-group numbers). */
  readonly full: string
  /** Summary only. Used when the detailed form does not fit, so the result is always present. */
  readonly brief: string
}

export type AssembleInput = {
  readonly plan: ContextPlan
  readonly task: string
  readonly packId: string
  /** Authorized hits, including table projections. */
  readonly hits: readonly ChunkHit[]
  /** Chunks from task retrieval: `knowledge` and task-matched memories come only from these. */
  readonly taskChunkIds: ReadonlySet<string>
  /** Chunks nominated by path or by changes. They did not pass the selection floor and are judged by score here. */
  readonly pinnedChunkIds: ReadonlySet<string>
  /** Entries nominated by the path source. */
  readonly namedEntryIds: ReadonlySet<string>
  readonly changes: ReadonlyMap<string, ChangeFact>
  /** Skill entry chunk to its summary. These chunks appear only in the index; their text is not returned. */
  readonly skills: ReadonlyMap<string, SkillSummary>
  readonly profileChunkIds: ReadonlySet<string>
  readonly fresh: readonly FreshTextHit[]
  readonly paths: ReadonlyMap<string, EntryPath>
  /** Entry to source URL (`entries/entry-urls.ts`). None when omitted. */
  readonly urls?: ReadonlyMap<string, string>
  /** Version to the times of its content (`entries/entry-times.ts`). None when omitted. */
  readonly times?: ReadonlyMap<string, PassageTimes>
  /**
   * The date stated in a returned text itself (`recall/passage-dates.ts`). None when omitted. Must be deterministic:
   * metering calls it repeatedly.
   */
  readonly statedDates?: (entryId: string, versionId: string, text: string) => StatedDate | undefined
  readonly memoryView: MemoryViewInput | undefined
  /** Memories that apply to the task (`memory_for_task`). Absent: no block and no rule. */
  readonly taskMemory?: TaskMemoryInput | undefined
  /**
   * Tables that may be given whole for aggregate questions (`recall/table-evidence.ts`). `hits` holds the
   * rows narrowed by the question; whether to give the whole table is decided here because it depends on the source's
   * budget after redistribution (`chooseWholeSheets`). When omitted, the narrowed rows are used.
   */
  readonly wholeSheets?: readonly WholeSheetOption[]
  /**
   * Computed table aggregates. Whether to include detail is decided here (`chooseComputed`), also because it depends on
   * the source's budget after redistribution.
   */
  readonly computedTables?: readonly ComputedTableOption[]
  /** Reasons an aggregate was not computed (fixed words, no task text); they go into `route.rules_fired` unchanged. */
  readonly computedTableRules?: readonly string[]
  readonly rerankMinScore: number | undefined
  /**
   * `false`: scores are not calibrated relevance (`/v1` also reports `partial`), so the floor is not applied by score.
   */
  readonly rerankApplied: boolean
  /** Number of candidates the selection floor already removed; those chunks never reach this module. */
  readonly floorRemoved: number
  readonly partial: boolean
  readonly ledger: EvidenceLedger | undefined
  /**
   * Chunk id to the distilled memory the chunk carries (evidence read path, chosen by `carriedFactMemories`). Only hits
   * in this map get a `memory` on their item; when omitted, items are unchanged.
   */
  readonly factMemories?: ReadonlyMap<string, RoutedFactMemory>
  /**
   * Carried memories that are no longer current (`valid_to` has passed, for example a later value of the same
   * attribute). The item is still given, with a `stale` flag. This module has no clock, so the caller decides what has
   * passed.
   */
  readonly endedMemoryIds?: ReadonlySet<string>
  /**
   * Knowledge items (`knowledge-facts.ts`): chunk id to the document fact its hit was narrowed to. The item carrying
   * that fact gets `selected_by: "knowledge"` and the fact's source counts on its `memory`. Absent: none.
   */
  readonly knowledgeMarks?: ReadonlyMap<string, import("./knowledge-facts.js").KnowledgeMark>
  /**
   * With `detail: "card"`: Entry id to its card (`graded-detail.ts`), read for the packed, authorized Entries only.
   * Omitted otherwise, and never read under `graded` or `full`.
   */
  readonly cards?: ReadonlyMap<string, EntryCard>
  /**
   * When a source cannot fit a single item under the per-entry share, packs it again without the share (`packSource`).
   * The context router passes `true` only when `MIRABASE_CONTEXT_ENTRY_SHARE_LIFT=on` (`entry-share-lift.ts`); when
   * omitted, packing is unchanged.
   */
  readonly entryShareLift?: boolean
  /**
   * Entry to the other entries in the same Space, readable by the caller, whose current content is byte-for-byte
   * identical (`recall/entry-duplicates.ts`). An item of that version gets one more flag, `duplicate`, counted in
   * `tokens_used` like other flags. Absent means none (`/v2/retrieval/answer` does not pass it).
   */
  readonly duplicates?: ReadonlyMap<string, EntryDuplicates>
  /** Chunk id to its `selected_by` value (route-context). Absent: the source's default reason. */
  readonly selectedBy?: ReadonlyMap<string, string>
  /**
   * The task names a place in a document that is certainly the one meant (`positionPass` in route-context): the
   * entry of the chunks selected by `position` may fill its source, and its passage keeps its beginning. Absent: those
   * chunks are packed like any hit.
   */
  readonly placeFillsSource?: boolean
}

/**
 * Same order of magnitude as the room `packContext` reserves for later candidates. Demand is an estimate; the real
 * limit is measured on the actual shape.
 */
const ITEM_SLACK_TOKENS = 24

const SERIALIZATION_SLACK_TOKENS = 4

/**
 * Maximum share of its source's budget after redistribution that a whole table, together with what is already taken,
 * may use; the rest is left for other material.
 */
const WHOLE_SHEET_SHARE = 0.85

/**
 * Maximum share of its source's budget after redistribution that a computed aggregate with detail (matched rows),
 * together with what precedes it, may use. Beyond that only the summary is given.
 */
const COMPUTED_DETAIL_SHARE = 0.5

/** Sources a computed aggregate can enter: it goes to the source its table's hit chunk falls in. */
const COMPUTED_SOURCES: readonly ContextSource[] = ["files", "changes", "knowledge"]

/**
 * The aggregates decided on: items per source, the budget they take (an estimate with slack) and the number omitted
 * because not even the summary fit.
 */
type Computed = {
  readonly items: Record<ContextSource, RoutedItem[]>
  readonly tokens: Record<ContextSource, number>
  readonly dropped: Record<ContextSource, number>
  readonly offered: number
}

/**
 * Packing input once the whole tables are decided. These entries may fill their source and are not bound by the 40%
 * per-entry share.
 */
type Assembling = AssembleInput & { readonly wholeTableEntries: ReadonlySet<string> }

/**
 * Share of a source's budget one entry may take. Retrieved entries keep the 0.4 of `/v1` so that one long text cannot
 * fill the source. Named files and profiles are what the caller asked for and have no cap.
 */
const ENTRY_SHARE: Readonly<Partial<Record<ContextSource, number>>> = { agent_profile: 1, memory: 1, files: 1 }

/** `changesBelowFloor`: recent changes the floor kept out (reported on the `changes` source, not on knowledge). */
type Partition = { readonly hits: Record<ContextSource, ChunkHit[]>; belowFloor: number; belowFloorScore: number | null; changesBelowFloor: number }

function emptySources<T>(value: () => T): Record<ContextSource, T> {
  return {
    memory: value(), agent_profile: value(), skills: value(), files: value(), changes: value(), knowledge: value(),
  }
}

/**
 * The relevance floor: `fast` uses `ftsMatch` coverage, other tiers use `rerankMinScore`, and a real lexical match
 * always passes.
 */
function relevant(input: AssembleInput, hit: ChunkHit): boolean {
  if (hit.ftsMatch === true) return true
  if (!input.plan.semantic) return false
  if (!input.rerankApplied || !input.pinnedChunkIds.has(hit.chunk_id)) return true
  return input.rerankMinScore === undefined || hit.score >= input.rerankMinScore
}

/**
 * The floor for a recent change: a lexical match of the task; on `fast`, also a chunk the task's own lexical search
 * found (it shares task terms but fell under the coverage floor, the only relevance signal `fast` has; an aggregate
 * question over a just-written table reaches its table this way); on tiers with a model, a rerank score at or above
 * the floor. Without rerank scores there is no evidence of relevance, so it stays out.
 */
function changeRelevant(input: AssembleInput, hit: ChunkHit): boolean {
  if (hit.ftsMatch === true) return true
  if (!input.plan.semantic) return input.taskChunkIds.has(hit.chunk_id)
  if (!input.rerankApplied) return false
  return input.rerankMinScore === undefined || hit.score >= input.rerankMinScore
}

/**
 * A chunk goes to one source only, so a file never takes budget in two places. `heldTask`: the task memories given as
 * their own block (`budgetsOf`), whose entries are not packed again as items.
 */
function partition(input: AssembleInput, heldTask: readonly MemoryContextSection[] = offeredTaskMemories(input)): Partition {
  const result: Partition = { hits: emptySources<ChunkHit[]>(() => []), belowFloor: input.floorRemoved, belowFloorScore: null, changesBelowFloor: 0 }
  // A memory entry in the view or given for the task is not packed again as an item.
  const viewEntries = new Set([...(input.memoryView?.sections ?? []), ...heldTask].flatMap((section) => section.source_ref.entry_id ?? []))
  const freshEntries = new Set(input.fresh.filter(freshHitPacked).map((hit) => hit.entryId))
  const fromTask = (hit: ChunkHit): boolean => input.taskChunkIds.has(hit.chunk_id) && relevant(input, hit)
  const knowledgeEntries = new Set(input.hits.filter((hit) => fromTask(hit) && hit.context?.memoryKind == null).map((hit) => hit.entry_id))
  const taken = new Set<string>()
  const take = (source: ContextSource, hit: ChunkHit): void => {
    if (input.plan.sources.has(source) && !taken.has(hit.chunk_id)) {
      taken.add(hit.chunk_id)
      result.hits[source].push(hit)
    }
  }
  for (const hit of input.hits) {
    if (input.skills.has(hit.chunk_id)) take("skills", hit)
    else if (input.profileChunkIds.has(hit.chunk_id)) take("agent_profile", hit)
    // Skill file text is served only through the `skills` index, even when task retrieval finds it. An entry in the
    // fresh buffer is the latest version, and the newer one is kept. A task record (a file below a `.mirabase/tasks/`
    // directory, at the Space root or inside a member's write root) is a system file too and is no source here.
    else if (hit.source_type !== "agent_profile" && !systemFile(input.paths.get(hit.entry_id)) && !freshEntries.has(hit.entry_id)) {
      if (hit.context?.memoryKind != null) {
        if (fromTask(hit) && !viewEntries.has(hit.entry_id)) take("memory", hit)
      // Titles are indexed too, so a named file is almost always a lexical hit as well. The caller named it, so it
      // belongs in `files`.
      } else if (input.namedEntryIds.has(hit.entry_id) && input.pinnedChunkIds.has(hit.chunk_id)) take("files", hit)
      else if (fromTask(hit)) take("knowledge", hit)
      else if (input.changes.has(hit.entry_id) && input.pinnedChunkIds.has(hit.chunk_id)) {
        // Recent changes pass the relevance floor like task hits do, except in an audit, where "what changed" is the
        // task. Before 2026-11-29 they skipped it, and in a freshly filled Space every file is a recent change.
        if (knowledgeEntries.has(hit.entry_id)) continue
        if (input.plan.purpose === "audit" || changeRelevant(input, hit)) take("changes", hit)
        else {
          result.changesBelowFloor += 1
          result.belowFloorScore = Math.max(result.belowFloorScore ?? hit.score, hit.score)
        }
      } else if (input.taskChunkIds.has(hit.chunk_id)) {
        // Hits below the floor stay out of the pack, as in `/v1`.
        result.belowFloor += 1
        result.belowFloorScore = Math.max(result.belowFloorScore ?? hit.score, hit.score)
      }
    }
  }
  return result
}

function factMemoryOf(input: AssembleInput, hit: ChunkHit): RoutedFactMemory | undefined {
  return input.factMemories?.get(hit.chunk_id)
}

function estimate(input: AssembleInput, source: ContextSource, hit: ChunkHit): number {
  const memory = factMemoryOf(input, hit)
  return itemTokens(input.plan, {
    entry_id: hit.entry_id, version_id: hit.version_id, ...spaceOf(hit.space_id), title: hit.title ?? "", text: hit.text,
    citation_id: "c1", source, ...pathOf(input.paths.get(hit.entry_id)), ...urlOf(input.urls?.get(hit.entry_id)),
    ...passageTimeFields(input.times?.get(hit.version_id)),
    ...statedDateFields(input.statedDates?.(hit.entry_id, hit.version_id, hit.text)),
    ...(memory === undefined ? {} : { memory }),
  }) + ITEM_SLACK_TOKENS
}

/** Files of the system, not user material: below `/.mirabase/`, or a task record at any depth (`EntryPath.taskRecord`). */
function systemFile(path: EntryPath | undefined): boolean {
  return path?.underSystemRoot === true || path?.taskRecord === true
}

function skillItemOf(hit: ChunkHit, summary: SkillSummary, paths: AssembleInput["paths"]): RoutedItem {
  return {
    entry_id: hit.entry_id, version_id: hit.version_id, ...spaceOf(hit.space_id), title: summary.name, text: summary.description,
    citation_id: "c0", source: "skills", ...pathOf(paths.get(hit.entry_id)), detail: "full", selected_by: "skill_index",
  }
}

function spaceOf(spaceId: string | null): { readonly space_id?: string } {
  return spaceId === null ? {} : { space_id: spaceId }
}

function pathOf(entryPath: EntryPath | undefined): { readonly path?: string } {
  return entryPath === undefined ? {} : { path: entryPath.path }
}

function urlOf(url: string | undefined): { readonly url?: string } {
  return url === undefined ? {} : { url }
}

function freshItemOf(hit: FreshTextHit, paths: AssembleInput["paths"], times: AssembleInput["times"], statedDates: AssembleInput["statedDates"]): RoutedItem {
  return {
    entry_id: hit.entryId, version_id: hit.versionId, space_id: hit.spaceId, title: hit.title, text: hit.text,
    citation_id: "c0", source: "knowledge", ...pathOf(paths.get(hit.entryId)), ...passageTimeFields(times?.get(hit.versionId)),
    ...statedDateFields(statedDates?.(hit.entryId, hit.versionId, hit.text)),
    freshness: hit.freshness, detail: "full", selected_by: "fresh_buffer",
  }
}

/**
 * Identical shapes are not recounted (`countContextTokensMemoized`): demand estimation tokenizes every candidate's
 * text, and the next request mostly sees the same chunks.
 */
function tokensOf(value: unknown): number {
  return countContextTokensMemoized(JSON.stringify(value))
}

/**
 * The shape measured against the budget (`plan.metering`): by default the item's JSON; with `compact`, its block in the
 * compact text (`compact-render.ts`). A block depends only on its own item, so per-item metering agrees with rendering
 * the whole text. A block measured inside a JSON array costs a few extra tokens for quotes and escapes, which serve as
 * slack.
 */
function meteredShape(plan: Pick<ContextPlan, "metering">, item: RoutedItem): unknown {
  return plan.metering === "compact" ? compactItemBlock(item) : item
}

function itemTokens(plan: Pick<ContextPlan, "metering">, item: RoutedItem): number {
  return tokensOf(meteredShape(plan, item))
}

function viewTokensOf(plan: Pick<ContextPlan, "metering">, sections: readonly MemoryContextSection[]): number {
  if (sections.length === 0) return 0
  return plan.metering === "compact" ? countContextTokensMemoized(compactMemoryBlock(sections)) : tokensOf(sections)
}

function taskMemoryTokensOf(plan: Pick<ContextPlan, "metering">, sections: readonly MemoryContextSection[]): number {
  if (sections.length === 0) return 0
  return plan.metering === "compact" ? countContextTokensMemoized(compactTaskMemoryBlock(sections)) : tokensOf(sections)
}

/** The memory a section states: the account memory, or the memory entry. */
function memoryKeyOf(section: MemoryContextSection): string | undefined {
  return section.source_ref.memory_id ?? section.source_ref.entry_id
}

/** Task memories not already in the view, whether the view is sent now or the caller holds it (`unchanged`). */
function offeredTaskMemories(input: Pick<AssembleInput, "memoryView" | "taskMemory">): readonly MemoryContextSection[] {
  const sections = input.taskMemory?.sections ?? []
  if (sections.length === 0) return sections
  const inView = new Set((input.memoryView?.sections ?? []).flatMap((section) => memoryKeyOf(section) ?? []))
  return sections.filter((section) => { const key = memoryKeyOf(section); return key === undefined || !inView.has(key) })
}

/** The strongest task memories whose block fits in `room` tokens. */
function fitTaskMemories(plan: Pick<ContextPlan, "metering">, sections: readonly MemoryContextSection[], room: number): readonly MemoryContextSection[] {
  for (let count = sections.length; count > 0; count -= 1) {
    const kept = sections.slice(0, count)
    if (taskMemoryTokensOf(plan, kept) <= room) return kept
  }
  return []
}

type SlicedItem = { readonly item: RoutedItem; readonly packedCitation?: string }

type SourcePack = {
  readonly items: readonly SlicedItem[]
  readonly omitted: number
  readonly maxOmittedScore: number | null
  /** The single-entry share was lifted because nothing fitted under it (`packSource`). */
  readonly entryShareLifted?: boolean
  /** The leading entry was given the source's unclaimed budget because the task's hits concentrate in it (`packSource`). */
  readonly entryShareConcentrated?: boolean
  /** Tokens the packed items take, metered as the caller sees them (`packContext`'s `tokens_used` in a slice). */
  readonly used?: number
}

type FactPassage = {
  readonly entryId: string
  readonly versionId: string
  readonly sentence: string
  readonly memory: RoutedFactMemory
  /** Present when the hit is a knowledge item: the memory then carries its source counts. */
  readonly knowledge?: boolean
}

/**
 * The first sentence of each hit that carries a distilled memory. Items are matched back to hits by entry, version and
 * returned text, the same way as `servedFactsOf`, so other passages of the same file do not get the memory.
 */
function factPassagesOf(input: AssembleInput, hits: readonly ChunkHit[]): readonly FactPassage[] {
  if (input.factMemories === undefined || input.factMemories.size === 0) return []
  return contextPassages(hits.filter((hit) => factMemoryOf(input, hit) !== undefined)).flatMap(({ hit, text }) => {
    const memory = factMemoryOf(input, hit)
    const sentence = firstSentence(text)
    if (memory === undefined || sentence === "") return []
    const mark = input.knowledgeMarks?.get(hit.chunk_id)
    return [mark === undefined || mark.factId !== memory.id
      ? { entryId: hit.entry_id, versionId: hit.version_id, sentence, memory }
      : { entryId: hit.entry_id, versionId: hit.version_id, sentence, memory: { ...memory, sources: { files: mark.files, independent: mark.independent } }, knowledge: true }]
  })
}

/**
 * Whether a packed passage shows text of a chunk at the place the task names. The pack keeps one hit per entry, so the
 * reason is read from the text: the passage contains the chunk's opening, or starts inside the chunk.
 */
function showsPlacedChunk(item: ContextItem, placed: readonly ChunkHit[]): boolean {
  const opening = item.text.trimStart().slice(0, PLACED_PROBE_CHARS)
  return placed.some((hit) => {
    if (hit.entry_id !== item.entry_id || hit.version_id !== item.version_id) return false
    const head = hit.text.trimStart().slice(0, PLACED_PROBE_CHARS)
    return (head !== "" && item.text.includes(head)) || (opening !== "" && hit.text.includes(opening))
  })
}
const PLACED_PROBE_CHARS = 32

function routedItemOf(
  input: AssembleInput, source: ContextSource, hits: ReadonlyMap<string, ChunkHit>, facts: readonly FactPassage[], item: ContextItem,
  placed: readonly ChunkHit[] = [],
): RoutedItem {
  const hit = hits.get(item.entry_id)
  const change = source === "changes" ? input.changes.get(item.entry_id) : undefined
  const fact = facts.find((fact) => fact.entryId === item.entry_id && fact.versionId === item.version_id && item.text.includes(fact.sentence))
  const memory = fact?.memory
  const ended = memory !== undefined && input.endedMemoryIds?.has(memory.id) === true && !item.flags.some((flag) => flag.type === "stale")
  const duplicate = input.duplicates?.get(item.entry_id)
  const flags: readonly RoutedContextFlag[] = [
    ...item.flags,
    ...(ended ? [{ type: "stale" } as const] : []),
    ...(duplicate === undefined || duplicate.versionId !== item.version_id ? [] : [{ type: "duplicate" as const, duplicate_of: [...duplicate.duplicateOf] }]),
  ]
  return {
    entry_id: item.entry_id, version_id: item.version_id, ...spaceOf(hit?.space_id ?? null), title: item.title, text: item.text,
    citation_id: item.citation_id, source, ...pathOf(input.paths.get(item.entry_id)), ...urlOf(input.urls?.get(item.entry_id)),
    ...passageTimeFields(input.times?.get(item.version_id)),
    ...statedDateFields(input.statedDates?.(item.entry_id, item.version_id, item.text)),
    ...(item.is_current_version ? {} : { is_current_version: false }),
    ...(flags.length === 0 ? {} : { flags }),
    ...(hit?.context?.memoryKind == null ? {} : { memory_kind: hit.context.memoryKind }),
    ...(change === undefined ? {} : { change }),
    ...(memory === undefined ? {} : { memory }),
    detail: "full", selected_by: fact?.knowledge === true ? "knowledge"
      : placed.length > 0 && showsPlacedChunk(item, placed) ? "position" : reasonOf(input, source, hit),
  }
}

const DEFAULT_REASON: Readonly<Record<ContextSource, string>> = {
  memory: "task", agent_profile: "agent_profile", skills: "skill_index", files: "named_file", changes: "recent_change", knowledge: "task",
}

function reasonOf(input: AssembleInput, source: ContextSource, hit: ChunkHit | undefined): string {
  if (hit !== undefined && "wholeTableEntries" in input && (input as Assembling).wholeTableEntries.has(hit.entry_id)) return "whole_table"
  if (source === "changes") return "recent_change"
  return (hit === undefined ? undefined : input.selectedBy?.get(hit.chunk_id)) ?? DEFAULT_REASON[source]
}

/**
 * The shape measured for the per-entry share: attachments on an item (the carried memory, the content's times) do not
 * count; see `ContextPackSlice.shareView`.
 */
function withoutAttachments(item: RoutedItem): Omit<RoutedItem, "memory" | "occurred_at" | "modified_at" | "stated_date" | "stated_date_from"> {
  const { memory: _memory, occurred_at: _occurred, modified_at: _modified, stated_date: _stated, stated_date_from: _statedFrom, ...rest } = item
  return rest
}

/**
 * One source's pack. The single-entry share (40 % for retrieved sources) keeps one long document from filling the
 * source; when the source's cap is so small that not even one item fits under that share (a 500-token budget metered
 * as JSON leaves about 70 tokens per entry, less than one item's envelope), the source would come back empty although
 * its best candidate fits the cap. Then it is packed once more with the share lifted: the best candidate, trimmed to
 * whole sentences, within the same cap. Nothing changes when anything fitted the first time. Only with
 * `entryShareLift` (`MIRABASE_CONTEXT_ENTRY_SHARE_LIFT=on`, default off): without it the source stays empty as before.
 */
function packSource(input: Assembling, source: ContextSource, hits: readonly ChunkHit[], cap: number): SourcePack {
  const share = ENTRY_SHARE[source] ?? 0.4
  const first = packSourceWith(input, source, hits, cap, share)
  if (input.entryShareLift === true && first.items.length === 0 && hits.length > 0 && cap > 0 && share < 1) {
    const lifted = packSourceWith(input, source, hits, cap, 1)
    return lifted.items.length > 0 ? { ...lifted, entryShareLifted: true } : first
  }
  return withConcentratedShare(input, source, hits, cap, share, first)
}

/** Leading hits of a source that, all in one entry, show that the task is about that entry (`concentratedEntry`). */
export const CONCENTRATED_HITS = 3

/**
 * The entry a source's hits concentrate in: it holds the source's `CONCENTRATED_HITS` best-ranked hits, or it is the
 * only entry among them. `undefined` when another entry competes. Hits come in packing order (best first).
 */
export function concentratedEntry(hits: readonly Pick<ChunkHit, "entry_id" | "chunk_id">[]): string | undefined {
  const lead = hits[0]?.entry_id
  if (lead === undefined) return undefined
  const leading = [...new Map(hits.map((hit) => [hit.chunk_id, hit.entry_id])).values()]
  if (leading.every((entry) => entry === lead)) return lead
  return leading.length >= CONCENTRATED_HITS && leading.slice(0, CONCENTRATED_HITS).every((entry) => entry === lead) ? lead : undefined
}

/**
 * The per-entry share keeps one long document from crowding the others out of its source. When the task's hits
 * concentrate in one entry (`concentratedEntry`), nothing else competes for the room the share holds back: in a long
 * Chinese text one chunk is about a thousand tokens, so 40 % of a source holds one chunk and the entry's second-ranked
 * chunk never fits, while most of the source stays unused. Then the source is packed once more with that entry's share
 * raised by the budget the first packing left unclaimed; the other entries' room is what it was. Kept only when the
 * entry gained text. Retrieved sources only (the others have no share), and not for an entry that already fills its
 * source (a whole table, a place the task names).
 */
function withConcentratedShare(input: Assembling, source: ContextSource, hits: readonly ChunkHit[], cap: number, share: number, first: SourcePack): SourcePack {
  if (share >= 1 || cap <= 0 || first.items.length === 0 || first.used === undefined) return first
  // Only what retrieval ranked counts: chunks nominated for a place the task names are ordered behind their file's best
  // hit and would make a guessed file look like the only one. A certain place already fills its source.
  const placed = (hit: ChunkHit): boolean => input.selectedBy?.get(hit.chunk_id) === "position"
  const lead = concentratedEntry(hits.filter((hit) => !placed(hit)))
  if (lead === undefined || input.wholeTableEntries.has(lead) || (input.placeFillsSource === true && hits.some((hit) => hit.entry_id === lead && placed(hit)))) return first
  const unclaimed = cap - first.used
  if (unclaimed <= ITEM_SLACK_TOKENS) return first
  const leadText = (pack: SourcePack): number => pack.items.reduce((total, { item }) => total + (item.entry_id === lead ? item.text.length : 0), 0)
  // The entry may take what it took plus what nobody claimed (measured as the caller sees its items, which is at least
  // what the share measures), never less than its ordinary share.
  const taken = first.items.reduce((total, { item }) => total + (item.entry_id === lead ? itemTokens(input.plan, item) : 0), 0)
  const raised = packSourceWith(input, source, hits, cap, share, { entryId: lead, share: Math.min(1, Math.max(share, (taken + unclaimed) / cap)) })
  return leadText(raised) > leadText(first) ? { ...raised, entryShareConcentrated: true } : first
}

function packSourceWith(input: Assembling, source: ContextSource, hits: readonly ChunkHit[], cap: number, entryShare: number,
  /** One entry's share raised above `entryShare` (`withConcentratedShare`). */
  raise?: { readonly entryId: string; readonly share: number }): SourcePack {
  if (hits.length === 0 || cap <= 0) {
    return { items: [], omitted: hits.length, maxOmittedScore: hits.length === 0 ? null : Math.max(...hits.map((hit) => hit.score)) }
  }
  const byEntry = new Map(hits.map((hit) => [hit.entry_id, hit]))
  // Chunks at a place the task names (`positional.ts`). When the document is certainly the one meant
  // (`placeFillsSource`), its entry may fill the source like a table given whole, and a passage that does not fit keeps
  // its beginning (the task's words name the place, not the sentence that answers). Without such chunks nothing here
  // differs.
  const placed = hits.filter((hit) => input.selectedBy?.get(hit.chunk_id) === "position")
  const filling = input.placeFillsSource === true ? placed : []
  const placedEntries = new Set(filling.map((hit) => hit.entry_id))
  const placedIds = new Set(filling.map((hit) => hit.chunk_id))
  const facts = factPassagesOf(input, hits)
  const kind = source === "memory" ? "memory" : source === "agent_profile" ? "agent_profile" : "passages"
  const request: ContextRequest = { task: input.task, budget_tokens: cap, include: [kind] }
  const packed: ContextResponse = packContext(request, hits, input.partial, input.ledger, {
    slice: {
      entryShare,
      ...(input.wholeTableEntries.size === 0 && placedEntries.size === 0 && raise === undefined
        ? {}
        : { entryShareOf: (entryId: string) => input.wholeTableEntries.has(entryId) || placedEntries.has(entryId) ? 1
          : entryId === raise?.entryId ? raise.share : undefined }),
      memoryShare: 1,
      // When a passage does not fit, the sentences most relevant to the task are kept; a hit that carries a distilled
      // memory is matched back by its first sentence and keeps the beginning.
      focus: { query: input.task, keepHead: (hit: ChunkHit) => hit.projection?.kind === "fact" || factMemoryOf(input, hit) !== undefined || placedIds.has(hit.chunk_id) },
      itemView: (item) => meteredShape(input.plan, routedItemOf(input, source, byEntry, facts, item, placed)),
      // Carried memories and times do not count toward the per-entry share. Do not remove: a one-sentence item would
      // not fit because its envelope grew. With neither present the two shapes are identical and metering is unchanged.
      ...(facts.length === 0 && input.times === undefined
        ? {}
        : { shareView: (item: ContextItem) => meteredShape(input.plan, withoutAttachments(routedItemOf(input, source, byEntry, facts, item, placed))) }),
    },
  })
  const contextItems = [...packed.items, ...(packed.memory ?? []), ...(packed.agent_profile ?? [])]
  return {
    items: contextItems.map((item) => ({ item: routedItemOf(input, source, byEntry, facts, item, placed), packedCitation: item.citation_id })),
    omitted: packed.omitted.count,
    maxOmittedScore: packed.omitted.max_score,
    used: packed.tokens_used,
  }
}

/** Index and fresh-buffer items go in or out whole: one that does not fit is skipped, never trimmed. */
function fitWhole(plan: Pick<ContextPlan, "metering">, items: readonly RoutedItem[], cap: number): { readonly kept: readonly RoutedItem[]; readonly omitted: number } {
  const kept: RoutedItem[] = []
  let used = 0
  for (const item of items) {
    const size = itemTokens(plan, item)
    if (used + size <= cap) {
      kept.push(item)
      used += size
    }
  }
  return { kept, omitted: items.length - kept.length }
}

function demandOf(values: readonly number[], relevantValues: readonly number[]): SourceDemand {
  const sum = (list: readonly number[]): number => list.reduce((total, value) => total + value, 0)
  return { total: sum(values), relevant: sum(relevantValues) }
}

function demands(input: AssembleInput, split: Partition, skillItems: readonly RoutedItem[], freshItems: readonly RoutedItem[], viewTokens: number, taskMemoryTokens: number): Record<ContextSource, SourceDemand> {
  const of = (source: ContextSource): SourceDemand => {
    // Each hit is estimated once: estimation tokenizes the text and is the largest cost outside packing when there are
    // many candidates.
    const sized = split.hits[source].map((hit) => ({ hit, tokens: estimate(input, source, hit) }))
    return demandOf(sized.map(({ tokens }) => tokens), sized.flatMap(({ hit, tokens }) => relevant(input, hit) ? [tokens] : []))
  }
  const memory = of("memory")
  const knowledge = of("knowledge")
  const freshTokens = freshItems.reduce((total, item) => total + itemTokens(input.plan, item), 0)
  // The memory view is deterministic: its size depends only on the base budget and takes no redistributed budget, or
  // its ETag would change with other sources. Task memories passed their floor, so they are relevant demand.
  const blocks = viewTokens + taskMemoryTokens
  return {
    memory: { total: memory.total + blocks, relevant: memory.relevant + blocks },
    agent_profile: of("agent_profile"),
    // The skill index ignores task relevance and gets only its base budget.
    skills: { total: skillItems.reduce((total, item) => total + itemTokens(input.plan, item), 0), relevant: 0 },
    files: of("files"),
    changes: of("changes"),
    knowledge: { total: knowledge.total + freshTokens, relevant: knowledge.relevant + freshTokens },
  }
}

function whyOf(options: {
  readonly source: ContextSource
  readonly input: AssembleInput
  readonly used: number
  readonly omitted: number
  readonly reflowed: boolean
  readonly belowFloor: number
  readonly changesBelowFloor: number
}): string {
  const { source, input, used, omitted, reflowed, belowFloor, changesBelowFloor } = options
  const floored = source === "knowledge" ? belowFloor : source === "changes" ? changesBelowFloor : 0
  if (source === "memory" && input.memoryView?.unchanged === true && used === 0) return "memory_view_unchanged"
  if (omitted > floored) return used === 0 ? "budget_too_small" : "budget_exhausted"
  if (used === 0) {
    if (floored > 0) return "below_relevance_floor"
    if (source === "files" && input.plan.namedFiles.length === 0) return "no_file_named_in_task"
    return "no_candidates"
  }
  return reflowed ? "filled_with_reflow" : "filled"
}

function sorted(values: Iterable<string>): readonly string[] {
  return [...values].toSorted()
}

/** After an item is removed, conflict flags on other items that point to it must go too. */
function withoutCitation(items: readonly RoutedItem[], citationId: string): RoutedItem[] {
  return items.map((item) => {
    const dangling = item.newer_source === citationId
    const flags = item.flags?.filter((flag) => flag.type !== "conflict" || flag.citation_id !== citationId)
    if (!dangling && (flags === undefined || flags.length === item.flags?.length)) return item
    const { flags: _flags, newer_source: newer, ...rest } = item
    return { ...rest, ...(dangling || newer === undefined ? {} : { newer_source: newer }), ...(flags === undefined || flags.length === 0 ? {} : { flags }) }
  })
}

/**
 * Removes the last item until the whole response fits the budget. Only reached when `scope_used` lists many Spaces. A
 * few tokens of slack are kept: after schema validation the key order may differ, which changes the token count by one
 * or two.
 */
function fitResponse(build: (items: readonly RoutedItem[], withView: boolean) => RoutedContext, items: readonly RoutedItem[]): RoutedContext {
  let kept = [...items]
  let withView = true
  let response = build(kept, withView)
  while (response.tokens_used + SERIALIZATION_SLACK_TOKENS > response.budget_tokens && (kept.length > 0 || withView)) {
    const removed = kept.at(-1)
    if (removed === undefined) withView = false
    else kept = withoutCitation(kept.slice(0, -1), removed.citation_id)
    response = build(kept, withView)
  }
  return response
}

/**
 * Same algorithm as `measure`: `tokens_used` is itself part of the counted text and is iterated to a fixed point. Only
 * that trailing number differs between rounds, so a meter that recounts only the changed part is used (`count`, equal
 * to a full recount).
 */
function measured(response: RoutedContext, packId: string, count: ContextTokenMeter, metering: ContextPlan["metering"] = "json"): RoutedContext {
  // Compact metering measures the text itself, which does not contain `tokens_used`, so no iteration is needed.
  if (metering === "compact") return { ...response, tokens_used: count(renderCompactContext(response)) }
  let tokens = 0
  for (let iteration = 0; iteration < 8; iteration++) {
    const next = count(JSON.stringify({ pack_id: packId, ...response, tokens_used: tokens }))
    if (next <= tokens) return { ...response, tokens_used: tokens }
    tokens = next
  }
  return { ...response, tokens_used: tokens }
}

/**
 * Assigns citation ids. There are no conflicts across sources, since the two sides are not in one pack. When an item is
 * removed, flags that point to it disappear with it.
 */
function numbered(perSource: Readonly<Record<ContextSource, readonly SlicedItem[]>>): RoutedItem[] {
  const ordered: RoutedItem[] = []
  for (const source of ITEM_ORDER) {
    const items = perSource[source]
    const mapping = new Map(items.flatMap(({ packedCitation }, index) =>
      packedCitation === undefined ? [] : [[packedCitation, `c${String(ordered.length + index + 1)}`] as const]))
    for (const { item } of items) {
      const flags = item.flags?.flatMap((flag): RoutedContextFlag[] => {
        if (flag.type !== "conflict") return [flag]
        const citation = mapping.get(flag.citation_id)
        return citation === undefined ? [] : [{ ...flag, citation_id: citation }]
      })
      const { flags: _flags, ...rest } = item
      ordered.push({ ...rest, citation_id: `c${String(ordered.length + 1)}`, ...(flags === undefined || flags.length === 0 ? {} : { flags }) })
    }
  }
  return ordered
}

function overBudget(items: readonly RoutedItem[], caps: SourceTable, usedBy: (items: readonly RoutedItem[], source: ContextSource) => number): ContextSource | undefined {
  return CONTEXT_SOURCES.find((source) => items.some((item) => item.source === source) && usedBy(items, source) > caps[source])
}

type Budgeting = {
  readonly split: Partition
  readonly deliveredView: readonly MemoryContextSection[]
  /** Task memories that fit after the view (`fitTaskMemories`). */
  readonly deliveredTask: readonly MemoryContextSection[]
  /** Task memories offered, before fitting. */
  readonly offeredTask: number
  /** Tokens of both memory blocks (the view and the task memories): they enter the memory source before its items. */
  readonly viewTokens: number
  readonly skillItems: readonly RoutedItem[]
  readonly freshItems: readonly RoutedItem[]
  readonly caps: SourceTable
}

const NOTHING_RESERVED: Readonly<Record<ContextSource, number>> = emptySources<number>(() => 0)

/**
 * Partitions by source, estimates demand and redistributes: the limit each source may use. `reserved` is what computed
 * aggregates already take. A source in `unbounded` is redistributed as if its demand were unlimited, which gives the
 * most it could get (what other sources leave unused and nobody else wants); used only for the trial runs of
 * `chooseComputed` and `chooseWholeSheets`.
 */
function budgetsOf(input: AssembleInput, reserved: Readonly<Record<ContextSource, number>> = NOTHING_RESERVED, unbounded: ReadonlySet<ContextSource> = new Set()): Budgeting {
  const offered = input.plan.sources.has("memory") ? offeredTaskMemories(input) : []
  // A task memory's entry stays out of the items only if the memory is delivered: one that does not fit goes back among
  // the items and the budget is worked out again. Each round keeps a shorter prefix of the offered memories, so it ends;
  // the first round is the last whenever they all fit.
  for (let held = offered; ;) {
    const budgeting = budgetsHolding(input, held, reserved, unbounded)
    if (budgeting.deliveredTask.length === held.length) return { ...budgeting, offeredTask: offered.length }
    held = budgeting.deliveredTask
  }
}

function budgetsHolding(
  input: AssembleInput,
  held: readonly MemoryContextSection[],
  reserved: Readonly<Record<ContextSource, number>>,
  unbounded: ReadonlySet<ContextSource>,
): Omit<Budgeting, "offeredTask"> {
  const { plan, memoryView } = input
  const split = partition(input, held)
  const deliveredView = memoryView === undefined || memoryView.unchanged ? [] : memoryView.sections
  const viewTokens = viewTokensOf(plan, deliveredView)
  const skillItems = split.hits.skills.flatMap((hit) => {
    const summary = input.skills.get(hit.chunk_id)
    return summary === undefined ? [] : [skillItemOf(hit, summary, input.paths)]
  })
  const freshItems = plan.sources.has("knowledge") ? input.fresh.filter(freshHitPacked).map((hit) => freshItemOf(hit, input.paths, input.times, input.statedDates)) : []
  const demand = demands(input, split, skillItems, freshItems, viewTokens, taskMemoryTokensOf(plan, held))
  // Computed aggregates take their budget first. They passed the relevance floor (the table's hit chunk is in this
  // source), so both numbers are increased.
  for (const source of CONTEXT_SOURCES) {
    if (reserved[source] > 0) demand[source] = { total: demand[source].total + reserved[source], relevant: demand[source].relevant + reserved[source] }
  }
  for (const source of unbounded) demand[source] = { total: plan.budgetTokens, relevant: plan.budgetTokens }
  const caps = reflowBudgets(plan, demand)
  const deliveredTask = fitTaskMemories(plan, held, caps.memory - reserved.memory - viewTokens)
  return {
    split, deliveredView, deliveredTask, viewTokens: viewTokens + taskMemoryTokensOf(plan, deliveredTask),
    skillItems, freshItems, caps,
  }
}

/**
 * Swaps in the chosen whole tables: the first chunk becomes the whole table and the table's other chunks are dropped.
 * Whole tables go first; placed later, earlier material would take the budget.
 */
function withWholeSheets(hits: readonly ChunkHit[], chosen: readonly WholeSheetOption[]): ChunkHit[] {
  const replacement = new Map(chosen.map((option) => [option.hit.chunk_id, option.hit]))
  const covered = new Set(chosen.flatMap((option) => [...option.covers].filter((chunkId) => !replacement.has(chunkId))))
  const entries = new Set(chosen.map((option) => option.hit.entry_id))
  return hits.filter((hit) => !covered.has(hit.chunk_id)).map((hit) => replacement.get(hit.chunk_id) ?? hit)
    .sort((a, b) => Number(entries.has(b.entry_id)) - Number(entries.has(a.entry_id)))
}

/**
 * Decides which tables are given whole. The test is the most the table's source could get: its base share plus what
 * other sources leave unused and nobody else wants. With the base share alone, most of the budget would sit unused when
 * the task has no memories or named files, while the table is narrowed to a few rows. Tables are judged in hit order: a
 * table is given whole only if, together with what the source has already taken, it stays within 85% of that budget.
 * The others keep their narrowed rows.
 *
 * After the choice, the real redistribution includes the whole table in the source's demand and gives the source no
 * less than the smaller of that maximum and its demand, so a chosen table always fits (it goes first and has no
 * per-entry share).
 */
function chooseWholeSheets(input: AssembleInput, reserved: Readonly<Record<ContextSource, number>>): Assembling {
  const present = new Set(input.hits.map((hit) => hit.chunk_id))
  const options = (input.wholeSheets ?? []).filter((option) => present.has(option.hit.chunk_id))
  if (options.length === 0) return { ...input, wholeTableEntries: new Set() }
  // The chunk replaced by the whole table is the same chunk as the narrowed one. Partitioning looks only at chunk
  // identity and flags, not text, so partitioning the narrowed hits tells which source it enters.
  const narrowed = partition(input)
  const sourceOf = new Map(CONTEXT_SOURCES.flatMap((source) => narrowed.hits[source].map((hit) => [hit.chunk_id, source] as const)))
  const holders = new Set(options.flatMap((option) => sourceOf.get(option.hit.chunk_id) ?? []))
  const { caps, freshItems, viewTokens } = budgetsOf(input, reserved, holders)
  // Taken first: computed aggregates lead, the memory view enters memory first and the fresh buffer enters knowledge
  // first (the same order as packing below).
  const taken = emptySources<number>(() => 0)
  for (const source of CONTEXT_SOURCES) taken[source] = reserved[source]
  taken.memory += viewTokens
  taken.knowledge += fitWhole(input.plan, freshItems, caps.knowledge - reserved.knowledge).kept.reduce((total, item) => total + itemTokens(input.plan, item), 0)
  const chosen = options.filter((option) => {
    const source = sourceOf.get(option.hit.chunk_id)
    if (source === undefined) return false
    const size = estimate(input, source, option.hit)
    if (taken[source] + size > Math.floor(caps[source] * WHOLE_SHEET_SHARE)) return false
    taken[source] += size
    return true
  })
  if (chosen.length === 0) return { ...input, wholeTableEntries: new Set() }
  return { ...input, hits: withWholeSheets(input.hits, chosen), wholeTableEntries: new Set(chosen.map((option) => option.hit.entry_id)) }
}

function computedItemOf(input: AssembleInput, source: ContextSource, hit: ChunkHit, text: string): RoutedItem {
  return {
    entry_id: hit.entry_id, version_id: hit.version_id, ...spaceOf(hit.space_id), title: hit.title ?? "", text,
    citation_id: "c0", source, ...pathOf(input.paths.get(hit.entry_id)), ...urlOf(input.urls?.get(hit.entry_id)),
    ...passageTimeFields(input.times?.get(hit.version_id)),
    ...(hit.context?.currentVersionId === hit.version_id ? {} : { is_current_version: false }),
    detail: "full", selected_by: "computed_table",
  }
}

/**
 * Decides how computed aggregates are given. The test is the same as for whole tables: the most the aggregate's source
 * could get. Aggregates are judged in hit order: the detailed form is given if, together with what is already taken, it
 * stays within half of that budget; otherwise the summary is given if it fits (a few dozen tokens); one whose summary
 * does not fit is not given and is counted in the source's `omitted`.
 *
 * Their sizes then enter the source's demand, and the real redistribution gives the source no less than the smaller of
 * that maximum and its demand. They go first and whole, so the ones decided on always fit.
 */
function chooseComputed(input: AssembleInput): Computed {
  const given = input.computedTables ?? []
  const none: Computed = { items: emptySources<RoutedItem[]>(() => []), tokens: emptySources<number>(() => 0), dropped: emptySources<number>(() => 0), offered: 0 }
  if (given.length === 0) return none
  const split = partition(input)
  const sourceOf = new Map(COMPUTED_SOURCES.flatMap((source) => split.hits[source].map((hit) => [hit.chunk_id, source] as const)))
  // The table's hit chunk entered no source: it is no longer among the hits, is below the floor, or its source is off.
  // The table is not in the pack, so the computed result is not given on its own.
  const options = given.flatMap((option) => {
    const source = sourceOf.get(option.hit.chunk_id)
    return source === undefined ? [] : [{ ...option, source }]
  })
  if (options.length === 0) return none
  const result: Computed = { ...none, offered: options.length }
  const { caps } = budgetsOf(input, NOTHING_RESERVED, new Set(options.map((option) => option.source)))
  for (const option of options) {
    const { source } = option
    const sized = (text: string): { readonly item: RoutedItem; readonly tokens: number } => {
      const item = computedItemOf(input, source, option.hit, text)
      return { item, tokens: itemTokens(input.plan, item) + ITEM_SLACK_TOKENS }
    }
    const full = sized(option.full)
    const brief = option.brief === option.full ? full : sized(option.brief)
    const pick = result.tokens[source] + full.tokens <= Math.floor(caps[source] * COMPUTED_DETAIL_SHARE) ? full
      : result.tokens[source] + brief.tokens <= caps[source] ? brief : undefined
    if (pick === undefined) { result.dropped[source] += 1; continue }
    result.items[source].push(pick.item)
    result.tokens[source] += pick.tokens
  }
  return result
}

/** Pointers added for relevant hits the budget cut, at most this many per pack. */
const MAX_CUT_POINTERS = 5

/**
 * The finishing steps on the numbered pack (`graded-detail.ts`): repeats dropped, older items marked in a current-state
 * task, detail graded, and under graded detail pointers for relevant hits the budget left out (best first, one per
 * entry, while the source stays within its budget). Citation ids are renumbered at the end.
 */
function finishItems(
  input: Assembling, split: Partition, ordered: readonly RoutedItem[], fits: (items: readonly RoutedItem[], source: ContextSource) => boolean,
): RoutedItem[] {
  const unique = withoutRepeats(ordered).items
  const marked = input.plan.time === "current" ? markSuperseded(unique, input.task, needTerms(input.task)) : unique
  if (input.plan.detail === "full") return renumbered(marked.map((item) => ({ ...item, detail: "full" as const })))
  // Cards only when requested (`detail: "card"`); under `graded` the map is not read, so the pack is unchanged.
  const cards = input.plan.detail === "card" ? input.cards : undefined
  const tableVersions = new Set(input.hits.filter((hit) => hit.evidence?.locators.some((locator) => locator.type === "table-cell") === true).map((hit) => hit.version_id))
  const graded = [...gradeDetail(input.plan, input.task, marked, (item) => tableVersions.has(item.version_id), cards)]
  const present = new Set(graded.map((item) => item.entry_id))
  // Text already in the pack (before grading): a hit `packContext` dropped as a repeat is not brought back as a pointer.
  const packedTexts = marked.map((item) => normalized(item.text))
  const cut = (["files", "knowledge"] as const)
    .flatMap((source) => split.hits[source].filter((hit) => relevant(input, hit) && hit.context?.memoryKind == null).map((hit) => ({ hit, source })))
    .toSorted((left, right) => right.hit.score - left.hit.score)
  let added = 0
  for (const { hit, source } of cut) {
    if (added >= MAX_CUT_POINTERS || pointerCount(graded) >= pointerSlots(input.plan, graded)) break
    if (present.has(hit.entry_id)) continue
    const text = normalized(hit.text)
    if (packedTexts.some((packed) => packed.includes(text) || text.includes(packed))) continue
    const pointer = asCardOrPointer({ ...cutItemOf(input, source, hit), citation_id: `c${String(graded.length + 1)}` }, input.task, cards)
    // Before the change pointers, which close the pack.
    const at = graded.findIndex((item) => item.source === "changes")
    const next = at < 0 ? [...graded, pointer] : [...graded.slice(0, at), pointer, ...graded.slice(at)]
    if (!fits(next, source)) continue
    graded.splice(0, graded.length, ...next)
    present.add(hit.entry_id)
    added += 1
  }
  return renumbered(graded)
}

function cutItemOf(input: Assembling, source: ContextSource, hit: ChunkHit): RoutedItem {
  return {
    entry_id: hit.entry_id, version_id: hit.version_id, ...spaceOf(hit.space_id), title: hit.title ?? "", text: hit.text,
    citation_id: "c0", source, ...pathOf(input.paths.get(hit.entry_id)), ...urlOf(input.urls?.get(hit.entry_id)),
    ...passageTimeFields(input.times?.get(hit.version_id)),
    ...statedDateFields(input.statedDates?.(hit.entry_id, hit.version_id, hit.text)),
    ...(hit.context?.currentVersionId === undefined || hit.context.currentVersionId === hit.version_id ? {} : { is_current_version: false }),
    ...duplicateFlagOf(input, hit),
    selected_by: reasonOf(input, source, hit),
  }
}

function duplicateFlagOf(input: AssembleInput, hit: ChunkHit): { readonly flags?: readonly RoutedContextFlag[] } {
  const duplicate = input.duplicates?.get(hit.entry_id)
  return duplicate === undefined || duplicate.versionId !== hit.version_id ? {} : { flags: [{ type: "duplicate", duplicate_of: [...duplicate.duplicateOf] }] }
}

/** Citation ids in pack order, with conflict flags and `newer_source` following their targets. */
function renumbered(items: readonly RoutedItem[]): RoutedItem[] {
  const mapping = new Map(items.map((item, index) => [item.citation_id, `c${String(index + 1)}`]))
  return items.map((item, index) => {
    const flags = item.flags?.flatMap((flag): RoutedContextFlag[] => {
      if (flag.type !== "conflict") return [flag]
      const citation = mapping.get(flag.citation_id)
      return citation === undefined ? [] : [{ ...flag, citation_id: citation }]
    })
    const { flags: _flags, newer_source: newer, ...rest } = item
    const newerSource = newer === undefined ? undefined : mapping.get(newer)
    return {
      ...rest, citation_id: `c${String(index + 1)}`,
      ...(flags === undefined || flags.length === 0 ? {} : { flags }),
      ...(newerSource === undefined ? {} : { newer_source: newerSource }),
    }
  })
}

/**
 * `memory:for_task:<n>`: n task memories delivered. `memory:for_task:budget:<n>`: n more applied but did not fit.
 * `memory:for_task:lexical_only`: chosen without the dense channel.
 */
function taskMemoryRules(taskMemory: TaskMemoryInput | undefined, delivered: number, offered: number): readonly string[] {
  if (taskMemory === undefined) return []
  return [
    ...(delivered === 0 ? [] : [`memory:for_task:${String(delivered)}`]),
    ...(offered > delivered ? [`memory:for_task:budget:${String(offered - delivered)}`] : []),
    ...(taskMemory.lexicalOnly ? ["memory:for_task:lexical_only"] : []),
  ]
}

export function assembleContextPack(given: AssembleInput): RoutedContext {
  const computed = chooseComputed(given)
  const input = chooseWholeSheets(given, computed.tokens)
  const { plan, memoryView } = input
  const { split, deliveredView, deliveredTask, offeredTask, viewTokens, skillItems, freshItems, caps } = budgetsOf(input, computed.tokens)

  const skills = fitWhole(plan, skillItems, caps.skills)
  const fresh = fitWhole(plan, freshItems, caps.knowledge - computed.tokens.knowledge)
  const packs = emptySources<SourcePack>(() => ({ items: [], omitted: 0, maxOmittedScore: null }))
  for (const source of CONTEXT_SOURCES) {
    if (source === "skills") continue
    const taken = computed.tokens[source] + (source === "memory" ? viewTokens : source === "knowledge" ? fresh.kept.reduce((total, item) => total + itemTokens(plan, item), 0) : 0)
    packs[source] = packSource(input, source, split.hits[source], caps[source] - taken)
  }

  const perSource = emptySources<SlicedItem[]>(() => [])
  for (const source of CONTEXT_SOURCES) {
    // Computed aggregates lead their source: items over budget are removed from the end, so they go last.
    const first = computed.items[source].map((item) => ({ item }))
    perSource[source] = source === "skills" ? skills.kept.map((item) => ({ item }))
      : source === "knowledge" ? [...first, ...fresh.kept.map((item) => ({ item })), ...packs.knowledge.items] : [...first, ...packs[source].items]
  }
  // A source's usage is measured once for the over-budget test and once for the report, on the same text, and removing
  // an item and renumbering changes only the tail. One meter per source.
  const usedMeters = emptySources<ContextTokenMeter>(() => createContextTokenMeter())
  const responseMeter = createContextTokenMeter()
  const usedBy = (items: readonly RoutedItem[], source: ContextSource): number => {
    const mine = items.filter((item) => item.source === source)
    return (mine.length === 0 ? 0 : usedMeters[source](JSON.stringify(mine.map((item) => meteredShape(plan, item))))) + (source === "memory" ? viewTokens : 0)
  }
  // Citation ids are fixed only here, and longer numbers can exceed the budget: the source drops its last item and is
  // renumbered.
  let ordered = numbered(perSource)
  for (let over = overBudget(ordered, caps, usedBy); over !== undefined; over = overBudget(ordered, caps, usedBy)) {
    perSource[over].pop()
    ordered = numbered(perSource)
  }
  ordered = finishItems(input, split, ordered, (items, source) => usedBy(items, source) <= caps[source])
  // A mark added while finishing (`newer_source`, a duplicate flag) can lengthen an item: the source drops its last item.
  for (let over = overBudget(ordered, caps, usedBy); over !== undefined; over = overBudget(ordered, caps, usedBy)) {
    const source = over
    const last = ordered.findLastIndex((item) => item.source === source)
    const removed = ordered[last]
    if (removed === undefined) break
    ordered = renumbered(withoutCitation(ordered.filter((_, index) => index !== last), removed.citation_id))
  }

  const omittedOf = (source: ContextSource): number => computed.dropped[source] + (source === "skills" ? skills.omitted
    : source === "knowledge" ? packs.knowledge.omitted + fresh.omitted + split.belowFloor
      : source === "changes" ? packs.changes.omitted + split.changesBelowFloor : packs[source].omitted)
  const plannedCount = (source: ContextSource): number =>
    source === "skills" ? skills.kept.length : computed.items[source].length + packs[source].items.length + (source === "knowledge" ? fresh.kept.length : 0)
  // Number of aggregates delivered: they lead their sources and items are removed from the end, so the ones that remain
  // are the first ones.
  const computedDelivered = (items: readonly RoutedItem[]): number => CONTEXT_SOURCES.reduce((total, source) =>
    total + Math.min(computed.items[source].length, items.filter((item) => item.source === source).length), 0)
  const build = (items: readonly RoutedItem[], withView: boolean): RoutedContext => {
    const reports = CONTEXT_SOURCES.filter((source) => plan.sources.has(source)).map((source): RouteSourceReport => {
      const mine = items.filter((item) => item.source === source)
      const used = usedBy(items, source) - (source === "memory" && !withView ? viewTokens : 0)
      // Pointers for what the budget cut can make `mine` longer than planned; repeats dropped make it shorter.
      const omitted = Math.max(0, omittedOf(source) + plannedCount(source) - mine.length)
      return {
        source, budget: caps[source], used, picked: mine.length, omitted,
        why: whyOf({ source, input, used, omitted, reflowed: caps[source] > plan.budgets[source], belowFloor: split.belowFloor, changesBelowFloor: split.changesBelowFloor }),
      }
    })
    const omittedCount = reports.reduce((total, report) => total + report.omitted, 0)
    const scores = CONTEXT_SOURCES.flatMap((source) => packs[source].maxOmittedScore ?? [])
    if (split.belowFloorScore !== null) scores.push(split.belowFloorScore)
    const delivered = withView && deliveredView.length > 0
    // No ETag when the view is dropped: the caller would send it next time and be taken to hold the view.
    const dropped = !withView && deliveredView.length > 0
    // The task memories go and come with the view: both are the memory source's blocks.
    const forTask = withView ? deliveredTask : []
    return measured({
      ...(memoryView === undefined || dropped ? {} : { memory_view_etag: memoryView.etag }),
      ...(delivered ? { memory_view: { sections: deliveredView } } : {}),
      ...(forTask.length === 0 ? {} : { memory_for_task: { sections: forTask } }),
      items,
      route: {
        purpose: plan.purpose, tier: plan.tier, rules_fired: [
          ...plan.rulesFired,
          ...(memoryView?.unchanged === true ? ["memory:view_unchanged"] : []),
          ...taskMemoryRules(input.taskMemory, forTask.length, offeredTask),
          ...(computedDelivered(items) > 0 ? ["table_aggregate:computed"] : []),
          ...(computed.offered > computedDelivered(items) ? ["table_aggregate:not_computed:budget"] : []),
          ...(input.computedTableRules ?? []),
          ...CONTEXT_SOURCES.flatMap((source) => packs[source].entryShareLifted === true ? [`budget:entry_share_lifted:${source}`] : []),
          ...CONTEXT_SOURCES.flatMap((source) => packs[source].entryShareConcentrated === true ? [`budget:entry_share_concentrated:${source}`] : []),
        ],
        sources: reports,
        // Written at its widest first and replaced by the real value after measuring; the number can only get shorter.
        unused_tokens: plan.budgetTokens,
      },
      tokens_used: 0, budget_tokens: plan.budgetTokens, tokenizer: CONTEXT_TOKENIZER,
      omitted: { count: omittedCount, max_score: scores.length === 0 ? null : Math.max(...scores) },
      scope_used: { space_ids: sorted(new Set(items.flatMap((item) => item.space_id ?? []))) },
      partial: input.partial,
    }, input.packId, responseMeter, plan.metering)
  }
  const response = fitResponse(build, ordered)
  return { ...response, route: { ...response.route, unused_tokens: Math.max(0, plan.budgetTokens - response.tokens_used) } }
}
