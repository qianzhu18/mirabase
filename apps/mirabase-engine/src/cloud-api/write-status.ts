import type { Queryable } from "@mirabase/database"

import { isMainChainStage } from "../jobs/main-chain.js"
import type { AuthContext } from "../access/auth/index.js"
import { forAudience, readMemoryProcessings, reportsMemoryState, type DistillAvailability, type MemoryProcessing } from "./memory-processing.js"
import { developerFailure, type DeveloperFailure } from "./resources/developer-failure.js"
import { entryVisibility, visibleVersionSql } from "../entries/entry-store.js"

/**
 * The processing status of one write, pinned to the version that write produced, not to the latest version. Write
 * receipts, `GET /v2/versions/{id}/status`, `POST /v2/versions/batch-status` and processing events all derive from it,
 * so the SDK, the console and webhooks report the same thing.
 *
 * Two milestones:
 * - `searchable`: the main chain reached publish (`versions.status = 'published'`), or the fresh buffer is serving
 *   retrieval for it (`entry_fresh_text`);
 * - `processed`: searchable, and the follow-up jobs of this version (vector index write, relations, classification,
 *   summary, memory distillation) have all ended. A distillation parked until the next period (`jobs.parked`) does not
 *   block it: `processed` means nothing more happens without outside action, and `degraded` and `enrichments` give the
 *   details.
 *
 * The decision reads four things, each through its own index: the version and entry (primary keys), the unfinished jobs
 * of this version (`jobs_active_entry_ix`, `jobs_active_stage_uq`), its failed or retired jobs
 * (`jobs_version_outcome_ix`, migration 0135) and the fresh buffer (primary key). Finished jobs have no per-version
 * index, so success means ended without failure, including a step this version never needed.
 */
export const WRITE_STATES = ["accepted", "searchable", "processed", "no_content", "failed", "discarded", "superseded"] as const
export type WriteState = (typeof WRITE_STATES)[number]

export const TERMINAL_WRITE_STATES: ReadonlySet<WriteState> = new Set(["processed", "no_content", "failed", "discarded", "superseded"])

export const ENRICHMENT_STATES = ["pending", "succeeded", "failed", "parked", "skipped"] as const
export type EnrichmentState = (typeof ENRICHMENT_STATES)[number]

export type WriteEnrichments = {
  readonly relations: EnrichmentState
  readonly classification: EnrichmentState
  readonly summary: EnrichmentState
  readonly memory: EnrichmentState
}

export type WriteStatus = {
  readonly entry_id: string
  readonly version_id: string
  readonly state: WriteState
  readonly searchable: boolean
  readonly searchable_at?: string
  readonly memory?: MemoryProcessing
  readonly error?: DeveloperFailure
  readonly is_current: boolean
  readonly degraded: boolean
  readonly enrichments?: WriteEnrichments
  readonly attempt: number
  readonly terminal: boolean
  readonly retryable?: boolean
  readonly successor_version_id?: string
  readonly status_url: string
}

/**
 * Public names of the jobs that run after publish. `projection` (the vector index write) counts toward `processed` but
 * is not reported separately.
 */
const ENRICHMENT_STAGES: Readonly<Record<string, keyof WriteEnrichments>> = {
  relate: "relations",
  classify: "classification",
  summarize: "summary",
  distill: "memory",
}
// A memory's cue job (`stage-cue.ts`) holds `processed` back while it is pending, like the change feed's `processed`,
// but is no enrichment: the memory works without generated cues, so its failure or pause degrades nothing.
const AFTER_PUBLISH_STAGES = new Set(["projection", "cue", ...Object.keys(ENRICHMENT_STAGES)])

/**
 * Failure codes that a redo cannot fix (`developer-failure.ts`): the input itself is the problem, and `POST
 * .../reprocess` gives the same result. For the others (recognition not configured, quota, fetch failure, internal
 * fault) reprocessing may help.
 */
const PERMANENT_FAILURES: ReadonlySet<string> = new Set([
  "document_too_large", "extraction_timeout", "unsupported_input", "upload_integrity_mismatch", "upload_type_mismatch",
  "url_no_readable_content",
])

export type WriteStatusJob = { readonly stage: string; readonly status: string; readonly parked?: boolean; readonly deadReason?: string | null }

