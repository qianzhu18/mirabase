import type { Queryable } from "@mirabase/database"
import { snapEnd } from "@mirabase/text-boundaries"

import { embedderDimensions } from "../adapters/embedding.js"
import { isFactExtractorConfigured } from "../adapters/llm.js"
import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"
import type { Engine } from "../engine.js"
import { withEngineTenant } from "../engine.js"
import { newId } from "../ids.js"
import { currentJobSignal } from "../jobs/job-signal.js"
import { assertActiveLease } from "../jobs/lease-guard.js"
import { developerApiEnabled } from "../developer-api/config.js"
import { signalJobReadyOnce } from "../jobs/wakeup.js"
import {
  memoryEntrySql, readVersionCues, replaceVersionCueEmbeddings, type EmbeddedCue,
} from "../memory/applicability-cue-embeddings.js"
import {
  APPLICABILITY_CUES_SYSTEM_PROMPT, applicabilityCuesUserPrompt, parseApplicabilityCues,
} from "../memory-model/applicability-cues.js"
import { log } from "../observability/logger.js"
import { jobAttributionColumns } from "../observability/provider-calls.js"
import { EmbeddingShapeError, type LineageDb } from "../processing/lineage-types.js"
import { isModelQuotaExceeded } from "../processing-contracts/quota-exceeded.js"
import { tenantDistillPaused, tenantDistillPauseRemainingSeconds } from "./distill-pause.js"
import type { JobRow } from "./job-row.js"
import {
  acquireStagePacingLock, deferWhileSoftDeleted, finishSideStageJob, lockSideStageEntry, repointQueuedSideStage,
} from "./side-stage-finish.js"
import { sideStageProviderFailure } from "./side-stage-policy.js"
import { pauseForModelQuota, pauseWhenOutOfModelTokens } from "./stage-distill.js"

/**
 * "Applies when" cues for memories whose writer gave none (`memory-model/applicability-cues.ts`), generated after
 * publish with the model configured for distillation and stored as the version's rows of `memory_cue_embeddings`, where
 * the writer's cues are stored too. Most writers give none, and a memory without cues never comes up for a task that
 * does not mention it (`recall/applicable-memory-read.ts`).
 *
 * The skeleton is that of `stage-summarize.ts`: one job per entry (core migration 3), a coalescing window, repointing
 * to the newest version, a fenced commit, bounded retries with backoff, and no effect on the published version.
 * Differences:
 *
 * - It runs only for a memory (the predicate of `readVersionCues`) whose version has no writer cues. The writer's cues
 *   always win.
 * - Nothing records "done" except the rows themselves: a version that has rows is finished, without a model call. A
 *   memory for which the model returns no cue has no rows and is asked about again when the same version is published
 *   again (a restore from the trash, a re-index), which is rare and costs one short call.
 * - The index commit replaces a version's rows with the writer's cues, which wipes generated ones. Every index commit
 *   enqueues publish, and publish schedules this stage again (`scheduleCuesAfterPublish`), including for a current
 *   version that is no longer the latest.
 * - The memory's text goes to the distillation model, so the gates of distillation hold here too: an entry its owner
 *   excluded from memory processing (`memory_exclude`) is never sent, and while the tenant's distillation is paused (by
 *   an operator, or the plan's model budget used up) the job waits for the pause to end without a model call. A
 *   written memory (`memory_kind` set) has `memory_exclude` on from its write (`cloud-api/memory-correction.ts`): there
 *   it only says that no facts are distilled from a memory, not that the owner withheld it, so it does not stop this
 *   stage. No route excludes the other memory entries today (`PATCH /v2/entries` does not reach account-memory
 *   entries); the gate keeps the rule for one that is excluded some other way.
 * - Its model calls are recorded under the `distill` stage of the provider-call ledger, cost report and budget: the
 *   stage list is closed (`PROVIDER_CALL_STAGES`), and a cue call is one short call per memory.
 */

/** Default coalescing window: long enough to merge the publishes of a memory being corrected, short otherwise. */
export const DEFAULT_AUTO_CUES_DELAY_SECONDS = 15

const DISABLED_VALUES = new Set(["off", "0", "false", "no"])

export function autoCuesEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  const raw = env["MIRABASE_AUTO_CUES"]?.trim().toLowerCase()
  return raw === undefined || raw === "" || !DISABLED_VALUES.has(raw)
}

