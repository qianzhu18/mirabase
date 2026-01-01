import type { Transaction } from "@mirabase/database"
import { reanchorHighlights } from "../entries/highlights.js"
import type { Engine } from "../engine.js"
import { recordProcessingEvent } from "../change-feed/feed.js"
import { settleFreshText } from "../fresh-text/buffer.js"
import { pruneReplacedVersionCueEmbeddings } from "../memory/applicability-cue-embeddings.js"
import { commitFencedJob } from "../jobs/fencing.js"
import type { ProcessingRunId } from "../processing-contracts.js"
import { hashParts } from "../processing/lineage-hash.js"
import { recordPublicationStage } from "../processing/lineage-publication.js"
import { recordProjectionUpsert } from "../search-projection/outbox.js"
import { insertJob } from "./enqueue.js"
import { evalSkipsClassification, type EvalWriteTarget } from "../tuning/eval-tuning.js"
import { scheduleClassificationAfterPublish } from "./stage-classify.js"
import { scheduleCuesAfterPublish } from "./stage-cue.js"
import { entryRetiredForProcessing } from "./stage-deletion.js"
import { scheduleDistillAfterPublish } from "./stage-distill.js"
import { releaseSupersededBy } from "./stage-relate.js"
import { clearSummaryIfContentChanged, scheduleSummarizeAfterPublish } from "./stage-summarize.js"
import type { JobRow } from "./job-row.js"
import { ACCOUNT_MEMORY_SOURCE_TYPE } from "../recall/recall-scope.js"

/**
 * Deletes the search data (chunks, chunk vectors, centroids) of versions that are neither current nor latest.
 *
 * Call only when a version has actually become current. The latest version is kept because another worker may be
 * indexing it. `documents` rows are kept for version history. Chunk vectors go with the cascade on
 * `embeddings.chunk_id`.
 */
export async function pruneSupersededVersionSearchData(tx: Transaction, entryId: string): Promise<void> {
  await tx.query(
    `DELETE FROM chunks c
      USING entries e
      WHERE e.id = $1 AND c.entry_id = e.id
        AND c.version_id IS DISTINCT FROM e.current_version_id
        AND c.version_id IS DISTINCT FROM e.latest_version_id`,
    [entryId],
  )
  await tx.query(
    `DELETE FROM doc_embeddings de
      USING entries e
      WHERE e.id = $1 AND de.entry_id = e.id
        AND de.version_id IS DISTINCT FROM e.current_version_id
        AND de.version_id IS DISTINCT FROM e.latest_version_id`,
    [entryId],
  )
  await pruneReplacedVersionCueEmbeddings(tx, entryId)
}

/**
 * Re-anchors highlights, which are stored as a quote plus offsets, after the text changes. A highlight whose quote and
 * context still match at the same offset is left alone; one with exactly one matching place in the new text moves
 * there; the rest are marked stale, not deleted, because highlights are user content. The stale mark is cleared when a
 * later version matches uniquely again. The rule is `reanchorHighlight` in `entries/highlights.ts`.
 *
 * Call only when the version has actually become current, in the same transaction as the switch.
 *
 * Facts and claims are not handled here: they have their own distillation and invalidation path (see migration 0060).
 */
export async function markHighlightsAgainstVersion(
  tx: Transaction,
  input: {
    readonly tenant: string
    readonly entryId: string
    readonly versionId: string
    /** The current version before the switch; highlight offsets and context refer to it. */
    readonly previousVersionId: string | null
  },
): Promise<void> {
  await reanchorHighlights(tx, input)
}