/** All inputs of `writeStatusOf`; each is a fact about this version. */
export type WriteStatusFacts = {
  readonly entryId: string
  readonly versionId: string
  readonly versionStatus: string
  readonly versionError: string | null
  readonly publishedAt: Date | null
  readonly latestVersionId: string
  readonly currentVersionId: string | null
  /** Whether the fresh buffer holds this version. */
  readonly fresh: boolean
  /** Unfinished jobs of this version (`queued`, `running`, `not_configured`). */
  readonly active: readonly WriteStatusJob[]
  /** Failed or retired jobs of this version (`failed`, `dead`). */
  readonly failures: readonly WriteStatusJob[]
  /**
   * Stages of side-stage jobs that were repointed to a newer version while queued (`jobs.moved_from_version_id`,
   * recorded only when processing events are enabled).
   */
  readonly movedAway?: readonly string[]
  /** Conversation batches only: the distillation state, already filtered for the caller. */
  readonly memory?: MemoryProcessing
}

function errorCode(value: string | null): string {
  if (value === null || value.trim() === "") return "job_failed"
  return /^([a-z][a-z0-9_]*):/iu.exec(value)?.[1] ?? "job_failed"
}

export function versionStatusUrl(versionId: string): string {
  return `/v2/versions/${versionId}/status`
}

/** One plus the number of times the main chain was retired by a reprocess (`dead` without a reason). */
function attemptOf(facts: WriteStatusFacts): number {
  return 1 + facts.failures.filter((job) => isMainChainStage(job.stage) && job.status === "dead" && (job.deadReason ?? null) === null).length
}

function enrichmentsOf(facts: WriteStatusFacts): WriteEnrichments {
  const state = (name: keyof WriteEnrichments): EnrichmentState => {
    const stages = Object.entries(ENRICHMENT_STAGES).filter(([, value]) => value === name).map(([stage]) => stage)
    const live = facts.active.filter((job) => stages.includes(job.stage) && job.status !== "not_configured")
    if (live.some((job) => job.parked !== true)) return "pending"
    if (live.length > 0) return "parked"
    if (name === "memory" && facts.memory !== undefined) {
      switch (facts.memory.state) {
        case "ready": return "succeeded"
        case "failed": return "failed"
        case "skipped": return "skipped"
        case "pending": return "pending"
      }
    }
    // Ended: a final failure (`failed`, or a `dead` with a reason from the watchdog) is a failure. A failure that later
    // succeeded was retired as `dead` without a reason in the succeeding transaction (`side-stage-finish.ts`) and does
    // not count. A job moved to a newer version while queued is `skipped`. Anything else (done, or never needed by this
    // version) is success.
    const failed = facts.failures.some((job) => stages.includes(job.stage) && (job.status === "failed" || (job.deadReason ?? null) !== null))
    if (failed) return "failed"
    return facts.movedAway?.some((stage) => stages.includes(stage)) === true ? "skipped" : "succeeded"
  }
  return { relations: state("relations"), classification: state("classification"), summary: state("summary"), memory: state("memory") }
}

/**
 * A distillation skipped by policy is not a degradation: the skip rules found nothing worth a model call (a file or a
 * message under `MIN_DISTILL_CHARS`, a bare URL; no `reason`), the version has no recallable text
 * (`nothing_to_distill`), or the caller excluded the Entry (`memory_excluded`). A skip because this deployment cannot
 * distill (switch off, no model, paused for good) or because processing failed still degrades the write.
 */
function skippedByPolicy(memory: MemoryProcessing | undefined): boolean {
  return memory?.state === "skipped" && (memory.reason === undefined || memory.reason === "nothing_to_distill" || memory.reason === "memory_excluded")
}

/**
 * Maps facts to a status. Pure function; `write-status.test.ts` checks the transition table row by row.
 */
export function writeStatusOf(facts: WriteStatusFacts): WriteStatus {
  const base = {
    entry_id: facts.entryId,
    version_id: facts.versionId,
    is_current: facts.currentVersionId === facts.versionId,
    attempt: attemptOf(facts),
    status_url: versionStatusUrl(facts.versionId),
    ...(facts.memory === undefined ? {} : { memory: facts.memory }),
  }
  const done = (state: WriteState, extra: Partial<WriteStatus> = {}): WriteStatus =>
    ({ ...base, state, searchable: false, degraded: false, terminal: TERMINAL_WRITE_STATES.has(state), ...extra })
  switch (facts.versionStatus) {
    case "failed": {
      const error = developerFailure(errorCode(facts.versionError), facts.versionError ?? undefined)
      const retryable = !PERMANENT_FAILURES.has(error.code) && facts.latestVersionId === facts.versionId
      return done("failed", { error, retryable })
    }
    case "discarded":
      return done("discarded", facts.versionError === null ? {} : { error: developerFailure(errorCode(facts.versionError), facts.versionError) })
    case "no_recallable_content":
      return done("no_content")
    case "published": {
      const enrichments = enrichmentsOf(facts)
      const searchable = { searchable: true, ...(facts.publishedAt === null ? {} : { searchable_at: facts.publishedAt.toISOString() }), enrichments }
      const running = facts.active.some((job) => AFTER_PUBLISH_STAGES.has(job.stage) && job.parked !== true && job.status !== "not_configured")
      if (running) return done("searchable", searchable)
      const degraded = Object.entries(enrichments).some(([name, value]) => value === "failed" || value === "parked"
        || (value === "skipped" && !(name === "memory" && skippedByPolicy(facts.memory))))
      return done("processed", { ...searchable, degraded })
    }
    default: {
      // Still in flight (accepted / processing / indexed). With no active main-chain job and latest already a newer
      // version, processing of this version was superseded by a newer write and will not advance. A discarded edit ends
      // as discarded; this covers the other paths.
      const mainAlive = facts.active.some((job) => isMainChainStage(job.stage))
      if (!mainAlive && facts.latestVersionId !== facts.versionId) {
        const successor = facts.currentVersionId ?? facts.latestVersionId
        return done("superseded", { successor_version_id: successor })
      }
      return facts.fresh ? done("searchable", { searchable: true }) : done("accepted")
    }
  }
}

