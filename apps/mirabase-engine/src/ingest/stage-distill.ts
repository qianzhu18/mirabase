import { repointQueuedSideStage } from "./side-stage-finish.js"
import { randomUUID } from "node:crypto"

import { jobAttributionColumns } from "../observability/provider-calls.js"

import type { Queryable, Transaction } from "@mirabase/database"
import { recordVersionSettled } from "../change-feed/feed.js"

import {
  DEVELOPER_DIRECTIVE_EXTRACTION_RULES,
  DEVELOPER_FACT_EXTRACTION_SYSTEM_PROMPT,
  DEVELOPER_TYPED_FACT_EXTRACTION_SYSTEM_PROMPT,
  DIRECTIVE_EXTRACTION_RULES,
  TYPED_FACT_EXTRACTION_SYSTEM_PROMPT,
} from "../adapters/fact-extraction-prompt.js"
import { attributeSlotsEnabled, directiveMode } from "../memory/capability-switches.js"
import { DIRECTIVE_KIND, guardDirectiveFacts } from "../memory/directive-guard.js"
import { readKnownAttributes } from "../memory/attribute-slots.js"
import { documentLanguage } from "../memory-model/document-language.js"
import { isFactExtractorConfigured } from "../adapters/llm.js"
import { readCurrentEventTag } from "../memory/event-tags.js"
import type { EvoEventTag } from "../memory-model/event-tags.js"
import { engineInTransaction } from "../access/tenant-scope.js"
import type { AttributeLinkScope } from "../consolidation/attribute-revision.js"
import { DEFAULT_CONSOLIDATION_TIMEZONE } from "../consolidation/consolidate.js"
import {
  DISTILL_WINDOW_TIMEZONE,
  distillEntryWindows,
  distillWindowRuns,
  windowedDistillationFingerprint,
  type WindowedDistillationAttempt,
} from "../consolidation/entry-distill-windows.js"
import {
  distillEntry,
  distillationContentHash,
  entryDistillationFingerprint,
  entryDistillationPrompt,
  readEntryDistillation,
  reusableDistillation,
  retireEntryDistillation,
  reconcileEntryMemoriesOnPublish,
  settleEntryDistillation,
  suspendEntryDistillation,
  writeEntryDistillation,
  type EntryDistillationAttempt,
  type EntryDistillationInput,
  type ModelUsage,
} from "../consolidation/entry-distillation.js"
import type { DurableExtractionBatch } from "../consolidation/consolidation-extraction.js"
import { registerFactEntities } from "../consolidation/fact-entities.js"
import { withoutPlaceholderFacts } from "../consolidation/placeholder-facts.js"
import { withoutComputedDocumentDates } from "../consolidation/undated-document-dates.js"
import { eventText } from "../consolidation/content-attribution.js"
import type { Engine } from "../engine.js"
import { withEngineTenant } from "../engine.js"
import { developerApiEnabled, developerBillingEnabled, memoryEvidenceEnabled, resolveDeveloperLimits } from "../developer-api/config.js"
import { resolveLlmBackgroundRpm } from "../adapters/llm-call-budget.js"
import type { ConversationReview } from "../entries/entry-create.js"
import { AGENT_CONVERSATION_SOURCE_TYPE } from "../entries/source-types.js"
import { assertActiveLease } from "../jobs/lease-guard.js"
import { currentJobSignal } from "../jobs/job-signal.js"
import { signalJobReadyOnce } from "../jobs/wakeup.js"
import { log } from "../observability/logger.js"
import { hashParts } from "../processing/lineage-hash.js"
import { evalDistillSwitches } from "../tuning/eval-tuning.js"
import { conversationEvidenceExtraction } from "./conversation-evidence.js"
import { DISTILL_WINDOW_CALLS_PER_LEASE, distillWindowLimit } from "./distill-window-limit.js"
import { autoDistillEnabled } from "./auto-distill-switch.js"
import { tenantDistillPauseRemainingSeconds, tenantDistillPaused, writeTenantDistillPause } from "./distill-pause.js"
import { modelBudgetPausedUntil } from "../developer-api/model-budget.js"
import { isModelQuotaExceeded, type ModelQuotaExceededError } from "../processing-contracts/quota-exceeded.js"
import { nextMonthStart } from "../developer-api/plans.js"
import { freePlanTenantSql } from "../jobs/plan-sql.js"
import { planPolicy, type DistillLimits } from "../hosted-seam/plan-policy.js"
import type { JobRow } from "./job-row.js"
import {
  acquireStagePacingLock,
  deferWhileSoftDeleted,
  finishSideStageJob,
  lockSideStageEntry,
  type LockedSideStageEntry,
  type SideStageFollowUp,
} from "./side-stage-finish.js"
import { sideStageProviderFailure, sideStageSkipReason } from "./side-stage-policy.js"
import { rawEvent, type RawEventSourceRow } from "./stage-classify.js"

/**
 * Automatic memory distillation after publish.
 *
 * For every published entry this stage produces facts and relations in the entry's own tenant and Space, using the
 * consolidation distiller (`consolidation/entry-distillation.ts`). Facts only route retrieval; evidence still comes
 * from the current authorized text.
 *
 * The structure matches `stage-summarize.ts` and `stage-classify.ts`: merge window, per-entry dedup (migration 0068),
 * fingerprint skip, bounded minute-level backoff on model failure, the rate limit path for 429, fenced commit, and a
 * recheck of the current version at the end. The differences:
 *
 * - It waits for classification. The attribution gate turns only the user's own writing (or trusted confirmed memories)
 *   into facts, and attribution comes from classification. While a classify job is queued or running, this run does not
 *   call the model and is rescheduled after it. Under the evaluation tuning's `distill_windows` tier every entry is a trusted confirmed
 *   memory, so it neither waits nor reads attribution (`tuning/eval-tuning.ts`).
 * - Content that is not the user's own does not call the model, since nothing from it would be kept.
 * - Cost gates: a global concurrency cap (checked at claim time, `jobs/fencing.ts`), a per-tenant rate, the main switch
 *   (when off, queued jobs do not call the model either) and the per-tenant pause (`distill-pause.ts`).
 * - Retirement: on a switch to a new version with different text, an edit that empties the text, a Space move or
 *   cleanup after a soft delete, the old facts are retired in the same transaction (facts marked deleted, relations
 *   removed); purge removes them for good.
 */

/**
 * Merge window: half a minute later than classification (90 seconds), so classification has normally finished when
 * distillation runs.
 */
export const DEFAULT_AUTO_DISTILL_DELAY_SECONDS = 120
/**
 * Global cap on distill jobs running at once; when not configured it is derived from the background model call budget
 * (`distillConcurrency`). Distillation runs only on the enrichment workers (`jobs/worker-pool.ts`) and does not take
 * fast-path capacity; the real limit is the provider's requests per minute.
 */
export const DEFAULT_DISTILL_CONCURRENCY = 2
/**
 * Distillations per tenant per hour. Other deployment modes: jobs are spaced by it at enqueue time (one every 3600 / rate
 * seconds, `enqueueSpacingSeconds`). Free plan on the developer API: counted over a sliding hour at model-call time
 * (the distill rows of `llm_usage_events`, `distillPace`), with the monthly model budget as a backstop.
 */
export const DEFAULT_DISTILL_TENANT_RATE_PER_HOUR = 120
/**
 * Maximum distillation model calls per hour for paid plans and the root tenant. 2,400 per hour is 40 per minute: an
 * import of 300 documents is distilled within 8 minutes, and at about 2k tokens per call a tenant uses at most about
 * 80k tokens per minute.
 */
export const DEFAULT_DISTILL_PAID_RATE_PER_HOUR = 2400
/**
 * Distill concurrency is derived from this budget: one distillation takes 5–10 seconds, so concurrency N uses 6N–12N
 * calls per minute. RPM / 20 goes to distillation and the rest to classification and summaries.
 */
const DISTILL_SHARE_OF_LLM_RPM = 20
/** Seconds after the pending classification at which a waiting distillation runs again. */
const CLASSIFICATION_WAIT_MARGIN_SECONDS = 30

type EnvMap = Readonly<Record<string, string | undefined>>

// The switch is parsed in a leaf module: `createEngine` calls it before opening the database, and this file depends on
// engine.ts.
export { AUTO_DISTILL_ENV, autoDistillEnabled } from "./auto-distill-switch.js"

/**
 * A throttle only: an invalid value falls back to the default (as in `autoSummarizeDelaySeconds`). 0 is valid and tests
 * use it.
 */
export function autoDistillDelaySeconds(env: EnvMap): number {
  return nonNegativeInteger(env["MIRABASE_AUTO_DISTILL_DELAY_SECONDS"], DEFAULT_AUTO_DISTILL_DELAY_SECONDS)
}

