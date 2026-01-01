import { createHash } from "node:crypto"

import {
  isFailedFinishReason,
  isTruncatedFinishReason,
  type ExtractionResult,
  type FactExtractor,
} from "../adapters/llm.js"
import { dropCache, dropCachePrefix, readCachePrefix, writeCache } from "../processing/meta-cache.js"
import { durableMemoryFacts } from "./content-attribution.js"
import {
  dayPrompt,
  dayPromptEventLine,
  failedExtraction,
  parseFacts,
  type DayPromptEntry,
} from "./consolidation-facts.js"
import { consolidationCacheScope, consolidationFactId } from "./consolidation-partition.js"
import type { Engine } from "../engine.js"
import { log } from "../observability/logger.js"
import {
  durableEpisodeRelations,
  remapEpisodeRelationEndpoints,
  type EpisodeRelationCandidate,
} from "./episode-relations.js"
import type { EvoEventTag } from "../memory-model/event-tags.js"
import type { MemoryFactInput } from "../memory-model/facts.js"
import { stageCacheFingerprint, type StageCacheDescriptor } from "../processing/stage-cache.js"

// The failure domain of distillation is fixed before a request is sent.
//
// 1. Packing bounds both the number of events and the serialized characters of a leaf.
// 2. A leaf of several events that cannot be parsed is split in two and retried with smaller input.
// 3. A single-event leaf that still cannot be parsed fails closed with the exact raw event id and date; nothing is
//    salvaged from a truncated object.
// 4. Successful leaves are cached by fingerprint, so the next run only repeats the leaves that failed.
//
// A day remains the publish unit: if any leaf lacks a structurally valid result, the day is not written and gets no day
// fingerprint.

export const MAX_LEAF_EVENTS = 8
// Budget of serialized characters per leaf. `eventText` caps one text at 2000 characters, so 8 dense pages reach 16k;
// larger input makes the model produce more facts and overrun the output limit.
export const MAX_LEAF_PROMPT_CHARS = 12_000
// Depth needed to split down to one event: 8 → 4 → 2 → 1. Derived from the event limit.
export const MAX_LEAF_SPLIT_DEPTH = Math.max(1, Math.ceil(Math.log2(MAX_LEAF_EVENTS)))
// Splitting one bad leaf to full depth takes at most 2^(depth+1)-1 = 15 requests; 16 leaves a margin.
const LEAF_SPLIT_REQUEST_ALLOWANCE = 16
const LEAF_REQUEST_MULTIPLIER = 2

export const EXTRACTION_SCHEMA = "memory-facts-episode-relations-v2"

const LEAF_CACHE_NAMESPACE = "consolidate-leaf"

// How often an in-flight distillation request checks for cancellation. `isCancelled` reads an in-memory flag refreshed
// by the consolidation heartbeat and does not touch the database.
const CANCEL_POLL_MS = 250

export type DurableExtractionBatch = {
  readonly facts: readonly MemoryFactInput[]
  readonly relations: readonly EpisodeRelationCandidate[]
}

export type DayExtraction =
  | { readonly kind: "extracted"; readonly batches: readonly DurableExtractionBatch[] }
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "not_configured" }

export type DayExtractionOptions = {
  readonly engine: Engine
  readonly extractor: FactExtractor
  readonly partition: string
  readonly date: string
  readonly timezone: string
  readonly entries: readonly DayPromptEntry[]
  readonly attributions: ReadonlyMap<string, EvoEventTag>
  readonly confirmedMemoryIds: ReadonlySet<string>
  readonly descriptor: StageCacheDescriptor
  readonly correction: string
  // Global distillation limit. Per-day and per-leaf concurrency both draw from this one semaphore and do not multiply.
  readonly acquireSlot: () => Promise<() => void>
  readonly isCancelled: () => boolean
}

