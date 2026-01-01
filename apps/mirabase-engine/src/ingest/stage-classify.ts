import { randomUUID } from "node:crypto"

import { isEventClassifierConfigured } from "../adapters/llm.js"
import {
  attributionPrompt,
  completeAttributions,
  needsAttribution,
  parseAttributions,
  type RawEventLike,
} from "../consolidation/content-attribution.js"
import { developerApiEnabled } from "../developer-api/config.js"
import type { Engine } from "../engine.js"
import { withEngineTenant } from "../engine.js"
import { CLASSIFICATION_KEY_PREFIX, markEntriesClassified } from "../organization/classification.js"
import { saveEventTags } from "../memory/event-tags.js"
import type { EvoEventTag } from "../memory-model/event-tags.js"
import { engineInTransaction } from "../access/tenant-scope.js"
import { classifierFolders, classifierTagNames } from "../organization/organization.js"
import { assertActiveLease } from "../jobs/lease-guard.js"
import { currentJobSignal } from "../jobs/job-signal.js"
import { signalJobReadyOnce } from "../jobs/wakeup.js"
import { log } from "../observability/logger.js"
import { jobAttributionColumns } from "../observability/provider-calls.js"
import { hashParts } from "../processing/lineage-hash.js"
import type { LineageDb } from "../processing/lineage-types.js"
import { legacyDefaultSpacePredicate } from "../db/space-truth.js"
import type { JobRow } from "./job-row.js"
import { repointQueuedSideStage, deferWhileSoftDeleted, finishSideStageJob, lockSideStageEntry } from "./side-stage-finish.js"
import { sideStageProviderFailure, sideStageSkipReason } from "./side-stage-policy.js"
import { isModelQuotaExceeded } from "../processing-contracts/quota-exceeded.js"

/**
 * Automatic classification after publish.
 *
 * Publishes are merged rather than classified one by one: an editing client publishes a new version about every 8
 * seconds while a document is edited, and classifying each would spend a model call on results that the next one
 * overwrites. Three things together provide the merge:
 *
 * 1. A per-entry dedup key (`jobs_active_classify_entry_uq`, migration 0059): an entry has at most one pending or
 *    running classify job.
 * 2. Delayed execution (`jobs.run_after`, 90 seconds by default, configurable): while editing continues the job is only
 *    pushed back.
 * 3. Repointing to the latest version: a new publish repoints the pending job, so the run classifies the last version
 *    written.
 *
 * Idempotency key: `(entry_id, text hash, classification prompt version)`. Unchanged text is skipped, since
 * reformatting or a title change produces a new version with identical model input. The prompt version is in the key
 * because a changed prompt must rerun (see `CLASSIFIER_PROMPT_VERSION` in `adapters/llm.ts`).
 *
 * Switch: `MIRABASE_AUTO_CLASSIFY` is on by default. When off, publish queues no classify job.
 */

/** Default merge window: consecutive publishes during editing fall into one window and only the last runs. */
export const DEFAULT_AUTO_CLASSIFY_DELAY_SECONDS = 90

const DISABLED_VALUES = new Set(["off", "0", "false", "no"])

/**
 * On by default, so an engine upgrade does not remove the feature from existing deployments; turning it off is
 * explicit.
 */
export function autoClassifyEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  // The developer API never classifies: the classifier is the App inbox's (collections, Read Later,
  // Chinese topics), `/v2` returns none of its results, and since texts, pages and files are document memory nothing on
  // `/v2` reads its attribution. It cost every write a billed model call and kept `status` at `enriching` until it
  // finished. `MIRABASE_AUTO_CLASSIFY` is not read there.
  if (developerApiEnabled(env)) return false
  const raw = env["MIRABASE_AUTO_CLASSIFY"]?.trim().toLowerCase()
  return raw === undefined || raw === "" || !DISABLED_VALUES.has(raw)
}

/**
 * Returns the merge window in seconds. An invalid value falls back to the default instead of failing: this is only a
 * throttle and a typo must not stop the process from starting. 0 is valid and tests use it to disable the delay.
 */
export function autoClassifyDelaySeconds(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env["MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS"]?.trim()
  if (raw === undefined || raw === "") return DEFAULT_AUTO_CLASSIFY_DELAY_SECONDS
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) return DEFAULT_AUTO_CLASSIFY_DELAY_SECONDS
  return Math.floor(value)
}

/** Text hash plus prompt version: the value side of the classification idempotency key. */
function classificationFingerprint(content: string): string {
  return hashParts(["auto-classify-v1", CLASSIFICATION_KEY_PREFIX, content])
}