export function autoCuesDelaySeconds(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env["MIRABASE_AUTO_CUES_DELAY_SECONDS"]?.trim()
  if (raw === undefined || raw === "") return DEFAULT_AUTO_CUES_DELAY_SECONDS
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) return DEFAULT_AUTO_CUES_DELAY_SECONDS
  return Math.floor(value)
}

/**
 * Characters of a memory sent to the model. A memory is a sentence or two; a whole note confirmed as a memory is cut
 * here, since its opening says what it is about and the call must stay short.
 */
const MAX_CUE_PROMPT_CHARS = 4_000
const CUE_PROMPT_CUT_SLACK = 200

/**
 * Embeds cues as queries: a cue reads like a request and is matched against the task of a context request, which is
 * embedded as a query too. Shared by the index stage (the writer's cues) and this one (generated cues), so both store
 * vectors of the same kind and shape.
 */
export async function embedCues(engine: Engine, cues: readonly string[]): Promise<readonly EmbeddedCue[]> {
  if (cues.length === 0) return []
  const vectors = await engine.embedder.embed(cues, "query", currentJobSignal())
  const expected = embedderDimensions(engine.embedder)
  if (vectors.length !== cues.length || vectors.some((vector) => vector.length !== expected)) {
    throw new EmbeddingShapeError(
      { count: cues.length, dimension: expected },
      { count: vectors.length, dimensions: vectors.map((vector) => vector.length) },
    )
  }
  return cues.map((cue, index) => ({ cue, vector: vectors[index] ?? [] }))
}

/**
 * Schedules cue generation for an entry, or repoints the already queued job to the new version and delays it. Mirrors
 * `scheduleEntrySummarization`. The job id is random: deduplication is done by the per-entry index and by repointing,
 * and an id derived from the version would collide with the finished job of an earlier publish of the same version.
 */