// Atomic switch: the new version becomes current in one transaction, so
// recall never observes a half-updated entry (no recall gap during update).
export async function runPublish(engine: Engine, job: JobRow, runId: ProcessingRunId): Promise<void> {
  await commitFencedJob(engine.db, job, async (tx) => {
    // The entry is deleted and its derived data cleaned, or purged: do not publish, switch versions or schedule
    // follow-up jobs.
    if (await entryRetiredForProcessing(tx, job, runId)) return
    await tx.query(
      "UPDATE versions SET status = 'published', published_at = now(), updated_at = now() WHERE id = $1",
      [job.version_id],
    )
    // The current version before the switch. The row is locked before reading, with the same row lock the switch below
    // takes.
    const before = await tx.query<EvalWriteTarget & { readonly current_version_id: string | null }>(
      "SELECT current_version_id, source_type, tier, memory_confirmed FROM entries WHERE id = $1 FOR UPDATE",
      [job.entry_id],
    )
    const switched = await tx.query<{ readonly id: string }>(
      `UPDATE entries SET current_version_id = $1, updated_at = now()
        WHERE id = $2 AND latest_version_id = $1
        RETURNING id`,
      [job.version_id, job.entry_id],
    )
    await recordPublicationStage(tx, {
      tenant: job.tenant,
      entryId: job.entry_id,
      versionId: job.version_id,
      contentHash: hashParts(["publication", job.version_id]),
      runId,
    })
    await settleFreshText(tx, { tenant: job.tenant, entryId: job.entry_id, versionId: job.version_id })
    const cueJob = { tenant: job.tenant, entryId: job.entry_id, versionId: job.version_id }
    if (switched.rows.length > 0) {
      recordProcessingEvent(tx, { entryId: job.entry_id, versionId: job.version_id, op: "searchable", detail: { state: "searchable" } })
    }
    if (switched.rows.length === 0) {
      // This version did not become current: a newer one was published first or is on its way. Schedule nothing, since
      // a projection would replace the external index with stale text. Its chunks and vectors are kept: if the newer
      // version is canceled, the latest version falls back to this one and republishes
      // (`processing/fallback-latest.ts`).
      //
      // One exception: the version that is current and was indexed again while a newer one is on its way. The index
      // commit replaced its cue rows with the writer's, so generated cues are scheduled again (`stage-cue.ts`).
      if (before.rows[0]?.current_version_id === job.version_id) await scheduleCuesAfterPublish(tx, engine, cueJob)
      return
    }
    // The summary describes the current version, so only a version that became current may invalidate it.
    await clearSummaryIfContentChanged(tx, { entryId: job.entry_id, versionId: job.version_id })
    await pruneSupersededVersionSearchData(tx, job.entry_id)
    // This entry's own `superseded_by` was decided against its previous text. It is released only when the text really
    // changed; republishing the same text keeps it. Must run before the projection intent below: the outbox upserts
    // only entries that are not superseded.
    await tx.query(
      `UPDATE entries e SET superseded_by = NULL, updated_at = now()
        WHERE e.id = $1 AND e.superseded_by IS NOT NULL
          AND NOT EXISTS (
            SELECT 1
              FROM (SELECT content FROM documents WHERE version_id = $2 ORDER BY created_at DESC LIMIT 1) AS cur,
                   (SELECT content FROM documents WHERE version_id = $3 ORDER BY created_at DESC LIMIT 1) AS prev
             WHERE cur.content = prev.content
          )`,
      [job.entry_id, job.version_id, before.rows[0]?.current_version_id ?? null],
    )
    await markHighlightsAgainstVersion(tx, {
      tenant: job.tenant,
      entryId: job.entry_id,
      versionId: job.version_id,
      previousVersionId: before.rows[0]?.current_version_id ?? null,
    })
    const projection = await recordProjectionUpsert(tx, {
      tenant: job.tenant,
      entryId: job.entry_id,
      sourceVersionId: job.version_id,
    })
    if (engine.searchIndex !== undefined) {
      await insertJob(tx, {
        tenant: job.tenant,
        entryId: job.entry_id,
        versionId: projection.workId,
        stage: "projection",
        // Projection is the last step before the version is fully searchable, so it inherits the position of the
        // publish job.
        after: job.id,
      })
    }
    // After a version switch, release what this entry superseded under its previous text; relate decides again for the
    // new version.
    await releaseSupersededBy(tx, engine, { tenant: job.tenant, entryId: job.entry_id, keepMemoryCorrections: true })
    // "Applies when" cues for a memory whose writer gave none. Before the return below: account memories are the main
    // users of cues.
    await scheduleCuesAfterPublish(tx, engine, cueJob)
    // Account evidence is already a governed claim. Generic consolidation or
    // content side stages must not turn it into a second tenant-wide memory.
    if (before.rows[0]?.source_type === ACCOUNT_MEMORY_SOURCE_TYPE) return
    await insertJob(tx, { tenant: job.tenant, entryId: job.entry_id, versionId: job.version_id, stage: "relate" })
    // Auto-classification is scheduled in the same transaction as the version switch, so a publish without a classify
    // job cannot exist. It does not block publishing: the model call runs when that job is claimed.
    //
    // Confirmed memories from evaluation adapter writes skip classification when the sub-switch is on.
    if (!evalSkipsClassification(engine.env, before.rows[0])) {
      await scheduleClassificationAfterPublish(tx, engine, {
        tenant: job.tenant,
        entryId: job.entry_id,
        versionId: job.version_id,
      })
    }
    await scheduleSummarizeAfterPublish(tx, engine, {
      tenant: job.tenant,
      entryId: job.entry_id,
      versionId: job.version_id,
    })
    // Auto-distillation is scheduled the same way. Facts distilled from the previous version that no longer describe
    // the new text are retired in this transaction.
    await scheduleDistillAfterPublish(tx, engine, {
      tenant: job.tenant,
      entryId: job.entry_id,
      versionId: job.version_id,
    })
  })
}