// Packs entries into leaves: a new leaf starts when either the event count or the character budget would be exceeded.
// Source order is kept.
//
// An entry that alone exceeds the character budget still forms its own leaf: `eventText` has already truncated it, and
// cutting further would drop evidence.
export function planExtractionLeaves(
  entries: readonly DayPromptEntry[],
): readonly (readonly DayPromptEntry[])[] {
  const leaves: DayPromptEntry[][] = []
  let current: DayPromptEntry[] = []
  let currentChars = 0
  for (const entry of entries) {
    const cost = dayPromptEventLine(entry).length + 1
    const full = current.length >= MAX_LEAF_EVENTS
      || currentChars + cost > MAX_LEAF_PROMPT_CHARS
    if (current.length > 0 && full) {
      leaves.push(current)
      current = []
      currentChars = 0
    }
    current.push(entry)
    currentChars += cost
  }
  if (current.length > 0) leaves.push(current)
  return leaves
}

export function dayLeafCachePrefix(tenant: string, partition: string, date: string): string {
  return `${LEAF_CACHE_NAMESPACE}:${consolidationCacheScope(tenant, partition)}:${date}:`
}

// Deletes all leaf cache keys of a day after it is written, including fragments left by earlier failed splits. The day
// fingerprint makes the day skip from then on.
export async function clearDayLeafCache(
  engine: Engine,
  partition: string,
  date: string,
): Promise<void> {
  await dropCachePrefix(engine, dayLeafCachePrefix(engine.tenant, partition, date))
}

// Mutable scheduling state of one day: the request budget and a snapshot of the leaf cache taken at the start of the
// run. The snapshot is updated in place after each successful write, so split leaves can also hit results from a
// previous run.
type LeafBudget = {
  remainingRequests: number
  readonly cached: Map<string, string>
}

type LeafOutcome =
  | { readonly kind: "extracted"; readonly batches: readonly DurableExtractionBatch[] }
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "not_configured" }

function leafFingerprint(options: DayExtractionOptions, leaf: readonly DayPromptEntry[], prompt: string): string {
  return stageCacheFingerprint({
    stage: "consolidation-leaf",
    // The text is already covered by the prompt hash; this adds the version identity the prompt does not show.
    source: {
      partition: options.partition,
      date: options.date,
      events: leaf.map(({ event }) => ({ id: event.id, capturedAt: event.capturedAt })),
    },
    prompt,
    schema: EXTRACTION_SCHEMA,
    descriptor: options.descriptor,
    correction: options.correction,
    timezone: options.timezone,
  })
}

export type ParsedExtraction = Extract<ReturnType<typeof parseFacts>, { kind: "success" }>

// Converts a batch from the model into a batch that can be stored. Only facts allowed by attribution
// (`durableMemoryFacts`) are kept, facts get their stored identity, and relation endpoints are rewritten; a relation
// survives only when both endpoints do. `durableId` sets the identity namespace: per partition for consolidation
// (`consolidationFactId`), per entry for distillation after publish (`consolidation/entry-distillation.ts`).
export function durableExtractionBatch(
  parsed: ParsedExtraction,
  input: {
    readonly attributions: ReadonlyMap<string, EvoEventTag>
    readonly confirmedMemoryIds: ReadonlySet<string>
    readonly durableId: (extractionId: string) => string
  },
): DurableExtractionBatch {
  const extractedFacts = durableMemoryFacts(parsed.facts, input.attributions, input.confirmedMemoryIds)
  const facts = extractedFacts.map((fact) => ({ ...fact, id: input.durableId(fact.id) }))
  const durableIdByExtractionId = new Map(extractedFacts.map((fact) => [fact.id, input.durableId(fact.id)]))
  const remappedRelations = remapEpisodeRelationEndpoints(parsed.relations, durableIdByExtractionId)
  return { facts, relations: durableEpisodeRelations(remappedRelations, facts) }
}

function toDurableBatch(options: DayExtractionOptions, parsed: ParsedExtraction): DurableExtractionBatch {
  return durableExtractionBatch(parsed, {
    attributions: options.attributions,
    confirmedMemoryIds: options.confirmedMemoryIds,
    durableId: (id) => consolidationFactId(options.partition, id),
  })
}