export async function scheduleEntryCues(
  db: LineageDb,
  job: { readonly tenant: string; readonly entryId: string; readonly versionId: string; readonly delaySeconds: number },
): Promise<void> {
  const repointedCount = await repointQueuedSideStage(db, { tenant: job.tenant, entryId: job.entryId, versionId: job.versionId, stage: "cue" },
    "now() + make_interval(secs => $4::int)", job.delaySeconds)
  if (repointedCount > 0) {
    await signalJobReadyOnce(db)
    return
  }
  await db.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, api_key_id, principal_id, route, run_after)
     VALUES ($1, $2, $3, $4, 'cue', $6, $7, $8, now() + make_interval(secs => $5::int))
     ON CONFLICT DO NOTHING`,
    [newId("job"), job.tenant, job.entryId, job.versionId, job.delaySeconds, ...jobAttributionColumns()],
  )
  await signalJobReadyOnce(db)
}

/**
 * The owner has not withheld the entry from memory processing. A written memory carries `memory_exclude` from its write,
 * so the flag is read only on the other memory entries (header).
 */
function notWithheldSql(alias: string): string {
  return `(${alias}.memory_kind IS NOT NULL OR ${alias}.memory_exclude = FALSE)`
}

/** Whether the switch is on and a model is configured: without either, nothing is scheduled and nothing is generated. */
export function cueGenerationAvailable(engine: Engine): boolean {
  return autoCuesEnabled(engine.env) && isFactExtractorConfigured(engine.distiller)
}

/**
 * Whether cues should be generated for this version: its entry is a memory and its write, like the writes of the
 * versions it was edited from, supplied none.
 */
export async function versionNeedsGeneratedCues(
  db: Queryable,
  input: { readonly tenant: string; readonly entryId: string; readonly versionId: string },
): Promise<boolean> {
  const memory = await db.query(
    `SELECT 1 FROM entries e WHERE e.id = $1 AND e.tenant = $2 AND ${notWithheldSql("e")} AND ${memoryEntrySql("e")}`,
    [input.entryId, input.tenant],
  )
  if (memory.rows.length === 0) return false
  return (await readVersionCues(db, input.versionId)).length === 0
}

/**
 * Entry point for the publish stage, in the publish transaction: schedules nothing when the switch is off, no model is
 * configured, the entry is not a memory, or the writer gave cues.
 */
export async function scheduleCuesAfterPublish(
  db: LineageDb,
  engine: Engine,
  job: { readonly tenant: string; readonly entryId: string; readonly versionId: string },
): Promise<void> {
  if (!cueGenerationAvailable(engine)) return
  if (!(await versionNeedsGeneratedCues(db, job))) return
  await scheduleEntryCues(db, { ...job, delaySeconds: autoCuesDelaySeconds(engine.env) })
}

type CueTarget = {
  readonly version_id: string
  readonly content: string | null
  readonly kind: string
  readonly has_rows: boolean
}

/**
 * The memory to write cues for: the entry's current version when it is published, live and a memory, with its text,
 * its kind and whether the version already has cue rows. Read at the start of the job and again under the entry lock
 * at commit.
 *
 * A Space memory is its entry: the text is the version's document and the kind is the entry's memory kind. An account
 * memory's entry is its evidence, whose document is the quote the memory was taken from; the memory itself is the
 * statement of the fact its item points to (written with the entry, `memory-store/service.ts`), so that is what the
 * model reads, with the item's kind.
 */
async function loadCueTarget(db: Queryable, job: JobRow): Promise<CueTarget | undefined> {
  const result = await db.query<CueTarget>(
    `SELECT e.current_version_id AS version_id, COALESCE(account.statement, d.content) AS content,
            COALESCE(e.memory_kind, account.kind, 'memory') AS kind,
            EXISTS (SELECT 1 FROM memory_cue_embeddings c WHERE c.version_id = e.current_version_id) AS has_rows
       FROM entries e
       JOIN versions v ON v.id = e.current_version_id AND v.entry_id = e.id AND v.status = 'published'
       LEFT JOIN LATERAL (
         SELECT content FROM documents WHERE version_id = v.id ORDER BY created_at DESC LIMIT 1
       ) AS d ON TRUE
       LEFT JOIN LATERAL (
         SELECT m.kind, f.statement FROM account_memory_items m
           LEFT JOIN facts f ON f.id = m.fact_id AND f.tenant = m.tenant
          WHERE m.tenant = e.tenant AND m.entry_id = e.id ORDER BY m.created_at DESC LIMIT 1
       ) AS account ON TRUE
      WHERE e.id = $1 AND e.tenant = $2 AND e.deleted = FALSE AND ${notWithheldSql("e")} AND ${memoryEntrySql("e")}`,
    [job.entry_id, job.tenant],
  )
  return result.rows[0]
}

function promptText(content: string): string {
  const trimmed = content.trim()
  return trimmed.length <= MAX_CUE_PROMPT_CHARS
    ? trimmed
    : trimmed.slice(0, Math.max(snapEnd(trimmed, MAX_CUE_PROMPT_CHARS, CUE_PROMPT_CUT_SLACK), 1))
}

type CueOutcome =
  // Rows written for the current version.
  | "generated"
  // The model answered that the memory applies to no future action: no rows.
  | "none"
  // The version already has rows, or its writer gave cues: nothing to do.
  | "unchanged"
  // Another version or other text became current during the call: the cues are dropped and the job follows it.
  | "superseded"
  // The entry is in the trash, or its rows were wiped while the job ran: the job runs again later.
  | "deferred"
  // The tenant's distillation is paused: no model call, and the job runs again when the pause ends.
  | "paused"
  | "not_applicable" | "not_configured"

/**
 * The model call, with the job's abort signal (an in-flight call stops on cancel, delete or lease loss). undefined when
 * the plan's model quota could not cover it: distillation is paused as it would be (`pauseForModelQuota`) and the job
 * waits for the pause to end.
 */
async function askForCues(scoped: Engine, job: JobRow, kind: string, text: string) {
  try {
    return await scoped.distiller.extractFacts(applicabilityCuesUserPrompt({ kind, text }), currentJobSignal(), APPLICABILITY_CUES_SYSTEM_PROMPT)
  } catch (error) {
    if (!isModelQuotaExceeded(error)) throw error
    await pauseForModelQuota(scoped, job.tenant, error)
    return undefined
  }
}

export async function runCue(engine: Engine, job: JobRow): Promise<void> {
  // The tenant view of this job, not the process engine (see `runSummarize`).
  const scoped = withEngineTenant(engine, job.tenant)
  const target = await loadCueTarget(scoped.db, job)
  let outcome: CueOutcome = "not_applicable"
  let generated: readonly EmbeddedCue[] | undefined
  if (target !== undefined) {
    const text = promptText(target.content ?? "")
    if (target.has_rows || (await readVersionCues(scoped.db, target.version_id)).length > 0) {
      outcome = "unchanged"
    } else if (!autoCuesEnabled(engine.env)) {
      // A job queued before the switch was turned off finishes without a model call.
      outcome = "not_configured"
    } else if (text !== "" && (await tenantDistillPaused(scoped.db, job.tenant) || await pauseWhenOutOfModelTokens(engine, scoped, job.tenant))) {
      outcome = "paused"
    } else if (text !== "") {
      const reply = await askForCues(scoped, job, target.kind, text)
      if (reply === undefined) {
        outcome = "paused"
      } else if (reply.kind === "failed") {
        throw sideStageProviderFailure("cue", reply.reason, job.attempts)
      } else if (reply.kind === "not_configured") {
        outcome = "not_configured"
      } else {
        const cues = parseApplicabilityCues(reply.json)
        // Not `{"cues": [...]}`: a failure to retry, not "this memory applies nowhere".
        if (cues === undefined) throw sideStageProviderFailure("cue", "unusable reply", job.attempts)
        generated = await embedCues(scoped, cues)
        outcome = cues.length === 0 ? "none" : "generated"
      }
    }
  }
  // The rows are written only in the fenced commit, so a cancel or a lost lease blocks the write, and only if what the
  // model saw is still what is current: the same version with the same text, of a live entry that is still a memory
  // without writer cues. Everything is read again under the entry lock, which publish and deletion take too.
  //
  // If another version was published while this job ran, its repoint could not reach the running row and the dedup
  // index blocked a new job, so this job reschedules itself in the same commit (`finishSideStageJob`). The same holds
  // when an index commit wiped the rows this job had found in place.
  await engine.db.transaction(async (tx) => {
    // The table has no write-fence trigger (core migration 2), so a writer takes the tenant lifecycle fence itself, and
    // takes it before any row lock, as `ingest/reembed.ts` does.
    if (generated !== undefined && generated.length > 0) await guardTenantLifecycleWrite(tx, job.tenant)
    await assertActiveLease(tx, job)
    const locked = await lockSideStageEntry(tx, job)
    // In the trash with cleanup not run: nothing is written, and the job waits for the restore or the cleanup
    // (`deferWhileSoftDeleted`). After cleanup or purge the entry cannot be locked and the job ends.
    if (locked?.deleted === true) {
      outcome = "deferred"
      await finishSideStageJob(tx, job, deferWhileSoftDeleted(job, locked))
      return
    }
    const current = locked === undefined ? undefined : await loadCueTarget(tx, job)
    if (current === undefined) {
      if (generated !== undefined) outcome = "superseded"
      await finishSideStageJob(tx, job, undefined)
      return
    }
    const followUp = { versionId: current.version_id, delaySeconds: autoCuesDelaySeconds(engine.env) }
    if (target === undefined || current.version_id !== target.version_id || current.content !== target.content) {
      // Unreadable at load and live now (restored before commit), or another version or text: read again later.
      outcome = target === undefined ? "deferred" : "superseded"
      await finishSideStageJob(tx, job, followUp)
      return
    }
    if (outcome === "paused") {
      // To the end of the pause, read with the database clock under the distill pacing lock, so a pause lifted
      // meanwhile also releases this job (`writeTenantDistillPause`); parked on the developer API, as a paused
      // distillation is (one account can hold thousands).
      await acquireStagePacingLock(tx, job.tenant, "distill")
      const pauseRemaining = await tenantDistillPauseRemainingSeconds(tx, job.tenant)
      await finishSideStageJob(tx, job, {
        ...followUp,
        delaySeconds: Math.max(followUp.delaySeconds, pauseRemaining ?? 0),
        ...(developerApiEnabled(engine.env) ? { park: true } : {}),
      })
      return
    }
    if (generated === undefined) {
      // Found in place at load and gone now: an index commit of this version replaced them meanwhile.
      const wiped = target.has_rows && !current.has_rows
      if (wiped) outcome = "deferred"
      await finishSideStageJob(tx, job, wiped ? followUp : undefined)
      return
    }
    if (generated.length > 0) {
      if ((await readVersionCues(tx, current.version_id)).length > 0) {
        outcome = "unchanged"
      } else {
        await replaceVersionCueEmbeddings(tx, {
          tenant: job.tenant, entryId: job.entry_id, versionId: current.version_id, model: engine.embedder.model, cues: generated,
        })
      }
    }
    await finishSideStageJob(tx, job, undefined)
  })
  log.info("cue.finished", {
    entry_id: job.entry_id,
    outcome,
    ...(outcome === "generated" && generated !== undefined ? { cue_count: generated.length } : {}),
  })
}
