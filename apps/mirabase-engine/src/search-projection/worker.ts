import type { Engine } from "../engine.js"
import { commitFencedJob } from "../jobs/fencing.js"
import type { JobLease } from "../jobs/types.js"
import { materializeCentroidMutation } from "./materialize-centroid.js"
import { materializeProjectionMutation } from "./materialize.js"
import { loadProjectionWork, markProjectionApplied } from "./outbox.js"
import { SearchIndexUnavailableError } from "./search-index.js"

/**
 * A projection job applies one outbox intent, with one shared `projectionVersion`, to both the chunk and the centroid
 * collection.
 *
 * Order: chunks first, then the centroid, and `markProjectionApplied` only after both. The two writes share no
 * transaction; each passes its own fence (`applyUnderProjectionFence`) against the same `search_projection_entries`
 * watermark table.
 *
 * 1. The chunk collection is the main candidate source, so it is made safe first.
 * 2. If `searchIndex.apply` returns `kind: "stale"`, the centroid would be stale under the same (tenant, entryId)
 *    watermark, so that call is skipped.
 *
 * If either side throws, the job takes the normal failure and retry path (`failLeasedJob` in `jobs/transitions.ts`). On
 * retry both mutations are recomputed from PostgreSQL; the chunk write is then a convergent replay of the same
 * `projectionVersion`.
 *
 * The centroid index is optional: when `engine.entryCentroidIndex` is not configured, that part is skipped.
 */
export async function applyProjectionJob(engine: Engine, job: JobLease): Promise<void> {
  const searchIndex = engine.searchIndex
  if (searchIndex === undefined) throw new SearchIndexUnavailableError()

  const work = await loadProjectionWork(engine.db, job.versionId)
  if (work === undefined) {
    // The outbox has moved on; this older job only completes under its own lease.
    await commitFencedJob(engine.db, job, () => Promise.resolve())
    return
  }
  const mutation = await materializeProjectionMutation(engine.db, work)
  const applied = await searchIndex.apply(mutation)

  const entryCentroidIndex = engine.entryCentroidIndex
  if (entryCentroidIndex !== undefined && applied.kind === "applied") {
    const centroidMutation = await materializeCentroidMutation(engine.db, work)
    // `undefined` means the entry has no centroid to project (see `materialize-centroid.ts`); the chunk side is still
    // applied and marked.
    if (centroidMutation !== undefined) await entryCentroidIndex.apply(centroidMutation)
  }

  await commitFencedJob(engine.db, job, async (tx) => {
    if (applied.kind === "applied") {
      await markProjectionApplied(tx, {
        workId: work.workId,
        projectionVersion: work.projectionVersion,
      })
    }
  })
}
