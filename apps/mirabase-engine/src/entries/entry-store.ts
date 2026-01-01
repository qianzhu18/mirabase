import { shareEligibleEntryPredicate } from "./share-eligibility.js"
import { ACCOUNT_MEMORY_SOURCE_TYPE, DOCUMENT_ATTACHMENT_SOURCE_TYPE } from "./source-types.js"
import { DiarizationSchema } from "../recognition/diarization-contract.js"
import { MAIN_CHAIN_STAGES } from "../jobs/main-chain.js"
import { generatedSourcesSql, staleGeneratedSourcesSql, type GeneratedSource } from "./generated-sources.js"
import { agentMemoryRef, agentMemoryVisibilitySql, contextContentKindsSql } from "./agent-memory-policy.js"
import { DuplicateConfirmationReceiptSchema, SubmittedProposalReceiptSchema, type EntryWriteReceipt } from "../contracts/entry-contract.js"
import type { EntryReceipt } from "../contract.js"
import type { Queryable } from "@mirabase/database"
import { z } from "zod"
import { anchoredContent } from "./anchored-content.js"
import type { ReadContentOptions } from "../contracts/read-anchor-contract.js"
import { TableMetadataSchema, publicTableMetadata, type TableMetadata } from "../tables/model.js"
import { NativeNoteMetadataSchema } from "./native-note.js"
import { EngineError } from "../engine-error.js"
import type { CaptureOrigin } from "./capture-origin.js"
import type { AuthContext } from "../access/auth/index.js"
import type { EntryListOrder } from "../requests/cloud-resource-input.js"
import { authSpaceBound, entryReadScopeSql, readRootAccess, spaceAccessMode, spaceAccessPredicate } from "../access/space-access.js"
import { recognizedText } from "./recognized-text.js"
import {
  AcceptedEntryReceiptSchema,
  EntryOperationSchema,
  EntryProcessingSchema,
  EntrySchema,
  VersionContentSchema,
  RecognizedTextSchema,
  VersionSchema,
  acceptedState,
  captureMedium,
  failedStage,
  processingStage,
  versionProcessingStatus,
  type AcceptedEntryReceipt,
  type Entry,
  type EntryProcessing,
  type ProcessingStatus,
  type Version,
  type VersionAudioSegment,
  type VersionContent,
  type RecognizedText,
} from "../contracts/entry-contract.js"

/**
 * Read path of cloud entries. There is one visibility rule: the entry belongs to this tenant, its tier is knowledge,
 * and its Space is visible to this principal.
 *
 * So cross-tenant reads fail, cross-principal reads within a tenant fail, and legacy evo entries with a null
 * `collection_id` are unreadable too: the cloud API does not inherit legacy tenant-wide visibility. Invisible and
 * missing are both 404, so existence is not revealed.
 */

type Visibility = {
  readonly from: string
  readonly where: readonly string[]
}

function delegatedSpaceClause(params: unknown[], auth: AuthContext, alias: string): string {
  const bound = authSpaceBound(auth)
  if (bound === undefined) return ""
  // Bind signed facts in the content query: an Entry may move after the MCP preflight,
  // including to another Space owned by the same actor but outside this fixed grant.
  return `AND ${alias}.id = ANY($${params.push(bound)}::text[])`
}

/**
 * Visibility fragment. `params` is appended to in place, so callers must build the statement in the order visibility,
 * extra JOINs, WHERE filters for the placeholder numbers to line up.
 */
export function entryVisibility(params: unknown[], auth: AuthContext): Visibility {
  const principal = params.push(auth.principal_id)
  const tenant = params.push(auth.tenant_id)
  const delegatedSpace = delegatedSpaceClause(params, auth, "l")
  const mode = spaceAccessMode(auth)
  // The read root is added only for developer API identities; App statements are unchanged.
  const readRoots = readRootAccess(mode)
  const readScope = readRoots === undefined ? [] : [entryReadScopeSql("e", `$${principal}`, readRoots)]
  return {
    from: `
      FROM entries AS e
      JOIN collections AS l
        ON l.id = e.collection_id
       AND l.tenant = e.tenant
       AND l.deleted = FALSE
       AND l.state = 'active'
       AND ${spaceAccessPredicate("l", `$${principal}`, mode)}
       ${delegatedSpace}
      LEFT JOIN versions AS v  ON v.id = e.latest_version_id
      LEFT JOIN captures AS cap ON cap.version_id = e.latest_version_id`,
    where: [`e.tenant = $${tenant}`, "e.tier = 'knowledge'", "e.latest_version_id IS NOT NULL", agentMemoryVisibilitySql("e", params, auth.principal_id, agentMemoryRef(auth)), ...readScope],
  }
}

/** Held versions have no public evidence yet. Space access alone never reveals a proposal. */
export function visibleVersionSql(params: unknown[], auth: AuthContext, spaceAlias = "l"): string {
  const agentRef = agentMemoryRef(auth)
  const allowed = agentRef === undefined
    ? `${spaceAlias}.owner_principal_id = $${params.push(auth.principal_id)}`
    : `(ver.actor_kind = 'agent' AND ver.actor_ref = $${params.push(agentRef)})`
  return `(ver.index_state <> 'held' OR ${allowed})`
}

/**
 * The `/v2` proposal endpoints first verify that the caller is the author or a reviewer, then pass `includeHeld` to
 * read that one held version. Other call sites omit it, so `visibleVersionSql` is not relaxed and the response of `GET
 * .../versions/{v}` for a held version is unchanged.
 */
export type HeldVersionAccess = {
  readonly includeHeld?: true
  /**
   * For snapshot reads: the version pinned by a snapshot is still read after its entry is in the trash; purged entries
   * are no longer in the snapshot. Only the `/v2` `snapshot` parameter passes it; other call sites keep `e.deleted =
   * FALSE`.
   */
  readonly includeTrashed?: true
}

/**
 * Entries in the trash are read; entries with a requested purge are not. Purge is asynchronous, and until the job
 * finishes the versions, originals and snapshot rows still exist, while purge promises unreadability from the moment of
 * the request. `deletion_mode = 'purge'` is written in the same statement as the tombstone and is irreversible.
 */
