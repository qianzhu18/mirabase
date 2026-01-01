import { isMainChainStage } from "../../jobs/main-chain.js"
import type { Queryable } from "@mirabase/database"
import { z } from "zod"

import { agentMemoryRef, agentMemoryVisibilitySql, contextContentKindsSql } from "../../entries/agent-memory-policy.js"
import { EngineError } from "../../engine-error.js"
import { isPendingVersionStatus, PENDING_VERSION_STATUSES } from "../../fresh-text/buffer.js"
import { utcTimestampText } from "../../lifecycle/llm-usage-events.js"
import { readVersionEdits, VersionEditSchema, type VersionEdit } from "../../entries/version-edit.js"
import type { AuthContext } from "../../access/auth/index.js"
import { labelsMetadata } from "../../entries/entry-metadata.js"
import { forAudience, readMemoryProcessing, type DistillAvailability } from "../memory-processing.js"
import { entrySpaceAccessPredicate, spaceAccessMode, spaceAccessRoleExpression, type SpaceAccessRole } from "../../access/space-access.js"
import type { EntryProcessing, Version } from "../../contracts/entry-contract.js"
import { isTreeJobId, readTreeJob } from "../tree-jobs/read.js"
import { isDreamRunId } from "../../dreaming/runs-store.js"
import { readDreamJob } from "../memory-dreams.js"
import { developerFailure, type DeveloperFailure } from "./developer-failure.js"
import { ParsedSummarySchema } from "./developer-parsed.js"
import { entryVisibility, liveEntryClauses } from "../../entries/entry-store.js"

/**
 * The `/v2` entry shape. The source is an entry plus immutable versions; `file` and `memory` appear as needed and
 * `knowledge` is the processing state. Shared by write receipts and `GET files?view=meta`.
 */
