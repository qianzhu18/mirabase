import type { Engine } from "../engine.js"
import {
  countUnsettledEntries,
  listIndexingEntryIds,
  syncChangesAsRawEvents,
  type EvoSyncEvent,
} from "../entries/sync.js"

const DEFAULT_INDEXING_WAIT_MS = 5 * 60 * 1000
// Polling fetches only ids but still runs at a one-second interval: waiting for indexing takes minutes, and faster
// polling only competes with workers for the serial transaction queue.
const DEFAULT_INDEXING_POLL_MS = 1_000

export type IndexingWaitResult = {
  readonly events: readonly EvoSyncEvent[]
  readonly pendingCount: number
  readonly timedOut: boolean
}

type IndexingWaitOptions = {
  readonly timeoutMs?: number
  readonly pollMs?: number
  readonly isCancelled: () => boolean
  /**
   * May return a promise, which is awaited: progress is persisted to `consolidation_runs` (migration 0034) before the
   * next poll so that other replicas do not read stale progress.
   */
  readonly onProgress: (total: number, processed: number) => void | Promise<void>
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

/**
 * Waits for the normal worker pool to finish every entry that was observed in an indexing state. Newly arriving pending
 * entries join the same tracked set, so progress remains monotonic instead of jumping backwards.
 *
 * Polling queries only ids (`listIndexingEntryIds`); the full event list is fetched once after the loop.
 */
export async function waitForIndexing(
  engine: Engine,
  options: IndexingWaitOptions,
): Promise<IndexingWaitResult> {
  const timeoutMs = Math.max(0, options.timeoutMs ?? DEFAULT_INDEXING_WAIT_MS)
  const pollMs = Math.max(10, options.pollMs ?? DEFAULT_INDEXING_POLL_MS)
  const deadline = Date.now() + timeoutMs
  const tracked = new Set<string>()

  for (;;) {
    const indexingIds = await listIndexingEntryIds(engine)
    for (const id of indexingIds) tracked.add(id)
    const pendingIds = new Set(indexingIds)
    const processed = [...tracked].filter((id) => !pendingIds.has(id)).length
    await options.onProgress(tracked.size, processed)

    if (indexingIds.length === 0 || options.isCancelled()) {
      return {
        events: await syncChangesAsRawEvents(engine),
        pendingCount: indexingIds.length,
        timedOut: false,
      }
    }
    if (Date.now() >= deadline) {
      return {
        events: await syncChangesAsRawEvents(engine),
        pendingCount: indexingIds.length,
        timedOut: true,
      }
    }
    await delay(Math.min(pollMs, Math.max(1, deadline - Date.now())))
  }
}

/**
 * Reports whether this run left anything still in progress.
 *
 * Only states that can still change count: `pending` and `processing`. `failed` and `no_recallable_content` are
 * terminal and are not counted, so a run that completed is not reported as incomplete.
 *
 * Understanding is not counted either. It is background fact distillation done per day, and one failed batch leaves the
 * whole day unmarked; classification that succeeded must not be held back by it.
 *
 * The count runs in SQL (`countUnsettledEntries`) without loading any text.
 */
export async function incompleteConsolidationMessage(
  engine: Engine,
): Promise<string | undefined> {
  const remaining = await countUnsettledEntries(engine)
  return remaining === 0 ? undefined : `entries still being processed: ${remaining}`
}
