import type { Queryable } from "@mirabase/database"

import { versionEditOf, type VersionEdit } from "../entries/version-edit.js"
import { recordAccessEvent } from "../access/access-events.js"
import type { AuthContext } from "../access/auth/index.js"
import { authContentNarrowed } from "../access/space-access.js"
import { scopeEngine } from "../access/tenant-scope.js"
import { embedderDimensions } from "../adapters/embedding.js"
import { dossierProviderNamesEnabled } from "../developer-api/dossier-config.js"
import type { Engine } from "../engine.js"
import { entryVisibility, visibleVersionSql } from "../entries/entry-store.js"
import { utcTimestampText } from "../lifecycle/llm-usage-events.js"
import { documentLanguage } from "../memory-model/document-language.js"
import { NODE_PATH_SQL } from "../paths/resolve.js"
import { directiveMode } from "../memory/capability-switches.js"
import { maskByDirectives, readDirectivesInSpaces, wholeSentences } from "../recall/directive-masking.js"
import { documentStatedDate, fullDatesIn } from "../recall/passage-dates.js"
import { TENANT_ADMIN_ROLE } from "./api-key-service.js"
import { conversationsWithForgetRequests } from "./conversation-masking.js"
import { bounded } from "./knowledge-view.js"
import { readDistillCoverage, type DistillCoverage } from "./distill-coverage.js"
import { readLineageOrigin } from "./lineage.js"
import { distillAvailability, forAudience, readMemoryProcessing, type MemoryProcessing } from "./memory-processing.js"
import { visibleFactRowsSql } from "./memory-view.js"
import type { DeveloperEntry } from "./resources/developer-entry.js"
import { developerFailure, type DeveloperFailure } from "./resources/developer-failure.js"

/**
 * The source dossier (`GET /v2/entries/{id}/dossier`, `GET /v2/spaces/{s}/files/dossier?path=`, behind
 * `MIRABASE_KNOWLEDGE_MAP`): everything already recorded about one source, in six sections — who stored each version,
 * its metadata, how it was processed and what came out, its dates, the sources related to it and why, and who used it.
 * A read-only projection: no model is called and nothing is written except the access event `entry.dossier`.
 *
 * No parallel permission path. The route has already read the Entry with `readDeveloperEntry` (the predicate of
 * `GET /v2/entries/{id}`); every statement here is about that Entry or starts from an existing predicate:
 * - versions through `entryVisibility` + `visibleVersionSql` (the predicate of `GET .../versions`, so a held proposal
 *   is not listed or counted);
 * - facts through `visibleFactRowsSql` (the predicate of `GET /v2/memories/{id}`);
 * - every related Entry through `entryVisibility` + `e.deleted = FALSE` (the predicate of `GET /v2/entries/{id}`),
 *   applied in the same statement before the per-rule limit, so an unreadable Entry takes no place, changes no count
 *   and is never named;
 * - attribution (key names, clients) and other callers' usage only for callers who may read the request log
 *   (`tenant_admin` + `knowledge:manage` + not narrowed, the rule of `GET /v2/request-logs` and of the lineage's
 *   `written_by`); everyone else sees attribution and usage of their own principal only (a narrowed key: its own key).
 *
 * Fields are present only when recorded; nothing is inferred. Text-derived fields of a conversation with forget requests
 * in effect are withheld, as the File Card withholds its summary (`conversation-masking.ts`); for a document, the dates
 * and the language are read from its head after the sentences a forget request covers are masked (`readableHead`).
 * Console sessions read the dossier by id with their principal's own rule (an Owner or Admin session holds
 * `tenant_admin` and `knowledge:manage`, so it sees attribution and every caller's usage).
 */

export const DOSSIER_VERSIONS = 50
export const DOSSIER_JOBS = 50
/** Related Entries listed per rule; `relations_truncated` says there are more. */
export const DOSSIER_RELATED_PER_RULE = 20
/** Candidates of `shared_facts` passed on to the visibility re-read. */
const SHARED_FACT_CANDIDATES = 200
/** Usage groups (principal × key × client) listed per kind. */
export const DOSSIER_USAGE_GROUPS = 20
/** Most recent retrieval traces scanned for this source; `scan_capped` says the window held more. */
export const DOSSIER_TRACE_SCAN = 5000
/** Characters of the head of the current text read for stated dates and the language. */
export const DOSSIER_HEAD_CHARS = 2000
const DOSSIER_STATED_DATES = 10
export const USAGE_DEFAULT_DAYS = 30
export const USAGE_MAX_DAYS = 90

/** Provider call events are buffered and written within seconds of the call; this bounds the scan by time. */
const PROVIDER_EVENT_SLACK = "interval '15 minutes'"

type Operation = "create" | "update" | "revert" | "copy" | "merge" | "proposal_accept"

export type DossierVersion = {
  readonly version_id: string
  readonly written_at: string
  readonly operation: Operation
  readonly session_id?: string
  readonly principal_id?: string
  readonly key_id?: string
  readonly key_name?: string
  readonly client?: string
  readonly client_name?: string
  readonly client_version?: string
  /** How the bytes were written (`entries/version-edit.ts`); absent for versions written before it was recorded. */
  readonly edit?: VersionEdit
}

export type DossierProcessor = {
  readonly stage: string
  /** A neutral label (`ocr`, `transcription`, `embedding:1024`, …); provider and model only with the deployment switch. */
  readonly processor: string
  readonly calls: number
  readonly errors: number
  readonly outcome: "ok" | "error" | "partial"
  readonly tokens?: number
  readonly units?: Readonly<Record<string, number>>
  readonly latency_ms?: number
  readonly provider?: string
  readonly model?: string
}

export type DossierJob = {
  readonly job_id: string
  readonly stage: string
  readonly status: "queued" | "running" | "succeeded" | "failed" | "cancelled"
  readonly attempts: number
  readonly queued_at: string
  /** The last status change of a job in a final state. The start of a run is not recorded, so it is not reported. */
  readonly finished_at?: string
  /** From queued to finished, queue wait included. */
  readonly elapsed_ms?: number
  readonly error?: DeveloperFailure
  readonly processors: readonly DossierProcessor[]
}