export const DeveloperEntrySchema = z.object({
  id: z.string(),
  space_id: z.string(),
  title: z.string(),
  latest_version_id: z.string(),
  current_version_id: z.string().optional(),
  metadata: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
  occurred_at: z.string().optional(),
  // Optional because receipts stored earlier in the idempotency ledger lack these three fields and must still replay;
  // new responses always carry them.
  source_type: z.string().optional(),
  // The URL written (`kind: "url"`). Present only on entries created from a URL.
  url: z.string().optional(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
  // A short summary of the current text (`entries.summary`, written by the `summarize` side stage after publish; no
  // model call is made to read it). Present only on the two entry read routes, and only once one is generated: absent
  // for text too short to summarize, and after an edit until the new text is summarized. Not on write receipts, which
  // are stored for replay and are written before any summary of the new text exists.
  summary: z.string().optional(),
  file: z.object({
    path: z.string(),
    size: z.number().int().nonnegative(),
    media_type: z.string(),
    etag: z.string(),
    // Last content change: when the latest version was written. Optional because older ledger receipts lack it.
    modified_at: z.string().optional(),
  }).strict().nullable(),
  knowledge: z.object({
    state: z.enum(["readable", "searchable", "indexed", "failed"]),
    indexed_version_id: z.string().optional(),
    // What the current version was parsed into. Present only on the two entry read routes (see `developer-parsed.ts`),
    // not on write receipts.
    parsed: ParsedSummarySchema.optional(),
    // Failure reason, present only when state is failed and only on the two entry read routes (see
    // `developer-entry-failure.ts`).
    error: z.object({ code: z.string(), message: z.string() }).strict().optional(),
  }).strict(),
  memory: z.object({
    scope: z.enum(["project", "agent", "account"]),
    kind: z.string(),
    pinned: z.boolean(),
    exclude: z.boolean(),
  }).strict().nullable(),
  memory_exclude: z.boolean(),
  access: z.object({ role: z.enum(["owner", "editor", "viewer"]), capabilities: z.array(z.string()) }).strict(),
  // Present only in the trash list (`GET /v2/entries?trashed=true`): the path has been released, `file` is null, and
  // the former location is recorded here.
  trash: z.object({
    deleted_at: z.string(),
    path: z.string().optional(),
    delete_batch_id: z.string().optional(),
    // Who deleted it (the principal on the tombstone) and its size. An entry without a path has no tombstone and so no
    // `deleted_by`.
    deleted_by: z.string().optional(),
    size: z.number().int().nonnegative().optional(),
  }).strict().optional(),
}).strict()

export type DeveloperEntry = Readonly<z.infer<typeof DeveloperEntrySchema>>

type KnowledgeState = DeveloperEntry["knowledge"]["state"]

type DeveloperEntryRow = {
  readonly id: string
  readonly space_id: string
  readonly title: string | null
  readonly latest_version_id: string
  readonly current_version_id: string | null
  readonly version_status: string | null
  readonly searchable: boolean
  readonly memory_kind: string | null
  readonly memory_scope: string | null
  readonly memory_pinned: boolean
  readonly memory_exclude: boolean
  readonly capture_kind: string | null
  readonly mime: string | null
  readonly size: string | number | null
  readonly file_mode: string | null
  readonly labels: readonly string[]
  readonly occurred_at: Date | null
  readonly source_type: string | null
  readonly canonical_url: string | null
  readonly summary: string | null
  readonly version_created_at: Date | null
  readonly created_at: Date
  readonly updated_at: Date
  readonly name: string | null
  readonly path: string | null
  readonly access_role: SpaceAccessRole
  // Selected only by the trash list.
  readonly trashed_path?: string | null
  readonly trashed_at?: Date | null
  readonly delete_batch_id?: string | null
  readonly trashed_by?: string | null
}

/** The ETag is the version id: versions are immutable, so it is a strong validator and is what `If-Match` compares. */
export function versionEtag(versionId: string): string {
  return `"${versionId}"`
}

/**
 * `no_recallable_content` means processing finished with nothing to index, which is also final. `searchable` applies
 * only before the final state, when the fresh buffer holds this version.
 */
function knowledgeState(status: string | null, searchable = false): KnowledgeState {
  if (status === "published" || status === "no_recallable_content") return "indexed"
  if (status === "failed") return "failed"
  return searchable && isPendingVersionStatus(status) ? "searchable" : "readable"
}

export function knowledgeStateOf(status: string): KnowledgeState {
  return knowledgeState(status)
}

const KNOWLEDGE_STATES: readonly KnowledgeState[] = ["readable", "searchable", "indexed", "failed"]

export function isKnowledgeState(value: string): value is KnowledgeState {
  return (KNOWLEDGE_STATES as readonly string[]).includes(value)
}

/**
 * SQL condition for `GET /v2/entries?state=`, matching `knowledgeState` case by case so the filter agrees with the
 * state reported on read. `pending()` adds `PENDING_VERSION_STATUSES` to the parameters only when used: the type of an
 * unused parameter cannot be inferred and the statement fails. `fresh` is the same EXISTS as `searchable` in
 * `ENTRY_COLUMNS`.
 */
function knowledgeStateSql(state: KnowledgeState, pending: () => string): string {
  const done = "v.status IN ('published', 'no_recallable_content')"
  const fresh = (): string => `(v.status = ANY(${pending()}) AND EXISTS (SELECT 1 FROM entry_fresh_text AS fresh
                   WHERE fresh.entry_id = e.id AND fresh.version_id = e.latest_version_id))`
  switch (state) {
    case "indexed": return done
    case "failed": return "v.status = 'failed'"
    case "searchable": return fresh()
    case "readable": return `NOT (COALESCE(${done}, FALSE) OR v.status IS NOT DISTINCT FROM 'failed' OR COALESCE(${fresh()}, FALSE))`
  }
}

function memoryScope(scope: string | null): "project" | "agent" | "account" {
  if (scope === null || scope === "project") return "project"
  return scope.startsWith("agent:") ? "agent" : "account"
}

function developerEntry(row: DeveloperEntryRow, auth: AuthContext, withSummary = false): DeveloperEntry {
  return {
    id: row.id,
    space_id: row.space_id,
    // A file's name follows its path: a rename creates no version, and the version records the name at write time.
    title: row.name ?? row.title ?? "",
    latest_version_id: row.latest_version_id,
    ...(row.current_version_id === null ? {} : { current_version_id: row.current_version_id }),
    // Caller keys live in `entries.labels`. `mirabase.mode` is the executable bit for branch merges, stored on this
    // version's capture; callers cannot write that prefix.
    metadata: { ...labelsMetadata(row.labels), ...(row.file_mode === null ? {} : { "mirabase.mode": row.file_mode }) },
    // The source's own time: `occurred_at` given at write time, or the message time in a conversation. Omitted when
    // absent; retrieval time filters then use the write time.
    ...(row.occurred_at === null ? {} : { occurred_at: row.occurred_at.toISOString() }),
    // The source type equals `source_type` on retrieval hits (`file`, `note`, `web`, `agent-conversation`…).
    // `updated_at` is the last change to the entry row (new version, metadata change, move), not the file content's
    // modification time.
    ...(row.source_type === null ? {} : { source_type: row.source_type }),
    // An entry created from a URL reports it so citations can link to it. Other sources may write internal identifiers
    // to this column, so only http(s) is reported.
    ...(row.canonical_url !== null && /^https?:\/\//iu.test(row.canonical_url) ? { url: row.canonical_url } : {}),
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    ...(!withSummary || row.summary === null || row.summary.trim() === "" ? {} : { summary: row.summary }),
    file: row.path === null ? null : {
      path: row.path,
      size: Number(row.size ?? 0),
      media_type: row.mime ?? (row.capture_kind === "content" ? "text/plain" : "application/octet-stream"),
      etag: versionEtag(row.latest_version_id),
      ...(row.version_created_at === null ? {} : { modified_at: row.version_created_at.toISOString() }),
    },
    knowledge: {
      state: knowledgeState(row.version_status, row.searchable),
      ...(row.current_version_id === null ? {} : { indexed_version_id: row.current_version_id }),
    },
    memory: row.memory_kind === null ? null : {
      scope: memoryScope(row.memory_scope),
      kind: row.memory_kind,
      pinned: row.memory_pinned,
      exclude: row.memory_exclude,
    },
    memory_exclude: row.memory_exclude,
    access: { role: row.access_role, capabilities: [...auth.capabilities] },
  }
}

/**
 * The name is built in the same statement, as in `change-feed/feed.ts`: the ancestor array is the single source of
 * hierarchy.
 */
const NODE_PATH_SQL = `
  LEFT JOIN path_nodes AS node ON node.entry_id = e.id AND node.tenant = e.tenant
  LEFT JOIN LATERAL (
    SELECT '/' || array_to_string(ARRAY(
      SELECT ancestor.name
        FROM unnest(node.ancestor_ids) WITH ORDINALITY AS step(id, position)
        JOIN path_nodes AS ancestor ON ancestor.tenant = node.tenant AND ancestor.id = step.id
       ORDER BY step.position
    ) || node.name, '/') AS path
  ) AS located ON node.id IS NOT NULL`

const ENTRY_COLUMNS = (principal: number): string => `
       e.id, e.collection_id AS space_id, cap.provenance ->> 'title' AS title,
       e.latest_version_id, e.current_version_id, v.status AS version_status,
       EXISTS (SELECT 1 FROM entry_fresh_text AS fresh
                WHERE fresh.entry_id = e.id AND fresh.version_id = e.latest_version_id) AS searchable,
       e.memory_kind, e.memory_scope, e.memory_pinned, e.memory_exclude,
       cap.kind AS capture_kind, cap.meta ->> 'mime' AS mime, (cap.meta ->> 'size')::bigint AS size,
       cap.meta ->> 'mirabase.mode' AS file_mode, e.labels, e.occurred_at, e.source_type, e.canonical_url, e.summary, v.created_at AS version_created_at, e.created_at, e.updated_at,
       node.name, located.path,
       ${spaceAccessRoleExpression("l", `$${String(principal)}`)} AS access_role`

/** The visibility rule is the same as for the `/v1` entry read, including narrowed keys and agent-private memories. */
export async function readDeveloperEntry(
  queryable: Queryable,
  auth: AuthContext,
  entryId: string,
  /**
   * For snapshot reads: an entry in the trash is still read, one with a requested purge is not. Other call sites omit
   * it.
   */
  options: { readonly includeTrashed?: true; readonly summary?: true } = {},
): Promise<DeveloperEntry | undefined> {
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const principal = params.push(auth.principal_id)
  const entry = params.push(entryId)
  const rows = await queryable.query<DeveloperEntryRow>(
    `SELECT ${ENTRY_COLUMNS(principal)}
       ${scope.from}
       ${NODE_PATH_SQL}
      WHERE ${[...scope.where, ...liveEntryClauses(options), `e.id = $${String(entry)}`].join(" AND ")}`,
    params,
  )
  const row = rows.rows[0]
  return row === undefined ? undefined : developerEntry(row, auth, options.summary === true)
}

export type DeveloperEntryPage = { readonly data: readonly DeveloperEntry[]; readonly next_cursor?: string }

/**
 * `GET /v2/entries`. Paging is by id, as in `/v1`: timestamps do not survive JSON. The scope is also the `/v1` default;
 * memories and agent profiles are not listed here but under `/v2/memories`.
 */
export async function listDeveloperEntries(
  queryable: Queryable,
  auth: AuthContext,
  filters: {
    readonly limit: number; readonly cursor?: string; readonly spaceId?: string; readonly trashed?: boolean
    /** Lists only entries that have all of these `key=value` labels (`metadataMatchLabels` in `entry-metadata.ts`). */
    readonly labels?: readonly string[]
    /** Only with `trashed`: lists only files removed by this delete (the batch on the tombstone). */
    readonly deleteBatchId?: string
    /** Title or path contains this text (case-insensitive, literal). In the trash the former path is compared. */
    readonly q?: string
    /** Lists only entries with this `knowledge.state`. */
    readonly state?: KnowledgeState
    /** Adds `summary` (the two entry read routes only). */
    readonly summary?: true
  },
): Promise<DeveloperEntryPage> {
  const trashed = filters.trashed === true
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const principal = params.push(auth.principal_id)
  // Trash: entries in the trash without a requested purge. Once a purge is requested the entry cannot come back and is
  // unreadable everywhere.
  const liveness = trashed ? ["e.deleted = TRUE", ...liveEntryClauses({ includeTrashed: true })] : ["e.deleted = FALSE"]
  const clauses = [...scope.where, ...liveness, contextContentKindsSql("e")]
  if (filters.spaceId !== undefined) clauses.push(`e.collection_id = $${String(params.push(filters.spaceId))}`)
  if (filters.labels !== undefined && filters.labels.length > 0) clauses.push(`e.labels @> $${String(params.push([...filters.labels]))}::text[]`)
  if (trashed && filters.deleteBatchId !== undefined) clauses.push(`tomb.delete_batch_id = $${String(params.push(filters.deleteBatchId))}`)
  if (filters.q !== undefined) {
    // Literal, case-insensitive containment. `strpos` instead of `ILIKE` so `%` and `_` from the caller are ordinary
    // characters (as in `/v2/memories?q=`).
    const needle = `lower($${String(params.push(filters.q))}::text)`
    const path = trashed ? "COALESCE(located.path, tomb.path)" : "located.path"
    clauses.push(`(strpos(lower(COALESCE(cap.provenance ->> 'title', '')), ${needle}) > 0 OR strpos(lower(COALESCE(${path}, '')), ${needle}) > 0)`)
  }
  if (filters.state !== undefined) clauses.push(knowledgeStateSql(filters.state, () => `$${String(params.push([...PENDING_VERSION_STATUSES]))}::text[]`))
  if (filters.cursor !== undefined) clauses.push(`e.id < $${String(params.push(filters.cursor))}`)
  const rows = await queryable.query<DeveloperEntryRow>(
    `SELECT ${ENTRY_COLUMNS(principal)}${trashed ? TRASH_COLUMNS : ""}
       ${scope.from}
       ${NODE_PATH_SQL}
       ${trashed ? TOMBSTONE_SQL : ""}
      WHERE ${clauses.join(" AND ")}
      ORDER BY e.id DESC
      LIMIT $${String(params.push(filters.limit + 1))}`,
    params,
  )
  const page = rows.rows.slice(0, filters.limit)
  const last = page.at(-1)
  return {
    data: page.map((row) => trashed ? { ...developerEntry(row, auth), trash: trashOf(row) } : developerEntry(row, auth, filters.summary === true)),
    ...(rows.rows.length > filters.limit && last !== undefined ? { next_cursor: last.id } : {}),
  }
}

/**
 * A trashed file's path node is deleted and its former path is on the tombstone. An entry restored and deleted again
 * leaves several rows; the latest is used, the same row restore-by-id uses (`findEntryTombstones` in `paths/store.ts`).
 * Entries without a path (ingested text, URLs, conversations) have no tombstone.
 */
const TOMBSTONE_SQL = `
  LEFT JOIN LATERAL (
    SELECT t.path, t.deleted_at, t.delete_batch_id, t.deleted_by FROM path_tombstones AS t
     WHERE t.tenant = e.tenant AND t.space_id = e.collection_id AND t.entry_id = e.id
     ORDER BY t.deleted_at DESC, t.id DESC
     LIMIT 1
  ) AS tomb ON TRUE`

const TRASH_COLUMNS = `,
       tomb.path AS trashed_path, tomb.deleted_at AS trashed_at, tomb.delete_batch_id, tomb.deleted_by AS trashed_by`

/**
 * Without a tombstone, the entry row's last change is used: the delete and the following cleanup both write it, seconds
 * apart.
 */
function trashOf(row: DeveloperEntryRow): NonNullable<DeveloperEntry["trash"]> {
  return {
    deleted_at: (row.trashed_at ?? row.updated_at).toISOString(),
    ...(row.trashed_path === null || row.trashed_path === undefined ? {} : { path: row.trashed_path }),
    ...(row.delete_batch_id === null || row.delete_batch_id === undefined ? {} : { delete_batch_id: row.delete_batch_id }),
    ...(row.trashed_by === null || row.trashed_by === undefined ? {} : { deleted_by: row.trashed_by }),
    ...(row.size === null ? {} : { size: Number(row.size) }),
  }
}

/**
 * For write receipts: the row was just written in the same transaction, so failing to read it back is an internal
 * error.
 */
export async function requireDeveloperEntry(queryable: Queryable, auth: AuthContext, entryId: string): Promise<DeveloperEntry> {
  const entry = await readDeveloperEntry(queryable, auth, entryId)
  if (entry === undefined) throw new EngineError("internal_error", 500, "written entry is not readable")
  return entry
}

export const DeveloperVersionSchema = z.object({
  id: z.string(),
  entry_id: z.string(),
  status: z.string(),
  updated_from: z.string().optional(),
  message: z.string().optional(),
  author_principal_id: z.string().optional(),
  created_at: z.string(),
  /** How the bytes were written (`entries/version-edit.ts`); absent for versions written before it was recorded. */
  edit: VersionEditSchema.optional(),
}).strict()

export type DeveloperVersion = Readonly<z.infer<typeof DeveloperVersionSchema>>

/**
 * `actor_ref` is empty for versions written by a person; only agent versions record a principal (`versionAuthorship`).
 */
export function developerVersion(version: Version, edit?: VersionEdit): DeveloperVersion {
  const parent = version.parent_version_ids?.[0]
  return {
    id: version.version_id,
    entry_id: version.entry_id,
    status: version.processing_status,
    ...(parent === undefined ? {} : { updated_from: parent }),
    ...(version.message === undefined ? {} : { message: version.message }),
    ...(version.actor_kind === "agent" && version.actor_ref !== undefined ? { author_principal_id: version.actor_ref } : {}),
    created_at: version.created_at,
    ...(edit === undefined ? {} : { edit }),
  }
}

/** A page of visible versions with each one's `edit`, read in one statement. */
export async function developerVersions(queryable: Queryable, versions: readonly Version[]): Promise<readonly DeveloperVersion[]> {
  const edits = await readVersionEdits(queryable, versions.map((version) => version.version_id))
  return versions.map((version) => developerVersion(version, edits.get(version.version_id)))
}

/**
 * Code and message pass through `developerFailure`: `/v2` returns stable codes and English messages, never the internal
 * wording.
 */
function failure(code: string | undefined, message: string | undefined): { readonly error?: DeveloperFailure } {
  return code === undefined ? {} : { error: developerFailure(code, message) }
}

/** After deletion the entry does not exist on `/v2`, and neither does its processing status. */
export function developerProcessing(processing: EntryProcessing, searchable = false) {
  if (processing.status === "deleted") return undefined
  return {
    entry_id: processing.entry_id,
    version_id: processing.version_id,
    status: processing.status,
    knowledge_state: knowledgeState(processing.status, searchable),
    ...failure(processing.error_code, processing.error_message),
  }
}

type JobRow = {
  readonly id: string
  readonly entry_id: string
  readonly version_id: string
  readonly stage: string
  readonly status: string
  readonly error: string | null
  readonly version_error: string | null
  readonly version_status: string | null
  readonly chain_stage: string | null
  readonly created_at: string
  readonly updated_at: string
}

type JobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled"

/**
 * Each stage of the main chain (parse, index, publish) is one job row, and the receipt's `job_id` is the first.
 * Reporting that row alone would show `succeeded` once parsing ends, before the index exists, and would hide later
 * failures. So a processing job's status follows the version: it is final only when the version is, and `stage` reports
 * the current stage.
 */
function chainStatus(row: JobRow): JobStatus | undefined {
  if (!isMainChainStage(row.stage) || row.version_status === null) return undefined
  switch (row.version_status) {
    case "published":
    case "no_recallable_content":
      return "succeeded"
    case "failed":
    case "discarded":
      return "failed"
    default:
      // The version is still in progress: this row is queued or cancelled if it says so, otherwise running (including
      // when this stage is done and the next one runs).
      return row.status === "queued" || row.status === "cancelled" ? row.status : "running"
  }
}

/** Jobs outside the main chain (purge and others) report their own row. */
function jobStatus(status: string): JobStatus {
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

function errorCodeOf(message: string): string {
  return /^([a-z][a-z0-9_]*):/iu.exec(message)?.[1] ?? "job_failed"
}

/**
 * Readable only while the entry's current Space is visible to the caller; after revocation or a move it is the same 404
 * as a missing job. Deletion and purge do not block the read: callers poll it to wait for the purge, and the row is
 * kept (`purge-relational.ts`).
 */
export async function readDeveloperJob(
  queryable: Queryable,
  auth: AuthContext,
  jobId: string,
  /**
   * Whether this deployment can distill; needed for `memory.reason` of conversation batches (`distillAvailability`).
   */
  distill: DistillAvailability,
  features: { readonly memoryDreaming: boolean } = { memoryDreaming: false },
) {
  // A key with a metadata scope sees only entry processing jobs (the statement below checks the scope per entry). Tree
  // jobs and dream runs belong to the initiating principal and contain paths and ids of other entries, while another
  // key of that principal may be unscoped: for a scoped key they do not exist.
  if (auth.api_key?.metadata_scope !== undefined && (isTreeJobId(jobId) || isDreamRunId(jobId))) return undefined
  // `tjb_` ids are asynchronous subtree jobs in their own table; other ids are entry processing jobs.
  if (isTreeJobId(jobId)) return readTreeJob(queryable, auth, jobId)
  // `drm_` ids are dream runs, routed only when dreaming is enabled; otherwise they fall through to the `jobs` table
  // and return 404.
  if (features.memoryDreaming && isDreamRunId(jobId)) return readDreamJob(queryable, auth, jobId)
  const params: unknown[] = [jobId, auth.tenant_id, auth.principal_id]
  const visible = agentMemoryVisibilitySql("e", params, auth.principal_id, agentMemoryRef(auth))
  const rows = await queryable.query<JobRow>(
    `SELECT j.id, j.entry_id, j.version_id, j.stage, j.status, j.error, v.error AS version_error, v.status AS version_status,
            (SELECT latest.stage FROM jobs AS latest
              WHERE latest.version_id = j.version_id AND latest.tenant = j.tenant AND latest.stage IN ('parse', 'index', 'publish')
              ORDER BY latest.created_at DESC, latest.id DESC LIMIT 1) AS chain_stage,
            ${utcTimestampText("j.created_at")} AS created_at, ${utcTimestampText("j.updated_at")} AS updated_at
       FROM jobs AS j
       JOIN entries AS e ON e.id = j.entry_id AND e.tenant = j.tenant
       LEFT JOIN versions AS v ON v.id = j.version_id AND v.entry_id = j.entry_id
      WHERE j.id = $1 AND j.tenant = $2 AND ${entrySpaceAccessPredicate("e", "$3", spaceAccessMode(auth))} AND ${visible}`,
    params,
  )
  const row = rows.rows[0]
  if (row === undefined) return undefined
  const chain = chainStatus(row)
  const status = chain ?? jobStatus(row.status)
  const message = row.error ?? row.version_error ?? (row.version_status === "discarded" ? "discarded: this version was abandoned after processing failed" : undefined)
  // A `succeeded` main chain only means the index is built; memory for conversation batches is a later, separately
  // queued step with its own status (`memory-processing.ts`).
  const processing = chain === undefined ? undefined : await readMemoryProcessing(queryable, distill, {
    tenant: auth.tenant_id, entryId: row.entry_id, versionId: row.version_id,
  })
  const memory = processing === undefined ? undefined : forAudience(processing, auth)
  return {
    id: row.id,
    // The three job kinds share one shape with different `stage` vocabularies; `kind` says which one it is.
    kind: "processing" as const,
    status,
    stage: chain === undefined ? row.stage : (row.chain_stage ?? row.stage),
    entry_id: row.entry_id,
    version_id: row.version_id,
    ...(status === "failed" ? failure(errorCodeOf(message ?? ""), message) : {}),
    ...(memory === undefined ? {} : { memory }),
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}
