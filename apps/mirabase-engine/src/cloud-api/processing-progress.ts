import type { Queryable } from "@mirabase/database"

import type { AuthContext } from "../access/auth/index.js"
import { type DeveloperFileMemory, developerFileMemory, distillRatePerHourFor } from "../ingest/stage-distill.js"
import { entryVisibility } from "../entries/entry-store.js"
import { authContentNarrowed, entryLabelScopeSql } from "../access/space-access.js"

/**
 * Processing progress: which step an entry has reached and what it is waiting for; how many entries of a Space are
 * queued, processing, searchable or done, and the time remaining at the current rate.
 *
 * Everything derives from unfinished rows in the jobs table plus the status of the latest version:
 * - a version is searchable once the main chain finishes (`parse`, `index`, `publish`, then `projection` writes vectors
 *   to the external index);
 * - it is done once the later background jobs finish (relate, classification, summary, memory distillation;
 *   `fair_class` 1 in migration 0126).
 *
 * Reads state only, never text. Space statistics count only entries visible to the caller (`entryVisibility`, including
 * the read root). Keys narrowed by metadata scope are not on the allowlist of this route (`key-metadata-scope.ts`).
 */

/**
 * Where an entry is now: `queued` not started, `extracting` text extraction, `indexing` building the index, `enriching`
 * searchable with background jobs still running, `ready` all done, `failed` processing gave up.
 */
export type ProcessingStage = "queued" | "extracting" | "indexing" | "enriching" | "ready" | "failed"

/** Public names of the background jobs that run after an entry becomes searchable. */
export type Enrichment = "relations" | "classification" | "summary" | "memory"

const ENRICHMENT_OF: Readonly<Record<string, Enrichment>> = {
  relate: "relations",
  classify: "classification",
  summarize: "summary",
  distill: "memory",
}

const MAIN_STEPS = 3

export type ProcessingQueue = {
  /** Number of due foreground jobs of this account ahead of it, waiting to be claimed. */
  readonly position: number
  readonly waited_seconds: number
  /**
   * `capacity`: all workers are busy and it runs when one frees up. `retry`: the last attempt failed and it is backing
   * off. `paused`: an operator paused processing for this account (`job_queue_pauses`, migration 0123); it resumes from
   * its place in the queue. `paused` takes precedence over the other two.
   */
  readonly waiting_for: "capacity" | "retry" | "paused"
}

export type EntryPipeline = {
  readonly stage: ProcessingStage
  /** How many of the three main-chain steps (extract text, build index, publish and write vectors) are done. */
  readonly progress: { readonly done: number; readonly total: number }
  readonly queue?: ProcessingQueue
  readonly enrichments?: readonly Enrichment[]
}

/**
 * The queue as seen by a narrowed credential (limited to some Spaces, or a key with a metadata scope). For an
 * integrator with one Space per end user, account-level queue counts and pause state reveal how busy other users are.
 * Such callers count only jobs of the same Space (with a metadata scope, only entries the key can read), and an
 * operator pause is reported as waiting for capacity. `undefined` for callers that are not narrowed.
 */
export type QueueScope = { readonly labelScopeKeyId?: string }

export function queueScopeOf(auth: AuthContext): QueueScope | undefined {
  if (!authContentNarrowed(auth)) return undefined
  const keyId = auth.api_key?.metadata_scope === undefined ? undefined : auth.api_key.key_id
  return keyId === undefined ? {} : { labelScopeKeyId: keyId }
}

type ActiveJobRow = {
  readonly id: string
  readonly stage: string
  readonly fair_flow: string
  readonly status: "queued" | "running"
  readonly fair_class: number
  readonly fair_rank: string
  readonly created_at: string
  readonly waited_seconds: number
  readonly due: boolean
}

const PENDING = new Set(["accepted", "processing", "indexed"])
const SETTLED = new Set(["published", "no_recallable_content"])