function reportDropped(
  date: string,
  parsed: Extract<ReturnType<typeof parseFacts>, { kind: "success" }>,
): void {
  if (parsed.droppedCount > 0) {
    log.warn("consolidate.dropped_facts", { date, dropped: parsed.droppedCount })
  }
  if (parsed.droppedRelationCount > 0) {
    log.warn("consolidate.dropped_relations", { date, dropped: parsed.droppedRelationCount })
  }
}

function mergeLeafOutcomes(left: LeafOutcome, right: LeafOutcome): LeafOutcome {
  if (left.kind === "not_configured" || right.kind === "not_configured") {
    return { kind: "not_configured" }
  }
  if (left.kind === "failed") return left
  if (right.kind === "failed") return right
  return { kind: "extracted", batches: [...left.batches, ...right.batches] }
}

async function extractLeaf(
  options: DayExtractionOptions,
  budget: LeafBudget,
  leaf: readonly DayPromptEntry[],
  depth: number,
): Promise<LeafOutcome> {
  // The correction enters the prompt here (the Correction line of `dayPrompt`). The prompt is part of
  // `leafFingerprint`, so a correction changes the fingerprint and forces a recomputation; without one the prompt is
  // byte-identical.
  const prompt = dayPrompt(options.date, options.timezone, leaf, options.correction)
  const cacheKey = `${dayLeafCachePrefix(options.engine.tenant, options.partition, options.date)}${leafFingerprint(options, leaf, prompt)}`

  const cached = budget.cached.get(cacheKey)
  if (cached !== undefined) {
    const parsedCache = parseFacts(cached)
    if (parsedCache.kind === "success") {
      return { kind: "extracted", batches: [toDurableBatch(options, parsedCache)] }
    }
    // Only parseable responses are cached, so reaching this point means the cache entry is corrupt. It is deleted and
    // regenerated so that a bad cache entry cannot block the day forever.
    budget.cached.delete(cacheKey)
    await dropCache(options.engine, cacheKey)
  }

  if (options.isCancelled()) {
    return { kind: "failed", reason: `distillation cancelled (${options.date})` }
  }
  if (budget.remainingRequests <= 0) {
    return {
      kind: "failed",
      reason: `distillation request budget exhausted (${options.date}): no valid result for ${leafEventIds(leaf)}`,
    }
  }
  budget.remainingRequests -= 1

  const releaseSlot = await options.acquireSlot()
  // The run may have been cancelled while this leaf waited for a slot. All leaves start at once and queue for slots, so
  // the check is repeated after the wait.
  if (options.isCancelled()) {
    releaseSlot()
    return { kind: "failed", reason: `distillation cancelled (${options.date})` }
  }
  // The in-flight request is aborted on cancel; the endpoint chain's backoff and remaining endpoints are skipped,
  // because every call is billed.
  const controller = new AbortController()
  const cancelWatch = setInterval(() => {
    if (options.isCancelled()) controller.abort(new Error(`distillation cancelled (${options.date})`))
  }, CANCEL_POLL_MS)
  let result: ExtractionResult
  try {
    try {
      result = await options.extractor.extractFacts(prompt, controller.signal)
    } catch (error) {
      if (!(error instanceof Error)) throw error
      result = failedExtraction(error)
    }
  } finally {
    clearInterval(cancelWatch)
    releaseSlot()
  }
  if (controller.signal.aborted) return { kind: "failed", reason: `distillation cancelled (${options.date})` }

  if (result.kind === "not_configured") return { kind: "not_configured" }

  // Among transport failures only an upstream that dies mid-generation is worth splitting: the endpoint chain has
  // already retried with backoff, and a smaller leaf changes the failure domain.
  //
  // Other failures (status codes, timeouts, configuration) do not depend on input size. Splitting would repeat the same
  // failure up to 15 times and spend the request budget, so they fail closed.
  if (result.kind === "failed") {
    if (!isFailedFinishReason(result.finishReason) || !canSplit(leaf, depth)) {
      return { kind: "failed", reason: result.reason }
    }
    return splitLeaf(options, budget, leaf, depth)
  }

  const parsed = parseFacts(result.json)
  if (parsed.kind === "success") {
    reportDropped(options.date, parsed)
    budget.cached.set(cacheKey, result.json)
    await writeCache(options.engine, cacheKey, result.json)
    return { kind: "extracted", batches: [toDurableBatch(options, parsed)] }
  }

  // Cannot split further: a single-event leaf or maximum depth. Fail closed with the exact context; nothing is salvaged
  // from truncated JSON.
  //
  // The finish reason is included because truncation by `max_tokens` and a complete but malformed response need
  // different fixes.
  if (!canSplit(leaf, depth)) {
    return {
      kind: "failed",
      reason: `cannot read the distillation result (${options.date} / source events ${leafEventIds(leaf)}`
        + `${describeFinishReason(result.finishReason)}): ${parsed.reason}`,
    }
  }

  return splitLeaf(options, budget, leaf, depth)
}

