import type { EventClassifier, FactExtractor } from "../adapters/llm.js"
import { createEventClassifierFromEnv, createFactExtractorFromEnv } from "../adapters/llm.js"
import { dropCache, readCache, writeCache } from "../processing/meta-cache.js"
import { needsAttribution } from "./content-attribution.js"
import { classifyForConsolidation } from "./consolidation-classification.js"
import {
  clearDayLeafCache,
  extractDayFacts,
  EXTRACTION_SCHEMA,
  type DurableExtractionBatch,
} from "./consolidation-extraction.js"
import { dayPrompt } from "./consolidation-facts.js"
import { incompleteConsolidationMessage, waitForIndexing } from "./consolidation-indexing.js"
import { consolidationCacheScope, consolidationPartition } from "./consolidation-partition.js"
import { ConsolidationRun, type ConsolidationOutcome } from "./consolidation-run.js"
import type { Engine } from "../engine.js"
import type { Db, Transaction } from "@mirabase/database"
import { providerTelemetry } from "../engine.js"
import { runWithProviderStage } from "../observability/provider-calls.js"
import { ingestEpisodeRelations } from "./episode-relation-storage.js"
import { listEventTags } from "../memory/event-tags.js"
import type { EvoEventTag } from "../memory-model/event-tags.js"
import { ingestFacts } from "../memory/facts.js"
import type { EvoSyncEvent } from "../entries/sync.js"
import { markEntriesUnderstood } from "../organization/understanding.js"
import { log } from "../observability/logger.js"
import { llmStageCacheDescriptor, stageCacheFingerprint } from "../processing/stage-cache.js"
// allow: SIZE_OK — single consolidation orchestration state machine; extraction and persistence remain delegated.
// Consolidation: in-process fact distillation. Entries are grouped by day and sent through the engine's LLM adapter; a
// per-day fingerprint cache skips unchanged days.

export type { ConsolidationProgress } from "./consolidation-progress.js"

export type ConsolidationOptions = {
  readonly timezone?: string
  readonly extractor?: FactExtractor
  readonly classifier?: EventClassifier
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly correction?: string
  readonly indexingWaitMs?: number
  readonly indexingPollMs?: number
}

/**
 * Default timezone for grouping by day and resolving relative times in consolidation. Distillation after publish
 * (`entry-distillation.ts`) uses the same one.
 */
export const DEFAULT_CONSOLIDATION_TIMEZONE = "Asia/Shanghai"

export type ConsolidationStartOutcome =
  | { readonly kind: "started"; readonly runId: string }
  | { readonly kind: "already_running" }

/**
 * Starts a run and returns immediately; the run itself continues detached. The HTTP trigger returns 202 and progress is
 * polled through `GET /v1/consolidations/run/status`.
 *
 * Whether a run started is decided by the database (the partial unique index behind `ConsolidationRun.start`), not by
 * an in-memory flag: two replicas triggered at once would otherwise run the same days concurrently.
 *
 * The run executes in the process that received the request, not in a worker. The `jobs` table cannot carry it: every
 * job belongs to a version (`entry_id` and `version_id` are NOT NULL), and `MAX_JOB_ATTEMPTS` would rerun a failed LLM
 * batch automatically.
 */
/** A view of the engine inside a transaction: transactions opened by `ingestFacts` join this one. */
function engineInTransaction(engine: Engine, tx: Transaction): Engine {
  const db: Db = {
    query: tx.query.bind(tx),
    exec: tx.exec.bind(tx),
    transaction: (callback) => callback(tx),
    close: () => Promise.resolve(),
  }
  return { ...engine, db }
}

/**
 * Writes one day's facts and relations in one transaction. Before writing, locks the day's source entries and checks
 * each one: still present, not deleted, and the latest version (and the Space, when it was read) is the one sent to the
 * model. If any entry changed, nothing is written and the result is undefined; writing after a purge would store
 * deleted private content again. The shared locks are held until commit, so a concurrent delete or purge waits for the
 * day to be written and then removes it by source.
 */