const NOT_PURGED_SQL ="e.deletion_mode IS DISTINCT FROM 'purge'"

export function liveEntryClauses(access: Pick<HeldVersionAccess, "includeTrashed"> | undefined): readonly string[] {
  return access?.includeTrashed === true ? [NOT_PURGED_SQL] : ["e.deleted = FALSE"]
}

function versionVisibilitySql(params: unknown[], auth: AuthContext, spaceAlias: string, held: HeldVersionAccess | undefined): string {
  return held?.includeHeld === true ? "TRUE" : visibleVersionSql(params, auth, spaceAlias)
}

type EntryRow = {
  readonly memory_pinned: boolean
  readonly stale_sources: boolean
  readonly owner_actor: string
  readonly memory_kind: "preference" | "decision" | "progress" | null
  readonly memory_scope: string | null
  readonly agent_disconnected: boolean
  readonly entry_id: string
  readonly space_id: string
  readonly source_type: string
  readonly title: string | null
  readonly canonical_url: string | null
  readonly superseded_by: string | null
  readonly current_version_id: string | null
  readonly latest_version_id: string
  readonly version_status: string | null
  readonly summary: string | null
  readonly deleted: boolean
  readonly created_at: string | Date
  readonly updated_at: string | Date
}

const ENTRY_COLUMNS = `
  ${staleGeneratedSourcesSql("COALESCE(e.current_version_id, e.latest_version_id)")} AS stale_sources,
  e.owner_actor, e.memory_kind, e.memory_scope, e.memory_pinned,
  EXISTS (SELECT 1 FROM entry_folders af JOIN folders f ON f.id = af.folder_id
    WHERE af.entry_id = e.id AND f.agent_disconnected = TRUE) AS agent_disconnected,
  e.id            AS entry_id,
  e.collection_id AS space_id,
  e.source_type,
  cap.provenance ->> 'title' AS title,
  e.canonical_url,
  e.superseded_by,
  e.current_version_id,
  e.latest_version_id,
  v.status        AS version_status,
  e.summary,
  e.deleted,
  e.created_at,
  e.updated_at
`

function timestamp(value: string | Date): string {
  return new Date(value).toISOString()
}

export function entryNotFound(): EngineError {
  return new EngineError("not_found", 404, "Entry not found", "entry_id")
}

/**
 * Converts a domain receipt to the cloud accepted receipt.
 *
 * `EntryReceipt` has no job field but the cloud receipt does: it is the id callers poll at `GET /v1/jobs/{job_id}`. The
 * version and its parse job are written in the same transaction, so this read always finds it. Not finding it means
 * enqueueing was separated from the version write, which must fail loudly: an orphan version has no recovery path.
 */