export type DossierTable = { readonly sheet?: string; readonly rows: number; readonly columns: number; readonly header_detected: boolean }

export type DossierRelation = {
  readonly rule: "same_bytes" | "copy_of" | "copied_to" | "supersedes" | "superseded_by" | "derived_from" | "attachment_of"
    | "has_attachment" | "same_session" | "shared_facts"
  readonly entry_id: string
  readonly version_id: string
  readonly title: string
  readonly path?: string
  readonly url?: string
  /** `shared_facts` only: statements both sources state. */
  readonly shared_statements?: number
}

export type DossierUsageGroup = {
  readonly principal_id?: string
  readonly key_id?: string
  readonly key_name?: string
  readonly client?: string
  readonly client_name?: string
  readonly count: number
  readonly last_at: string
}

export type SourceDossier = {
  readonly entry_id: string
  readonly space_id: string
  readonly version_id: string
  readonly stored_by: { readonly versions: number; readonly truncated?: true; readonly data: readonly DossierVersion[] }
  readonly metadata: {
    readonly title: string
    readonly path?: string
    readonly url?: string
    readonly source_type?: string
    readonly media_type: string
    readonly size_bytes?: number
    readonly sha256?: string
    readonly labels: DeveloperEntry["metadata"]
    readonly occurred_at?: string
    readonly memory_exclude: boolean
  }
  readonly processing: {
    readonly knowledge_state: DeveloperEntry["knowledge"]["state"]
    readonly jobs: readonly DossierJob[]
    readonly jobs_truncated?: true
    readonly outputs: {
      readonly chunks: number
      readonly modality?: string
      readonly pages?: number
      readonly ocr?: true
      readonly audio_seconds?: number
      readonly embedding_dimensions?: number
      readonly summary: "present" | "absent" | "withheld"
      readonly outline: number | "not_recorded" | "withheld"
      readonly tables?: readonly DossierTable[]
      readonly language?: string
      readonly facts: { readonly count: number; readonly confirmed: number; readonly candidate: number; readonly superseded: number }
    }
    readonly distill_coverage?: DistillCoverage
    readonly memory?: MemoryProcessing
  }
  readonly time: {
    readonly written_at?: string
    readonly modified_at?: string
    readonly occurred_at?: string
    /** Dates the text itself states (front matter or first heading, then full dates in the head). Never the write time. */
    readonly stated: { readonly document_date?: string; readonly in_text: readonly string[]; readonly scanned_chars: number } | { readonly withheld: true }
    readonly facts: {
      readonly with_valid_from: number
      readonly with_valid_to: number
      readonly superseded: number
      readonly earliest_valid_from?: string
      readonly latest_valid_to?: string
    }
  }
  readonly relations: readonly DossierRelation[]
  readonly relations_truncated?: true
  readonly usage: {
    readonly window_days: number
    /** `all`: every caller (request-log readers); `own`: this principal's rows only. */
    readonly scope: "all" | "own"
    readonly reads: { readonly total: number; readonly by: readonly DossierUsageGroup[] }
    /** Retrieval traces (search, context, answer) whose citations include this source. */
    readonly retrievals: { readonly total: number; readonly scanned: number; readonly scan_capped?: true; readonly by: readonly DossierUsageGroup[] }
    /** All time and all callers (`memory_served` keeps one counter per fact); `all` scope only. */
    readonly memory_served?: { readonly count: number; readonly last_served_at?: string }
  }
}

/** Whether the caller reads other callers' attribution and usage: the rule of `GET /v2/request-logs`. */
export function seesAllUsage(auth: AuthContext): boolean {
  return auth.roles.includes(TENANT_ADMIN_ROLE) && auth.capabilities.includes("knowledge:manage") && !authContentNarrowed(auth)
}

/**
 * What "own" means for everyone else: the caller's principal, and for a narrowed key (Space or metadata scope) only that
 * key, so a narrowed key does not learn the names or use of its principal's other keys.
 */
type Own = { readonly principalId: string; readonly keyId?: string }

function ownOf(auth: AuthContext): Own {
  const keyId = authContentNarrowed(auth) ? auth.api_key?.key_id : undefined
  return { principalId: auth.principal_id, ...(keyId === undefined ? {} : { keyId }) }
}

function present<K extends string, V>(key: K, value: V | null | undefined): { [P in K]?: V } {
  return (value === null || value === undefined ? {} : { [key]: value }) as { [P in K]?: V }
}

// ── stored_by ───────────────────────────────────────────────────────────────────────────────────────────────────────

type VersionRow = {
  readonly version_id: string
  readonly written_at: string
  readonly key_id: string | null
  readonly key_name: string | null
  readonly key_principal_id: string | null
  readonly actor_kind: string | null
  readonly actor_ref: string | null
  readonly client: string | null
  readonly client_name: string | null
  readonly client_version: string | null
  readonly session_id: string | null
  readonly lineage_kind: string | null
  readonly proposal_id: string | null
  readonly restored_from: string | null
  readonly updated_from: string | null
  readonly edit: unknown
  readonly version_count: number
  readonly first_written_at: string
}

/** One statement: the caller's visible versions, newest first, with the key row of each writer. */
async function readVersions(db: Queryable, auth: AuthContext, entryId: string): Promise<readonly VersionRow[]> {
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const clauses = [...scope.where, "e.deleted = FALSE", `e.id = $${params.push(entryId)}`, visibleVersionSql(params, auth)]
  const rows = await db.query<VersionRow>(
    `/* dossier-versions */ SELECT ver.id AS version_id, ${utcTimestampText("ver.created_at")} AS written_at,
            ver.key_id, k.name AS key_name, k.principal_id AS key_principal_id, ver.actor_kind, ver.actor_ref,
            ver.client, ver.client_name, ver.client_version,
            vcap.provenance ->> 'sessionId' AS session_id, vcap.provenance -> 'lineage' ->> 'kind' AS lineage_kind,
            vcap.provenance ->> 'accepted_proposal_id' AS proposal_id, ver.restored_from,
            vcap.provenance ->> 'updated_from' AS updated_from, vcap.provenance -> 'edit' AS edit,
            (count(*) OVER ())::int AS version_count, ${utcTimestampText("(min(ver.created_at) OVER ())")} AS first_written_at
       ${scope.from}
       JOIN versions AS ver ON ver.entry_id = e.id
       LEFT JOIN captures AS vcap ON vcap.version_id = ver.id
       LEFT JOIN api_keys AS k ON k.tenant = e.tenant AND k.id = ver.key_id
      WHERE ${clauses.join(" AND ")}
      ORDER BY ver.created_at DESC, ver.id DESC
      LIMIT ${String(DOSSIER_VERSIONS)}`,
    params,
  )
  return rows.rows
}