async function commitDayIfSourcesCurrent(
  engine: Engine,
  list: readonly EvoSyncEvent[],
  batches: readonly DurableExtractionBatch[],
): Promise<number | undefined> {
  return engine.db.transaction(async (tx) => {
    const ids = [...new Set(list.map((event) => event.id))].sort()
    const locked = await tx.query<{
      readonly id: string
      readonly deleted: boolean
      readonly latest_version_id: string | null
      readonly collection_id: string | null
    }>(
      `SELECT id, deleted, latest_version_id, collection_id FROM entries
        WHERE tenant = $1 AND id = ANY($2::text[])
        ORDER BY id
        FOR SHARE`,
      [engine.tenant, ids],
    )
    const current = new Map(locked.rows.map((row) => [row.id, row]))
    for (const event of list) {
      const row = current.get(event.id)
      // The Space is compared only when it was read; the indexing wait list does not carry it. Recall still authorizes
      // facts by the current Space of their source.
      if (row === undefined || row.deleted || row.latest_version_id !== event.latestVersionId
        || (event.collectionId !== undefined && row.collection_id !== event.collectionId)) {
        return undefined
      }
    }
    const scoped = engineInTransaction(engine, tx)
    let saved = 0
    for (const batch of batches) {
      saved += await ingestFacts(scoped, batch.facts)
      await ingestEpisodeRelations(scoped, batch.relations)
    }
    return saved
  })
}

export async function beginConsolidation(
  engine: Engine,
  options: ConsolidationOptions = {},
): Promise<ConsolidationStartOutcome> {
  const run = await ConsolidationRun.start(engine)
  if (run === undefined) return { kind: "already_running" }
  void runWithProviderStage("consolidation", () => executeConsolidation(engine, run, options)).catch((error: unknown) => {
    // `executeConsolidation` catches business errors and records them in `lastError`, so only a failed final write
    // reaches this point. It is logged because the row then stays running until its lease expires and the next trigger
    // reclaims it.
    log.error("consolidate.detached_run_failed", { run_id: run.id }, error)
  })
  return { kind: "started", runId: run.id }
}

// Strict boundary of consolidation: source and content form only decide how a card looks. Every entry with intelligible
// text and no classification tags must go through classification; no heuristic may skip the inbox.
export async function runConsolidation(
  engine: Engine,
  options: ConsolidationOptions = {},
): Promise<void> {
  const run = await ConsolidationRun.start(engine)
  if (run === undefined) return
  await runWithProviderStage("consolidation", () => executeConsolidation(engine, run, options))
}