/**
 * Returns the global concurrency cap, a positive integer. `MIRABASE_DISTILL_CONCURRENCY` wins when set; an invalid
 * value or 0 falls back to the derived value, since 0 would suspend distillation forever (use the main switch to turn
 * it off). Otherwise it is derived from the background model budget, `MIRABASE_LLM_BACKGROUND_RPM / 20`, at least 2;
 * with no budget configured it is 2.
 */
export function distillConcurrency(env: EnvMap): number {
  const rpm = resolveLlmBackgroundRpm(env)
  const derived = rpm === undefined ? DEFAULT_DISTILL_CONCURRENCY : Math.max(DEFAULT_DISTILL_CONCURRENCY, Math.floor(rpm / DISTILL_SHARE_OF_LLM_RPM))
  const value = nonNegativeInteger(env["MIRABASE_DISTILL_CONCURRENCY"], derived)
  return value === 0 ? derived : value
}

export function distillPaidRatePerHour(env: EnvMap): number {
  const raw = env["MIRABASE_DISTILL_PAID_RATE_PER_HOUR"]?.trim()
  if (raw === undefined || raw === "") return DEFAULT_DISTILL_PAID_RATE_PER_HOUR
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_DISTILL_PAID_RATE_PER_HOUR
}

/**
 * Returns how many times per hour this tenant may call the distillation model. With the developer API off it is always
 * `MIRABASE_DISTILL_TENANT_RATE_PER_HOUR`. On the developer API it is `MIRABASE_DISTILL_PAID_RATE_PER_HOUR` unless the
 * build's plan policy gives the tenant's plan another rate (`developerDistillLimits`). The plan is read by the same
 * rule as quotas and approval (`tenantPlanSql` in `developer-api/plans.ts`: only the Owner row, `standard` without an
 * account row).
 */
export async function distillRatePerHourFor(db: Queryable, env: EnvMap, tenant: string): Promise<number> {
  if (!developerApiEnabled(env)) return distillTenantRatePerHour(env)
  return developerDistillLimits(env, await developerFreePlan(db, env, tenant)).perHour
}

/**
 * The distillation rate and window limit of a developer-API tenant: the deployment's settings, or what the build's plan
 * policy gives an account served on the free tier (`free`, from `developerFreePlan`). The open build has no free tier.
 */
export function developerDistillLimits(env: EnvMap, free: boolean): DistillLimits {
  return planPolicy().distillLimits(env, free ? "free" : "standard", {
    perHour: distillPaidRatePerHour(env), tenantPerHour: distillTenantRatePerHour(env), windows: distillWindowLimit(env),
  })
}

/**
 * Whether a developer-API tenant is served on the free tier (the root tenant never is); one statement. Free tier = Owner
 * row on the free plan and no purchased tokens held (`PlanSql.freePlanTenantSql`, `migrations/schema-sql.ts`; review
 * 1125 C2): a paying account gets the paid rate and window limit while it holds purchased tokens.
 */
export async function developerFreePlan(db: Queryable, env: EnvMap, tenant: string): Promise<boolean> {
  if (env["MIRABASE_DEVELOPER_ROOT_TENANT"]?.trim() === tenant) return false
  const sql = freePlanTenantSql("$1", { prepaidBilling: developerBillingEnabled(env) })
  return (await db.query<{ readonly free: boolean }>(`SELECT ${sql} AS free`, [tenant])).rows[0]?.free === true
}

/**
 * Whether the tenant may call the distillation model now. `waitSeconds` is 0 while the model calls of the past hour
 * (the `model_calls` of the distill rows of `llm_usage_events`) are below the limit; otherwise it is the seconds until
 * the earliest of them turns one hour old. `remaining` is how many calls are left in the hour.
 *
 * Counted in model calls, not jobs: a windowed distillation records one row for all its windows, so
 * counting rows let one long file make hundreds of calls under a per-hour limit of jobs.
 *
 * Used only on the developer API (`planDistill`), where the rate is judged at model-call time instead of spacing jobs
 * at enqueue time: spacing chains all of a tenant's distill jobs, so one large import delays every later upload in
 * other Spaces, and jobs that skip the model still occupy a position. There, enqueueing is not spaced, claiming rotates
 * fairly by flow and only real model calls count. Jobs of other deployment modes are still spaced at enqueue time
 * (`enqueueSpacingSeconds`).
 *
 * A job that finds the hour used up does not wait for the same instant as the others: `slotSeconds` is the tenant's
 * interval (3600 / rate) and the reschedule books its own slot with it (`slotSeconds` in `finishSideStageJob`), so N
 * backlog jobs are each claimed once.
 */
export type DistillPace = { readonly waitSeconds: number; readonly slotSeconds: number; readonly remaining?: number }

export async function distillPace(db: Queryable, env: EnvMap, tenant: string, free?: boolean): Promise<DistillPace> {
  const perHour = !developerApiEnabled(env) ? distillTenantRatePerHour(env)
    : developerDistillLimits(env, free ?? await developerFreePlan(db, env, tenant)).perHour
  const rate = Math.max(1, Math.floor(perHour))
  const slotSeconds = 3600 / rate
  const row = (await db.query<{ readonly used: number; readonly wait_seconds: number | null }>(
    `SELECT COALESCE(sum(model_calls), 0)::int AS used,
            GREATEST(1, ceil(extract(epoch FROM min(created_at) + interval '1 hour' - now())))::int AS wait_seconds
       FROM llm_usage_events
      WHERE tenant = $1 AND stage = 'distill' AND NOT rate_exempt AND created_at > now() - interval '1 hour'`,
    [tenant],
  )).rows[0]
  const used = row?.used ?? 0
  return used < rate ? { waitSeconds: 0, slotSeconds, remaining: rate - used } : { waitSeconds: row?.wait_seconds ?? 1, slotSeconds, remaining: 0 }
}


export function distillTenantRatePerHour(env: EnvMap): number {
  const raw = env["MIRABASE_DISTILL_TENANT_RATE_PER_HOUR"]?.trim()
  if (raw === undefined || raw === "") return DEFAULT_DISTILL_TENANT_RATE_PER_HOUR
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_DISTILL_TENANT_RATE_PER_HOUR
}

export function distillSpacingSeconds(env: EnvMap): number {
  return 3600 / distillTenantRatePerHour(env)
}

/**
 * Returns the per-tenant spacing in seconds at enqueue time (a new job is not earlier than the tenant's latest queued
 * distillation plus the interval). With the developer API off: `distillSpacingSeconds`, 30 seconds at 120 per hour. On
 * the developer API: null, no spacing; the rate is judged at model-call time (`distillPace`).
 */
export function enqueueSpacingSeconds(env: EnvMap): number | null {
  return developerApiEnabled(env) ? null : distillSpacingSeconds(env)
}

function nonNegativeInteger(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim()
  if (trimmed === undefined || trimmed === "") return fallback
  const value = Number(trimmed)
  if (!Number.isFinite(value) || value < 0) return fallback
  return Math.floor(value)
}

/**
 * Schedules a distillation for the entry, or repoints the queued one to the new version.
 *
 * The logic mirrors `scheduleEntrySummarization` plus the per-tenant rate: a new job is not earlier than the tenant's
 * latest queued distillation plus the interval (`jobs_distill_pacing_ix` from migration 0068, one backward index scan).
 * Repointing only pushes later, never earlier, so consecutive publishes during editing do not jump the queue. This is
 * spacing at enqueue time, not an exact sliding window: retries and rate limit backoff are separate.
 */