/** The caller has already checked that the entry is visible (`readEntryProcessing` found it). */
export async function readEntryPipeline(
  queryable: Queryable,
  input: { readonly tenant: string; readonly entryId: string; readonly versionStatus: string; readonly scope?: QueueScope | undefined },
): Promise<EntryPipeline> {
  const active = (await queryable.query<ActiveJobRow>(ENTRY_ACTIVE_JOBS_SQL, [input.tenant, input.entryId])).rows
  const enrichments = [...new Set(active.filter((job) => job.fair_class === 1)
    .map((job) => ENRICHMENT_OF[job.stage]).filter((name): name is Enrichment => name !== undefined))].sort()
  const main = (stage: string): ActiveJobRow | undefined => active.find((job) => job.stage === stage)
  const status = input.versionStatus
  if (status === "failed" || status === "discarded") return { stage: "failed", progress: { done: 0, total: MAIN_STEPS } }
  if (SETTLED.has(status)) {
    const projection = main("projection")
    if (projection !== undefined) {
      return withQueue(queryable, input, projection, { stage: "indexing", progress: { done: 2, total: MAIN_STEPS } })
    }
    if (enrichments.length > 0) return { stage: "enriching", progress: { done: MAIN_STEPS, total: MAIN_STEPS }, enrichments }
    return { stage: "ready", progress: { done: MAIN_STEPS, total: MAIN_STEPS } }
  }
  if (!PENDING.has(status)) return { stage: "ready", progress: { done: MAIN_STEPS, total: MAIN_STEPS } }
  const publish = main("publish")
  if (publish !== undefined) return withQueue(queryable, input, publish, { stage: "indexing", progress: { done: 2, total: MAIN_STEPS } })
  const index = main("index")
  if (index !== undefined) return withQueue(queryable, input, index, { stage: "indexing", progress: { done: 1, total: MAIN_STEPS } })
  const parse = main("parse")
  if (parse !== undefined && parse.status === "running") return { stage: "extracting", progress: { done: 0, total: MAIN_STEPS } }
  if (parse !== undefined) return withQueue(queryable, input, parse, { stage: "queued", progress: { done: 0, total: MAIN_STEPS } })
  // The version is in flight but has no active main-chain job: either the instant between one step committing and the
  // next being queued, or recognition is not configured (`not_configured`).
  return { stage: status === "accepted" ? "queued" : "extracting", progress: { done: status === "indexed" ? 2 : 0, total: MAIN_STEPS } }
}

async function withQueue(
  queryable: Queryable, input: { readonly tenant: string; readonly scope?: QueueScope | undefined }, job: ActiveJobRow, pipeline: EntryPipeline,
): Promise<EntryPipeline> {
  if (job.status !== "queued") return pipeline
  return { ...pipeline, queue: await queuePosition(queryable, input.tenant, job, input.scope) }
}

/**
 * Number of due jobs of this account in the same class ahead of this one. `jobs_tenant_claim_ix` is read by tenant and
 * class along rank, touching only the rows ahead. A narrowed credential (`scope`) counts only the same Space (with a
 * metadata scope, only entries it can read) and does not see operator pauses.
 */
async function queuePosition(queryable: Queryable, tenant: string, job: ActiveJobRow, scope: QueueScope | undefined): Promise<ProcessingQueue> {
  // The pause table is isolated per tenant (FORCE RLS), so this tenant-scoped query reads only its own row. Narrowed
  // credentials do not read it.
  const paused = scope === undefined && (await queryable.query<{ readonly paused: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM job_queue_pauses WHERE tenant = $1) AS paused",
    [tenant],
  )).rows[0]?.paused === true
  if (!job.due) return { position: 0, waited_seconds: job.waited_seconds, waiting_for: paused ? "paused" : "retry" }
  const narrowed = scope === undefined ? "" : ` AND fair_flow = $6${scope.labelScopeKeyId === undefined ? ""
    : ` AND EXISTS (SELECT 1 FROM entries AS ahead_entry WHERE ahead_entry.tenant = jobs.tenant AND ahead_entry.id = jobs.entry_id
                     AND ${entryLabelScopeSql("ahead_entry", scope.labelScopeKeyId)})`}`
  const ahead = (await queryable.query<{ readonly ahead: number }>(
    `SELECT count(*)::int AS ahead FROM jobs
      WHERE tenant = $1 AND status = 'queued' AND fair_class = $2 AND run_after <= now()
        AND (fair_rank, created_at, id) < ($3::bigint, $4::timestamptz, $5::text)${narrowed}`,
    [tenant, job.fair_class, job.fair_rank, job.created_at, job.id, ...(scope === undefined ? [] : [job.fair_flow])],
  )).rows[0]?.ahead ?? 0
  return { position: ahead, waited_seconds: job.waited_seconds, waiting_for: paused ? "paused" : "capacity" }
}