function operationOf(row: VersionRow): Operation {
  if (row.proposal_id !== null) return "proposal_accept"
  if (row.restored_from !== null) return "revert"
  if (row.lineage_kind === "copy") return "copy"
  if (row.lineage_kind === "branch_merge") return "merge"
  return row.updated_from === null ? "create" : "update"
}

function storedVersion(row: VersionRow, own: Own, all: boolean): DossierVersion {
  // Attribution of a version written by another principal is request-log information. The author of an agent's
  // version is public in the lineage already (`author_principal_id`).
  const attributed = all || (row.key_principal_id !== null && row.key_principal_id === own.principalId
    && (own.keyId === undefined || row.key_id === own.keyId))
  const agent = row.actor_kind === "agent" ? row.actor_ref : null
  const edit = versionEditOf(row.edit)
  return {
    version_id: row.version_id, written_at: row.written_at, operation: operationOf(row),
    ...(edit === undefined ? {} : { edit }),
    ...present("session_id", row.session_id),
    ...present("principal_id", (attributed ? row.key_principal_id : null) ?? agent),
    ...(attributed ? {
      ...present("key_id", row.key_id), ...present("key_name", row.key_name), ...present("client", row.client),
      ...present("client_name", row.client_name), ...present("client_version", row.client_version),
    } : {}),
  }
}

// ── processing ──────────────────────────────────────────────────────────────────────────────────────────────────────

type ProviderGroup = {
  readonly stage: string
  readonly provider: string
  readonly model: string
  readonly unit: string | null
  readonly calls: number
  readonly errors: number
  readonly units: number | null
  readonly tokens: number | null
  readonly latency_ms: number | null
}

type JobRow = {
  readonly id: string
  readonly stage: string
  readonly status: string
  readonly attempts: number
  readonly queued_at: string
  readonly updated_at: string
  readonly elapsed_ms: string | number | null
  readonly error: string | null
  readonly calls: readonly ProviderGroup[] | null
}

/**
 * One statement: the jobs of the version, each with its provider calls grouped. `provider_call_events` has no job
 * index; the scan is bounded by `(tenant, created_at)` from the job's creation to its last change plus a slack.
 */
async function readJobs(db: Queryable, tenant: string, entryId: string, versionId: string): Promise<readonly JobRow[]> {
  const rows = await db.query<JobRow>(
    `/* dossier-jobs */ SELECT j.id, j.stage, j.status, j.attempts, ${utcTimestampText("j.created_at")} AS queued_at,
            ${utcTimestampText("j.updated_at")} AS updated_at,
            round(EXTRACT(EPOCH FROM (j.updated_at - j.created_at)) * 1000) AS elapsed_ms, j.error, ev.calls
       FROM jobs AS j
       LEFT JOIN LATERAL (
         SELECT json_agg(json_build_object(
                  'stage', g.stage, 'provider', g.provider, 'model', g.model, 'unit', g.unit, 'calls', g.calls, 'errors', g.errors,
                  'units', g.units, 'tokens', g.tokens, 'latency_ms', g.latency_ms) ORDER BY g.stage, g.provider, g.model, g.unit) AS calls
           FROM (
             SELECT p.stage, p.provider, p.model, p.unit, count(*)::int AS calls,
                    count(*) FILTER (WHERE p.outcome <> 'ok')::int AS errors, sum(p.units)::float8 AS units,
                    sum(p.total_tokens)::float8 AS tokens, sum(p.latency_ms)::float8 AS latency_ms
               FROM provider_call_events AS p
              WHERE p.tenant = j.tenant AND p.job_id = j.id
                AND p.created_at >= j.created_at AND p.created_at <= j.updated_at + ${PROVIDER_EVENT_SLACK}
              GROUP BY p.stage, p.provider, p.model, p.unit
           ) AS g
       ) AS ev ON TRUE
      WHERE j.tenant = $1 AND j.entry_id = $2 AND j.version_id = $3
      ORDER BY j.created_at, j.id
      LIMIT ${String(DOSSIER_JOBS + 1)}`,
    [tenant, entryId, versionId],
  )
  return rows.rows
}

const FINAL_STATUSES: ReadonlySet<string> = new Set(["done", "failed", "dead", "cancelled", "not_configured"])

function publicStatus(status: string): DossierJob["status"] {
  switch (status) {
    case "queued":
    case "cancelled":
      return status
    case "done":
      return "succeeded"
    case "failed":
    case "dead":
    case "not_configured":
      return "failed"
    default:
      return "running"
  }
}

function jobFailure(row: JobRow): DeveloperFailure | undefined {
  if (row.status === "not_configured") return developerFailure("not_configured", row.error ?? undefined)
  if (row.status !== "failed" && row.status !== "dead") return undefined
  const stored = row.error ?? ""
  // The public wording of the stored code, never the stored message (`developer-failure.ts`).
  return developerFailure(/^([a-z][a-z0-9_]*):/iu.exec(stored)?.[1] ?? "job_failed", stored)
}

/** A neutral name of what processed the content: the kind of step, never the vendor. */
export function processorLabel(stage: string, dimensions: number): string {
  switch (stage) {
    case "embed_index":
    case "embed_reembed":
      return `embedding:${String(dimensions)}`
    case "asr":
      return "transcription"
    case "consolidation":
      return "consolidate"
    case "ocr":
    case "summarize":
    case "distill":
    case "rerank":
    case "classify":
      return stage
    default:
      return "other"
  }
}