export async function scheduleEntryDistillation(
  db: Transaction,
  job: {
    readonly tenant: string
    readonly entryId: string
    readonly versionId: string
    readonly delaySeconds: number
    /**
     * null: the job does not queue behind the tenant's other distillations and runs when due (`/v2` conversation
     * batches, see `publishDistillSchedule`).
     */
    readonly spacingSeconds: number | null
    /**
     * A fresh value when the same version must be scheduled again (Space move, waiting for classification, backfill);
     * see `scheduleEntrySummarization`.
     */
    readonly rescheduleKey?: string
    /**
     * Marks the new job as parked (`jobs.parked`, see `SideStageFollowUp.park`): a distillation paused until next month
     * on the developer API.
     */
    readonly park?: boolean
  },
): Promise<void> {
  await acquireStagePacingLock(db, job.tenant, "distill")
  const repointedCount = await repointQueuedSideStage(db, { tenant: job.tenant, entryId: job.entryId, versionId: job.versionId, stage: "distill" },
      "GREATEST(run_after, now() + make_interval(secs => $4::double precision))", job.delaySeconds)
  if (repointedCount > 0) {
    await signalJobReadyOnce(db)
    return
  }
  await db.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, api_key_id, principal_id, route, parked, run_after)
     VALUES (
       $1, $2, $3, $4, 'distill', $7, $8, $9, $10,
       GREATEST(
         now() + make_interval(secs => $5::double precision),
         CASE WHEN $6::double precision IS NULL THEN '-infinity'::timestamptz ELSE COALESCE(
           (SELECT paced.run_after FROM jobs paced
             WHERE paced.tenant = $2 AND paced.stage = 'distill' AND paced.status = 'queued'
             ORDER BY paced.run_after DESC LIMIT 1),
           '-infinity'::timestamptz
         ) + make_interval(secs => $6::double precision) END
       )
     )
     ON CONFLICT DO NOTHING`,
    [
      `job_dst_${hashParts([job.tenant, job.entryId, job.versionId, ...(job.rescheduleKey === undefined ? [] : [job.rescheduleKey])]).slice(0, 16)}`,
      job.tenant,
      job.entryId,
      job.versionId,
      job.delaySeconds,
      job.spacingSeconds,
      ...jobAttributionColumns(),
      job.park === true,
    ],
  )
  await signalJobReadyOnce(db)
}

function inTenantTransaction(engine: Engine, tenant: string, tx: Transaction): Engine {
  return engineInTransaction(withEngineTenant(engine, tenant), tx)
}

/**
 * Whether files on the developer API produce memories (`MIRABASE_DEVELOPER_FILE_MEMORY`): `distill` (the default)
 * distills them like conversations and notes; `index_only` only indexes them. A bulk import otherwise queues a
 * distillation per document, which waits for classification and uses model budget although the document is already
 * fully available to search. Conversations and text written through `ingest` are always distilled. `index_only` is
 * recommended for production (`docs/runbooks/ingest-capacity.md`); the default stays `distill` because existing callers
 * rely on files producing memories. Other deployment modes do not read it.
 */
export type DeveloperFileMemory = "index_only" | "distill"

export function developerFileMemory(env: EnvMap): DeveloperFileMemory {
  return env["MIRABASE_DEVELOPER_FILE_MEMORY"]?.trim().toLowerCase() === "index_only" ? "index_only" : "distill"
}

async function fileIndexOnly(db: Transaction, env: EnvMap, tenant: string, entryId: string): Promise<boolean> {
  if (!developerApiEnabled(env) || developerFileMemory(env) === "distill") return false
  const row = await db.query<{ readonly source_type: string }>(
    "SELECT source_type FROM entries WHERE tenant = $1 AND id = $2",
    [tenant, entryId],
  )
  return row.rows[0]?.source_type === DEVELOPER_FILE_SOURCE_TYPE
}

/**
 * Whether this entry is distilled as document memory: on the developer API, a file written through `/v2` (by path, or an
 * attachment of a conversation batch) with files distilled (`MIRABASE_DEVELOPER_FILE_MEMORY=distill`), and a text or
 * web page written through `POST /v2/spaces/{s}/ingest` (`kind: "text"` or `"url"`: emails, transcripts, meeting
 * notes, articles).
 *
 * Before 2026-11-29 such files went through the attribution gate of the other deployment modes: only a file the classifier judged to be
 * the user's own writing (`userRelation=personal`) was distilled, and the prompt asked for facts about "the user". A
 * design doc, a runbook or a README is about a system, not about the person who stored it, so most files were judged
 * `external` and produced no memory at all, and an edit whose new version
 * the classifier judged otherwise retired the old memories with nothing in their place. Texts and pages written through
 * `ingest` kept the gate one day longer, so an email, a transcript or a web page almost never produced a memory (the
 * classifier calls forwarded and web content `consumed + external`). On the developer API the developer stored these
 * to have memories made from them, so they are trusted like a confirmed memory: no wait for classification, no
 * attribution, and the prompt asks for facts about the document's subject in the document's language
 * (`DOCUMENT_MEMORY_RULES`). Conversation batches keep their own path (`conversation_review`); other deployment modes
 * never come here.
 */
export function documentMemory(env: EnvMap, row: { readonly source_type: string; readonly tier?: string }): boolean {
  if (!developerApiEnabled(env) || (row.tier !== undefined && row.tier !== "knowledge")) return false
  if (row.source_type === DEVELOPER_FILE_SOURCE_TYPE) return developerFileMemory(env) === "distill"
  return DEVELOPER_INGEST_SOURCE_TYPES.has(row.source_type)
}

/**
 * `dated`: the writer gave the document a date of its own (`occurred_at`), which `rawEvent` sends as capturedAt. Without
 * it capturedAt is only the storage time, and relative times must not be resolved against it.
 */
function documentMemoryInput(row: Pick<DistillTargetRow, "content" | "occurred_at">): { readonly language?: string; readonly dated?: true } {
  const language = documentLanguage(row.content ?? "")
  return { ...(language === undefined ? {} : { language }), ...(row.occurred_at === null ? {} : { dated: true as const }) }
}

/**
 * `FILE_SOURCE_TYPE` from `cloud-api/file-write.ts`: files written by path through `/v2`. Not imported here because of
 * the dependency direction.
 */
const DEVELOPER_FILE_SOURCE_TYPE = "file"

/**
 * `TEXT_SOURCE_TYPE` and `URL_SOURCE_TYPE` from `cloud-api/entry-ingest.ts`: texts and web pages written through `/v2`
 * `ingest`. Not imported here because of the dependency direction.
 */
export const DEVELOPER_INGEST_SOURCE_TYPES: ReadonlySet<string> = new Set(["note", "web"])

async function memoryExcluded(db: Transaction, tenant: string, entryId: string): Promise<boolean> {
  const row = await db.query<{ readonly memory_exclude: boolean }>(
    "SELECT memory_exclude FROM entries WHERE tenant = $1 AND id = $2",
    [tenant, entryId],
  )
  return row.rows[0]?.memory_exclude === true
}

/** Whether a distillation of this entry would be queued now: the switch, the model, the entry's own exclusions. */
async function distillSchedulable(
  db: Transaction,
  engine: Engine,
  job: { readonly tenant: string; readonly entryId: string },
): Promise<boolean> {
  if (!autoDistillEnabled(engine.env)) return false
  if (!isFactExtractorConfigured(engine.distiller)) return false
  if (await memoryExcluded(db, job.tenant, job.entryId)) return false
  return !await fileIndexOnly(db, engine.env, job.tenant, job.entryId)
}

async function scheduleIfEnabled(
  db: Transaction,
  engine: Engine,
  job: { readonly tenant: string; readonly entryId: string; readonly versionId: string; readonly rescheduleKey?: string },
  delaySeconds: number = autoDistillDelaySeconds(engine.env),
  spacingSeconds: number | null = enqueueSpacingSeconds(engine.env),
): Promise<void> {
  if (!await distillSchedulable(db, engine, job)) return
  // While paused, jobs are still queued, at the pause expiry, so distillation continues by itself after the pause. The
  // per-entry dedup index keeps at most one queued job per entry; the burst at expiry is spread by the per-tenant
  // spacing and bounded by the global concurrency cap. The pacing lock is taken before reading the pause so this
  // serializes with an early lift; see `writeTenantDistillPause`.
  await acquireStagePacingLock(db, job.tenant, "distill")
  const pauseRemaining = await tenantDistillPauseRemainingSeconds(db, job.tenant)
  await scheduleEntryDistillation(db, {
    ...job,
    delaySeconds: Math.max(delaySeconds, pauseRemaining ?? 0),
    spacingSeconds,
    // On the developer API a distillation queued for a paused account lands at the pause expiry, usually next month:
    // park it so claiming does not read it every time.
    ...(developerApiEnabled(engine.env) && (pauseRemaining ?? 0) > 0 ? { park: true } : {}),
  })
}

/**
 * Entry point for the publish stage, in the transaction that switches the version: brings the entry's memories in line
 * with the new text (`reconcileEntryMemoriesOnPublish`), then schedules a distillation.
 *
 * Memories whose quote is still in the new text stay as they are. The others stay in effect, marked stale, until the
 * scheduled distillation replaces them in its own commit, so an edit never leaves the entry without memories. When no
 * distillation will run (switch off, no model, excluded) they are retired here: turning distillation off must not
 * leave stale facts in use.
 */
export async function scheduleDistillAfterPublish(
  tx: Transaction,
  engine: Engine,
  job: { readonly tenant: string; readonly entryId: string; readonly versionId: string },
): Promise<void> {
  await reconcileEntryMemoriesOnPublish(inTenantTransaction(engine, job.tenant, tx), {
    entryId: job.entryId,
    versionId: job.versionId,
    willDistill: () => distillSchedulable(tx, engine, job),
    relinkCell: memoryEvidenceEnabled(engine.env),
  })
  // A new id for every publish: the same version can be published again (a restore from trash reruns it), and an id
  // derived from (tenant, entry, version) would hit the old job's primary key and be silently dropped by
  // `ON CONFLICT DO NOTHING`. Scheduling again costs nothing extra: a queued job is repointed (per-entry dedup index)
  // and a finished one is stopped by the fingerprint.
  const schedule = await publishDistillSchedule(tx, engine, job)
  await scheduleIfEnabled(tx, engine, { ...job, rescheduleKey: `publish:${randomUUID()}` }, schedule.delaySeconds, schedule.spacingSeconds)
}

/**
 * Returns how long after publish to distill. The merge window exists for editing: several saves in a row distill only
 * the last version. A `/v2` conversation batch is written once and never edited, so waiting only delays when the caller
 * can read the memories, and the window is skipped. This applies only with evidence extraction on, when conversation
 * batches do not read attribution or wait for classification (`planDistill`); with it off distillation must follow
 * classification.
 *
 * Conversation batches also do not queue behind the tenant's other distillations (`spacingSeconds: null`). Spacing is
 * per tenant, and on the developer API one tenant is a developer account with all its end users, each file publish also
 * queuing a distillation. Their cost is bounded by write rate limits and quotas, their concurrency by the global cap,
 * and the per-tenant pause still applies.
 *
 * With the switch off no extra statement is issued, so publish transactions of other deployment modes are unchanged.
 */
async function publishDistillSchedule(
  tx: Transaction,
  engine: Engine,
  job: { readonly tenant: string; readonly entryId: string; readonly versionId: string },
): Promise<{ readonly delaySeconds: number; readonly spacingSeconds: number | null }> {
  const paced = { delaySeconds: autoDistillDelaySeconds(engine.env), spacingSeconds: enqueueSpacingSeconds(engine.env) }
  if (!memoryEvidenceEnabled(engine.env)) return paced
  const conversation = await tx.query(
    `SELECT 1 FROM entries AS e
       JOIN captures AS cap ON cap.version_id = $3 AND cap.provenance ? 'conversationReview'
      WHERE e.tenant = $1 AND e.id = $2 AND e.source_type = $4`,
    [job.tenant, job.entryId, job.versionId, AGENT_CONVERSATION_SOURCE_TYPE],
  )
  return conversation.rows.length > 0 ? { delaySeconds: 0, spacingSeconds: null } : paced
}

/**
 * A version became current without a publish: an edit that empties the text ends as NRC (`stage-parse.ts`) and no
 * distillation follows. Memories whose quote is gone from the new text are retired; with unchanged text nothing
 * changes.
 */
export async function reconcileDistillationWithoutPublish(
  tx: Transaction,
  engine: Engine,
  input: { readonly tenant: string; readonly entryId: string; readonly versionId: string },
): Promise<void> {
  await reconcileEntryMemoriesOnPublish(inTenantTransaction(engine, input.tenant, tx), {
    entryId: input.entryId,
    versionId: input.versionId,
    willDistill: () => Promise.resolve(false),
    relinkCell: memoryEvidenceEnabled(engine.env),
  })
}

/**
 * Suspends the entry's memories during cleanup after a soft delete (`stage-deletion.ts`). The facts are marked deleted
 * and kept with their ledger row; a restore brings them back by id when the same version is published again, without a
 * model call.
 */
export async function suspendDistillationForEntry(
  tx: Transaction,
  engine: Engine,
  input: { readonly tenant: string; readonly entryId: string },
): Promise<void> {
  await suspendEntryDistillation(inTenantTransaction(engine, input.tenant, tx), input.entryId)
}

/**
 * Handles an entry moving to another Space (`entries/entry-space-move.ts`, same transaction as the Space change):
 * retires the old facts and schedules a distillation for the new Space. The move also resets classification, so the new
 * distillation first waits for the new classification.
 */
export async function resetDistillationForMove(
  tx: Transaction,
  engine: Engine,
  input: { readonly tenant: string; readonly entryId: string; readonly versionId: string | null },
): Promise<void> {
  await retireEntryDistillation(inTenantTransaction(engine, input.tenant, tx), input.entryId, "space_moved")
  if (input.versionId === null) return
  await scheduleIfEnabled(tx, engine, {
    tenant: input.tenant,
    entryId: input.entryId,
    versionId: input.versionId,
    // This version has most likely been distilled (that job is done), so a new id is needed to schedule it again.
    rescheduleKey: `move:${randomUUID()}`,
  })
}

/**
 * Applies a change of `memory_exclude`, in the same transaction as the column update. Set to true: existing facts are
 * retired; a queued job finds no target when its turn comes and calls no model, so it need not be withdrawn. Set to
 * false: the ledger is gone, so one distillation is scheduled; facts under suppression still do not come back.
 * Retirement ignores the switch, as in `scheduleDistillAfterPublish`.
 */
export async function applyMemoryExclude(
  tx: Transaction,
  engine: Engine,
  input: { readonly tenant: string; readonly entryId: string; readonly exclude: boolean; readonly versionId: string | null },
): Promise<void> {
  if (input.exclude) {
    await retireEntryDistillation(inTenantTransaction(engine, input.tenant, tx), input.entryId, "memory_excluded")
    return
  }
  if (input.versionId === null) return
  await scheduleIfEnabled(tx, engine, {
    tenant: input.tenant,
    entryId: input.entryId,
    versionId: input.versionId,
    rescheduleKey: `include:${randomUUID()}`,
  })
}

type DistillTargetRow = RawEventSourceRow & {
  readonly version_id: string
  readonly space_id: string
  readonly tier: string
  readonly memory_confirmed: boolean
  readonly conversation_review: ConversationReview | null
  /**
   * Distillation instructions of a `/v2` conversation batch (`memory_instructions` of `POST .../ingest`). null for the
   * Other deployment modes.
   */
  readonly memory_instructions: string | null
  /** `/v2` conversation batches: the language to write memories in (`memory_output_language`). Null for other callers. */
  readonly memory_output_language: string | null
  /**
   * `/v2` conversation batches: the role of each message of the transcript, in order (`conversationRoles`). Null for
   * other callers and batches written before the roles were recorded.
   */
  readonly conversation_roles: unknown
  /** `/v2` conversation batches: `agent` when the batch is a note the calling agent wrote itself (`conversationAuthor`). */
  readonly conversation_author: string | null
  /** `/v2` conversation batches: `apply` or `report` (`conversationDirectives`). Null for batches written before it was recorded. */
  readonly conversation_directives: string | null
  /**
   * Developer API only: whether memories distilled from this version as a document take effect (`confirmed`) or wait
   * for review (`candidate`), from `captures.provenance.documentReview` or, for a version without it, from the key that
   * wrote it (`LEGACY_DOCUMENT_REVIEW_SQL`). Absent on other deployment modes.
   */
  readonly document_review?: ConversationReview
}

/**
 * The review of a document version written before `documentReview` was recorded: confirmed
 * only when the version's key (`versions.key_id`, migration 0140) still holds `memory:confirm`, is neither revoked nor
 * expired, is not an MCP OAuth connection,
 * does not belong to an agent (whose proposal mode cannot be told afterwards) and the version did not come through an
 * MCP tool call (`versions.client`). Anything that cannot be established is a candidate.
 */
const LEGACY_DOCUMENT_REVIEW_SQL = `CASE
              WHEN cap.provenance ? 'documentReview' THEN cap.provenance ->> 'documentReview'
              WHEN v.key_id IS NOT NULL AND v.client IS DISTINCT FROM 'mcp' AND EXISTS (
                SELECT 1 FROM api_keys AS k
                  JOIN principals AS p ON p.tenant = k.tenant AND p.id = k.principal_id
                 WHERE k.tenant = e.tenant AND k.id = v.key_id AND 'memory:confirm' = ANY(k.capabilities)
                   AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > now())
                   AND k.prefix <> 'mcp_oauth' AND NOT ('agent' = ANY(p.roles))
              ) THEN 'confirmed'
              ELSE 'candidate'
            END AS document_review`

/**
 * Loads the version of the entry that should be distilled now. Only entries available for retrieval qualify: the
 * current version is published, not deleted and not superseded.
 *
 * `engine` must be the tenant view of this job (see the start of `runSummarize`).
 */
async function loadDistillTarget(engine: Engine, entryId: string): Promise<DistillTargetRow | undefined> {
  const result = await engine.db.query<DistillTargetRow>(
    `SELECT e.id AS entry_id, e.current_version_id AS version_id, e.collection_id AS space_id,
            e.source_type, e.occurred_at, e.created_at, e.canonical_url, e.tier, e.memory_confirmed,
            d.content, d.title, cap.kind AS capture_kind, cap.meta AS capture_meta,
            cap.provenance ->> 'conversationReview' AS conversation_review,
            cap.provenance ->> 'memoryInstructions' AS memory_instructions,
            cap.provenance ->> 'memoryOutputLanguage' AS memory_output_language,
            cap.provenance -> 'conversationRoles' AS conversation_roles,
            cap.provenance ->> 'conversationAuthor' AS conversation_author,
            cap.provenance ->> 'conversationDirectives' AS conversation_directives${developerApiEnabled(engine.env) ? `,
            ${LEGACY_DOCUMENT_REVIEW_SQL}` : ""}
       FROM entries e
       JOIN versions v ON v.id = e.current_version_id AND v.status = 'published'
       LEFT JOIN LATERAL (
         SELECT content, title FROM documents WHERE version_id = v.id ORDER BY created_at DESC LIMIT 1
       ) AS d ON TRUE
       LEFT JOIN captures cap ON cap.version_id = v.id
      WHERE e.id = $1 AND e.tenant = $2 AND e.deleted = FALSE AND e.superseded_by IS NULL
        AND e.memory_exclude = FALSE`,
    [entryId, engine.tenant],
  )
  return result.rows[0]
}

async function pendingClassificationSeconds(engine: Engine, entryId: string): Promise<number | undefined> {
  const result = await engine.db.query<{ readonly wait_seconds: number }>(
    `SELECT GREATEST(0, ceil(extract(epoch FROM run_after - now())))::int AS wait_seconds
       FROM jobs
      WHERE tenant = $1 AND entry_id = $2 AND stage = 'classify' AND status IN ('queued', 'running')
      ORDER BY run_after DESC LIMIT 1`,
    [engine.tenant, entryId],
  )
  return result.rows[0]?.wait_seconds
}

/**
 * Records usage as soon as a reply arrives, without waiting for the commit: the model call is paid for even after a
 * cancel or lease loss. One row per lease.
 */
async function recordUsage(engine: Engine, job: JobRow, usage: ModelUsage, rateExempt: boolean): Promise<void> {
  await engine.db.query(
    `INSERT INTO llm_usage_events (
       id, tenant, stage, job_id, model_calls, prompt_chars, completion_chars, estimated_tokens, rate_exempt
     ) VALUES ($1, $2, 'distill', $3, $4, $5, $6, $7, $8)
     ON CONFLICT (id) DO NOTHING`,
    [
      `usage_${job.leaseToken}`,
      job.tenant,
      job.id,
      usage.modelCalls,
      usage.promptChars,
      usage.completionChars,
      usage.estimatedTokens,
      rateExempt,
    ],
  )
}

type DistillOutcome =
  | "distilled"
  | "unchanged"
  | "skipped"
  | "awaiting_classification"
  | "disabled"
  | "paused"
  | "paced"
  /** A windowed distillation sent its share of model calls for this run; it continues in a later run. */
  | "yielded"
  | "not_applicable"
  | "not_configured"

type DistillWrite =
  | {
    readonly kind: "write"
    readonly contentHash: string
    readonly fingerprint: string
    readonly batch: DurableExtractionBatch
    /**
     * Admitted by classification attribution rather than as a trusted confirmed memory: the commit checks again that
     * the attribution still holds for this version.
     */
    readonly viaAttribution: boolean
    /** A `/v2` conversation batch whose writer lacks `memory:confirm`. */
    readonly candidate: boolean
    /**
     * Kinds of fact stored as candidates even though the batch takes effect: `directive` for a `/v2` conversation batch
     * whose writer may only propose forget requests (`conversationDirectives` is `report`, `cloud-api/entry-ingest.ts`).
     */
    readonly candidateKinds: readonly string[]
    /** `typed_extraction` tier: the commit registers subjects and objects of typed facts as entity mentions. */
    readonly registerEntities: boolean
    /**
     * Links old and new claims of single-valued attributes at commit: per tenant for the evaluation tuning's `version_links` tier, per
     * Space and memory cell for `/v2` evidence conversations.
     */
    readonly versionLinks: AttributeLinkScope
    /**
     * `MIRABASE_MEMORY_DIRECTIVES=apply` on the developer API: directives of the Space retire what they cover at commit,
     * for every kind of entry (a file distilled again must not bring back what the user asked to forget).
     */
    readonly applyDirectives: boolean
    /** Developer API: memories withdrawn at the user's request stay withdrawn (`writeEntryDistillation`). */
    readonly keepWithdrawn: boolean
    /** Developer API: an edit records which memories the new version replaced (`writeEntryDistillation`). */
    readonly keepEditHistory: boolean
  }
  | { readonly kind: "retire" }
  /**
   * No new model reply is needed, but the ledger is behind: it is at an older version with the same fingerprint, or the
   * entry returned from the trash with unchanged text. The commit moves it to this version.
   */
  | { readonly kind: "settle"; readonly fingerprint: string }

type DistillPlan = {
  readonly outcome: DistillOutcome
  readonly skipReason?: string
  readonly write?: DistillWrite
  readonly classificationWait?: number
  /**
   * Set when the tenant's distillations for this hour are used up: seconds until the next attempt and seconds per slot
   * (`distillPace`). Developer API only.
   */
  readonly pace?: DistillPace
}

const RETIRE: DistillWrite = { kind: "retire" }

type Extraction<Attempt> = { readonly fingerprint: string; readonly extract: (maxCalls?: number) => Promise<Attempt> }

function singleExtraction(
  engine: Engine,
  row: DistillTargetRow,
  input: EntryDistillationInput,
): Extraction<EntryDistillationAttempt> {
  const prompt = entryDistillationPrompt(input)
  return {
    fingerprint: entryDistillationFingerprint(prompt, input.systemPrompt),
    extract: () => distillEntry(engine.distiller, row.entry_id, input, prompt, currentJobSignal()),
  }
}

function windowedExtraction(
  engine: Engine,
  scoped: Engine,
  row: DistillTargetRow,
  input: EntryDistillationInput,
  limit: number | undefined,
): Extraction<WindowedDistillationAttempt> {
  const runs = distillWindowRuns(input, row.content ?? "", limit)
  return {
    fingerprint: windowedDistillationFingerprint(runs),
    extract: (maxCalls) => distillEntryWindows(scoped, engine.distiller, row.entry_id, runs, currentJobSignal(), maxCalls),
  }
}

/**
 * The system prompt of a distillation. Other deployment modes keep theirs byte for byte: the default
 * (`FACT_EXTRACTION_SYSTEM_PROMPT`, no override) or the typed one, with the directive rules for `/v2` conversation
 * batches. The developer API always sends the neutral English prompts (`DEVELOPER_*` in `prompts/fact-extraction.ts`,
 * the ones the open-source build ships) instead of the Chinese, user-centred ones of the other deployment modes.
 */
function distillSystemPrompt(
  developer: boolean,
  typed: boolean,
  directives: boolean,
): { readonly systemPrompt?: string; readonly typedExtraction?: boolean } {
  if (developer) {
    const base = typed ? DEVELOPER_TYPED_FACT_EXTRACTION_SYSTEM_PROMPT : DEVELOPER_FACT_EXTRACTION_SYSTEM_PROMPT
    return { systemPrompt: directives ? `${base}\n\n${DEVELOPER_DIRECTIVE_EXTRACTION_RULES}` : base, typedExtraction: typed }
  }
  if (!typed) return {}
  return { systemPrompt: directives ? `${TYPED_FACT_EXTRACTION_SYSTEM_PROMPT}\n\n${DIRECTIVE_EXTRACTION_RULES}` : TYPED_FACT_EXTRACTION_SYSTEM_PROMPT }
}

/**
 * Decides what this run does and calls the model only when needed. A model failure is thrown so the worker calls
 * failLeasedJob: a 429 takes the rate limit path, anything else backs off 60 / 600 seconds, bounded by
 * MAX_JOB_ATTEMPTS.
 */
async function planDistill(engine: Engine, scoped: Engine, job: JobRow, row: DistillTargetRow): Promise<DistillPlan> {
  const skipReason = sideStageSkipReason("distill", { sourceType: row.source_type, content: row.content ?? "" })
  if (skipReason !== undefined) return { outcome: "skipped", skipReason, write: RETIRE }
  const tuning = evalDistillSwitches(engine.env, row)
  // Conversation batches on the developer API have their own switch (`MIRABASE_MEMORY_EVIDENCE`), independent of the
  // Evaluation tier: those instances carry no evaluation adapter configuration.
  const evidence = conversationEvidenceExtraction(engine.env, row)
  const windowed = evidence || tuning.windowed
  const typed = evidence || tuning.typed
  // A file written by path on the developer API is document memory (`documentMemory`): the developer asked for memories
  // from their files, so neither classification nor attribution decides; see `documentMemory`.
  const document = documentMemory(engine.env, row)
  // The developer API runs no classification (`autoClassifyEnabled`), so nothing there waits for it or reads an
  // attribution: a conversation batch is admitted by `conversation_review`, everything else is document memory.
  const developer = developerApiEnabled(engine.env)
  const unattributed = windowed || document || developer
  const classificationWait = unattributed ? undefined : await pendingClassificationSeconds(scoped, row.entry_id)
  if (classificationWait !== undefined) return { outcome: "awaiting_classification", classificationWait }
  // Only an attribution judged for this version's text counts: a personal attribution of an old version cannot vouch
  // for replaced text. Windowed distillation does not read attribution: classification may or may not have run, so
  // reading it would make the prompt depend on timing and a retry could not recognize windows that already succeeded.
  const attribution = unattributed ? undefined : await readCurrentEventTag(scoped, row.entry_id, row.version_id)
  // A `/v2` conversation batch: the caller declares it conversation memory, so the attribution gate does not block it;
  // whether it takes effect is decided by `candidate`. Only `POST .../ingest` writes this key; it is null for the
  // other deployment modes, whose test is unchanged.
  const memoryConfirmed = (row.tier === "memory" && row.memory_confirmed) || row.conversation_review !== null || document
  const personal = memoryConfirmed || attributedPersonal(attribution)
  if (!personal) {
    // The attribution gate (`durableMemoryFacts`) would not turn it into facts anyway: do not call the model; if the
    // attribution changed, retire the old facts.
    return { outcome: "skipped", skipReason: attribution === undefined ? "unclassified" : "not_personal", write: RETIRE }
  }
  const input: EntryDistillationInput = {
    event: rawEvent(row),
    attribution,
    memoryConfirmed,
    // Relative dates ("tomorrow", "last Friday") resolve in UTC on the developer API: `/v2` writes carry no
    // time zone, and the Asia/Shanghai default put `valid_from` a day off for callers elsewhere. Other deployment modes keep
    // it.
    timezone: windowed || developer ? DISTILL_WINDOW_TIMEZONE : DEFAULT_CONSOLIDATION_TIMEZONE,
    // User directives ("forget X", "do not bring up X") are recognized in the same call, only for `/v2` conversation
    // batches (`MIRABASE_MEMORY_DIRECTIVES`, default `apply`). The prompt, and so the fingerprint, changes only there.
    ...distillSystemPrompt(developer, typed, evidence && directiveMode(engine.env) !== "off"),
    // Only `/v2` conversation batches carry instructions. They enter the prompt and therefore the fingerprint, so
    // changing them distills this version again.
    ...(row.conversation_review === null || row.memory_instructions === null ? {} : { callerInstructions: row.memory_instructions }),
    ...(row.conversation_review === null || row.memory_output_language === null ? {} : { outputLanguage: row.memory_output_language }),
    ...(evidence && attributeSlotsEnabled(engine.env) ? await knownAttributesInput(scoped, row.space_id) : {}),
    ...(document ? { documentMemory: documentMemoryInput(row) } : {}),
  }
  // One prompt carries at most `eventText`'s 2,000 characters, so a longer file lost every memory past that
  // point and an edit there never distilled it again. On the developer API a file whose text does not fit is distilled
  // in windows over its whole text, still behind the attribution gate above. Other deployment modes keep their single
  // prompt (byte-identical).
  // Conversation batches keep their own switch (`MIRABASE_MEMORY_EVIDENCE` windows them); this is for files and texts.
  const longText = !windowed && developerApiEnabled(engine.env) && row.source_type !== AGENT_CONVERSATION_SOURCE_TYPE
    && eventText(input.event, Number.MAX_SAFE_INTEGER).length > eventText(input.event).length
  // On the developer API a windowed distillation sends at most the plan's number of windows
  // (`distill-window-limit.ts`), and at most `DISTILL_WINDOW_CALLS_PER_LEASE` of them per run. The evaluation adapter keeps all windows.
  const capped = (windowed || longText) && developerApiEnabled(engine.env)
  const free = capped ? await developerFreePlan(scoped.db, engine.env, job.tenant) : undefined
  const { fingerprint, extract } = windowed || longText
    ? windowedExtraction(engine, scoped, row, input, free === undefined ? undefined : developerDistillLimits(engine.env, free).windows)
    : singleExtraction(engine, row, input)
  const ledger = await readEntryDistillation(scoped, row.entry_id)
  if (ledger?.fingerprint === fingerprint) {
    return ledger.version_id === row.version_id && ledger.resumed_at === null
      ? { outcome: "unchanged" }
      : { outcome: "unchanged", write: { kind: "settle", fingerprint } }
  }
  // Back from the trash with the text it was distilled from: the memories were restored by id at publish. Cleanup
  // removed the classification, and the new one may word its attribution differently, which changes the fingerprint
  // but not what the text says, so the model is not asked again.
  if (ledger !== undefined && ledger.resumed_at !== null && ledger.content_hash === distillationContentHash(row.content ?? "")) {
    return { outcome: "unchanged", write: { kind: "settle", fingerprint } }
  }
  const contentHash = distillationContentHash(row.content ?? "")
  const distilledWrite = (batch: DurableExtractionBatch): DistillWrite => {
    const extracted = undatedDocumentBatch(document, row, developerBatch(developer, row, batch))
    return {
      kind: "write", contentHash, fingerprint,
      batch: userDirectivesOnly(engine, row, row.conversation_review === null && !document ? extracted : withoutModelReviewState(extracted)),
      viaAttribution: !memoryConfirmed,
      // A document whose writer could not confirm memories yields candidates (`cloud-api/document-review.ts`).
      candidate: row.conversation_review === "candidate" || (document && row.document_review !== "confirmed"),
      candidateKinds: row.conversation_directives === "report" ? [DIRECTIVE_KIND] : [],
      registerEntities: typed,
      // `/v2` conversations order the timeline only within the one memory cell of the entry's Space; under the evaluation adapter a tenant is
      // one person, so the order is per tenant.
      versionLinks: evidence ? "cell" : tuning.versionLinks ? "tenant" : false,
      applyDirectives: developerApiEnabled(engine.env) && directiveMode(engine.env) === "apply",
      keepWithdrawn: developerApiEnabled(engine.env),
      keepEditHistory: developerApiEnabled(engine.env),
    }
  }
  // Developer API documents: a file with the same bytes as one already distilled in this Space (a copy, the same file
  // uploaded twice) takes over its facts instead of asking the model again (`reusableDistillation`): the same sentence
  // then counts once, with both files as its sources. No model call, so no rate slot and no usage.
  if (developer && document && row.conversation_review === null) {
    const reused = await reusableDistillation(scoped, row.entry_id, contentHash)
    if (reused !== undefined) {
      log.info("distill.reused", { entry_id: row.entry_id, donor_entry_id: reused.donorEntryId, facts: reused.batch.facts.length })
      return { outcome: "distilled", write: distilledWrite(reused.batch) }
    }
  }
  // The rate is judged here: only a job that will really call the model uses a slot (skipped and unchanged ones
  // returned above). Only on the developer API; jobs of other deployment modes were spaced at enqueue time
  // (`enqueueSpacingSeconds`) and issue no extra statement here. With evidence extraction on, `/v2` conversation
  // batches are exempt (`publishDistillSchedule`); their cost is bounded by write rate limits, quotas and the global
  // concurrency cap.
  //
  // Exempt calls are recorded with `rate_exempt` (migration 0126) and the rate counts only rows without it. Otherwise
  // conversations would fill the hourly count, and text and file distillations would find their booked slot used up
  // every time and never run.
  const rateExempt = developerApiEnabled(engine.env) && evidence
  const pace = developerApiEnabled(engine.env) && !evidence ? await distillPace(scoped.db, engine.env, job.tenant, free) : undefined
  if (pace !== undefined && pace.waitSeconds > 0) return { outcome: "paced", pace }
  // A windowed run sends at most this many model calls, then gives its slot back and continues from the saved replies:
  // never more than the hour has left, so a long file cannot run past the per-hour limit in one go.
  const maxCalls = capped ? Math.max(1, Math.min(DISTILL_WINDOW_CALLS_PER_LEASE, pace?.remaining ?? DISTILL_WINDOW_CALLS_PER_LEASE)) : undefined
  const attempt = await extract(maxCalls)
  if (attempt.kind === "not_configured") return { outcome: "not_configured" }
  if (attempt.usage !== undefined) await recordUsage(scoped, job, attempt.usage, rateExempt)
  if (attempt.kind === "partial") {
    // Windows remain: the job is rescheduled like a paced one (it books its own slot behind the tenant's other
    // distillations), which frees the global distillation slot for other accounts meanwhile.
    const slotSeconds = pace?.slotSeconds ?? 3600 / Math.max(1, Math.floor(await distillRatePerHourFor(scoped.db, engine.env, job.tenant)))
    return { outcome: "yielded", pace: { waitSeconds: 1, slotSeconds } }
  }
  if (attempt.kind === "failed") {
    log.warn("distill.provider_failed", { entry_id: row.entry_id, reason: attempt.reason })
    throw sideStageProviderFailure("distill", attempt.reason, job.attempts)
  }
  return { outcome: "distilled", write: distilledWrite(attempt.batch) }
}

function attributedPersonal(attribution: EvoEventTag | undefined): boolean {
  return attribution?.userRelation === "personal" && attribution.contentRole !== "consumed"
}

/** The entry as locked at commit: its current version while live, undefined once gone (deleted or cleaned up). */
type DistillCommit = {
  readonly stale: boolean
  readonly currentVersionId: string | undefined
  readonly written?: { readonly facts: number; readonly relations: number }
}

/**
 * Results are written only in the fenced commit: nothing is written after a cancel or lease loss. The entry is locked
 * first and then checked to be at the same version, in the same Space and not deleted. If a new version was published
 * or the Space changed during the model call, those paths already retired the old facts in their own transactions, and
 * writing here would bring stale facts back. Lock order as in publish and Space move: entry first.
 *
 * The lock and check happen even with nothing to write: a run skipped by an unchanged fingerprint writes nothing, but
 * if the entry changed Space meanwhile (ledger retired), finishing as done without rescheduling would leave it with no
 * facts.
 */
async function applyDistill(
  tx: Transaction,
  engine: Engine,
  job: JobRow,
  row: DistillTargetRow | undefined,
  write: DistillWrite | undefined,
  current: LockedSideStageEntry | undefined,
): Promise<DistillCommit> {
  if (row === undefined) return { stale: false, currentVersionId: undefined }
  const currentVersionId = current?.current_version_id ?? undefined
  if (current === undefined || current.current_version_id !== row.version_id || current.collection_id !== row.space_id) {
    return { stale: true, currentVersionId }
  }
  // `memory_exclude` was set during the model call: that transaction already retired the facts, so nothing is written
  // back.
  if (write === undefined || current.memory_exclude) return { stale: false, currentVersionId }
  const inTx = inTenantTransaction(engine, job.tenant, tx)
  if (write.kind === "retire") {
    await retireEntryDistillation(inTx, row.entry_id, "not_distillable")
    return { stale: false, currentVersionId }
  }
  if (write.kind === "settle") {
    await settleEntryDistillation(inTx, { entryId: row.entry_id, versionId: row.version_id, fingerprint: write.fingerprint })
    return { stale: false, currentVersionId }
  }
  // The attribution changed during the model call (reclassification, manual tag edit): do not store facts on a stale
  // personal attribution; treat the run as stale and reschedule.
  if (write.viaAttribution && !attributedPersonal(await readCurrentEventTag(inTx, row.entry_id, row.version_id))) {
    return { stale: true, currentVersionId }
  }
  const written = await writeEntryDistillation(inTx, {
    entryId: row.entry_id,
    versionId: row.version_id,
    contentHash: write.contentHash,
    fingerprint: write.fingerprint,
    batch: write.batch,
    candidate: write.candidate,
    candidateKinds: write.candidateKinds,
    versionLinks: write.versionLinks,
    applyDirectives: write.applyDirectives,
    keepWithdrawn: write.keepWithdrawn,
    keepEditHistory: write.keepEditHistory,
  })
  if (write.registerEntities) await registerFactEntities(tx, job.tenant, write.batch.facts)
  return { stale: false, currentVersionId, written }
}

/**
 * Decides whether the settled job runs again: one waiting for classification is scheduled after it; a paused one at the
 * pause expiry; and when a version was published or the Space changed while it ran, the distillation those paths tried
 * to enqueue was blocked by this running job through the dedup index, so it is rescheduled here (same test as the end
 * of `runSummarize`). Decided inside the commit transaction with the entry row locked.
 */
async function followUpFor(
  tx: Transaction,
  engine: Engine,
  job: JobRow,
  row: DistillTargetRow,
  plan: DistillPlan,
  committed: DistillCommit,
): Promise<SideStageFollowUp | undefined> {
  if (!autoDistillEnabled(engine.env) || !isFactExtractorConfigured(engine.distiller)) return undefined
  const versionId = committed.currentVersionId
  if (versionId === undefined) return undefined
  let delaySeconds: number
  if (plan.outcome === "paused") delaySeconds = autoDistillDelaySeconds(engine.env)
  else if (plan.classificationWait !== undefined) delaySeconds = plan.classificationWait + CLASSIFICATION_WAIT_MARGIN_SECONDS
  else if (plan.pace !== undefined) delaySeconds = plan.pace.waitSeconds
  else if (committed.stale || versionId !== row.version_id) delaySeconds = autoDistillDelaySeconds(engine.env)
  else return undefined
  await acquireStagePacingLock(tx, job.tenant, "distill")
  const pauseRemaining = await tenantDistillPauseRemainingSeconds(tx, job.tenant)
  const delay = Math.max(delaySeconds, pauseRemaining ?? 0)
  // Rate used up: book its own slot. The Spaces of one tenant take turns; with no turn to take, the slot is the
  // tenant's latest future distillation plus the interval (`distill-slots.ts`). A job with a booked slot is parked (see
  // `park`), except a windowed run that gave its slot back with windows left (`yielded`): it is still being distilled
  // and continues at its slot by itself, so it stays unparked and its write reports `pending`, not `parked` (a
  // 500,000-character file read `parked`, `processed` and `terminal` after its first 8 windows, and a client stopping
  // at `terminal` never saw its memories).
  if (plan.pace !== undefined) {
    return { versionId, delaySeconds: delay, slotSeconds: plan.pace.slotSeconds, park: plan.outcome !== "yielded" || (pauseRemaining ?? 0) > 0 }
  }
  const spacingSeconds = enqueueSpacingSeconds(engine.env)
  // On the developer API a paused job (free plan model budget used up, paused until next month) is parked too: one
  // account can have tens of thousands of them.
  const park = developerApiEnabled(engine.env) && plan.outcome === "paused"
  return { versionId, delaySeconds: delay, ...(spacingSeconds === null ? {} : { spacingSeconds }), ...(park ? { park } : {}) }
}

/**
 * Free plan on the developer API: when the monthly model quota (tokens or spend, `model-budget.ts`) is used up,
 * distillation is paused until the start of next month and this job is handled as paused (no model call). When only
 * today's spend ceiling is used up, the pause ends at the next 00:00 UTC instead. Other deployment
 * modes issue no extra statement; the `standard` plan reads the plan once and does not scan the ledger. A plan upgrade
 * lifts the pause (`changeDeveloperAccountPlan` in `developer-account-approval.ts`).
 */
/**
 * The pause end for the daily ceiling, which resets at `resetsAt` (ISO text from the database clock). A value that does
 * not parse falls back to the start of next month, the monthly pause.
 */
function quotaPauseEnd(resetsAt: string): string {
  const at = Date.parse(resetsAt)
  return Number.isFinite(at) ? new Date(at).toISOString() : nextMonthStart(new Date())
}

/** Also called by the cue stage (`stage-cue.ts`), whose calls use the same model and are paid from the same budget. */
export async function pauseWhenOutOfModelTokens(engine: Engine, scoped: Engine, tenant: string): Promise<boolean> {
  if (!developerApiEnabled(engine.env)) return false
  const until = await modelBudgetPausedUntil(scoped.db, resolveDeveloperLimits(engine.env), tenant)
  if (until === undefined) return false
  await writeTenantDistillPause(scoped.db, tenant, until.window === "day" ? quotaPauseEnd(until.resetsAt) : nextMonthStart(new Date()))
  log.info("distill.paused_for_model_tokens", { tenant })
  return true
}

/**
 * The quota could not cover a call partway through (reserved before each call, `model-budget.ts`): pauses distillation
 * as running out beforehand does, until the start of next month or, for the daily ceiling, the next 00:00 UTC. Shared
 * with the cue stage.
 */
export async function pauseForModelQuota(scoped: Engine, tenant: string, error: ModelQuotaExceededError): Promise<void> {
  await writeTenantDistillPause(scoped.db, tenant, error.window === "day" ? quotaPauseEnd(error.resetsAt) : nextMonthStart(new Date()))
  log.info("distill.paused_for_model_tokens", { tenant, quota: error.quota })
}

export async function runDistill(engine: Engine, job: JobRow): Promise<void> {
  // The tenant view of this job, not the process engine (see `job-row.ts`): `engine.tenant` is a process constant fixed
  // by `MIRABASE_TENANT`, and facts must be stored in the content's own tenant.
  const scoped = withEngineTenant(engine, job.tenant)
  const enabled = autoDistillEnabled(engine.env)
  // Per-tenant pause: no model call, no usage recorded, old facts not retired; the job is rescheduled in place to the
  // pause expiry (`followUpFor`). With the main switch off the job simply ends.
  const paused = enabled && (await tenantDistillPaused(scoped.db, job.tenant) || await pauseWhenOutOfModelTokens(engine, scoped, job.tenant))
  const row = enabled ? await loadDistillTarget(scoped, job.entry_id) : undefined
  let plan: DistillPlan = { outcome: !enabled ? "disabled" : paused ? "paused" : "not_applicable" }
  if (row !== undefined && !paused) {
    try {
      plan = await planDistill(engine, scoped, job, row)
    } catch (error) {
      // The free plan's model quota cannot cover the next call partway through a distillation (reserved before each
      // call, `model-budget.ts`): handled like running out beforehand, paused until the start of next month and
      // rescheduled as paused, not failed.
      if (!isModelQuotaExceeded(error)) throw error
      await pauseForModelQuota(scoped, job.tenant, error)
      plan = { outcome: "paused" }
    }
  }
  const committed = await engine.db.transaction(async (tx): Promise<DistillCommit & { readonly deferred?: true }> => {
    await assertActiveLease(tx, job)
    const entry = await lockSideStageEntry(tx, job)
    // Soft-deleted and not yet cleaned up: nothing is written and the job is deferred, not marked done
    // (`deferWhileSoftDeleted`).
    if (entry?.deleted === true && enabled && isFactExtractorConfigured(engine.distiller)) {
      await finishSideStageJob(tx, job, deferWhileSoftDeleted(job, entry))
      return { stale: false, currentVersionId: undefined, deferred: true }
    }
    // The target was missing at read time but is present under the lock (soft-deleted at read, restored before commit).
    // A restore before cleanup does not rerun the main chain, so marking the job done would leave the entry
    // undistilled. Reschedule in place and read again (a paused job still goes to the pause expiry).
    if (row === undefined && enabled && entry?.deleted === false && entry.current_version_id !== null
      && await loadDistillTarget(inTenantTransaction(engine, job.tenant, tx), job.entry_id) !== undefined) {
      await acquireStagePacingLock(tx, job.tenant, "distill")
      const pauseRemaining = await tenantDistillPauseRemainingSeconds(tx, job.tenant)
      const spacingSeconds = enqueueSpacingSeconds(engine.env)
      await finishSideStageJob(tx, job, {
        versionId: entry.current_version_id,
        delaySeconds: Math.max(autoDistillDelaySeconds(engine.env), pauseRemaining ?? 0),
        ...(spacingSeconds === null ? {} : { spacingSeconds }),
      })
      return { stale: true, currentVersionId: entry.current_version_id, deferred: true }
    }
    const result = await applyDistill(tx, engine, job, row, plan.write, entry?.deleted === false ? entry : undefined)
    // Result, check and reschedule are one transaction (`finishSideStageJob`): after a crash between separate
    // transactions, nothing would distill the entry again.
    await finishSideStageJob(tx, job, row === undefined ? undefined : await followUpFor(tx, engine, job, row, plan, result))
    // Wakes requests waiting on this Entry's memories (`Prefer: wait; for=memories`). A no-op without the change feed.
    recordVersionSettled(tx, job.entry_id)
    return result
  })
  log.info("distill.finished", {
    entry_id: job.entry_id,
    outcome: committed.deferred === true ? "deferred" : committed.stale ? "superseded" : plan.outcome,
    ...(plan.skipReason === undefined ? {} : { skip_reason: plan.skipReason }),
    ...(committed.written === undefined ? {} : { facts: committed.written.facts, relations: committed.written.relations }),
  })
}

/**
 * Removes `reviewState` from model output. It is a service-owned field (candidate, confirmed, rejected, superseded)
 * that the model must not set, but the model copies `"reviewState": "none"` from the prompt example, and `none` is
 * handled inconsistently (lists treat it as confirmed while `MEMORY.md` accepts only NULL). `/v2` conversation batches
 * strip it before storing; batches of other deployment modes do not pass through here.
 */
/**
 * Developer API: a fact that only says a value was left out of memory ("… the value is not stored in this memory") is
 * dropped (`consolidation/placeholder-facts.ts`). Which values are credentials is decided where text leaves the process
 * (`MIRABASE_ANSWER_MASK_SECRETS`), not by the model. Other deployment modes keep their batches as they are.
 */
function developerBatch(developer: boolean, row: DistillTargetRow, batch: DurableExtractionBatch): DurableExtractionBatch {
  if (!developer) return batch
  const cleaned = withoutPlaceholderFacts(batch)
  if (cleaned.dropped > 0) log.info("distill.placeholder_facts_dropped", { entry_id: row.entry_id, dropped: cleaned.dropped })
  return cleaned.batch
}

/**
 * Developer API documents without a date of their own (`occurred_at`): a full date the model computed from the storage
 * time is put back to the relative wording of its quote, and a computed `validFrom` is removed, only for facts whose quote
 * has a relative expression; no fact is dropped (`consolidation/undated-document-dates.ts`).
 * Dated documents and conversations are left as they are.
 */
function undatedDocumentBatch(document: boolean, row: DistillTargetRow, batch: DurableExtractionBatch): DurableExtractionBatch {
  if (!document || row.occurred_at !== null) return batch
  const cleaned = withoutComputedDocumentDates(batch, row.content ?? "", rawEvent(row).capturedAt)
  if (cleaned.rewritten + cleaned.validFromCleared > 0) {
    log.info("distill.computed_dates_removed", { entry_id: row.entry_id, rewritten: cleaned.rewritten, valid_from_cleared: cleaned.validFromCleared })
  }
  return cleaned.batch
}

function withoutModelReviewState(batch: DurableExtractionBatch): DurableExtractionBatch {
  return {
    ...batch,
    facts: batch.facts.map((fact) => {
      const { reviewState: _written, ...kept } = fact
      return kept
    }),
  }
}

/**
 * Developer API: a distilled `directive` ("forget X") is stored only when its quotes are the user's own words in a
 * message of role `user` of this conversation batch and its keywords occur there (`memory/directive-guard.ts`). The
 * prompt asks the model for the same, but text the user never wrote (an assistant turn, a tool result, a file) can
 * talk the model into one. A dropped directive retires and masks nothing; relations that touch it go with it. The
 * other deployment modes never ask for directives and do not act on them, so their batches are left as they are.
 */
function userDirectivesOnly(engine: Engine, row: DistillTargetRow, batch: DurableExtractionBatch): DurableExtractionBatch {
  if (!developerApiEnabled(engine.env)) return batch
  const roles = Array.isArray(row.conversation_roles) && row.conversation_roles.every((role) => typeof role === "string")
    ? row.conversation_roles as readonly string[]
    : undefined
  const guarded = guardDirectiveFacts(batch.facts, {
    entryId: row.entry_id,
    content: row.content ?? "",
    conversation: row.source_type === AGENT_CONVERSATION_SOURCE_TYPE && row.conversation_review !== null,
    agentAuthored: row.conversation_author !== null,
    ...(roles === undefined ? {} : { roles }),
  })
  if (guarded.rejected.length === 0) return guarded.facts === batch.facts ? batch : { ...batch, facts: guarded.facts }
  const dropped = new Set(guarded.rejected.map((fact) => fact.id))
  // Ids and reasons only: the statement and the quote are user content (or an attacker's), and stay out of the log.
  log.warn("distill.directive_rejected", {
    entry_id: row.entry_id, space_id: row.space_id, count: guarded.rejected.length,
    reasons: [...new Set(guarded.rejected.map((fact) => fact.reason))].sort().join(","),
  })
  return {
    facts: guarded.facts,
    relations: batch.relations.filter((relation) => !dropped.has(relation.subjectFactId) && !dropped.has(relation.objectFactId)),
  }
}

async function knownAttributesInput(scoped: Engine, spaceId: string): Promise<{ readonly knownAttributes?: readonly string[] }> {
  const names = await readKnownAttributes(scoped, spaceId)
  return names.length === 0 ? {} : { knownAttributes: names }
}