function canSplit(leaf: readonly DayPromptEntry[], depth: number): boolean {
  return leaf.length > 1 && depth < MAX_LEAF_SPLIT_DEPTH
}

// Retries with smaller input, not the same prompt. The halves are joined in source order, so completion order does not
// affect the merged result.
async function splitLeaf(
  options: DayExtractionOptions,
  budget: LeafBudget,
  leaf: readonly DayPromptEntry[],
  depth: number,
): Promise<LeafOutcome> {
  const middle = Math.ceil(leaf.length / 2)
  const [left, right] = await Promise.all([
    extractLeaf(options, budget, leaf.slice(0, middle), depth + 1),
    extractLeaf(options, budget, leaf.slice(middle), depth + 1),
  ])
  return mergeLeafOutcomes(left, right)
}

function leafEventIds(leaf: readonly DayPromptEntry[]): string {
  return leaf.map(({ event }) => event.id).join(", ")
}

function describeFinishReason(finishReason: string | undefined): string {
  if (finishReason === undefined) return " / finish reason unknown"
  return isTruncatedFinishReason(finishReason)
    ? ` / output truncated (finish_reason=${finishReason})`
    : ` / finish_reason=${finishReason}`
}

// Distills one day: pack, run the leaves concurrently, merge in source order.
//
// All leaves start at once and are throttled only by the global `acquireSlot` semaphore. A failed leaf does not
// interrupt its siblings: they finish and fill the cache, which lets the next run continue.
export async function extractDayFacts(options: DayExtractionOptions): Promise<DayExtraction> {
  const leaves = planExtractionLeaves(options.entries)
  const cached = await readCachePrefix(
    options.engine,
    dayLeafCachePrefix(options.engine.tenant, options.partition, options.date),
  )
  const budget: LeafBudget = {
    remainingRequests: leaves.length * LEAF_REQUEST_MULTIPLIER + LEAF_SPLIT_REQUEST_ALLOWANCE,
    cached: new Map(cached),
  }
  const outcomes = await Promise.all(leaves.map((leaf) => extractLeaf(options, budget, leaf, 0)))

  const batches: DurableExtractionBatch[] = []
  let failure: string | undefined
  for (const outcome of outcomes) {
    if (outcome.kind === "not_configured") return { kind: "not_configured" }
    if (outcome.kind === "failed") {
      failure ??= outcome.reason
      continue
    }
    batches.push(...outcome.batches)
  }
  if (failure !== undefined) return { kind: "failed", reason: failure }
  return { kind: "extracted", batches: separateCollidingFacts(batches) }
}

// Key of the set of raw events a fact cites; equal keys mean the same sources.
function sourceKey(fact: MemoryFactInput): string {
  return JSON.stringify([...new Set((fact.sources ?? []).flatMap((source) => source.rawEventId ?? []))].sort())
}

// Stable suffix for renaming on collision, computed from the raw events the fact cites and from its kind and statement,
// so a rerun yields the same id. A suffix based on sources alone would collide for different statements on the same
// sources.
function collisionSuffix(fact: MemoryFactInput): string {
  const key = JSON.stringify([sourceKey(fact), fact.kind, fact.statement])
  return createHash("sha256").update(key, "utf8").digest("hex").slice(0, 12)
}