function processorsOf(groups: readonly ProviderGroup[], dimensions: number, names: boolean): readonly DossierProcessor[] {
  const merged = new Map<string, { stage: string; provider: string; model: string; calls: number; errors: number; tokens: number; latency: number; units: Map<string, number> }>()
  for (const group of groups) {
    const key = names ? JSON.stringify([group.stage, group.provider, group.model]) : group.stage
    const current = merged.get(key) ?? { stage: group.stage, provider: group.provider, model: group.model, calls: 0, errors: 0, tokens: 0, latency: 0, units: new Map() }
    current.calls += group.calls
    current.errors += group.errors
    current.tokens += group.tokens ?? 0
    current.latency += group.latency_ms ?? 0
    if (group.unit !== null && group.unit !== "calls" && group.units !== null) current.units.set(group.unit, (current.units.get(group.unit) ?? 0) + group.units)
    merged.set(key, current)
  }
  return [...merged.values()].map((value) => ({
    stage: value.stage, processor: processorLabel(value.stage, dimensions), calls: value.calls, errors: value.errors,
    outcome: value.errors === 0 ? "ok" : value.errors === value.calls ? "error" : "partial",
    ...(value.tokens > 0 ? { tokens: value.tokens } : {}),
    ...(value.units.size > 0 ? { units: Object.fromEntries(value.units) } : {}),
    ...(value.latency > 0 ? { latency_ms: value.latency } : {}),
    ...(names ? { provider: value.provider, model: value.model } : {}),
  }))
}

function jobOf(row: JobRow, dimensions: number, names: boolean): DossierJob {
  const final = FINAL_STATUSES.has(row.status)
  const error = jobFailure(row)
  return {
    job_id: row.id, stage: row.stage, status: publicStatus(row.status), attempts: row.attempts, queued_at: row.queued_at,
    ...(final ? { finished_at: row.updated_at } : {}),
    ...(final && row.elapsed_ms !== null ? { elapsed_ms: Number(row.elapsed_ms) } : {}),
    ...(error === undefined ? {} : { error }),
    processors: processorsOf(row.calls ?? [], dimensions, names),
  }
}

type DocumentRow = {
  readonly modality: string | null
  readonly extractor: string | null
  readonly pages: number | null
  readonly duration_ms: number | null
  readonly audio_end_ms: number | null
  readonly outline_count: number | null
  readonly sheets: readonly { readonly name: string | null; readonly header_row: number | null; readonly row_count: number | null; readonly column_count: number | null }[] | null
  readonly head: string
  readonly chunks: number
}

const NUMBER_AT = (path: string): string => `CASE WHEN jsonb_typeof(${path}) = 'number' THEN (${path} #>> '{}')::float8 END`

/** One statement: what processing stored for the version — the document's `meta`, the head of its text, chunks. */
async function readDocument(db: Queryable, versionId: string): Promise<DocumentRow | undefined> {
  const rows = await db.query<DocumentRow>(
    `/* dossier-document */ SELECT d.meta ->> 'modality' AS modality, d.meta ->> 'extractor' AS extractor,
            ${NUMBER_AT("d.meta -> 'pages'")} AS pages, ${NUMBER_AT("d.meta -> 'duration_ms'")} AS duration_ms,
            (SELECT max((s.value ->> 'end_ms')::float8)
               FROM jsonb_array_elements(CASE WHEN jsonb_typeof(d.meta -> 'audio_segments' -> 'segments') = 'array'
                                              THEN d.meta -> 'audio_segments' -> 'segments' ELSE '[]'::jsonb END) AS s(value)
              WHERE jsonb_typeof(s.value -> 'end_ms') = 'number') AS audio_end_ms,
            CASE WHEN jsonb_typeof(d.meta -> 'outline') = 'array' THEN jsonb_array_length(d.meta -> 'outline') END AS outline_count,
            (SELECT json_agg(json_build_object(
                      'name', sheet.value ->> 'name', 'header_row', ${NUMBER_AT("sheet.value -> 'header_row'")},
                      'row_count', ${NUMBER_AT("sheet.value -> 'row_count'")}, 'column_count', ${NUMBER_AT("sheet.value -> 'column_count'")})
                    ORDER BY sheet.position)
               FROM jsonb_array_elements(CASE WHEN jsonb_typeof(d.meta -> 'table' -> 'sheets') = 'array'
                                              THEN d.meta -> 'table' -> 'sheets' ELSE '[]'::jsonb END) WITH ORDINALITY AS sheet(value, position)
              WHERE COALESCE((sheet.value ->> 'hidden')::boolean, FALSE) = FALSE) AS sheets,
            left(d.content, ${String(DOSSIER_HEAD_CHARS)}) AS head,
            (SELECT count(*)::int FROM chunks AS c WHERE c.version_id = d.version_id) AS chunks
       FROM documents AS d WHERE d.version_id = $1 ORDER BY d.created_at DESC LIMIT 1`,
    [versionId],
  )
  return rows.rows[0]
}

function tablesOf(row: DocumentRow | undefined): readonly DossierTable[] | undefined {
  const sheets = row?.sheets ?? []
  if (sheets.length === 0) return undefined
  return sheets.map((sheet) => ({
    ...present("sheet", sheet.name),
    // Data rows: the header row is not counted (`knowledge-view.ts`).
    rows: Math.max(0, (sheet.row_count ?? 0) - (sheet.header_row ?? 0)), columns: sheet.column_count ?? 0,
    header_detected: sheet.header_row !== null,
  }))
}

// ── facts ───────────────────────────────────────────────────────────────────────────────────────────────────────────

type FactsRow = {
  readonly confirmed: number
  readonly candidate: number
  readonly superseded: number
  readonly with_valid_from: number
  readonly with_valid_to: number
  readonly earliest_valid_from: string | null
  readonly latest_valid_to: string | null
  readonly shared: readonly { readonly entry_id: string; readonly shared: number }[] | null
  readonly served_count: number
  readonly last_served_at: string | null
}

const LIVE = "('confirmed', 'candidate')"

/**
 * One statement over the visible facts of the Space (`visibleFactRowsSql`): this source's facts by status and validity,
 * the other sources with a fact of the same statement in the same cell, and the served counter of its facts.
 */