export async function acceptedEntryReceipt(
  queryable: Queryable,
  auth: AuthContext,
  receipt: Pick<EntryReceipt, "entry_id" | "version_id" | "latest_version_id" | "deduplicated_into" | "checkbox_only" | "version_created">,
): Promise<AcceptedEntryReceipt> {
  const versionId = receipt.latest_version_id ?? receipt.version_id
  const result = await queryable.query<{ readonly id: string }>(
    `SELECT id FROM jobs
      WHERE version_id = $1 AND tenant = $2 AND stage = 'parse'
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [versionId, auth.tenant_id],
  )
  const jobId = result.rows[0]?.id
  if (jobId === undefined) {
    throw new EngineError("internal_error", 500, "accepted version has no processing job")
  }
  return AcceptedEntryReceiptSchema.parse({
    entry_id: receipt.entry_id,
    version_id: versionId,
    job_id: jobId,
    status: "accepted",
    ...(receipt.version_created === undefined ? {} : { version_created: receipt.version_created }),
    ...(receipt.checkbox_only === undefined ? {} : { checkbox_only: receipt.checkbox_only }),
    ...(receipt.deduplicated_into === undefined ? {} : { deduplicated_into: receipt.deduplicated_into }),
  })
}

function entryView(row: EntryRow): Entry {
  return EntrySchema.parse({
    flags: { stale_sources: row.stale_sources },
    owner_actor: row.owner_actor,
    ...(row.memory_kind === null ? {} : { memory_kind: row.memory_kind }),
    ...(row.memory_scope === null ? {} : { memory_scope: row.memory_scope, agent_disconnected: row.agent_disconnected }),
    entry_id: row.entry_id,
    space_id: row.space_id,
    tier: "knowledge",
    source_type: row.source_type,
    title: row.title ?? "",
    canonical_url: row.canonical_url,
    superseded_by: row.superseded_by,
    current_version_id: row.current_version_id,
    latest_version_id: row.latest_version_id,
    processing_status: row.deleted ? "deleted" : versionProcessingStatus(row.version_status),
    summary: row.summary,
    ...(row.memory_kind === null ? {} : { memory_pinned: row.memory_pinned }),
    created_at: timestamp(row.created_at),
    updated_at: timestamp(row.updated_at),
  })
}

export type VisibleEntry = {
  readonly entryId: string
  readonly spaceId: string
  readonly latestVersionId: string
  readonly deleted: boolean
  readonly view: Entry
}

/**
 * Reads one visible entry. `includeDeleted` is for the delete path only: a repeated DELETE after the tombstone must
 * replay the same receipt, while ordinary reads must stop seeing the entry at once.
 */
export async function readVisibleEntry(
  queryable: Queryable,
  auth: AuthContext,
  entryId: string,
  options: { readonly includeDeleted?: boolean } = {},
): Promise<VisibleEntry | undefined> {
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const clauses = [...scope.where, `e.id = $${params.push(entryId)}`]
  if (options.includeDeleted !== true) clauses.push("e.deleted = FALSE")
  const result = await queryable.query<EntryRow>(
    `SELECT ${ENTRY_COLUMNS} ${scope.from} WHERE ${clauses.join(" AND ")}`,
    params,
  )
  const row = result.rows[0]
  if (row === undefined) return undefined
  return {
    entryId: row.entry_id,
    spaceId: row.space_id,
    latestVersionId: row.latest_version_id,
    deleted: row.deleted,
    view: entryView(row),
  }
}

export type EntryListFilters = {
  readonly includeSystem?: boolean
  readonly limit: number
  readonly cursor?: string
  readonly spaceId?: string
  readonly sourceType?: string
  readonly processingStatus?: ProcessingStatus
  readonly versionStatuses?: readonly string[]
  readonly updatedSince?: string
  readonly order?: EntryListOrder
  readonly includeDeleted?: boolean
}

/**
 * Cursor for `order=updated_at`: `<updated_at with microseconds>|<entry id>`.
 *
 * The timestamp must be the text PostgreSQL emits and must never pass through a JS `Date`: the driver parses
 * timestamptz into a millisecond `Date`, and with the microseconds truncated the keyset cannot exclude the last row, so
 * paging loops forever. The query therefore selects an extra `to_char(...)` text column and the cursor carries only
 * that.
 *
 * The id is the second sort key: `updated_at` is not unique (entries published in one transaction share it), and a
 * keyset on it alone would skip rows or loop.
 */
const UPDATED_AT_TEXT = `to_char(e.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`

function encodeUpdatedCursor(updatedAtText: string, entryId: string): string {
  return `${updatedAtText}|${entryId}`
}

/** Accepts only the shape {@link UPDATED_AT_TEXT} emits: UTC, microseconds, ending in `Z`. */
const UPDATED_CURSOR_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/

function isIssuedCursorTimestamp(text: string): boolean {
  if (!UPDATED_CURSOR_TIMESTAMP.test(text)) return false
  // The shape is not enough; the instant must exist (month 13 or hour 25 would become a 500 in PostgreSQL). Compared to
  // the second only: JS Date has no microseconds, and seconds suffice to reject impossible calendar values.
  const parsed = new Date(`${text.slice(0, 19)}Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 19) === text.slice(0, 19)
}

function decodeUpdatedCursor(cursor: string): { readonly updatedAt: string; readonly entryId: string } | undefined {
  const separator = cursor.indexOf("|")
  if (separator <= 0 || separator === cursor.length - 1) return undefined
  const updatedAt = cursor.slice(0, separator)
  if (!isIssuedCursorTimestamp(updatedAt)) return undefined
  return { updatedAt, entryId: cursor.slice(separator + 1) }
}

export async function listVisibleEntries(
  queryable: Queryable,
  auth: AuthContext,
  filters: EntryListFilters,
): Promise<{ readonly data: readonly Entry[]; readonly next_cursor?: string }> {
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const clauses = [...scope.where]
  if (filters.includeSystem !== true) clauses.push(contextContentKindsSql("e"))
  // The tombstone axis is orthogonal to the processing axis; three intents:
  //   - `processing_status=deleted`: tombstones only;
  //   - `include_deleted=true`: live and tombstoned (a syncer must see deletions to remove local copies);
  //   - default: live only.
  if (filters.processingStatus === "deleted") clauses.push("e.deleted = TRUE")
  else if (filters.includeDeleted !== true) clauses.push("e.deleted = FALSE")
  if (filters.spaceId !== undefined) clauses.push(`e.collection_id = $${params.push(filters.spaceId)}`)
  if (filters.sourceType !== undefined) clauses.push(`e.source_type = $${params.push(filters.sourceType)}`)
  if (filters.versionStatuses !== undefined && filters.versionStatuses.length > 0) {
    clauses.push(`v.status = ANY($${params.push([...filters.versionStatuses])})`)
  }
  // Incremental sync: `entries.updated_at` advances on publish, ownership change, and tombstone or restore, that is,
  // whenever the entry changed for the caller. Filter and index on this column alone; do not use GREATEST(e,v): no
  // index can serve that expression and every sync becomes a full scan. Intermediate stages (parse/index) do not
  // advance it; live progress is at /entries/{id}/processing.
  if (filters.updatedSince !== undefined) {
    clauses.push(`e.updated_at > $${params.push(filters.updatedSince)}::timestamptz`)
  }
  const byUpdatedAt = filters.order === "updated_at"
  if (filters.cursor !== undefined) {
    if (byUpdatedAt) {
      const decoded = decodeUpdatedCursor(filters.cursor)
      // An undecodable cursor means an id cursor was used with updated_at order (the order changed without resetting
      // the cursor). Return 422 instead of silently starting over, which would make a syncer replay the whole library
      // forever.
      if (decoded === undefined) {
        throw new EngineError("validation_error", 422, "cursor does not match order=updated_at", "cursor")
      }
      const timestamp = params.push(decoded.updatedAt)
      const entryId = params.push(decoded.entryId)
      clauses.push(`(e.updated_at, e.id) < ($${timestamp}::timestamptz, $${entryId})`)
    } else {
      // The cursor is the id (random hex, no time meaning but a stable total order), not a timestamp: the driver parses
      // timestamptz into a millisecond Date while PostgreSQL now() has microseconds, so a keyset cursor that went
      // through JSON cannot exclude the last row and paging loops forever.
      clauses.push(`e.id < $${params.push(filters.cursor)}`)
    }
  }
  const result = await queryable.query<EntryRow & { readonly updated_at_text: string }>(
    `SELECT ${ENTRY_COLUMNS}, ${UPDATED_AT_TEXT} AS updated_at_text ${scope.from}
      WHERE ${clauses.join(" AND ")}
      ORDER BY ${byUpdatedAt ? "e.updated_at DESC, e.id DESC" : "e.id DESC"}
      LIMIT $${params.push(filters.limit + 1)}`,
    params,
  )
  const page = result.rows.slice(0, filters.limit)
  const last = page.at(-1)
  // The key is omitted when there is no next page; see Page<T> in schema/common/envelope.tsp.
  const hasMore = result.rows.length > filters.limit && last !== undefined
  return {
    data: page.map(entryView),
    ...(hasMore
      ? { next_cursor: byUpdatedAt ? encodeUpdatedCursor(last.updated_at_text, last.entry_id) : last.entry_id }
      : {}),
  }
}

/** Newest saves, using the same live ACL predicate as public Entry reads. */
export async function listRecentVisibleEntries(
  queryable: Queryable,
  auth: AuthContext,
  limit: number,
): Promise<readonly { entry_id: string; space_id: string; title: string; kind: string; created_at: string }[]> {
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const result = await queryable.query<{
    entry_id: string; space_id: string; title: string | null; kind: string; created_at: string | Date
  }>(
    `SELECT e.id AS entry_id, e.collection_id AS space_id,
            left(cap.provenance ->> 'title', 1000) AS title, e.source_type AS kind, e.created_at
       ${scope.from}
      WHERE ${[...scope.where, "e.deleted = FALSE", contextContentKindsSql("e")].join(" AND ")}
      ORDER BY e.created_at DESC, e.id DESC
      LIMIT $${params.push(limit)}`,
    params,
  )
  return result.rows.map((row) => ({ ...row, title: row.title ?? "", created_at: timestamp(row.created_at) }))
}

/** Bound the returned text in PostgreSQL; recheck live ACL and current Version in this statement. */
export async function readVisibleEntryWindow(
  queryable: Queryable,
  auth: AuthContext,
  entryId: string,
  offset: number,
  maxChars: number,
): Promise<{
  entry_id: string; space_id: string; version_id: string; title: string; kind: string;
  text: string; offset: number; max_chars: number; total_chars: number; next_offset: number | null
} | undefined> {
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const entryParam = params.push(entryId)
  const offsetParam = params.push(offset + 1)
  const maxParam = params.push(maxChars)
  const result = await queryable.query<{
    entry_id: string; space_id: string; version_id: string; title: string | null; kind: string;
    text: string; total_chars: number
  }>(
    `SELECT e.id AS entry_id, e.collection_id AS space_id, d.version_id,
            left(cap.provenance ->> 'title', 1000) AS title, e.source_type AS kind,
            substring(d.content FROM $${offsetParam}::int FOR $${maxParam}::int) AS text,
            char_length(d.content)::int AS total_chars
       ${scope.from}
       JOIN documents AS d ON d.version_id = e.current_version_id
      WHERE ${[...scope.where, "e.deleted = FALSE", `e.id = $${entryParam}`].join(" AND ")}`,
    params,
  )
  const row = result.rows[0]
  if (row === undefined) return undefined
  const next = offset + [...row.text].length
  return { ...row, title: row.title ?? "", offset, max_chars: maxChars,
    next_offset: next < row.total_chars ? next : null }
}

type ProcessingRow = {
  readonly entry_id: string
  readonly version_id: string
  readonly job_id: string
  readonly job_status: string
  readonly chain_job_id: string | null
  readonly chain_stage: string | null
  readonly chain_error: string | null
  readonly version_status: string | null
  readonly version_error: string | null
  readonly capture_kind: string | null
  readonly capture_filename: string | null
  readonly capture_mime: string | null
  readonly deleted: boolean
  readonly updated_at: string | Date
}

/**
 * The error code comes from the `code: message` prefix; without one, a failed status reports `job_failed`. Same rule as
 * `job-routes.ts`: both outputs must give the same code for one failure.
 */
function errorCode(value: string | null, status: ProcessingStatus): string | undefined {
  const fallback = status === "failed" ? "job_failed" : undefined
  if (value === null || value.trim() === "") return fallback
  return /^([a-z][a-z0-9_]*):/i.exec(value)?.[1] ?? fallback
}

export async function readEntryProcessing(
  queryable: Queryable,
  auth: AuthContext,
  entryId: string,
): Promise<EntryProcessing | undefined> {
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const clauses = [...scope.where, `e.id = $${params.push(entryId)}`]
  const result = await queryable.query<ProcessingRow>(
    `SELECT e.id AS entry_id,
            e.latest_version_id AS version_id,
            j.id AS job_id,
            j.status AS job_status,
            cj.id AS chain_job_id,
            cj.stage AS chain_stage,
            cj.error AS chain_error,
            v.status AS version_status,
            v.error  AS version_error,
            cap.kind AS capture_kind,
            cap.meta ->> 'filename' AS capture_filename,
            cap.meta ->> 'mime' AS capture_mime,
            e.deleted,
            GREATEST(j.updated_at, e.updated_at, COALESCE(v.updated_at, j.updated_at)) AS updated_at
       ${scope.from}
       JOIN LATERAL (
         SELECT id, status, error, updated_at
           FROM jobs
          WHERE version_id = e.latest_version_id AND tenant = e.tenant
          ORDER BY created_at DESC, id DESC
          LIMIT 1
       ) AS j ON TRUE
       -- The stage does **not** follow the "latest job" above: a web clip
       -- queues parse and snapshot in the same transaction (see
       -- enqueuePreparedVersion in entry-version.ts); both rows share created_at and only the random id breaks the tie,
       -- so half the time the "latest job" is the snapshot, which is not on the main chain. The stage
       -- lives on **the job on the chain**, so it is read separately: parse -> index ->
       -- publish each queue the next step at commit, created_at strictly increases, and the latest is the current step.
       -- The error and pipeline_job_id come only from this job too: side stages after publish (summary, classification,
       -- snapshot) failing is not a failure of this content, and their error must not show on content that completed.
       LEFT JOIN LATERAL (
         SELECT id, stage, error
           FROM jobs
          WHERE version_id = e.latest_version_id AND tenant = e.tenant
            AND stage = ANY($${params.push([...MAIN_CHAIN_STAGES])}::text[])
          ORDER BY created_at DESC, id DESC
          LIMIT 1
       ) AS cj ON TRUE
      WHERE ${clauses.join(" AND ")}`,
    params,
  )
  const row = result.rows[0]
  if (row === undefined) return undefined
  const status: ProcessingStatus = row.deleted ? "deleted" : versionProcessingStatus(row.version_status)
  const queueState = acceptedState(status, row.job_status)
  // A NULL `chain_stage` means this version has no chain job (only cleanup jobs or similar). The derivation takes
  // strings only, so an empty string that matches no stage makes it return undefined, keeping the decision in one
  // place.
  const medium = captureMedium(row.capture_kind, row.capture_filename, row.capture_mime)
  const stage = processingStage(status, row.chain_stage ?? "", medium)
  const failure = failedStage(status, row.chain_stage ?? "", medium)
  // A terminal failure is in versions.error; while the chain job retries with backoff, the error is only on the job.
  const message = row.version_error ?? row.chain_error ?? ""
  const code = errorCode(row.version_error ?? row.chain_error, status)
  return EntryProcessingSchema.parse({
    entry_id: row.entry_id,
    version_id: row.version_id,
    job_id: row.job_id,
    ...(row.chain_job_id === null ? {} : { pipeline_job_id: row.chain_job_id }),
    status,
    ...(queueState === undefined ? {} : { accepted_state: queueState }),
    ...(stage === undefined ? {} : { processing_stage: stage }),
    ...(failure === undefined ? {} : { failed_stage: failure }),
    updated_at: timestamp(row.updated_at),
    ...(message.trim() === "" ? {} : { error_message: message }),
    ...(code === undefined ? {} : { error_code: code }),
  })
}

type VersionRow = {
  readonly sources: GeneratedSource[]
  readonly stale_sources: boolean
  readonly actor_kind: string
  readonly actor_ref: string | null
  readonly message: string | null
  readonly message_by: string | null
  readonly parent_version_ids: string[]
  readonly checkpoint: boolean
  readonly content_sha256: string | null
  readonly original_sha256: string | null
  readonly restored_from: string | null
  readonly index_state: string
  readonly entry_id: string
  readonly version_id: string
  readonly operation: string | null
  readonly updated_from: string | null
  readonly version_source_type: string | null
  readonly entry_source_type: string
  readonly title: string | null
  readonly status: string
  readonly deleted: boolean
  readonly created_at: string | Date
  readonly published_at: string | Date | null
}

function versionView(row: VersionRow): Version {
  // Historical versions without a recorded operation are inferred from their predecessor: `updated_from` present means
  // a rewrite, absent means the first version.
  const declared = EntryOperationSchema.safeParse(row.operation)
  return VersionSchema.parse({
    sources: row.sources,
    flags: { stale_sources: row.stale_sources },
    entry_id: row.entry_id,
    version_id: row.version_id,
    operation: declared.success ? declared.data : row.updated_from === null ? "create" : "replace",
    source_type: row.version_source_type ?? row.entry_source_type,
    title: row.title ?? "",
    processing_status: row.deleted ? "deleted" : versionProcessingStatus(row.status),
    created_at: timestamp(row.created_at),
    published_at: row.published_at === null ? null : timestamp(row.published_at),
    actor_kind: row.actor_kind,
    ...(row.actor_ref === null ? {} : { actor_ref: row.actor_ref }),
    ...(row.message === null ? {} : { message: row.message }),
    ...(row.message_by === null ? {} : { message_by: row.message_by }),
    parent_version_ids: row.parent_version_ids, checkpoint: row.checkpoint,
    ...(row.content_sha256 === null ? {} : { content_sha256: row.content_sha256 }),
    ...(row.original_sha256 === null ? {} : { original_sha256: row.original_sha256 }),
    ...(row.restored_from === null ? {} : { restored_from: row.restored_from }), index_state: row.index_state,
  })
}

function versionSourceColumns(params: unknown[], auth: AuthContext): string {
  const agentRef = agentMemoryRef(auth)
  const bound = authSpaceBound(auth)
  return `${generatedSourcesSql("ver.id", params, {
    principalId: auth.principal_id, mode: spaceAccessMode(auth),
    ...(agentRef === undefined ? {} : { grantId: agentRef }),
    ...(bound === undefined ? {} : { spaceIds: bound }),
  })} AS sources, ${staleGeneratedSourcesSql("ver.id")} AS stale_sources`
}

export async function readVisibleVersion(
  queryable: Queryable,
  auth: AuthContext,
  entryId: string,
  versionId: string,
  held?: HeldVersionAccess,
): Promise<Version | undefined> {
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const versionParam = params.push(versionId)
  const clauses = [...scope.where, ...liveEntryClauses(held), `e.id = $${params.push(entryId)}`, versionVisibilitySql(params, auth, "l", held)]
  const result = await queryable.query<VersionRow>(
    `SELECT ${versionSourceColumns(params, auth)}, e.id AS entry_id,
            ver.id AS version_id,
            vcap.provenance ->> 'operation'    AS operation,
            vcap.provenance ->> 'updated_from' AS updated_from,
            vcap.provenance ->> 'source_type'  AS version_source_type,
            e.source_type AS entry_source_type,
            vcap.provenance ->> 'title'        AS title,
            ver.status,
            e.deleted,
            ver.created_at,
            ver.published_at, ver.actor_kind, ver.actor_ref, ver.message, ver.message_by,
            ver.parent_version_ids, ver.checkpoint, ver.content_sha256, ver.original_sha256,
            ver.restored_from, ver.index_state
       ${scope.from}
       JOIN versions AS ver ON ver.id = $${versionParam} AND ver.entry_id = e.id
       LEFT JOIN captures AS vcap ON vcap.version_id = ver.id
      WHERE ${clauses.join(" AND ")}`,
    params,
  )
  const row = result.rows[0]
  return row === undefined ? undefined : versionView(row)
}

/** Timestamp remains PostgreSQL text throughout the cursor round trip (microseconds matter). */
export async function listVisibleVersions(queryable: Queryable, auth: AuthContext, entryId: string,
  input: { limit: number; cursor?: string; checkpoints_only?: boolean }): Promise<{ data: Version[]; next_cursor?: string }> {
  if (await readVisibleEntry(queryable, auth, entryId) === undefined) throw entryNotFound()
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const clauses = [...scope.where, "e.deleted = FALSE", `e.id = $${params.push(entryId)}`, visibleVersionSql(params, auth)]
  if (input.checkpoints_only) clauses.push("ver.checkpoint = TRUE")
  if (input.cursor !== undefined) {
    const decoded = z.tuple([z.string().regex(/^\d{4}-\d{2}-\d{2} /), z.string().min(1)]).safeParse(
      (() => { try { return JSON.parse(Buffer.from(input.cursor!, "base64url").toString()) } catch { return null } })())
    if (!decoded.success) throw new EngineError("validation_error", 422, "Invalid version cursor", "cursor")
    clauses.push(`(ver.created_at, ver.id) < ($${params.push(decoded.data[0])}::timestamptz, $${params.push(decoded.data[1])})`)
  }
  const rows = (await queryable.query<VersionRow & { created_at_text: string }>(`SELECT ${versionSourceColumns(params, auth)}, ver.*, e.id AS entry_id,
      ver.id AS version_id, ver.created_at::text AS created_at_text, e.deleted, e.source_type AS entry_source_type,
      vcap.provenance ->> 'operation' AS operation, vcap.provenance ->> 'updated_from' AS updated_from,
      vcap.provenance ->> 'source_type' AS version_source_type, vcap.provenance ->> 'title' AS title
    ${scope.from} JOIN versions ver ON ver.entry_id = e.id LEFT JOIN captures vcap ON vcap.version_id = ver.id
    WHERE ${clauses.join(" AND ")} ORDER BY ver.created_at DESC, ver.id DESC LIMIT $${params.push(input.limit + 1)}`, params)).rows
  const page = rows.slice(0, input.limit), last = page.at(-1)
  return { data: page.map(versionView), ...(rows.length > input.limit && last !== undefined
    ? { next_cursor: Buffer.from(JSON.stringify([last.created_at_text, last.version_id])).toString("base64url") } : {}) }
}

export async function readVisibleVersionContent(
  queryable: Queryable,
  auth: AuthContext,
  entryId: string,
  versionId: string,
  options?: ReadContentOptions,
  held?: HeldVersionAccess,
): Promise<VersionContent | undefined> {
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const versionParam = params.push(versionId)
  const anchor = options?.anchor
  const blockId = anchor !== undefined && "type" in anchor && anchor.type === "heading" ? anchor.block_id : undefined
  const blockColumn = blockId === undefined ? "NULL" : `(SELECT c.char_start FROM chunks c WHERE c.id = $${params.push(blockId)} AND c.version_id = ver.id AND c.entry_id = e.id)`
  const clauses = [...scope.where, ...liveEntryClauses(held), `e.id = $${params.push(entryId)}`, versionVisibilitySql(params, auth, "l", held)]
  const result = await queryable.query<{
    readonly entry_id: string
    readonly version_id: string
    readonly content: string
    readonly content_format: string
    readonly meta: unknown
    readonly block_start: number | null
  }>(
    // The text comes only from this version's own document; if absent the response is 404. Never fall back to another
    // version: the caller must get the text of the version it named, or citations lose their meaning.
    `SELECT e.id AS entry_id, ver.id AS version_id, d.content, d.content_format, d.meta, ${blockColumn} AS block_start
       ${scope.from}
       JOIN versions  AS ver ON ver.id = $${versionParam} AND ver.entry_id = e.id
       JOIN documents AS d   ON d.version_id = ver.id
      WHERE ${clauses.join(" AND ")}`,
    params,
  )
  const row = result.rows[0]
  if (row === undefined) return undefined
  const segments = transcriptSegments(row.meta, row.content)
  const diarization = DiarizationSchema.safeParse(
    (row.meta as { audio_segments?: { diarization?: unknown } } | null)?.audio_segments?.diarization,
  )
  const nativeNote = NativeNoteMetadataSchema.safeParse(
    typeof row.meta === "object" && row.meta !== null ? (row.meta as Record<string, unknown>)["native_note"] : undefined,
  )
  return VersionContentSchema.parse({
    entry_id: row.entry_id,
    version_id: row.version_id,
    media_type: row.content_format === "markdown" ? "text/markdown" : "text/plain",
    content: row.content,
    ...versionContentMetadata(row.meta),
    ...(nativeNote.success ? { native_note: nativeNote.data } : {}),
    ...(segments === undefined ? {} : { audio_segments: { version_id: row.version_id, segments, ...(diarization.success ? { diarization: diarization.data } : {}) } }),
    ...(options === undefined ? {} : anchoredContent(row.content, row.meta, options, row.block_start ?? undefined)),
  })
}

export async function readVisibleVersionRecognizedText(
  queryable: Queryable,
  auth: AuthContext,
  entryId: string,
  versionId: string,
  access?: Pick<HeldVersionAccess, "includeTrashed">,
): Promise<RecognizedText | undefined> {
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const versionParam = params.push(versionId)
  const clauses = [...scope.where, ...liveEntryClauses(access), `e.id = $${params.push(entryId)}`, visibleVersionSql(params, auth)]
  const result = await queryable.query<{
    entry_id: string; version_id: string; status: string; content: string | null; meta: unknown
  }>(
    // Visibility, version ownership, processing status and frozen text are rechecked in one query. An accepted or
    // processing version without a document must be distinguishable from a missing version, hence the LEFT JOIN.
    `SELECT e.id AS entry_id, ver.id AS version_id, ver.status, d.content, d.meta
       ${scope.from}
       JOIN versions AS ver ON ver.id = $${versionParam} AND ver.entry_id = e.id
       LEFT JOIN documents AS d ON d.version_id = ver.id
      WHERE ${clauses.join(" AND ")}`,
    params,
  )
  const row = result.rows[0]
  if (row === undefined) return undefined
  if (row.status === "accepted" || row.status === "processing") {
    throw new EngineError("content_not_ready", 404, "Version content is not ready", "version_id")
  }
  if (row.content === null) return undefined
  return RecognizedTextSchema.parse({
    entry_id: row.entry_id, version_id: row.version_id,
    ...recognizedText(row.content, row.meta, row.status),
  })
}

/** Same visibility SQL and immutable version join as readVisibleVersionContent, without loading the body. */
export async function readVisibleTableMetadata(
  queryable: Queryable,
  auth: AuthContext,
  entryId: string,
  versionId: string,
  access?: Pick<HeldVersionAccess, "includeTrashed">,
): Promise<TableMetadata | undefined> {
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const versionParam = params.push(versionId)
  const clauses = [...scope.where, ...liveEntryClauses(access), `e.id = $${params.push(entryId)}`, visibleVersionSql(params, auth)]
  const result = await queryable.query<{ readonly table: unknown }>(
    `SELECT d.meta -> 'table' AS "table" ${scope.from}
     JOIN versions AS ver ON ver.id = $${versionParam} AND ver.entry_id = e.id
     JOIN documents AS d ON d.version_id = ver.id WHERE ${clauses.join(" AND ")}`, params)
  const parsed = TableMetadataSchema.safeParse(result.rows[0]?.table)
  return parsed.success ? parsed.data : undefined
}

const VersionContentMetadataSchema = VersionContentSchema.pick({
  content_kind: true, duration_ms: true, description: true, no_recallable_reason: true, ebook: true, table: true, subtitle: true,
})

/**
 * Projects only metadata declared in the contract; parser-internal paths, provider fields and arbitrary JSON are not
 * exposed.
 */
function versionContentMetadata(meta: unknown): z.infer<typeof VersionContentMetadataSchema> {
  if (typeof meta !== "object" || meta === null) return {}
  const record = meta as Record<string, unknown>
  const reason = record["reason"]
  const parsed = VersionContentMetadataSchema.safeParse({
    content_kind: record["modality"],
    duration_ms: record["duration_ms"],
    description: record["description"],
    no_recallable_reason: reason === "too_long" || reason === "no_audio_track" ? reason : undefined,
    ebook: record["ebook"],
    table: publicTableMetadata(record["table"]),
    subtitle: record["subtitle"],
  })
  return parsed.success ? parsed.data : {}
}

const StoredAudioSegmentSchema = z.object({
  id: z.string().min(1),
  start: z.number().int().min(0),
  end: z.number().int().min(0),
  start_ms: z.number().finite().min(0),
  end_ms: z.number().finite().min(0),
  speaker: z.string().optional(),
})

/**
 * Sentence-level timeline of this version's text (`documents.meta.audio_segments`).
 *
 * Same rule as `audioSegmentsOf` (@mirabase/evidence) on the retrieval side: only audio, video and subtitles have one.
 * If any sentence is invalid (reversed range, outside the text, overlapping the previous one) the whole timeline is
 * dropped: a partly correct timeline would highlight the wrong sentence. Milliseconds are rounded to integers; rounding
 * is monotonic, so non-overlapping sentences stay non-overlapping. Subtitles may have overlapping time ranges for
 * different speakers, but byte ranges in the text must be ordered, non-overlapping, and include each line's time
 * prefix.
 */
function transcriptSegments(meta: unknown, content: string): VersionAudioSegment[] | undefined {
  if (typeof meta !== "object" || meta === null) return undefined
  const record = meta as Record<string, unknown>
  if (record["modality"] !== "audio" && record["modality"] !== "video" && record["modality"] !== "subtitle") return undefined
  const container = record["audio_segments"]
  if (typeof container !== "object" || container === null) return undefined
  const parsed = z.array(StoredAudioSegmentSchema).min(1).safeParse((container as Record<string, unknown>)["segments"])
  if (!parsed.success) return undefined
  const contentBytes = Buffer.byteLength(content, "utf8")
  const segments: VersionAudioSegment[] = []
  let previousEnd = 0
  let previousEndMs = 0
  for (const segment of parsed.data) {
    const startMs = Math.round(segment.start_ms)
    const endMs = Math.round(segment.end_ms)
    if (segment.end <= segment.start || segment.end > contentBytes || segment.start < previousEnd) return undefined
    if (segment.end_ms <= segment.start_ms || (record["modality"] !== "subtitle" && startMs < previousEndMs)) return undefined
    segments.push({
      id: segment.id,
      start: segment.start,
      end: segment.end,
      start_ms: startMs,
      end_ms: endMs,
      ...(segment.speaker === undefined || segment.speaker === "" ? {} : { speaker: segment.speaker }),
    })
    previousEnd = segment.end
    previousEndMs = endMs
  }
  return segments
}

export type VisibleOriginalCapture = {
  readonly indexState: "indexed" | "held"
  readonly origin: CaptureOrigin
  /** Content kind. The original of a `url` is a JSON envelope written by the engine, not bytes from the caller. */
  readonly kind: string
  readonly mediaType: string
  readonly fileName: string
  readonly declaredLength: number | undefined
}

type OriginalCaptureRow = {
  readonly index_state: "indexed" | "held"
  readonly kind: string
  readonly l0_path: string | null
  readonly object_ref: string | null
  readonly meta: unknown
}

function originalMetadata(row: OriginalCaptureRow): Omit<VisibleOriginalCapture, "origin" | "indexState" | "kind"> {
  const meta = row.meta !== null && typeof row.meta === "object" && !Array.isArray(row.meta)
    ? row.meta as Readonly<Record<string, unknown>>
    : {}
  const fileName = typeof meta["filename"] === "string" && meta["filename"].trim() !== ""
    ? meta["filename"]
    : row.kind === "content"
      ? "original.txt"
      : row.kind === "file"
        ? "original.bin"
        : "original.json"
  const mediaType = typeof meta["mime"] === "string" && meta["mime"].trim() !== ""
    ? meta["mime"]
    : row.kind === "content"
      ? "text/plain"
      : row.kind === "file"
        ? "application/octet-stream"
        : "application/json"
  const size = meta["size"]
  const declaredLength = typeof size === "number" && Number.isSafeInteger(size) && size >= 0
    ? size
    : undefined
  return { mediaType, fileName, declaredLength }
}

/** Resolve one exact selected-Space → Entry → Version → Capture authority chain. */
export async function readVisibleOriginalCapture(
  queryable: Queryable,
  auth: AuthContext,
  spaceId: string,
  entryId: string,
  versionId: string,
  held?: HeldVersionAccess,
  policy: "default" | "share" | "agent" = "default",
): Promise<VisibleOriginalCapture | undefined> {
  const params: unknown[] = [auth.tenant_id, auth.principal_id, spaceId, entryId, versionId]
  // agent: the gateway fetches the original for an agent, with the same rule as mira.read for agents: document
  // attachments and account memory do not exist.
  const agentHidden = policy === "agent"
    ? `NOT (e.source_type = ANY($${params.push([DOCUMENT_ATTACHMENT_SOURCE_TYPE, ACCOUNT_MEMORY_SOURCE_TYPE])}::text[]))`
    : "TRUE"
  const delegatedSpace = delegatedSpaceClause(params, auth, "selected_space")
  const memoryVisibility = agentMemoryVisibilitySql("e", params, auth.principal_id, agentMemoryRef(auth))
  const versionVisibility = versionVisibilitySql(params, auth, "selected_space", held)
  const result = await queryable.query<OriginalCaptureRow>(
    `SELECT cap.kind, cap.l0_path, cap.object_ref, cap.meta, ver.index_state
       FROM collections AS selected_space
       JOIN entries AS e
         ON e.tenant = selected_space.tenant
        AND e.collection_id = selected_space.id
        AND e.id = $4
        AND e.tier = 'knowledge'
        AND ${liveEntryClauses(held).join(" AND ")}
       JOIN versions AS ver
         ON ver.entry_id = e.id
        AND ver.id = $5
       JOIN captures AS cap
         ON cap.id = ver.capture_id
        AND cap.version_id = ver.id
      WHERE selected_space.tenant = $1
        AND selected_space.id = $3
        AND selected_space.deleted = FALSE
        AND selected_space.state = 'active'
        AND ${spaceAccessPredicate("selected_space", "$2", policy === "default" ? spaceAccessMode(auth) : "owner")}
        AND ${policy === "share" ? shareEligibleEntryPredicate("e") : "TRUE"}
        AND ${agentHidden}
        AND ${memoryVisibility}
        AND ${versionVisibility}
        ${delegatedSpace}`,
    params,
  )
  const row = result.rows[0]
  if (row === undefined) return undefined
  const origin: CaptureOrigin | undefined = row.object_ref !== null && row.l0_path === null
    ? { location: "object", objectRef: row.object_ref }
    : row.l0_path !== null && row.object_ref === null
      ? { location: "l0", l0Path: row.l0_path }
      : undefined
  if (origin === undefined) {
    throw new EngineError("original_unavailable", 503, "Original is temporarily unavailable")
  }
  return { origin, indexState: row.index_state, kind: row.kind, ...originalMetadata(row) }
}

/**
 * `original` of `mira.read`: only fields the engine actually recorded; undefined when the version is not an uploaded
 * file (capture kind ≠ file).
 */
export type VisibleOriginalFile = {
  readonly file_name?: string
  readonly media_type?: string
  readonly size_bytes?: number
  readonly sha256?: string
}

/**
 * Same visibility chain as `readVisibleOriginalCapture` (no Space named); reads file facts only and does not open the
 * bytes.
 */
export async function readVisibleOriginalFile(
  queryable: Queryable,
  auth: AuthContext,
  entryId: string,
  versionId: string,
): Promise<VisibleOriginalFile | undefined> {
  const params: unknown[] = [auth.tenant_id, auth.principal_id, entryId, versionId]
  const delegatedSpace = delegatedSpaceClause(params, auth, "selected_space")
  const memoryVisibility = agentMemoryVisibilitySql("e", params, auth.principal_id, agentMemoryRef(auth))
  const versionVisibility = visibleVersionSql(params, auth, "selected_space")
  const result = await queryable.query<{ readonly meta: unknown; readonly original_sha256: string | null }>(
    `SELECT cap.meta, ver.original_sha256
       FROM entries AS e
       JOIN collections AS selected_space
         ON selected_space.tenant = e.tenant
        AND selected_space.id = e.collection_id
       JOIN versions AS ver
         ON ver.entry_id = e.id
        AND ver.id = $4
       JOIN captures AS cap
         ON cap.id = ver.capture_id
        AND cap.version_id = ver.id
      WHERE e.tenant = $1
        AND e.id = $3
        AND e.tier = 'knowledge'
        AND e.deleted = FALSE
        AND cap.kind = 'file'
        AND selected_space.deleted = FALSE
        AND selected_space.state = 'active'
        AND ${spaceAccessPredicate("selected_space", "$2", spaceAccessMode(auth))}
        AND ${memoryVisibility}
        AND ${versionVisibility}
        ${delegatedSpace}`,
    params,
  )
  const row = result.rows[0]
  if (row === undefined) return undefined
  const meta = row.meta !== null && typeof row.meta === "object" && !Array.isArray(row.meta)
    ? row.meta as Readonly<Record<string, unknown>>
    : {}
  const text = (value: unknown): string | undefined => typeof value === "string" && value.trim() !== "" ? value : undefined
  const fileName = text(meta["filename"])
  const mediaType = text(meta["mime"])
  const size = meta["size"]
  const sha256 = row.original_sha256 !== null && /^[a-f0-9]{64}$/u.test(row.original_sha256) ? row.original_sha256 : undefined
  return {
    ...(fileName === undefined ? {} : { file_name: fileName }),
    ...(mediaType === undefined ? {} : { media_type: mediaType }),
    ...(typeof size === "number" && Number.isSafeInteger(size) && size >= 0 ? { size_bytes: size } : {}),
    ...(sha256 === undefined ? {} : { sha256 }),
  }
}

export async function cloudEntryWriteReceipt(queryable: Queryable, auth: AuthContext, receipt: EntryReceipt): Promise<EntryWriteReceipt> {
  if (receipt.needs_confirmation) return DuplicateConfirmationReceiptSchema.parse({ status: "needs_confirmation", version_created: false, entry_id: receipt.entry_id, version_id: receipt.version_id, deduplicated_into: receipt.deduplicated_into })
  return receipt.proposal === undefined ? acceptedEntryReceipt(queryable, auth, receipt)
    : SubmittedProposalReceiptSchema.parse({ version_created: false, proposal_id: receipt.proposal.proposal_id, base_version_id: receipt.proposal.base_version_id, proposed_version_id: receipt.proposal.proposed_version_id, entry_id: receipt.entry_id, status: "proposal_submitted", message: "已提交建议", ...(receipt.deduplicated_into === undefined ? {} : { deduplicated_into: receipt.deduplicated_into }) })
}