export type SpaceProcessing = {
  readonly space_id: string
  /** Each entry falls in exactly one bucket: the total is the number of entries in this Space visible to the caller. */
  readonly counts: {
    readonly queued: number
    readonly processing: number
    readonly searchable: number
    readonly ready: number
    readonly failed: number
  }
  /** Stage of each entry that is not done. `enriching` equals `counts.searchable`. */
  readonly stages: { readonly queued: number; readonly extracting: number; readonly indexing: number; readonly enriching: number }
  /** Entries becoming searchable per minute over the last 5 minutes, or over the actual duration when shorter. */
  readonly searchable_per_minute?: number
  /**
   * Seconds until everything queued and processing is searchable at this rate. Omitted when nothing is in flight or no
   * rate is known.
   */
  readonly eta_seconds?: number
  /** Seconds waited by the longest-waiting due foreground job in this Space. */
  readonly oldest_queued_seconds?: number
  /** Whether due jobs are waiting for a free worker. */
  readonly waiting_for_capacity: boolean
  /** Number of jobs of this account in other Spaces ahead of the first queued job of this Space. */
  readonly queue_position?: number
  /**
   * Memory distillation is a separate track: it starts after an entry is searchable and its rate is set by the
   * distillations per hour of the account. `pending` is the number of entries whose distillation is queued or running
   * (already counted in `searchable` or `processing`); `eta_seconds` is an upper bound from the hourly distillation
   * limit.
   */
  readonly memory: { readonly pending: number; readonly eta_seconds?: number; readonly files: DeveloperFileMemory }
  readonly as_of: string
}

type SpaceRow = {
  readonly queued: number
  readonly extracting: number
  readonly indexing: number
  readonly enriching: number
  readonly ready: number
  readonly failed: number
  readonly memory_pending: number
  readonly recent: number
  readonly window_seconds: number | null
  readonly oldest_queued_seconds: number | null
  readonly head_id: string | null
  readonly head_rank: string | null
  readonly head_created_at: string | null
  readonly as_of: string
}

/**
 * The caller has already checked that the Space is visible (`requireVisibleSpace`). Counts only entries visible to the
 * caller.
 */