type VersionRow = {
  readonly version_id: string
  readonly entry_id: string
  readonly status: string
  readonly error: string | null
  readonly published_at: Date | null
  readonly latest_version_id: string
  readonly current_version_id: string | null
  readonly source_type: string | null
  readonly fresh: boolean
}

type JobRow = {
  readonly entry_id: string
  readonly version_id: string
  readonly stage: string
  readonly status: string
  readonly parked: boolean
  readonly dead_reason: string | null
}

/**
 * Both status statements start with this comment. The status read on write receipts is an intentional extra read: the
 * test that checks the statement set is unchanged with a switch off (`billing-off.test.ts`) uses the mark to exclude
 * these two and compares the rest one by one.
 */
export const WRITE_STATUS_STATEMENT_MARK = "/* write-status */"

export function isWriteStatusStatement(sql: string): boolean {
  return sql.trimStart().startsWith(WRITE_STATUS_STATEMENT_MARK)
}

/** Maximum number of versions per query (the limit of `POST /v2/versions/batch-status`). */
export const MAX_STATUS_BATCH = 100

/**
 * Active jobs of this version (queued and running through `jobs_active_entry_ix`, not configured through
 * `jobs_active_stage_uq`) and failed or retired jobs (`jobs_version_outcome_ix`). `status IN (...)` can use a partial
 * index only when the predicate is identical, so the three branches are written separately and combined. $1 tenant, $2
 * entry, $3 version. Exported for the plan test.
 */
export const WRITE_STATUS_JOBS_SQL = `/* write-status */
SELECT entry_id, version_id, stage, status, parked, dead_reason FROM jobs
 WHERE tenant = $1 AND entry_id = ANY($2::text[]) AND status IN ('queued', 'running') AND version_id = ANY($3::text[])
UNION ALL
SELECT entry_id, version_id, stage, status, parked, dead_reason FROM jobs
 WHERE tenant = $1 AND version_id = ANY($3::text[]) AND status = 'not_configured'
UNION ALL
SELECT entry_id, version_id, stage, status, parked, dead_reason FROM jobs
 WHERE tenant = $1 AND version_id = ANY($3::text[]) AND status IN ('failed', 'dead')
UNION ALL
SELECT entry_id, moved_from_version_id AS version_id, stage, 'moved' AS status, parked, dead_reason FROM jobs
 WHERE tenant = $1 AND moved_from_version_id = ANY($3::text[])`

/**
 * Reads the statuses of several versions as the caller. Invisible versions (another tenant, a Space out of scope, an
 * entry outside the read root or metadata scope, a held version, an entry in the trash, a missing version) are absent
 * from the result: the caller reports `not_found`, identical to a version that does not exist.
 */
