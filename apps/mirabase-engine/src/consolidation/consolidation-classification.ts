import type { EventClassifier, ExtractionResult } from "../adapters/llm.js"
import {
  attributionPrompt,
  completeAttributions,
  needsAttribution,
  parseAttributions,
} from "./content-attribution.js"
import { failedExtraction } from "./consolidation-facts.js"
import { consolidationPartition } from "./consolidation-partition.js"
import type { Engine } from "../engine.js"
import { markEntriesClassified } from "../organization/classification.js"
import { classifierFolders, classifierTagNames } from "../organization/organization.js"
import { log } from "../observability/logger.js"
import { saveEventTags } from "../memory/event-tags.js"
import type { EvoSyncEvent } from "../entries/sync.js"

// Small batches keep a prompt from exceeding `max_tokens` (which yields malformed JSON and wastes the batch) and let
// progress advance more often; higher concurrency absorbs the extra round trips. The size of 8 matches the micro-batch
// of fact distillation. Exported for tests so they do not hard-code the numbers.
export const CLASSIFICATION_BATCH_SIZE = 8
export const CLASSIFICATION_CONCURRENCY = 4
const BATCH_SIZE = CLASSIFICATION_BATCH_SIZE

type ClassificationOptions = {
  readonly isCancelled: () => boolean
  /** May return a promise, which is awaited; see the field of the same name in `consolidation-indexing.ts`. */
  readonly onProgress: (totalItems: number, processedItems: number) => void | Promise<void>
}

type ClassificationResult = {
  readonly classifiedIds: ReadonlySet<string>
  readonly lastError?: string
}

export async function classifyForConsolidation(
  engine: Engine,
  events: readonly EvoSyncEvent[],
  classifier: EventClassifier,
  options: ClassificationOptions,
): Promise<ClassificationResult> {
  const classifiedIds = new Set(
    events
      .filter((event) => event.classificationStatus === "done")
      .map((event) => event.id),
  )
  const classificationNotRequired = events
    .filter((event) => !needsAttribution(event) && !classifiedIds.has(event.id))
  const implicitlyClassified = await markEntriesClassified(
    engine,
    classificationNotRequired.map((event) => ({
      entryId: event.id,
      versionId: event.latestVersionId,
    })),
  )
  for (const id of implicitlyClassified.markedEntryIds) classifiedIds.add(id)

  const awaiting = events.filter(
    (event) => needsAttribution(event) && !classifiedIds.has(event.id),
  )
  await options.onProgress(awaiting.length, 0)
  // A batch carries the user-defined classifications of its Space: the prompt and the parser must receive the same
  // names.
  const batches: { readonly events: EvoSyncEvent[]; readonly folders: readonly string[]; readonly tagNames: readonly string[] }[] = []
  const byPartition = new Map<string, EvoSyncEvent[]>()
  for (const event of awaiting) {
    const partition = consolidationPartition(event.collectionId)
    const existing = byPartition.get(partition)
    if (existing === undefined) byPartition.set(partition, [event])
    else existing.push(event)
  }
  for (const [, partitionEvents] of [...byPartition.entries()].sort(([left], [right]) => left.localeCompare(right, "en"))) {
    // Queried once per partition, not once per batch.
    const [folders, tagNames] = await Promise.all([
      classifierFolders(engine, partitionEvents[0]?.collectionId),
      classifierTagNames(engine, partitionEvents[0]?.collectionId),
    ])
    for (let offset = 0; offset < partitionEvents.length; offset += BATCH_SIZE) {
      batches.push({ events: partitionEvents.slice(offset, offset + BATCH_SIZE), folders, tagNames })
    }
  }

  let lastError: string | undefined
  let processedItems = 0
  for (let offset = 0; offset < batches.length; offset += CLASSIFICATION_CONCURRENCY) {
    if (options.isCancelled()) break
    const wave = batches.slice(offset, offset + CLASSIFICATION_CONCURRENCY)
    const results = await Promise.all(
      wave.map(async ({ events: batch, folders, tagNames }) => {
        let result: ExtractionResult
        try {
          result = await classifier.classifyEvents(attributionPrompt(batch, folders, tagNames))
        } catch (error) {
          if (!(error instanceof Error)) throw error
          result = failedExtraction(error)
        }
        processedItems = Math.min(awaiting.length, processedItems + batch.length)
        await options.onProgress(awaiting.length, processedItems)
        return { batch, folders, result }
      }),
    )
    for (const { batch, folders, result } of results) {
      if (result.kind === "not_configured") {
        lastError = "classification model is not configured (set a local model or an API key)"
        continue
      }
      if (result.kind === "failed") {
        lastError = result.reason
        continue
      }
      const tags = parseAttributions(result.json, batch, folders)
      if (tags.length === 0) {
        // Classification is a rebuildable routing projection, not original evidence. When a whole batch cannot be
        // parsed, it falls back conservatively to others + consumed + unknown: no user fact is invented, and one
        // nondeterministic model output cannot block the raw evidence or the day's fact distillation forever.
        log.warn("consolidate.classification_fallback", { batch_size: batch.length })
      }
      const complete = completeAttributions(batch, tags)
      await saveEventTags(engine, complete)
      const classified = await markEntriesClassified(
        engine,
        batch.map((event) => ({
          entryId: event.id,
          versionId: event.latestVersionId,
        })),
      )
      for (const id of classified.markedEntryIds) classifiedIds.add(id)
    }
  }
  return {
    classifiedIds,
    ...(lastError === undefined ? {} : { lastError }),
  }
}