async function executeConsolidation(
  engine: Engine,
  run: ConsolidationRun,
  options: ConsolidationOptions,
): Promise<void> {
  let outcome: ConsolidationOutcome = "succeeded"
  try {
    const timezone = options.timezone ?? DEFAULT_CONSOLIDATION_TIMEZONE
    run.patch({ stage: "indexing" })
    // The phase change is persisted first so other replicas see it in the status immediately. The understanding phase
    // below follows the same rule.
    await run.flush()
    const indexing = await waitForIndexing(engine, {
      ...(options.indexingWaitMs === undefined ? {} : { timeoutMs: options.indexingWaitMs }),
      ...(options.indexingPollMs === undefined ? {} : { pollMs: options.indexingPollMs }),
      isCancelled: () => run.cancelled,
      onProgress: async (totalItems, processedItems) => {
        run.patch({ totalItems, processedItems })
        // Wait for this write before polling again: progress exists for other replicas only once persisted. The same
        // round trip reads back a cancel request, so a cancel during the indexing wait takes effect within one poll
        // interval.
        await run.flush()
      },
    })
    if (run.cancelled) {
      outcome = "cancelled"
      return
    }
    if (indexing.timedOut) {
      run.patch({ lastError: `timed out waiting for indexing; entries not yet indexed: ${indexing.pendingCount}` })
    }
    // Entries that are not indexed, failed, or have no retrievable text do not enter classification or fact
    // distillation. They stay in the inbox, and the completeness check at the end keeps the run from reporting success.
    const events = indexing.events.filter((event) => event.processingStatus === "done")
    const formatter = new Intl.DateTimeFormat("en-CA", { timeZone: timezone })
    const byPartitionDate = new Map<string, {
      readonly partition: string
      readonly date: string
      readonly list: EvoSyncEvent[]
    }>()
    for (const event of events) {
      const date = formatter.format(new Date(event.capturedAt))
      const partition = consolidationPartition(event.collectionId)
      const key = `${partition}\0${date}`
      const bucket = byPartitionDate.get(key)
      if (bucket === undefined) byPartitionDate.set(key, { partition, date, list: [event] })
      else bucket.list.push(event)
    }

    const extractor = options.extractor ?? createFactExtractorFromEnv(options.env, providerTelemetry(engine))
    const classifier = options.classifier ?? createEventClassifierFromEnv(options.env, providerTelemetry(engine))
    // Splitting large days and shrinking on failure belong to `consolidation-extraction.ts`; this function only
    // schedules and persists.
    //
    // Leaves of one day are independent model requests. This limit is shared by the whole run and is not multiplied by
    // the per-day concurrency.
    const BATCH_CONCURRENCY = 3

    // Classification is independent of the day cache: a day with a fact fingerprint still needs classification for its
    // latest versions.
    const classification = await classifyForConsolidation(engine, events, classifier, {
      isCancelled: () => run.cancelled,
      onProgress: async (totalItems, processedItems) => {
        run.patch({ stage: "classifying", totalItems, processedItems })
        await run.flush()
      },
    })
    const classifiedIds = classification.classifiedIds
    if (classification.lastError !== undefined) {
      run.patch({ lastError: classification.lastError })
    }

    const attributions = new Map((await listEventTags(engine)).map((tag) => [tag.rawEventId, tag]))
    const confirmedMemoryRows = await engine.db.query<{ readonly id: string }>(
      `SELECT id FROM entries
        WHERE tenant = $1 AND deleted = FALSE
          AND tier = 'memory' AND memory_confirmed = TRUE`,
      [engine.tenant],
    )
    const confirmedMemoryIds = new Set(confirmedMemoryRows.rows.map((row) => row.id))
    const descriptor = llmStageCacheDescriptor(options.env ?? process.env)

    // The real fingerprint is recomputed only for days that may be dirty, because its input contains the full text of
    // every entry.
    //
    // The guard fingerprint covers everything except the text: id, `capturedAt`, latest version, `entries.updated_at`,
    // classification tags, source, and the prompt template (a `dayPrompt` of an empty event list). The descriptor,
    // correction, timezone and schema are folded in through `stageCacheFingerprint`.
    //
    // `updated_at` stands in for the text: text changes only when a new version is published, and publishing always
    // updates `entries.updated_at`. A guard hit therefore implies a real-fingerprint hit. On a guard miss the real
    // fingerprint is computed and decides.
    const updatedAtRows = await engine.db.query<{ readonly id: string; readonly updated_at: string }>(
      "SELECT id, updated_at FROM entries WHERE tenant = $1 AND deleted = FALSE",
      [engine.tenant],
    )
    const updatedAtById = new Map(
      updatedAtRows.rows.map((row) => [row.id, new Date(row.updated_at).toISOString()]),
    )
    // The prompt for an empty event list is the template itself.
    const promptTemplate = dayPrompt("", timezone, [])

    // Older caches used one key per date. Switching keys outright would resend all private text on the first run after
    // an upgrade. A new cache is seeded without a model call only when the old fingerprint exactly matches the current
    // descriptor, correction and timezone and the day's events are all still understood; new or edited pending events
    // are never part of the migrated set.
    const understoodByDate = new Map<string, EvoSyncEvent[]>()
    for (const event of events) {
      if (event.understandingStatus !== "done") continue
      const date = formatter.format(new Date(event.capturedAt))
      const bucket = understoodByDate.get(date)
      if (bucket === undefined) understoodByDate.set(date, [event])
      else bucket.push(event)
    }
    const legacyCacheHitDates = new Set<string>()
    for (const [date, list] of understoodByDate) {
      const attributed = list.map((event) => ({
        event,
        attribution: attributions.get(event.id),
        memoryConfirmed: confirmedMemoryIds.has(event.id),
      }))
      const legacyFingerprint = stageCacheFingerprint({
        stage: "consolidation",
        source: attributed.map(({ event, attribution, memoryConfirmed }) => ({
          id: event.id,
          capturedAt: event.capturedAt,
          content: event.content,
          source: event.source ?? null,
          attribution: attribution ?? null,
          memoryConfirmed,
        })),
        prompt: dayPrompt(date, timezone, attributed),
        schema: "memory-facts-v1",
        descriptor,
        correction: options.correction ?? "",
        timezone,
      })
      if ((await readCache(engine, `consolidate:${date}`)) === legacyFingerprint) {
        legacyCacheHitDates.add(date)
      }
    }

    const markUnderstood = async (list: readonly EvoSyncEvent[]): Promise<void> => {
      const organized = await markEntriesUnderstood(
        engine,
        list.map((event) => ({ entryId: event.id, versionId: event.latestVersionId })),
      )
      run.patch({ organizedCount: run.progress.organizedCount + organized.newlyMarkedCount })
    }

    const pending: {
      readonly partition: string
      readonly date: string
      readonly list: EvoSyncEvent[]
      readonly fingerprint: string
      readonly guard: string
      readonly cacheKey: string
      readonly guardKey: string
      readonly isClassified: boolean
    }[] = []
    const partitionDays = [...byPartitionDate.values()].sort((left, right) =>
      left.partition.localeCompare(right.partition, "en") || left.date.localeCompare(right.date, "en"),
    )
    for (const { partition, date, list } of partitionDays) {
      const attributed = list.map((event) => ({
        event,
        attribution: attributions.get(event.id),
        memoryConfirmed: confirmedMemoryIds.has(event.id),
      }))
      const isClassified = list.every(
        (event) => !needsAttribution(event) || classifiedIds.has(event.id),
      )
      const guard = stageCacheFingerprint({
        stage: "consolidation-guard",
        source: {
          partition,
          events: attributed.map(({ event, attribution, memoryConfirmed }) => ({
            id: event.id,
            capturedAt: event.capturedAt,
            latestVersionId: event.latestVersionId,
            updatedAt: updatedAtById.get(event.id) ?? null,
            source: event.source ?? null,
            attribution: attribution ?? null,
            memoryConfirmed,
          })),
        },
        prompt: promptTemplate,
        schema: EXTRACTION_SCHEMA,
        descriptor,
        correction: options.correction ?? "",
        timezone,
      })
      const scope = consolidationCacheScope(engine.tenant, partition)
      const cacheKey = `consolidate:${scope}:${date}`
      const guardKey = `consolidate-guard:${scope}:${date}`
      if (isClassified && (
        (await readCache(engine, guardKey)) === guard
        || await adoptLegacyCacheKey(engine, `consolidate-guard:${partition}:${date}`, guardKey, guard)
      )) {
        await markUnderstood(list)
        continue
      }
      const fingerprint = stageCacheFingerprint({
        stage: "consolidation",
        source: {
          partition,
          events: attributed.map(({ event, attribution, memoryConfirmed }) => ({
            id: event.id,
            capturedAt: event.capturedAt,
            content: event.content,
            source: event.source ?? null,
            attribution: attribution ?? null,
            memoryConfirmed,
          })),
        },
        prompt: dayPrompt(date, timezone, attributed),
        schema: EXTRACTION_SCHEMA,
        descriptor,
        correction: options.correction ?? "",
        timezone,
      })
      if (isClassified && (
        (await readCache(engine, cacheKey)) === fingerprint
        || await adoptLegacyCacheKey(engine, `consolidate:${partition}:${date}`, cacheKey, fingerprint)
      )) {
        // The real fingerprint matched: write the guard so the next run takes the cheap path. Caches written before the
        // guard existed are completed here.
        await writeCache(engine, guardKey, guard)
        await markUnderstood(list)
        continue
      }
      const migrated = isClassified
        && list.every((event) => event.understandingStatus === "done")
        && legacyCacheHitDates.has(date)
      if (migrated) {
        await writeCache(engine, cacheKey, fingerprint)
        await writeCache(engine, guardKey, guard)
        await markUnderstood(list)
        continue
      }
      pending.push({ partition, date, list, fingerprint, guard, cacheKey, guardKey, isClassified })
    }
    // Days are an internal grouping unit, so progress advances per day but is reported in entries, the same unit as the
    // classification phase.
    const totalUnderstandingItems = pending.reduce((sum, day) => sum + day.list.length, 0)
    run.patch({
      stage: "understanding",
      totalDays: pending.length,
      processedDays: 0,
      totalItems: totalUnderstandingItems,
      processedItems: 0,
    })
    // Persist the phase change before continuing: distillation can run for a long time without another write.
    await run.flush()

    // Days run their LLM calls concurrently, but writes stay strictly serial: PGlite has a single connection and
    // interleaved ingests can corrupt the database. Concurrent tasks only collect facts in memory; the main flow writes
    // them.
    const DAY_CONCURRENCY = 3

    type PendingDay = (typeof pending)[number]
    type DayOutcome = {
      readonly day: PendingDay
      // Facts and same-batch relations fetched and waiting for the serial write.
      readonly batches: readonly DurableExtractionBatch[]
      readonly failed: boolean
      readonly unclassified: boolean
      readonly notConfigured: boolean
      readonly lastError?: string
    }

    // A semaphore shared by the whole run. On release the slot is handed directly to the next waiter instead of
    // decrementing first, so a new request cannot slip in before the woken waiter resumes and exceed the limit.
    const extractionWaiters: Array<() => void> = []
    let activeExtractions = 0
    const releaseExtractionSlot = (): void => {
      const next = extractionWaiters.shift()
      if (next !== undefined) {
        next()
        return
      }
      activeExtractions -= 1
    }
    const acquireExtractionSlot = async (): Promise<() => void> => {
      if (activeExtractions < BATCH_CONCURRENCY) {
        activeExtractions += 1
        return releaseExtractionSlot
      }
      await new Promise<void>((resolve) => extractionWaiters.push(resolve))
      return releaseExtractionSlot
    }

    const extractDay = async (day: PendingDay): Promise<DayOutcome> => {
      const { partition, date, list, isClassified } = day
      let batches: readonly DurableExtractionBatch[] = []
      let failed = !isClassified
      let notConfiguredDay = false
      let lastError: string | undefined
      if (isClassified) {
        const scopedAttributions = new Map<string, EvoEventTag>()
        const scopedConfirmedMemoryIds = new Set<string>()
        for (const event of list) {
          const attribution = attributions.get(event.id)
          if (attribution !== undefined) scopedAttributions.set(event.id, attribution)
          if (confirmedMemoryIds.has(event.id)) scopedConfirmedMemoryIds.add(event.id)
        }
        const extraction = await extractDayFacts({
          engine,
          extractor,
          partition,
          date,
          timezone,
          entries: list.map((event) => ({
            event,
            attribution: attributions.get(event.id),
            memoryConfirmed: confirmedMemoryIds.has(event.id),
          })),
          attributions: scopedAttributions,
          confirmedMemoryIds: scopedConfirmedMemoryIds,
          descriptor,
          correction: options.correction ?? "",
          acquireSlot: acquireExtractionSlot,
          isCancelled: () => run.cancelled,
        })
        if (extraction.kind === "not_configured") {
          notConfiguredDay = true
          failed = true
        } else if (extraction.kind === "failed") {
          failed = true
          lastError = extraction.reason
        } else {
          // Leaf results are returned in source order, so the final write of a duplicate fact id does not depend on
          // completion order.
          batches = extraction.batches
        }
      }
      // A day counts as processed when its model round trips finish, before the write. There is no `await` between the
      // read and the write, so concurrent days do not lose each other's updates.
      run.patch({
        processedDays: run.progress.processedDays + 1,
        processedItems: run.progress.processedItems + list.length,
      })
      // Persist so other replicas see progress during the long distillation.
      await run.flush()
      return {
        day,
        batches,
        failed,
        unclassified: !isClassified,
        notConfigured: notConfiguredDay,
        ...(lastError === undefined ? {} : { lastError }),
      }
    }

    let notConfigured = false
    for (let offset = 0; offset < pending.length; offset += DAY_CONCURRENCY) {
      if (run.cancelled || notConfigured) break
      const wave = pending.slice(offset, offset + DAY_CONCURRENCY)
      const extractions = await Promise.all(wave.map(extractDay))
      for (const extraction of extractions) {
        if (extraction.notConfigured) {
          notConfigured = true
          continue
        }
        if (extraction.unclassified) {
          run.patch({ lastError: run.progress.lastError ?? "some entries are not classified yet" })
        } else if (extraction.lastError !== undefined) {
          run.patch({ lastError: extraction.lastError })
        }
        let daySaved = 0
        // A day is the commit unit of distillation: if any leaf lacks a structurally valid result, the day is not
        // written and gets no fingerprint. On success the batches are written serially on the main flow.
        if (!extraction.failed && !run.cancelled) {
          const written = await commitDayIfSourcesCurrent(engine, extraction.day.list, extraction.batches)
          if (written === undefined) {
            // The sources changed while the model was generating (deleted, purged, new version or Space), so the result
            // describes old content. Nothing is written and no fingerprint is stored; the next run starts from the
            // current content.
            run.patch({ lastError: run.progress.lastError ?? "some entries changed or were deleted during consolidation; the next run processes them again" })
            continue
          }
          daySaved += written
          await writeCache(engine, extraction.day.cacheKey, extraction.day.fingerprint)
          // The guard and the real fingerprint are always written together: the guard asserts that the real fingerprint
          // matched for these inputs.
          await writeCache(engine, extraction.day.guardKey, extraction.day.guard)
          await markUnderstood(extraction.day.list)
          // With the day fingerprint written the day is skipped from now on, so its leaf cache is no longer needed.
          await clearDayLeafCache(engine, extraction.day.partition, extraction.day.date)
        }
        run.patch({ factCount: run.progress.factCount + daySaved })
      }
    }
    if (notConfigured) {
      // Missing configuration yields nothing, so the run ends as failed rather than as a success with the reason hidden
      // in `lastError`.
      outcome = "failed"
      run.patch({ lastError: "LLM is not configured (set a local model or an API key)" })
      return
    }
    if (run.cancelled) {
      outcome = "cancelled"
      return
    }
    const incomplete = await incompleteConsolidationMessage(engine)
    if (incomplete !== undefined) {
      run.patch({ lastError: run.progress.lastError ?? incomplete })
    }
  } catch (error) {
    // `lastError` is a non-fatal note and must not be used to derive the final state. Only an error thrown to this
    // point makes the run fail.
    outcome = "failed"
    run.patch({ lastError: error instanceof Error ? error.message : String(error) })
  } finally {
    // Writes the final state and counts in one statement and releases the lease. If the fencing check fails because
    // another process took over the row, nothing is written.
    await run.finish(outcome)
  }
}

/**
 * Moves a cache value written before the keys carried the tenant (`consolidationCacheScope`) to the tenant's key, so an
 * upgrade does not distill every day again. Only a value equal to this run's guard or fingerprint is adopted: both
 * hash this tenant's entry ids or content, so a match is this tenant's own value, never another tenant's.
 */
async function adoptLegacyCacheKey(engine: Engine, legacyKey: string, key: string, expected: string): Promise<boolean> {
  if ((await readCache(engine, legacyKey)) !== expected) return false
  await writeCache(engine, key, expected)
  await dropCache(engine, legacyKey)
  return true
}