export async function readWriteStatuses(
  queryable: Queryable,
  auth: AuthContext,
  versionIds: readonly string[],
  availability: DistillAvailability,
): Promise<ReadonlyMap<string, WriteStatus>> {
  const ids = [...new Set(versionIds)].slice(0, MAX_STATUS_BATCH)
  if (ids.length === 0) return new Map()
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const wanted = params.push(ids)
  const clauses = [...scope.where, "e.deleted = FALSE", `ver.id = ANY($${String(wanted)}::text[])`, visibleVersionSql(params, auth)]
  const versions = (await queryable.query<VersionRow>(
    `/* write-status */ SELECT ver.id AS version_id, e.id AS entry_id, ver.status, ver.error, ver.published_at, e.latest_version_id,
            e.current_version_id, e.source_type,
            EXISTS (SELECT 1 FROM entry_fresh_text AS fresh WHERE fresh.entry_id = e.id AND fresh.version_id = ver.id) AS fresh
       ${scope.from}
       JOIN versions AS ver ON ver.entry_id = e.id
      WHERE ${clauses.join(" AND ")}`,
    params,
  )).rows
  if (versions.length === 0) return new Map()
  const jobs = (await queryable.query<JobRow>(WRITE_STATUS_JOBS_SQL, [
    auth.tenant_id, [...new Set(versions.map((row) => row.entry_id))], versions.map((row) => row.version_id),
  ])).rows
  const byVersion = new Map<string, JobRow[]>()
  for (const job of jobs) byVersion.set(job.version_id, [...(byVersion.get(job.version_id) ?? []), job])
  // Distillation states of conversation batches (and of files distilled as document memory) are read in one query.
  const conversations = versions.filter((row) => row.source_type !== null && reportsMemoryState(availability, row.source_type))
  const memories = await readMemoryProcessings(queryable, availability, {
    tenant: auth.tenant_id, items: conversations.map((row) => ({ entryId: row.entry_id, versionId: row.version_id })),
  })
  const statuses = new Map<string, WriteStatus>()
  for (const row of versions) {
    const own = byVersion.get(row.version_id) ?? []
    const memory = memories.get(row.version_id)
    statuses.set(row.version_id, writeStatusOf({
      entryId: row.entry_id,
      versionId: row.version_id,
      versionStatus: row.status,
      versionError: row.error,
      publishedAt: row.published_at,
      latestVersionId: row.latest_version_id,
      currentVersionId: row.current_version_id,
      fresh: row.fresh,
      active: own.filter((job) => job.status === "queued" || job.status === "running" || job.status === "not_configured")
        .map((job) => ({ stage: job.stage, status: job.status, parked: job.parked })),
      failures: own.filter((job) => job.status === "failed" || job.status === "dead")
        .map((job) => ({ stage: job.stage, status: job.status, deadReason: job.dead_reason })),
      movedAway: own.filter((job) => job.status === "moved").map((job) => job.stage),
      ...(memory === undefined ? {} : { memory: forAudience(memory, auth) }),
    }))
  }
  return statuses
}

/** The result used for waiting: whether the version is terminal and whether it is searchable. */
export type Settlement = { readonly terminal: boolean; readonly searchable: boolean }

/**
 * For `Prefer: wait` rechecks: reads by tenant only, without caller visibility or distillation state (whether a version
 * is terminal depends only on jobs). A waiting request gets only a boolean for whether to keep waiting; the receipt
 * handed back is still read as the caller (`withWriteStatus`), so several callers can share one read.
 */
export async function readSettlements(queryable: Queryable, tenant: string, versionIds: readonly string[]): Promise<ReadonlyMap<string, Settlement>> {
  const ids = [...new Set(versionIds)].slice(0, MAX_STATUS_BATCH)
  if (ids.length === 0) return new Map()
  const versions = (await queryable.query<VersionRow>(
    `/* write-status */ SELECT ver.id AS version_id, e.id AS entry_id, ver.status, ver.error, ver.published_at, e.latest_version_id,
            e.current_version_id, e.source_type,
            EXISTS (SELECT 1 FROM entry_fresh_text AS fresh WHERE fresh.entry_id = e.id AND fresh.version_id = ver.id) AS fresh
       FROM versions AS ver JOIN entries AS e ON e.id = ver.entry_id AND e.tenant = $1
      WHERE ver.id = ANY($2::text[])`,
    [tenant, ids],
  )).rows
  if (versions.length === 0) return new Map()
  const jobs = (await queryable.query<JobRow>(WRITE_STATUS_JOBS_SQL, [
    tenant, [...new Set(versions.map((row) => row.entry_id))], versions.map((row) => row.version_id),
  ])).rows
  return new Map(versions.map((row) => {
    const own = jobs.filter((job) => job.version_id === row.version_id)
    const status = writeStatusOf({
      entryId: row.entry_id, versionId: row.version_id, versionStatus: row.status, versionError: row.error, publishedAt: row.published_at,
      latestVersionId: row.latest_version_id, currentVersionId: row.current_version_id, fresh: row.fresh,
      active: own.filter((job) => job.status === "queued" || job.status === "running" || job.status === "not_configured")
        .map((job) => ({ stage: job.stage, status: job.status, parked: job.parked })),
      failures: [],
    })
    return [row.version_id, { terminal: status.terminal, searchable: status.searchable || status.terminal }]
  }))
}

export async function readWriteStatus(
  queryable: Queryable,
  auth: AuthContext,
  versionId: string,
  availability: DistillAvailability,
): Promise<WriteStatus | undefined> {
  return (await readWriteStatuses(queryable, auth, [versionId], availability)).get(versionId)
}