async function readFacts(db: Queryable, auth: AuthContext, spaceId: string, entryId: string): Promise<FactsRow> {
  const params: unknown[] = []
  const visible = visibleFactRowsSql(params, auth, { spaceId })
  const me = `$${params.push(entryId)}`
  const tenant = `$${params.push(auth.tenant_id)}`
  const rows = await db.query<FactsRow>(
    `/* dossier-facts */ WITH vis AS MATERIALIZED (${visible}),
     mine AS (SELECT * FROM vis WHERE vis.entry_id = ${me})
     SELECT (SELECT count(*)::int FROM mine WHERE status = 'confirmed') AS confirmed,
            (SELECT count(*)::int FROM mine WHERE status = 'candidate') AS candidate,
            (SELECT count(*)::int FROM mine WHERE status = 'superseded') AS superseded,
            (SELECT count(*)::int FROM mine WHERE status IN ${LIVE} AND valid_from IS NOT NULL) AS with_valid_from,
            (SELECT count(*)::int FROM mine WHERE status IN ${LIVE} AND valid_to IS NOT NULL) AS with_valid_to,
            (SELECT min(valid_from) FROM mine WHERE status IN ${LIVE}) AS earliest_valid_from,
            (SELECT max(valid_to) FROM mine WHERE status IN ${LIVE}) AS latest_valid_to,
            (SELECT json_agg(peer ORDER BY peer.shared DESC, peer.entry_id) FROM (
               SELECT other.entry_id, count(DISTINCT other.statement_key)::int AS shared
                 FROM vis AS other
                 JOIN mine ON mine.statement_key = other.statement_key AND mine.cell = other.cell AND mine.status IN ${LIVE}
                WHERE other.entry_id <> ${me} AND other.status IN ${LIVE}
                GROUP BY other.entry_id
                ORDER BY count(DISTINCT other.statement_key) DESC, other.entry_id
                LIMIT ${String(SHARED_FACT_CANDIDATES)}) AS peer) AS shared,
            (SELECT COALESCE(sum(served.served_count), 0)::int FROM memory_served AS served
               JOIN mine ON mine.id = served.fact_id WHERE served.tenant = ${tenant}) AS served_count,
            (SELECT ${utcTimestampText("max(served.last_served_at)")} FROM memory_served AS served
               JOIN mine ON mine.id = served.fact_id WHERE served.tenant = ${tenant}) AS last_served_at`,
    params,
  )
  const row = rows.rows[0]
  if (row === undefined) throw new TypeError("aggregate returned no row")
  return row
}

// ── relations ───────────────────────────────────────────────────────────────────────────────────────────────────────

type Candidate = { readonly id: string; readonly rule: DossierRelation["rule"]; readonly versionId?: string; readonly shared?: number }

type RelationRow = {
  readonly entry_id: string
  readonly rule: DossierRelation["rule"]
  readonly version_id: string | null
  readonly shared: number | null
  readonly current_version_id: string | null
  readonly latest_version_id: string
  readonly title: string | null
  readonly path: string | null
  readonly canonical_url: string | null
  readonly rank: string | number
}

const ATTACHMENT_OF = "attachment_of="

/**
 * One statement. The candidates of every rule are gathered from existing columns (`entries.superseded_by`, equal
 * `versions.original_sha256`, copy lineage in `captures.provenance`, `artifact_derivations`, the `attachment_of` and
 * `session_id` labels and the version's `sessionId`, plus candidates computed before: the copy origin and shared facts);
 * then the final SELECT keeps only Entries that pass the predicate of `GET /v2/entries/{id}` and limits each rule
 * after that. Same-bytes, attachments and sessions are looked for in this Space only (`same_session` reads the latest
 * version's capture of each Entry of the Space: bounded by the Space).
 */