export async function readSpaceProcessing(
  queryable: Queryable,
  auth: AuthContext,
  spaceId: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<SpaceProcessing> {
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const space = params.push(spaceId)
  const tenant = params.push(auth.tenant_id)
  const row = (await queryable.query<SpaceRow>(
    `WITH visible AS (
       SELECT e.id, v.status, v.updated_at, v.created_at AS version_created_at
         ${scope.from}
        WHERE ${[...scope.where, "e.deleted = FALSE", `e.collection_id = $${space}`].join(" AND ")}
     ),
     active AS (
       SELECT j.entry_id,
              bool_or(j.stage = 'parse' AND j.status = 'running') AS extracting,
              bool_or(j.stage IN ('index', 'publish', 'projection')) AS indexing,
              bool_or(j.stage = 'parse') AS parse_pending,
              bool_or(j.fair_class = 1) AS enriching,
              bool_or(j.stage = 'distill') AS memory_pending
         FROM jobs AS j
        WHERE j.tenant = $${tenant} AND j.status IN ('queued', 'running') AND j.entry_id IN (SELECT id FROM visible)
        GROUP BY j.entry_id
     ),
     classified AS (
       SELECT visible.id, visible.status, visible.updated_at, COALESCE(active.memory_pending, FALSE) AS memory_pending,
              CASE
                WHEN visible.status IN ('failed', 'discarded') THEN 'failed'
                WHEN COALESCE(active.indexing, FALSE) THEN 'indexing'
                WHEN COALESCE(active.extracting, FALSE) THEN 'extracting'
                WHEN visible.status IN ('accepted', 'processing', 'indexed') THEN
                  CASE WHEN visible.status = 'accepted' OR COALESCE(active.parse_pending, FALSE) THEN 'queued' ELSE 'indexing' END
                WHEN COALESCE(active.enriching, FALSE) THEN 'enriching'
                ELSE 'ready'
              END AS stage
         FROM visible LEFT JOIN active ON active.entry_id = visible.id
     ),
     head AS (
       SELECT j.id, j.fair_rank, j.created_at
         FROM jobs AS j
        WHERE j.tenant = $${tenant} AND j.status = 'queued' AND j.fair_class = 0 AND j.run_after <= now()
          AND j.entry_id IN (SELECT id FROM visible)
        ORDER BY j.fair_rank, j.created_at, j.id
        LIMIT 1
     )
     SELECT count(*) FILTER (WHERE stage = 'queued')::int AS queued,
            count(*) FILTER (WHERE stage = 'extracting')::int AS extracting,
            count(*) FILTER (WHERE stage = 'indexing')::int AS indexing,
            count(*) FILTER (WHERE stage = 'enriching')::int AS enriching,
            count(*) FILTER (WHERE stage = 'ready')::int AS ready,
            count(*) FILTER (WHERE stage = 'failed')::int AS failed,
            count(*) FILTER (WHERE memory_pending)::int AS memory_pending,
            count(*) FILTER (WHERE status IN ('published', 'no_recallable_content') AND stage IN ('enriching', 'ready')
                               AND updated_at > now() - interval '5 minutes')::int AS recent,
            -- Speed is measured over the last 5 minutes, or over the actual duration when this write batch started less than 5 minutes ago. Reads only the versions of this Space, not the job history.
            (SELECT LEAST(300, GREATEST(1, extract(epoch FROM now() - min(version_created_at))))::int
               FROM visible WHERE version_created_at > now() - interval '1 hour') AS window_seconds,
            (SELECT GREATEST(0, floor(extract(epoch FROM now() - created_at)))::int FROM head) AS oldest_queued_seconds,
            (SELECT id FROM head) AS head_id,
            (SELECT fair_rank::text FROM head) AS head_rank,
            (SELECT created_at::text FROM head) AS head_created_at,
            now()::text AS as_of
       FROM classified`,
    params,
  )).rows[0]
  if (row === undefined) throw new TypeError("space processing summary returned no row")
  const inFlight = row.queued + row.extracting + row.indexing
  const window = Math.min(300, row.window_seconds ?? 300)
  const perMinute = row.recent > 0 ? Math.round((row.recent * 60 * 10) / window) / 10 : undefined
  let queuePosition: number | undefined
  // Jobs of other Spaces ahead are hidden from narrowed credentials, which see only their own Space.
  if (row.head_id !== null && row.head_rank !== null && row.head_created_at !== null && !authContentNarrowed(auth)) {
    queuePosition = (await queryable.query<{ readonly ahead: number }>(
      `SELECT count(*)::int AS ahead FROM jobs
        WHERE tenant = $1 AND status = 'queued' AND fair_class = 0 AND run_after <= now()
          AND (fair_rank, created_at, id) < ($2::bigint, $3::timestamptz, $4::text)`,
      [auth.tenant_id, row.head_rank, row.head_created_at, row.head_id],
    )).rows[0]?.ahead ?? 0
  }
  const memoryRate = row.memory_pending === 0 ? undefined : await distillRatePerHourFor(queryable, env, auth.tenant_id)
  return {
    space_id: spaceId,
    counts: { queued: row.queued, processing: row.extracting + row.indexing, searchable: row.enriching, ready: row.ready, failed: row.failed },
    stages: { queued: row.queued, extracting: row.extracting, indexing: row.indexing, enriching: row.enriching },
    ...(perMinute === undefined ? {} : { searchable_per_minute: perMinute }),
    ...(perMinute === undefined || inFlight === 0 ? {} : { eta_seconds: Math.ceil((inFlight / perMinute) * 60) }),
    ...(row.oldest_queued_seconds === null ? {} : { oldest_queued_seconds: row.oldest_queued_seconds }),
    waiting_for_capacity: row.head_id !== null,
    ...(queuePosition === undefined ? {} : { queue_position: queuePosition }),
    memory: {
      pending: row.memory_pending,
      files: developerFileMemory(env),
      ...(memoryRate === undefined ? {} : { eta_seconds: Math.ceil((row.memory_pending * 3600) / memoryRate) }),
    },
    as_of: new Date(row.as_of).toISOString(),
  }
}

/**
 * Retrieval results may be incomplete: some entries in scope have not finished the main chain. `entries` counts only
 * those visible to the caller.
 */
export type PendingProcessing = { readonly entries: number }

const PENDING_SCAN_LIMIT = 10_000

/**
 * Entries in scope that have not finished the main chain. $1 tenant, $2 Space (`fair_flow`), $3 limit. Exported for the
 * plan test.
 */
export const PENDING_ENTRIES_SQL = `SELECT DISTINCT entry_id FROM (
      (SELECT entry_id FROM jobs
        WHERE tenant = $1 AND status = 'queued' AND fair_flow = ANY($2::text[]) AND fair_class IN (0, 2)
          AND stage IN ('parse', 'index', 'publish', 'projection')
        LIMIT $3)
      UNION ALL
      (SELECT entry_id FROM jobs
        WHERE tenant = $1 AND status = 'running' AND fair_flow = ANY($2::text[])
          AND stage IN ('parse', 'index', 'publish', 'projection')
        LIMIT $3)
    ) AS active
    LIMIT $3`

/**
 * Unfinished jobs of one entry (`jobs_active_entry_ix`, migration 0126). $1 tenant, $2 entry. Exported for the plan
 * test.
 */
export const ENTRY_ACTIVE_JOBS_SQL = `SELECT id, stage, status, fair_flow, fair_class, fair_rank::text, created_at::text,
            GREATEST(0, floor(extract(epoch FROM now() - created_at)))::int AS waited_seconds,
            run_after <= now() AS due
       FROM jobs
      WHERE tenant = $1 AND entry_id = $2 AND status IN ('queued', 'running')`

/**
 * Counts the visible entries in the scope of a search, context pack or answer (`spaceIds`, already resolved for the
 * caller) that are not yet searchable: queued or in parse, embed, publish or vector write. Returns `undefined` when
 * there are none, and the response omits the field.
 *
 * Judged by stage, not class: parsing of images, audio and video is in the recognition class (`fair_class` 2) and is
 * equally unsearchable while waiting for OCR or ASR.
 *
 * Starts from active jobs and then counts those visible under `entryVisibility`, so a key with a read root cannot count
 * entries outside it. Keys narrowed by metadata scope get no count: their rule is not part of `entryVisibility`.
 *
 * Active jobs are fetched in two branches so each uses its partial index; a single `status IN ('queued', 'running')`
 * matches neither index and scans the queues of other tenants:
 * - queued: `jobs_flow_backlog_ix` (tenant, Space, class). The four main-chain stages exist only in the fast and
 *   recognition classes (`jobs/job-class.ts`), so the class condition skips the enrichment jobs of the Space;
 * - running: `jobs_expired_lease_ix` (only the running rows).
 * `processing-progress-plan.test.ts` asserts that neither branch scans `jobs` sequentially.
 */
export async function readPendingProcessing(
  queryable: Queryable,
  auth: AuthContext,
  spaceIds: readonly string[],
): Promise<PendingProcessing | undefined> {
  if (spaceIds.length === 0 || auth.api_key?.metadata_scope !== undefined) return undefined
  const active = (await queryable.query<{ readonly entry_id: string }>(
    PENDING_ENTRIES_SQL,
    [auth.tenant_id, [...spaceIds], PENDING_SCAN_LIMIT],
  )).rows.map((row) => row.entry_id)
  if (active.length === 0) return undefined
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const ids = params.push(active)
  const spaces = params.push([...spaceIds])
  const clauses = [...scope.where, "e.deleted = FALSE", `e.id = ANY($${ids}::text[])`, `e.collection_id = ANY($${spaces}::text[])`]
  const count = (await queryable.query<{ readonly entries: number }>(
    `SELECT count(*)::int AS entries ${scope.from} WHERE ${clauses.join(" AND ")}`,
    params,
  )).rows[0]?.entries ?? 0
  return count === 0 ? undefined : { entries: count }
}