/**
 * Key side of the idempotency key. Stored in `meta` next to the classified marker and also carries the prompt version.
 */
function fingerprintKey(entryId: string): string {
  return `${CLASSIFICATION_KEY_PREFIX}fp:${entryId}`
}

/**
 * Schedules a classification for the entry, or repoints the already queued one to the new version and pushes it back.
 *
 * UPDATE first, then INSERT: with a pending job, updating it is one statement; without one, the INSERT may hit the
 * per-entry unique index if a job is running, and `ON CONFLICT DO NOTHING` absorbs that case, because the running job
 * rechecks the current version when it finishes (end of `runClassify`).
 *
 * `insertJob` is not used: it cannot repoint an existing row and takes no `run_after`. The wakeup signal is still sent,
 * since every INSERT INTO jobs must signal. Within the delay window that wakeup is an idle round, but deployments and
 * tests with a zero delay depend on it to run immediately.
 */
export async function scheduleEntryClassification(
  db: LineageDb,
  job: {
    readonly tenant: string
    readonly entryId: string
    readonly versionId: string
    readonly delaySeconds: number
    /**
     * A fresh value when the same version must be scheduled again (each publish, reclassification after a Space move,
     * the backfill command). Without it the job id derives only from (tenant, entry, version): if that version's
     * previous job is already done or failed, the INSERT hits the old primary key and `ON CONFLICT DO NOTHING` silently
     * drops it.
     */
    readonly rescheduleKey?: string
  },
): Promise<void> {
  // attempts is reset: repointing means a different text, and attempts consumed in backoff by the previous version do
  // not count against it. The repoint records the version it moved from (`repointQueuedSideStage`,
  // `moved_from_version_id`), whose step then reports `skipped`, whether or not processing events are on.
  const repointedCount = await repointQueuedSideStage(db, { tenant: job.tenant, entryId: job.entryId, versionId: job.versionId, stage: "classify" },
      "now() + make_interval(secs => $4::int)", job.delaySeconds)
  if (repointedCount > 0) {
    // A repoint also wakes the worker: the delay may be 0, in which case the job should run now.
    await signalJobReadyOnce(db)
    return
  }
  await db.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, api_key_id, principal_id, route, run_after)
     VALUES ($1, $2, $3, $4, 'classify', $6, $7, $8, now() + make_interval(secs => $5::int))
     ON CONFLICT DO NOTHING`,
    [
      `job_cls_${hashParts([job.tenant, job.entryId, job.versionId, ...(job.rescheduleKey === undefined ? [] : [job.rescheduleKey])]).slice(0, 16)}`,
      job.tenant,
      job.entryId,
      job.versionId,
      job.delaySeconds,
      ...jobAttributionColumns(),
    ],
  )
  // Sent on the same handle as the enqueue: the notification shares the job row's transaction and PostgreSQL delivers
  // it only at COMMIT, so a notified process always sees the job.
  await signalJobReadyOnce(db)
}

type ClassifyTargetRow = {
  readonly entry_id: string
  readonly version_id: string
  readonly collection_id: string | null
  /**
   * The entry's Space at read time (raw value; the default Space is not folded to NULL), used before commit to detect a
   * move.
   */
  readonly space_id: string
  readonly source_type: string
  readonly occurred_at: string | null
  readonly created_at: string
  readonly canonical_url: string | null
  readonly content: string | null
  readonly title: string | null
  readonly capture_kind: string | null
  readonly capture_meta: Record<string, unknown> | null
  readonly classified_version_id: string | null
  readonly fingerprint: string | null
}

/**
 * Loads the version of the entry that should be classified now, with its text.
 *
 * Uses `current_version_id` rather than the job row's `version_id`: another version may have been published within the
 * merge window. The repoint shares that publish's transaction, so the two normally agree; if a version is published
 * while the job runs, the database state wins and the recheck at the end schedules a second run.
 *
 * The shape matches the single-row form of `syncChangesAsRawEvents`: the `content` the classifier receives must be
 * identical to the manual consolidation path, or the same content could be classified differently on the two paths.
 *
 * `engine` must be the tenant view of this job (`withEngineTenant` in `runClassify`), not the worker process engine;
 * see the start of `runClassify`.
 */
async function loadClassifyTarget(engine: Engine, entryId: string): Promise<ClassifyTargetRow | undefined> {
  const result = await engine.db.query<ClassifyTargetRow>(
    `SELECT e.id AS entry_id, e.current_version_id AS version_id,
            CASE WHEN ${legacyDefaultSpacePredicate("space")}
              THEN NULL ELSE e.collection_id END AS collection_id,
            e.collection_id AS space_id,
            e.source_type, e.occurred_at, e.created_at, e.canonical_url,
            d.content, d.title, cap.kind AS capture_kind, cap.meta AS capture_meta,
            classification.value AS classified_version_id,
            fingerprint.value AS fingerprint
       FROM entries e
       JOIN versions v ON v.id = e.current_version_id AND v.status = 'published'
       LEFT JOIN documents d ON d.version_id = v.id
       LEFT JOIN captures cap ON cap.version_id = v.id
       JOIN collections space ON space.tenant = e.tenant AND space.id = e.collection_id
       LEFT JOIN meta classification ON classification.key = $2 || e.id
       LEFT JOIN meta fingerprint ON fingerprint.key = $3
      WHERE e.id = $1 AND e.tenant = $4 AND e.deleted = FALSE`,
    [entryId, CLASSIFICATION_KEY_PREFIX, fingerprintKey(entryId), engine.tenant],
  )
  return result.rows[0]
}

/**
 * Columns needed to build one raw event. Memory distillation after publish (`stage-distill.ts`) reads the same columns
 * and uses the same `rawEvent`: the classifier and the distiller must receive the same shape for the same content.
 */
export type RawEventSourceRow = Pick<
  ClassifyTargetRow,
  | "entry_id" | "source_type" | "occurred_at" | "created_at" | "canonical_url"
  | "content" | "title" | "capture_kind" | "capture_meta"
>

/** Single-row form of `rawEventContent` in `syncChangesAsRawEvents`; both must produce the same shape. */
function rawEventContent(row: RawEventSourceRow): Record<string, unknown> {
  if (row.capture_kind === "file") {
    const meta = row.capture_meta ?? {}
    return {
      kind: "file",
      blobRef: meta["file_id"],
      filename: meta["filename"] ?? "文件",
      mime: meta["mime"] ?? "application/octet-stream",
      ...(row.content ? { extractedText: row.content } : {}),
    }
  }
  if (row.canonical_url !== null) {
    return {
      kind: "url",
      url: row.canonical_url,
      ...(row.title ? { title: row.title } : {}),
      ...(row.content ? { scrapedText: row.content } : {}),
    }
  }
  return { kind: "text", text: row.content ?? "" }
}

export function rawEvent(row: RawEventSourceRow): RawEventLike {
  return {
    id: row.entry_id,
    capturedAt: new Date(row.occurred_at ?? row.created_at).toISOString(),
    source: { kind: row.source_type, deviceId: row.source_type },
    content: rawEventContent(row),
  }
}

type ClassifyOutcome = "classified" | "unchanged" | "skipped" | "not_applicable" | "not_configured"

type ClassifyAttempt =
  | { readonly kind: "classified"; readonly tags: readonly EvoEventTag[] }
  | { readonly kind: "not_applicable" | "not_configured" }
  | { readonly kind: "failed"; readonly reason: string }

/**
 * Runs one classification. A model failure is returned to the caller, not swallowed: `runClassify` turns it into a
 * retry with backoff. Classification is a side stage product: its terminal handling is in `jobs/transitions.ts` and
 * never touches the version or its availability for retrieval.
 */
async function classifyOnce(engine: Engine, row: ClassifyTargetRow): Promise<ClassifyAttempt> {
  const event = rawEvent(row)
  // Nothing to classify (a bare link whose text was not fetched): the same test as manual consolidation.
  if (!needsAttribution(event)) return { kind: "not_applicable" }
  const [folders, tagNames] = await Promise.all([
    classifierFolders(engine, row.collection_id ?? undefined),
    classifierTagNames(engine, row.collection_id ?? undefined),
  ])
  let result
  try {
    // The abort signal of the current job: an in-flight model call stops on cancel, delete or lease loss.
    result = await engine.classifier.classifyEvents(attributionPrompt([event], folders, tagNames), currentJobSignal())
  } catch (error) {
    // The free plan's model quota is exhausted: this is not an upstream failure and a retry would fail the same way, so
    // the worker marks it as a permanent failure.
    if (isModelQuotaExceeded(error)) throw error
    const reason = error instanceof Error ? error.message : "unknown"
    log.warn("classify.provider_failed", { entry_id: row.entry_id, reason })
    return { kind: "failed", reason }
  }
  if (result.kind === "not_configured") return { kind: "not_configured" }
  if (result.kind === "failed") {
    log.warn("classify.extraction_failed", { entry_id: row.entry_id, reason: result.reason })
    return { kind: "failed", reason: result.reason }
  }
  const parsed = parseAttributions(result.json, [event], folders)
  if (parsed.length === 0) {
    // Conservative fallback, as in manual consolidation: do not fabricate user facts, and do not let one
    // non-deterministic output block the content forever.
    log.warn("classify.fallback", { entry_id: row.entry_id })
  }
  // The result is not stored here: writes happen only in the fenced commit (`runClassify`), so nothing is written on
  // cancel or lease loss.
  return { kind: "classified", tags: completeAttributions([event], parsed) }
}

async function recordFingerprint(db: LineageDb, entryId: string, fingerprint: string): Promise<void> {
  await db.query(
    `INSERT INTO meta (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = $2`,
    [fingerprintKey(entryId), fingerprint],
  )
}

/** What the commit writes: the classification tags, if any, and the text fingerprint. */
type ClassifyWrite = { readonly tags?: readonly EvoEventTag[]; readonly fingerprint: string }

export async function runClassify(engine: Engine, job: JobRow): Promise<void> {
  // The tenant view of this job, not the process engine (see `job-row.ts`): one hosted worker serves all tenants and
  // `engine.tenant` is a process constant fixed by `MIRABASE_TENANT` (`tenant_local` when unset). The `entries` and
  // `folders` this file reads and the `event_tags` and projection intents it writes are all filtered or stamped by
  // `engine.tenant`; the wrong one raises no error and finds no rows, so every entry would end as `not_applicable`.
  const scoped = withEngineTenant(engine, job.tenant)
  const row = await loadClassifyTarget(scoped, job.entry_id)
  let outcome: ClassifyOutcome = "not_applicable"
  let skipReason: string | undefined
  let write: ClassifyWrite | undefined
  if (developerApiEnabled(engine.env) && row !== undefined && row.version_id !== null) {
    // A job queued before the developer API stopped classifying (`autoClassifyEnabled`) finishes without a model call.
    outcome = "skipped"
    skipReason = "developer_api"
  } else if (row !== undefined && row.version_id !== null) {
    skipReason = sideStageSkipReason("classify", { sourceType: row.source_type, content: row.content ?? "" })
    const fingerprint = classificationFingerprint(row.content ?? "")
    // Both skip tests apply: an equal fingerprint means the text is unchanged, and a classified marker equal to the
    // current version means this version is already classified (as after a manual consolidation).
    const alreadyClassified = row.classified_version_id === row.version_id
    if (skipReason !== undefined) {
      outcome = "skipped"
    } else if (row.fingerprint === fingerprint || alreadyClassified) {
      outcome = "unchanged"
      if (row.fingerprint !== fingerprint) write = { fingerprint }
    } else {
      const attempt = await classifyOnce(scoped, row)
      // Thrown so the worker calls failLeasedJob: rescheduled with backoff, bounded by MAX_JOB_ATTEMPTS.
      if (attempt.kind === "failed") throw sideStageProviderFailure("classify", attempt.reason, job.attempts)
      outcome = attempt.kind
      if (attempt.kind === "classified") write = { tags: attempt.tags, fingerprint }
    }
  }
  // The tags and the fingerprint are written only in the fenced commit: after a cancel or lease loss nothing is
  // written. The commit locks the entry first and then checks that it is still in the same Space. If the entry moved
  // during the model call, the tags were chosen from the old Space's categories and would not exist in the new Space,
  // and the reclassification queued by the move would be blocked by the fingerprint and classified marker written here.
  // Locking the entry first also fixes the lock order: entry first, as in publish and move.
  //
  // Under the same lock the entry must still be at this version: if another version was published during the model
  // call, the result describes the previous text. In both cases nothing is written and the job is rescheduled in place
  // to the current version in the same transaction (`finishSideStageJob`). Marking it done and rescheduling separately
  // could lose the job in a crash, because the running job blocks the one that publish or move enqueues through the
  // dedup index.
  //
  // Soft-deleted and not yet cleaned up: nothing is written and the job is deferred, not marked done
  // (`deferWhileSoftDeleted`).
  const superseded = await engine.db.transaction(async (tx): Promise<"moved" | "version" | "deferred" | undefined> => {
    await assertActiveLease(tx, job)
    const entry = await lockSideStageEntry(tx, job)
    if (entry?.deleted === true) {
      await finishSideStageJob(tx, job, deferWhileSoftDeleted(job, entry))
      return "deferred"
    }
    if (row === undefined || entry === undefined) {
      // The target was missing at read time but is present under the lock (soft-deleted at read, restored before
      // commit). Do not mark the job done on the empty result from outside the transaction: a restore before cleanup
      // does not rerun the main chain, so nothing else would classify the entry. Reschedule in place and read again.
      const reappeared = row === undefined && entry !== undefined && entry.current_version_id !== null
        && await loadClassifyTarget(engineInTransaction(scoped, tx), job.entry_id) !== undefined
      await finishSideStageJob(
        tx,
        job,
        reappeared && entry.current_version_id !== null
          ? { versionId: entry.current_version_id, delaySeconds: autoClassifyDelaySeconds(engine.env) }
          : undefined,
      )
      return undefined
    }
    const stale = entry.collection_id !== row.space_id ? "moved" : entry.current_version_id !== row.version_id ? "version" : undefined
    if (stale === undefined) {
      if (write !== undefined) {
        const inTx = engineInTransaction(scoped, tx)
        if (write.tags !== undefined) {
          await saveEventTags(inTx, write.tags)
          await markEntriesClassified(inTx, [{ entryId: row.entry_id, versionId: row.version_id }])
        }
        await recordFingerprint(tx, row.entry_id, write.fingerprint)
      }
      await finishSideStageJob(tx, job, undefined)
      return undefined
    }
    // After a move, schedule by the same rule as publish (nothing is queued when the switch is off or no model is
    // configured).
    const wanted = stale === "version" || (autoClassifyEnabled(engine.env) && isEventClassifierConfigured(engine.classifier))
    await finishSideStageJob(
      tx,
      job,
      wanted && entry.current_version_id !== null
        ? { versionId: entry.current_version_id, delaySeconds: autoClassifyDelaySeconds(engine.env) }
        : undefined,
    )
    return stale
  })
  log.info("classify.finished", {
    entry_id: job.entry_id,
    outcome: superseded === "moved" ? "superseded_by_move" : superseded === "version" ? "superseded" : superseded ?? outcome,
    ...(skipReason === undefined ? {} : { skip_reason: skipReason }),
  })
}

/**
 * Resets classification when an entry moves to another Space: clears the tags chosen from the old Space's folder names
 * and schedules a new classification for the new Space.
 *
 * The classification's `collection` was chosen among the old Space's user categories (`classifierFolders` is per Space)
 * and names a category that does not exist in the new Space, yet `GET /entries/{id}/classification` would still return
 * it and auto-classification would not rerun because the text fingerprint is unchanged. So the tags, the classified
 * marker and the text fingerprint are all cleared, and a classification is scheduled by the publish rule (only cleared
 * when the switch is off or no model is configured).
 *
 * Runs in the caller's transaction, together with the Space change.
 */
export async function resetClassificationForMove(
  tx: LineageDb,
  engine: Engine,
  input: { readonly tenant: string; readonly entryId: string; readonly versionId: string | null },
): Promise<void> {
  await tx.query("DELETE FROM event_tags WHERE tenant = $1 AND entry_id = $2", [input.tenant, input.entryId])
  await tx.query("DELETE FROM meta WHERE key = ANY($1::text[])", [
    [`${CLASSIFICATION_KEY_PREFIX}${input.entryId}`, fingerprintKey(input.entryId)],
  ])
  if (input.versionId === null) return
  await scheduleClassificationAfterPublish(tx, engine, {
    tenant: input.tenant,
    entryId: input.entryId,
    versionId: input.versionId,
    // This version has most likely been classified once (that job is done), so a new id is needed to schedule it again.
    rescheduleKey: `move:${randomUUID()}`,
  })
}

/**
 * Entry point for the publish stage: no job is queued when the switch is off or no model is configured.
 *
 * Calls without `rescheduleKey` (publish) get a new id each time, as in `scheduleDistillAfterPublish`: the same version
 * can be published again (a restore from trash reruns it), and an id derived from (tenant, entry, version) would hit
 * the old job's primary key and be silently dropped by `ON CONFLICT DO NOTHING`, while cleanup has already removed the
 * tags and fingerprint. Scheduling again costs nothing extra: a queued job is repointed (per-entry dedup index,
 * migration 0059) and a finished one is stopped by the fingerprint.
 */
export async function scheduleClassificationAfterPublish(
  db: LineageDb,
  engine: Engine,
  job: { readonly tenant: string; readonly entryId: string; readonly versionId: string; readonly rescheduleKey?: string },
): Promise<void> {
  if (!autoClassifyEnabled(engine.env)) return
  if (!isEventClassifierConfigured(engine.classifier)) return
  await scheduleEntryClassification(db, {
    tenant: job.tenant,
    entryId: job.entryId,
    versionId: job.versionId,
    rescheduleKey: job.rescheduleKey ?? `publish:${randomUUID()}`,
    delaySeconds: autoClassifyDelaySeconds(engine.env),
  })
}