async function readRelations(
  db: Queryable,
  auth: AuthContext,
  input: { readonly entryId: string; readonly spaceId: string; readonly versionId: string; readonly sessions: readonly string[]; readonly extra: readonly Candidate[] },
): Promise<readonly RelationRow[]> {
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const p = (value: unknown): string => `$${String(params.push(value))}`
  const tenant = p(auth.tenant_id)
  const me = p(input.entryId)
  const space = p(input.spaceId)
  const version = p(input.versionId)
  const sessions = p([...input.sessions])
  const sessionLabels = p(input.sessions.map((session) => `session_id=${session}`))
  const extra = {
    ids: p(input.extra.map((candidate) => candidate.id)), rules: p(input.extra.map((candidate) => candidate.rule)),
    versions: p(input.extra.map((candidate) => candidate.versionId ?? null)), shared: p(input.extra.map((candidate) => candidate.shared ?? null)),
  }
  const attachmentLabel = p(`${ATTACHMENT_OF}${input.entryId}`)
  const rows = await db.query<RelationRow>(
    `/* dossier-relations */ WITH self AS (
       SELECT src.id, src.superseded_by, src.labels FROM entries AS src WHERE src.tenant = ${tenant} AND src.id = ${me}
     ), cand AS (
       SELECT self.superseded_by AS id, 'superseded_by'::text AS rule, NULL::text AS version_id, NULL::int AS shared
         FROM self WHERE self.superseded_by IS NOT NULL
       UNION ALL
       SELECT later.id, 'supersedes', NULL, NULL FROM entries AS later WHERE later.tenant = ${tenant} AND later.superseded_by = ${me}
       UNION ALL
       SELECT twin.id, 'same_bytes', twin.current_version_id, NULL
         FROM versions AS mine
         JOIN versions AS tv ON tv.original_sha256 = mine.original_sha256
         JOIN entries AS twin ON twin.id = tv.entry_id AND twin.current_version_id = tv.id
        WHERE mine.id = ${version} AND mine.entry_id = ${me} AND mine.original_sha256 IS NOT NULL
          AND twin.tenant = ${tenant} AND twin.collection_id = ${space} AND twin.id <> ${me}
       UNION ALL
       SELECT copy.entry_id, 'copied_to', copy.id, NULL
         FROM versions AS mine
         JOIN versions AS copy ON copy.original_sha256 = mine.original_sha256 AND copy.entry_id <> mine.entry_id
         JOIN captures AS ccap ON ccap.version_id = copy.id
        WHERE mine.entry_id = ${me} AND mine.original_sha256 IS NOT NULL
          AND ccap.provenance -> 'lineage' ->> 'kind' = 'copy' AND ccap.provenance -> 'lineage' ->> 'entry_id' = ${me}
       UNION ALL
       SELECT source.entry_id, 'derived_from', source.version_id, NULL
         FROM artifacts AS generated
         JOIN artifact_derivations AS edge ON edge.output_artifact_id = generated.id AND edge.relation = 'generated_from'
         JOIN artifacts AS source ON source.id = edge.input_artifact_id AND source.tenant = generated.tenant
        WHERE generated.tenant = ${tenant} AND generated.kind = 'generated' AND generated.version_id = ${version} AND source.entry_id IS NOT NULL
       UNION ALL
       SELECT substr(label, ${String(ATTACHMENT_OF.length + 1)}), 'attachment_of', NULL, NULL
         FROM self CROSS JOIN LATERAL unnest(self.labels) AS label WHERE left(label, ${String(ATTACHMENT_OF.length)}) = '${ATTACHMENT_OF}'
       UNION ALL
       SELECT att.id, 'has_attachment', NULL, NULL FROM entries AS att
        WHERE att.tenant = ${tenant} AND att.collection_id = ${space} AND att.labels @> ARRAY[${attachmentLabel}::text]
       UNION ALL
       SELECT peer.id, 'same_session', NULL, NULL
         FROM entries AS peer LEFT JOIN captures AS pcap ON pcap.version_id = peer.latest_version_id
        WHERE cardinality(${sessions}::text[]) > 0 AND peer.tenant = ${tenant} AND peer.collection_id = ${space} AND peer.id <> ${me}
          AND (peer.labels && ${sessionLabels}::text[] OR pcap.provenance ->> 'sessionId' = ANY(${sessions}::text[]))
       UNION ALL
       SELECT * FROM unnest(${extra.ids}::text[], ${extra.rules}::text[], ${extra.versions}::text[], ${extra.shared}::int[])
     )
     SELECT ranked.* FROM (
       SELECT e.id AS entry_id, cand.rule, cand.version_id, cand.shared, e.current_version_id, e.latest_version_id,
              COALESCE(node.name, cap.provenance ->> 'title') AS title, node.path, e.canonical_url,
              row_number() OVER (PARTITION BY cand.rule ORDER BY cand.shared DESC NULLS LAST, e.created_at, e.id) AS rank
         ${scope.from}
         JOIN (SELECT DISTINCT ON (cand.id, cand.rule) cand.* FROM cand WHERE cand.id IS NOT NULL ORDER BY cand.id, cand.rule, cand.version_id) AS cand
           ON cand.id = e.id
         LEFT JOIN LATERAL (
           SELECT n.name, ${NODE_PATH_SQL} AS path FROM path_nodes AS n WHERE n.tenant = e.tenant AND n.entry_id = e.id LIMIT 1
         ) AS node ON TRUE
        WHERE ${[...scope.where, "e.deleted = FALSE", `e.id <> ${me}`].join(" AND ")}
     ) AS ranked
     WHERE ranked.rank <= ${String(DOSSIER_RELATED_PER_RULE + 1)}
     ORDER BY ranked.rule, ranked.rank`,
    params,
  )
  return rows.rows
}