function mergedSources(left: MemoryFactInput, right: MemoryFactInput): NonNullable<MemoryFactInput["sources"]> {
  const seen = new Set<string>()
  const merged: NonNullable<MemoryFactInput["sources"]>[number][] = []
  for (const source of [...(left.sources ?? []), ...(right.sources ?? [])]) {
    const key = JSON.stringify([source.rawEventId ?? null, source.quote ?? null])
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(source)
  }
  return merged
}

// A fact id from the model is meaningful only within one leaf. Identity is partition plus model id, so two independent
// leaves of one day can produce the same id, and the later write would overwrite the earlier statement, sources and
// review state through `ON CONFLICT (id) DO UPDATE`. Duplicates are resolved at merge time:
// - Same statement and kind: one fact is kept and the sources are merged in source order.
// - Different content: the last one in source order keeps the original id, so existing review and completion state
//   still attaches; earlier ones get an id that includes their source identity, and relation endpoints in their batch
//   follow.
// The result depends only on source order, not on the order in which leaves finish.
function separateCollidingFacts(batches: readonly DurableExtractionBatch[]): readonly DurableExtractionBatch[] {
  const facts = batches.map((batch) => [...batch.facts])
  // Iterates backwards, so the first fact seen is the last in source order. `kept` is collected in reverse and flipped
  // afterwards.
  const owners = new Map<string, { readonly batch: number; readonly index: number }>()
  const renamedByBatch = batches.map(() => new Map<string, string>())
  for (let batchIndex = facts.length - 1; batchIndex >= 0; batchIndex -= 1) {
    const kept: MemoryFactInput[] = []
    for (const fact of [...(facts[batchIndex] ?? [])].reverse()) {
      const owner = owners.get(fact.id)
      if (owner === undefined) {
        owners.set(fact.id, { batch: batchIndex, index: kept.length })
        kept.push(fact)
        continue
      }
      const ownerFacts = owner.batch === batchIndex ? kept : facts[owner.batch]
      const later = ownerFacts?.[owner.index]
      if (ownerFacts !== undefined && later !== undefined && later.kind === fact.kind && later.statement === fact.statement) {
        ownerFacts[owner.index] = { ...later, sources: mergedSources(fact, later) }
        continue
      }
      // A renamed id is checked too: the same content merges sources, different content gets a counter until the id is
      // unique.
      const base = `${fact.id}~${collisionSuffix(fact)}`
      let id = base
      let merged = false
      for (let attempt = 2; ; attempt += 1) {
        const taken = owners.get(id)
        if (taken === undefined) break
        const takenFacts = taken.batch === batchIndex ? kept : facts[taken.batch]
        const existing = takenFacts?.[taken.index]
        if (takenFacts !== undefined && existing !== undefined && existing.kind === fact.kind && existing.statement === fact.statement) {
          takenFacts[taken.index] = { ...existing, sources: mergedSources(fact, existing) }
          merged = true
          break
        }
        id = `${base}~${attempt}`
      }
      // Relation endpoints are renamed only across leaves: for a duplicate id inside one leaf the relation is ambiguous
      // anyway.
      if (owner.batch !== batchIndex) renamedByBatch[batchIndex]?.set(fact.id, id)
      if (merged) continue
      owners.set(id, { batch: batchIndex, index: kept.length })
      kept.push({ ...fact, id })
    }
    facts[batchIndex] = kept
  }
  for (const [batchIndex, kept] of facts.entries()) facts[batchIndex] = [...kept].reverse()
  return batches.map((batch, batchIndex) => {
    const renamed = renamedByBatch[batchIndex] ?? new Map<string, string>()
    const relations = renamed.size === 0
      ? batch.relations
      : batch.relations.map((relation) => ({
          ...relation,
          subjectFactId: renamed.get(relation.subjectFactId) ?? relation.subjectFactId,
          objectFactId: renamed.get(relation.objectFactId) ?? relation.objectFactId,
        }))
    return { facts: facts[batchIndex] ?? [], relations }
  })
}