function relationOf(row: RelationRow): DossierRelation {
  return {
    rule: row.rule, entry_id: row.entry_id, version_id: row.version_id ?? row.current_version_id ?? row.latest_version_id,
    title: row.title ?? "",
    ...present("path", row.path),
    // Only http(s): other sources may store internal identifiers in this column (`developer-entry.ts`).
    ...(row.canonical_url !== null && /^https?:\/\//iu.test(row.canonical_url) ? { url: row.canonical_url } : {}),
    ...(row.rule === "shared_facts" && row.shared !== null ? { shared_statements: row.shared } : {}),
  }
}

// ── usage ───────────────────────────────────────────────────────────────────────────────────────────────────────────

type UsageRow = {
  readonly principal_id: string | null
  readonly key_id: string | null
  readonly key_name: string | null
  readonly client: string | null
  readonly client_name: string | null
  readonly count: number
  readonly last_at: string
  readonly total?: number
}

function usageGroup(row: UsageRow): DossierUsageGroup {
  return {
    ...present("principal_id", row.principal_id), ...present("key_id", row.key_id), ...present("key_name", row.key_name),
    ...present("client", row.client), ...present("client_name", row.client_name), count: row.count, last_at: row.last_at,
  }
}

/**
 * One statement: allowed access events on this source or its versions in the window, by principal, key and client. The
 * dossier's own reads (`entry.dossier`) are not use of the source. For every caller (`all`) the Space index is used:
 * key reads always carry the Space (`SPACE_OF_KEY_READ`), so events without one (no key, no Space given) are not
 * counted there; a caller's own events are found by principal.
 */
async function readAccessUsage(
  db: Queryable, auth: AuthContext,
  input: { readonly entryId: string; readonly spaceId: string; readonly versionIds: readonly string[]; readonly days: number; readonly all: boolean; readonly own: Own },
): Promise<{ readonly total: number; readonly by: readonly DossierUsageGroup[] }> {
  const params: unknown[] = [auth.tenant_id, input.days, input.entryId, [...input.versionIds], input.all ? input.spaceId : input.own.principalId]
  const ownKey = !input.all && input.own.keyId !== undefined ? ` AND a.key_id = $${String(params.push(input.own.keyId))}` : ""
  const rows = await db.query<UsageRow>(
    `/* dossier-reads */ SELECT a.principal_id, a.key_id, k.name AS key_name, a.client, a.client_name, count(*)::int AS count,
            ${utcTimestampText("max(a.created_at)")} AS last_at, (sum(count(*)) OVER ())::int AS total
       FROM access_events AS a
       LEFT JOIN api_keys AS k ON k.tenant = a.tenant AND k.id = a.key_id
      WHERE a.tenant = $1 AND a.created_at >= now() - make_interval(days => $2::int)
        AND ${input.all ? "a.space_id = $5" : "a.principal_id = $5"}${ownKey}
        AND a.outcome = 'allowed' AND a.action <> 'entry.dossier'
        AND (a.resource_id = $3 OR a.resource_id = ANY($4::text[]) OR a.version_id = ANY($4::text[]))
      GROUP BY a.principal_id, a.key_id, k.name, a.client, a.client_name
      ORDER BY count(*) DESC, max(a.created_at) DESC, a.key_id NULLS LAST
      LIMIT ${String(DOSSIER_USAGE_GROUPS)}`,
    params,
  )
  return { total: rows.rows[0]?.total ?? 0, by: rows.rows.map(usageGroup) }
}

type TraceUsageRow = { readonly scanned: number; readonly total: number; readonly groups: readonly UsageRow[] | null }

/**
 * One statement: retrieval traces in the window that cited this source (`recall_traces.citations`, written by search,
 * context and answer). Derived from traces only, not from request logs: a trace names the Entries it delivered, a log
 * row does not. The most recent `DOSSIER_TRACE_SCAN` traces are scanned (by principal for `own`).
 */
async function readRetrievalUsage(
  db: Queryable, auth: AuthContext, input: { readonly entryId: string; readonly days: number; readonly all: boolean; readonly own: Own },
): Promise<SourceDossier["usage"]["retrievals"]> {
  const params: unknown[] = [auth.tenant_id, input.days, JSON.stringify([{ entry_id: input.entryId }])]
  const own = input.all ? "" : ` AND t.principal_id = $${String(params.push(input.own.principalId))}${
    input.own.keyId === undefined ? "" : ` AND t.key_id = $${String(params.push(input.own.keyId))}`}`
  const rows = await db.query<TraceUsageRow>(
    `/* dossier-retrievals */ WITH recent AS (
       SELECT t.principal_id, t.key_id, t.client, t.client_name, t.created_at, t.citations FROM recall_traces AS t
        WHERE t.tenant = $1 AND t.created_at >= now() - make_interval(days => $2::int)${own}
        ORDER BY t.created_at DESC LIMIT ${String(DOSSIER_TRACE_SCAN + 1)}
     ), hits AS (
       SELECT * FROM recent WHERE jsonb_typeof(recent.citations) = 'array' AND recent.citations @> $3::jsonb
     )
     SELECT (SELECT count(*)::int FROM recent) AS scanned, (SELECT count(*)::int FROM hits) AS total,
            (SELECT json_agg(g ORDER BY g.count DESC, g.last_at DESC) FROM (
               SELECT h.principal_id, h.key_id, k.name AS key_name, h.client, h.client_name, count(*)::int AS count,
                      ${utcTimestampText("max(h.created_at)")} AS last_at
                 FROM hits AS h LEFT JOIN api_keys AS k ON k.tenant = $1 AND k.id = h.key_id
                GROUP BY h.principal_id, h.key_id, k.name, h.client, h.client_name
                ORDER BY count(*) DESC, max(h.created_at) DESC LIMIT ${String(DOSSIER_USAGE_GROUPS)}) AS g) AS groups`,
    params,
  )
  const row = rows.rows[0]
  const scanned = Math.min(row?.scanned ?? 0, DOSSIER_TRACE_SCAN)
  return {
    total: row?.total ?? 0, scanned, ...((row?.scanned ?? 0) > DOSSIER_TRACE_SCAN ? { scan_capped: true as const } : {}),
    by: (row?.groups ?? []).map(usageGroup),
  }
}

// ── time ────────────────────────────────────────────────────────────────────────────────────────────────────────────

function statedDates(head: string, notAfter: string | undefined, scannedChars: number): SourceDossier["time"]["stated"] {
  const documentDate = documentStatedDate(head, notAfter)
  return {
    ...present("document_date", documentDate),
    in_text: [...new Set(fullDatesIn(head))].slice(0, DOSSIER_STATED_DATES),
    scanned_chars: scannedChars,
  }
}

/**
 * The head of the current text as the dossier reads it for dates and the language. With forget requests in effect
 * (`MIRABASE_MEMORY_DIRECTIVES=apply`) that reach this source, the sentences they cover are masked first, as retrieval
 * masks a passage of the same text: a date said in a sentence the user asked to forget is not listed.
 * A sentence cut off at the end of the head is dropped rather than judged in part (`wholeSentences`). The time that
 * decides "written before the request" is the earlier of the version's write time and the source's own time.
 */
async function readableHead(
  engine: Engine, auth: AuthContext, entry: DeveloperEntry, head: string, writtenAt: string | undefined,
): Promise<string> {
  if (head === "" || directiveMode(engine.env) !== "apply") return head
  const directives = (await readDirectivesInSpaces(scopeEngine(engine, auth), [entry.space_id], [entry.id]))
    .filter((directive) => directive.outside?.has(entry.id) !== true)
  if (directives.length === 0) return head
  const whole = wholeSentences(head, { leading: false, trailing: [...head].length >= DOSSIER_HEAD_CHARS })
  const times = [writtenAt, entry.occurred_at].map((at) => at === undefined ? Number.NaN : Date.parse(at)).filter((at) => !Number.isNaN(at))
  return maskByDirectives(whole, directives, times.length === 0 ? undefined : Math.min(...times))
}

/** The statements of the dossier, in order, on the one connection `bounded` gives. */
async function readSections(
  engine: Engine, db: Queryable, auth: AuthContext, entry: DeveloperEntry,
  input: { readonly days: number; readonly all: boolean; readonly own: Own; readonly versionId: string },
) {
  const { versionId, all, own } = input
  const versions = await readVersions(db, auth, entry.id)
  const current = versions.find((row) => row.version_id === versionId)
  const jobs = await readJobs(db, auth.tenant_id, entry.id, versionId)
  const document = await readDocument(db, versionId)
  const sha = (await db.query<{ readonly sha: string | null }>(
    "/* dossier-sha */ SELECT original_sha256 AS sha FROM versions WHERE id = $1 AND entry_id = $2", [versionId, entry.id],
  )).rows[0]?.sha ?? null
  const memory = await readMemoryProcessing(db, distillAvailability(engine), { tenant: auth.tenant_id, entryId: entry.id, versionId })
  const coverage = await readDistillCoverage(db, engine.env, { tenant: auth.tenant_id, entryId: entry.id, versionId })
  const facts = await readFacts(db, auth, entry.space_id, entry.id)

  const origin = await readLineageOrigin(db, auth, entry.id)
  const extra: Candidate[] = (facts.shared ?? []).map((row) => ({ id: row.entry_id, rule: "shared_facts" as const, shared: row.shared }))
  if (origin.kind === "copy" && origin.source?.visible === true && origin.source.purged !== true && origin.source.entry_id !== undefined) {
    extra.push({ id: origin.source.entry_id, rule: "copy_of", ...present("versionId", origin.source.version_id) })
  }
  const sessions = [...new Set([
    ...versions.flatMap((row) => row.session_id === null ? [] : [row.session_id]),
    ...[entry.metadata["session_id"]].flat().filter((value): value is string => typeof value === "string"),
  ])]
  const relationRows = await readRelations(db, auth, { entryId: entry.id, spaceId: entry.space_id, versionId, sessions, extra })

  const versionIds = versions.map((row) => row.version_id)
  const reads = await readAccessUsage(db, auth, { entryId: entry.id, spaceId: entry.space_id, versionIds, days: input.days, all, own })
  const retrievals = await readRetrievalUsage(db, auth, { entryId: entry.id, days: input.days, all, own })
  return { versions, current, jobs, document, sha, memory, coverage, facts, relationRows, reads, retrievals }
}

// ── assembly ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Builds the dossier of an Entry the route has already read with `readDeveloperEntry` (by id or by path). */
export async function readSourceDossier(
  engine: Engine, auth: AuthContext, entry: DeveloperEntry, options: { readonly days: number },
): Promise<SourceDossier> {
  const all = seesAllUsage(auth)
  const own = ownOf(auth)
  const names = dossierProviderNamesEnabled(engine.env)
  const dimensions = embedderDimensions(engine.embedder)
  const versionId = entry.current_version_id ?? entry.latest_version_id
  const withheld = (await conversationsWithForgetRequests(engine, auth, [entry])).has(entry.id)
  // Every statement on one connection with the knowledge layer's statement timeout: the trace scan and
  // the relation reads are bounded by row limits, but a bad plan must end in 504, not hold a connection.
  const read = await bounded(engine, auth, (db) => readSections(engine, db, auth, entry, { ...options, all, own, versionId }))
  const { versions, current, jobs, document, sha, memory, coverage, facts, relationRows, reads, retrievals } = read
  const relations = relationRows.filter((row) => Number(row.rank) <= DOSSIER_RELATED_PER_RULE).map(relationOf)
  const head = withheld || document === undefined ? undefined : await readableHead(engine, auth, entry, document.head, current?.written_at)

  await recordAccessEvent(engine.db, auth, { action: "entry.dossier", resourceKind: "entry", resourceId: entry.id, versionId, spaceId: entry.space_id })

  const language = head === undefined ? undefined : documentLanguage(head)
  const audioMs = document?.duration_ms ?? document?.audio_end_ms ?? null
  const chunks = document?.chunks ?? 0
  return {
    entry_id: entry.id,
    space_id: entry.space_id,
    version_id: versionId,
    stored_by: {
      versions: versions[0]?.version_count ?? 0,
      ...((versions[0]?.version_count ?? 0) > versions.length ? { truncated: true as const } : {}),
      data: versions.map((row) => storedVersion(row, own, all)),
    },
    metadata: {
      title: entry.title,
      ...present("path", entry.file?.path), ...present("url", entry.url), ...present("source_type", entry.source_type),
      media_type: entry.file?.media_type ?? "text/plain",
      ...present("size_bytes", entry.file?.size), ...present("sha256", sha),
      labels: entry.metadata, ...present("occurred_at", entry.occurred_at), memory_exclude: entry.memory_exclude,
    },
    processing: {
      knowledge_state: entry.knowledge.state,
      jobs: jobs.slice(0, DOSSIER_JOBS).map((row) => jobOf(row, dimensions, names)),
      ...(jobs.length > DOSSIER_JOBS ? { jobs_truncated: true as const } : {}),
      outputs: {
        chunks,
        ...present("modality", document?.modality),
        ...present("pages", document?.pages),
        ...(document?.extractor?.includes("ocr") === true ? { ocr: true as const } : {}),
        ...(audioMs === null ? {} : { audio_seconds: Math.round(audioMs / 100) / 10 }),
        // The deployment's embedding dimension: collections are built with it and changing it needs a re-embed, so it
        // is the dimension of these chunks' vectors.
        ...(chunks > 0 ? { embedding_dimensions: dimensions } : {}),
        summary: withheld ? "withheld" : entry.summary === undefined ? "absent" : "present",
        outline: withheld ? "withheld" : document?.outline_count ?? "not_recorded",
        ...present("tables", tablesOf(document)),
        ...present("language", language),
        facts: { count: facts.confirmed + facts.candidate, confirmed: facts.confirmed, candidate: facts.candidate, superseded: facts.superseded },
      },
      ...present("distill_coverage", coverage),
      ...present("memory", memory === undefined ? undefined : forAudience(memory, auth)),
    },
    time: {
      ...present("written_at", versions[0]?.first_written_at),
      ...present("modified_at", versions[0]?.written_at),
      ...present("occurred_at", entry.occurred_at),
      stated: withheld ? { withheld: true } : statedDates(head ?? "", current?.written_at, [...document?.head ?? ""].length),
      facts: {
        with_valid_from: facts.with_valid_from, with_valid_to: facts.with_valid_to, superseded: facts.superseded,
        ...present("earliest_valid_from", facts.earliest_valid_from), ...present("latest_valid_to", facts.latest_valid_to),
      },
    },
    relations,
    ...(relationRows.some((row) => Number(row.rank) > DOSSIER_RELATED_PER_RULE) ? { relations_truncated: true as const } : {}),
    usage: {
      window_days: options.days,
      scope: all ? "all" : "own",
      reads,
      retrievals,
      ...(all ? { memory_served: { count: facts.served_count, ...present("last_served_at", facts.last_served_at) } } : {}),
    },
  }
}
