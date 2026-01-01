import { createHash } from "node:crypto"

import type { Queryable } from "@mirabase/database"

import type { AuthContext } from "../access/auth/index.js"
import { scopeEngine } from "../access/tenant-scope.js"
import { knowledgeTopicsEnabled } from "../developer-api/knowledge-topics-config.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { entryVisibility } from "../entries/entry-store.js"
import { isPendingVersionStatus } from "../fresh-text/buffer.js"
import {
  ATTENTION_KINDS, KNOWLEDGE_COUNT_CAP, SOURCE_KINDS, cappedCount, evidenceId, foldIndependentSources, hasFigure,
  independentCount, knowledgeItemId, sourceKindOf, statedDateOf, type AttentionKind, type FoldingSource, type SourceKind,
} from "../knowledge/model.js"
import { listTopicsForCaller, readTopicFactIds, type CallerTopics } from "../knowledge/topics/read.js"
import { utcTimestampText } from "../lifecycle/llm-usage-events.js"
import { NODE_PATH_SQL, readEntryPaths } from "../paths/resolve.js"
import { entryIsTaskRecordSql } from "../paths/task-records-sql.js"
import { SYSTEM_ROOT_KEY } from "../paths/normalize.js"
import { distillAvailability, seesDeploymentState, type DistillAvailability } from "./memory-processing.js"
import { directiveMode } from "../memory/capability-switches.js"
import { maskAroundQuote, readDirectivesInSpaces, wholeSentences, type Directive } from "../recall/directive-masking.js"
import { visibleFactRowsSql, type VisibleFactRow } from "./memory-view.js"
import { statementKeySql } from "../memory-model/statement-key.js"

/**
 * Reads of the knowledge layer, phase 1.
 * Nothing is stored and no model is called: every read is computed from rows that already exist.
 *
 * No parallel permission path. Each statement starts from the existing predicates and aggregates only what passed them:
 * entries through `entryVisibility` (the predicate of `GET /v2/entries` and of the fact branch: Space narrowing, read
 * roots, metadata scope, private agent memory), facts through `visibleFactRowsSql` (the predicate of
 * `GET /v2/memories/{id}`), tables through the same entry predicate on the current version. Counts, names and texts are
 * computed after those predicates in the same statement, so nothing the caller cannot read takes a place, changes a
 * number or names a file. Copies are folded only among the sources the caller can read (`foldIndependentSources`).
 *
 * The knowledge view covers documents: files written by path, texts and web pages written through `ingest`. Written
 * memories, conversation batches, files under `/.mirabase/`, task records at any depth (the shared rule of
 * `paths/task-records-sql.ts`, the same one the context pack applies) and private agent memory are not part of it. Facts are the
 * distilled facts of those documents (`origin = document`) in the project memory cell, confirmed or candidate.
 */

/**
 * Statement timeout of the reads that cover a whole Space (documents, fact groups, sheets, the members of a fact).
 * They are bounded by `KNOWLEDGE_COUNT_CAP` rows and take well under a second at the cap; one that runs this long has a
 * bad plan or a starved database, and the request ends with 504 `deadline_exceeded` instead of holding a connection
 * until the pool's own timeout.
 */
export const KNOWLEDGE_STATEMENT_TIMEOUT_MS = 5_000

/** PostgreSQL's code for a statement cancelled by `statement_timeout`. */
const QUERY_CANCELED = "57014"

/**
 * One Space-wide statement on its own connection, with the timeout above and without JIT: these statements pass
 * `jit_above_cost` because of the row-security subplans, and compiling them costs more than running them (measured on a
 * 10,000-document Space: 1.7 s with JIT, 0.45 s without). Both settings are local to the transaction.
 */
async function boundedQuery<Row extends Record<string, unknown>>(engine: Engine, auth: AuthContext, sql: string, params: readonly unknown[]): Promise<readonly Row[]> {
  return bounded(engine, auth, async (tx) => (await tx.query<Row>(sql, [...params])).rows)
}

/**
 * `read` on its own connection with the settings of `boundedQuery`. Exported for the other reads of the knowledge
 * layer that cover a source's whole history; `timeoutMs` is for tests.
 */
export async function bounded<T>(engine: Engine, auth: AuthContext, read: (tx: Queryable) => Promise<T>, timeoutMs = KNOWLEDGE_STATEMENT_TIMEOUT_MS): Promise<T> {
  try {
    return await scopeEngine(engine, auth).db.transaction(async (tx) => {
      await tx.query("SELECT set_config('statement_timeout', $1, TRUE), set_config('jit', 'off', TRUE)", [String(timeoutMs)])
      return read(tx)
    })
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === QUERY_CANCELED) {
      throw new EngineError("deadline_exceeded", 504, "the knowledge read took too long; retry later")
    }
    throw error
  }
}

/** Source types of documents: files by path, and texts and web pages written through `ingest`. */
export const DOCUMENT_SOURCE_TYPES = ["file", "note", "web"] as const

const FACT_STATUSES = ["confirmed", "candidate"] as const

type DocRow = {
  readonly id: string
  readonly source_type: string
  readonly superseded_by: string | null
  readonly memory_exclude: boolean
  readonly current_version_id: string | null
  readonly latest_status: string | null
  readonly latest_at: string | null
  readonly mime: string | null
  readonly sha: string | null
  readonly written_at: string | null
  readonly sheet_count: number | null
  readonly top_name: string | null
  readonly is_file: boolean
  readonly copy_of: string | null
  readonly extracted: boolean
  readonly distill_active: boolean
  readonly distill_last: string | null
  readonly paused_until: string | null
}

export type KnowledgeDoc = DocRow & {
  readonly kind: SourceKind
  /** Whether distillation is expected for this document on this deployment (`reportsMemoryState`). */
  readonly reports: boolean
  readonly extraction: ExtractionState | undefined
}

export type ExtractionState = "extracted" | "pending" | "failed" | "skipped" | "excluded"

/**
 * One statement: the documents of a Space the caller can read, with what the map, the attention list and the folding
 * need. At most `KNOWLEDGE_COUNT_CAP + 1` rows, so counts are exact up to the cap.
 */
async function readDocs(engine: Engine, auth: AuthContext, spaceId: string, entryIds?: readonly string[]): Promise<readonly DocRow[]> {
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const clauses = [
    ...scope.where, "e.deleted = FALSE", `e.collection_id = $${params.push(spaceId)}`,
    `e.source_type = ANY($${params.push([...DOCUMENT_SOURCE_TYPES])}::text[])`, "e.memory_kind IS NULL",
    `node.root_key IS DISTINCT FROM $${params.push(SYSTEM_ROOT_KEY)}`, `NOT ${entryIsTaskRecordSql("e")}`,
    ...(entryIds === undefined ? [] : [`e.id = ANY($${params.push([...entryIds])}::text[])`]),
  ]
  const tenant = `$${params.push(auth.tenant_id)}`
  // Every per-document lookup is a correlated subquery or a LATERAL with an aggregate or a LIMIT, never a plain join:
  // the planner cannot fold those into the join order, so each is one index probe per document whatever it estimates.
  // (As plain joins, the ledger was joined by a sequential scan per document when the row estimate collapsed to 1:
  // 10 s on a 10,000-document Space.)
  const rows = await boundedQuery<DocRow>(engine, auth,
    `/* knowledge-docs */ SELECT e.id, e.source_type, e.superseded_by, e.memory_exclude, e.current_version_id,
            v.status AS latest_status, ${utcTimestampText("v.created_at")} AS latest_at,
            cap.meta ->> 'mime' AS mime, cur.original_sha256 AS sha, ${utcTimestampText("cur.created_at")} AS written_at,
            doc.sheet_count, node.top_name, node.root_key IS NOT NULL AS is_file, first.copy_of,
            COALESCE((SELECT ledger.version_id = e.current_version_id FROM entry_distillations AS ledger
                       WHERE ledger.tenant = e.tenant AND ledger.entry_id = e.id), FALSE) AS extracted,
            COALESCE(distill.active, FALSE) AS distill_active, distill.last AS distill_last,
            (SELECT ${utcTimestampText("max(pause.paused_until)")} FROM tenant_distill_settings AS pause
              WHERE pause.tenant = ${tenant} AND pause.paused_until > now()) AS paused_until
       ${scope.from}
       LEFT JOIN versions AS cur ON cur.id = e.current_version_id
       LEFT JOIN LATERAL (
         SELECT CASE WHEN jsonb_typeof(d.meta -> 'table' -> 'sheets') = 'array' THEN jsonb_array_length(d.meta -> 'table' -> 'sheets') END AS sheet_count
           FROM documents AS d WHERE d.version_id = e.current_version_id ORDER BY d.created_at DESC LIMIT 1
       ) AS doc ON TRUE
       LEFT JOIN LATERAL (
         SELECT COALESCE(top.name_key, n.name_key) AS root_key, top.name AS top_name
           FROM path_nodes AS n LEFT JOIN path_nodes AS top ON top.tenant = n.tenant AND top.id = n.ancestor_ids[1]
          WHERE n.tenant = e.tenant AND n.entry_id = e.id LIMIT 1
       ) AS node ON TRUE
       LEFT JOIN LATERAL (
         SELECT CASE WHEN fcap.provenance -> 'lineage' ->> 'kind' = 'copy' THEN fcap.provenance -> 'lineage' ->> 'entry_id' END AS copy_of
           FROM versions AS fv LEFT JOIN captures AS fcap ON fcap.version_id = fv.id
          WHERE fv.entry_id = e.id ORDER BY fv.created_at, fv.id LIMIT 1
       ) AS first ON TRUE
       LEFT JOIN LATERAL (
         SELECT bool_or(j.status IN ('queued', 'running')) AS active,
                (array_agg(j.status ORDER BY j.updated_at DESC, j.id DESC))[1] AS last
           FROM jobs AS j WHERE j.tenant = e.tenant AND j.entry_id = e.id AND j.stage = 'distill'
       ) AS distill ON TRUE
      WHERE ${clauses.join(" AND ")}
      ORDER BY e.id
      LIMIT ${String(KNOWLEDGE_COUNT_CAP + 1)}`,
    params,
  )
  return rows
}

/** Whether a document of this source type is distilled here, the rule of `reportsMemoryState`. */
function reportsMemory(availability: DistillAvailability, sourceType: string): boolean {
  return sourceType === "file" ? availability.files === true : availability.ingested === true
}

/** The extraction state of one document, with the rules of `memoryProcessingOf` (`memory-processing.ts`). */
function extractionOf(row: DocRow, availability: DistillAvailability): ExtractionState | undefined {
  if (!reportsMemory(availability, row.source_type)) return undefined
  if (row.memory_exclude) return "excluded"
  const settled = !isPendingVersionStatus(row.latest_status) && !row.distill_active
  if (settled && row.extracted) return "extracted"
  if (!settled) return "pending"
  if (row.distill_last === "failed" || row.distill_last === "dead") return "failed"
  if (row.latest_status === "failed" || row.latest_status === "discarded" || row.current_version_id === null) return "skipped"
  return "pending"
}

function docsOf(rows: readonly DocRow[], availability: DistillAvailability): readonly KnowledgeDoc[] {
  return rows.slice(0, KNOWLEDGE_COUNT_CAP).map((row) => ({
    ...row,
    kind: sourceKindOf({ sourceType: row.source_type, mediaType: row.mime, path: null, hasTable: (row.sheet_count ?? 0) > 0 }),
    reports: reportsMemory(availability, row.source_type),
    extraction: extractionOf(row, availability),
  }))
}

function foldingOf(docs: readonly KnowledgeDoc[]): ReadonlyMap<string, string> {
  return foldIndependentSources(docs.map((doc): FoldingSource => ({ id: doc.id, sha: doc.sha, supersededBy: doc.superseded_by, copyOf: doc.copy_of })))
}

/** Groups of byte-identical current versions among the caller's documents, smallest id first. */
function duplicateGroups(docs: readonly KnowledgeDoc[]): readonly (readonly string[])[] {
  const bySha = new Map<string, string[]>()
  for (const doc of docs) if (doc.sha !== null) bySha.set(doc.sha, [...(bySha.get(doc.sha) ?? []), doc.id])
  return [...bySha.values()].filter((ids) => ids.length > 1).map((ids) => ids.toSorted()).toSorted((a, b) => (a[0] ?? "").localeCompare(b[0] ?? ""))
}

function attentionKindsOf(doc: KnowledgeDoc): readonly AttentionKind[] {
  return [
    ...(doc.latest_status === "failed" ? ["failed" as const] : []),
    ...(doc.superseded_by !== null ? ["superseded" as const] : []),
    ...(doc.extraction === "pending" || doc.extraction === "failed" || doc.extraction === "skipped" ? ["not_extracted" as const] : []),
  ]
}

// ── Facts ──────────────────────────────────────────────────────────────────────────────────────────────────────────

type FactGroupRow = {
  readonly statement_key: string
  readonly id: string
  readonly text: string
  readonly kind: string
  readonly status: string
  readonly entry_ids: readonly string[]
  readonly member_ids: readonly string[]
  readonly latest: string
}

/**
 * One statement: the statement groups of document facts the caller can read in the Space (`visibleFactRowsSql`, the
 * fact branch of `GET /v2/memories/{id}`), grouped like `GET /v2/memories` with dreaming on: the same statement in the
 * same cell is one group, represented by its smallest visible id, with the visible members' entries.
 */
async function readFactGroups(engine: Engine, auth: AuthContext, spaceId: string, filter: { readonly q?: string }): Promise<readonly FactGroupRow[]> {
  const params: unknown[] = []
  const visible = visibleFactRowsSql(params, auth, { spaceId })
  const clauses = [
    "vis.cell = 'project'", `vis.status = ANY($${params.push([...FACT_STATUSES])}::text[])`,
    `${documentSourceSql(params, auth, "vis.entry_id")} = ANY($${params.push([...DOCUMENT_SOURCE_TYPES])}::text[])`,
    ...(filter.q === undefined ? [] : [`strpos(lower(vis.text), lower($${params.push(filter.q)})) > 0`]),
  ]
  return boundedQuery<FactGroupRow>(engine, auth,
    `/* knowledge-facts */ WITH vis AS MATERIALIZED (${visible})
     SELECT vis.statement_key, min(vis.id) AS id,
            (array_agg(vis.text ORDER BY vis.id))[1] AS text, (array_agg(vis.kind ORDER BY vis.id))[1] AS kind,
            (array_agg(vis.status ORDER BY vis.id))[1] AS status,
            array_agg(DISTINCT vis.entry_id) AS entry_ids, array_agg(vis.id ORDER BY vis.id) AS member_ids, max(vis.created_text) AS latest
       FROM vis
      WHERE ${clauses.join(" AND ")}
      GROUP BY vis.statement_key
      ORDER BY min(vis.id)
      LIMIT ${String(KNOWLEDGE_COUNT_CAP + 1)}`,
    params,
  )
}

/**
 * The caller's readable document facts of a Space as CTEs for the topic reads (`knowledge/topics/read.ts`): the same
 * predicate and filters as `readFactGroups` (the map's fact count), fenced as MATERIALIZED CTEs for the reason given at
 * `documentSourceSql`. The last CTE is `knowledge_facts (id, entry_id, statement_key)`.
 */
export function knowledgeFactsCte(auth: AuthContext, spaceId: string): (params: unknown[]) => string {
  return (params) => {
    const visible = visibleFactRowsSql(params, auth, { spaceId })
    const clauses = [
      "vis.cell = 'project'", `vis.status = ANY($${params.push([...FACT_STATUSES])}::text[])`,
      `${documentSourceSql(params, auth, "vis.entry_id")} = ANY($${params.push([...DOCUMENT_SOURCE_TYPES])}::text[])`,
    ]
    return `knowledge_visible_facts AS MATERIALIZED (${visible}),
     knowledge_facts AS MATERIALIZED (
       SELECT vis.id, vis.entry_id, vis.statement_key FROM knowledge_visible_facts AS vis WHERE ${clauses.join(" AND ")}
     )`
  }
}

/** The topics this caller may see in a Space (`listTopicsForCaller` with the map's fact predicate). */
export async function topicsForCaller(
  db: Queryable,
  auth: AuthContext,
  spaceId: string,
  options: Omit<Parameters<typeof listTopicsForCaller>[1], "auth" | "spaceId" | "visibleFacts">,
): Promise<CallerTopics> {
  return listTopicsForCaller(db, { ...options, auth, spaceId, visibleFacts: knowledgeFactsCte(auth, spaceId) })
}

/**
 * The source type of the entry a visible fact was distilled from, or NULL when that entry is itself a memory. A scalar
 * subquery on the primary key, and the fact predicate fenced off as a MATERIALIZED CTE where this is used: joined and
 * filtered in one query level, the extra conditions drove the planner's row estimate of the predicate to 1 and it
 * joined three tables by sequential scans per fact (33 s for 10,000 facts; 0.2 s like this). The predicate itself is
 * `visibleFactRowsSql`, unchanged. A task record (`paths/task-records-sql.ts`) has no source type here, so a fact
 * distilled from one is not a document fact: records are written excluded from memory, and this holds if one is not.
 */
function documentSourceSql(params: unknown[], auth: AuthContext, entryId: string): string {
  return `(SELECT src.source_type FROM entries AS src
            WHERE src.tenant = $${params.push(auth.tenant_id)} AND src.id = ${entryId} AND src.memory_kind IS NULL
              AND NOT ${entryIsTaskRecordSql("src")})`
}

type FactDetailRow = VisibleFactRow & {
  readonly occurred_at: string | null
  readonly written_at: string | null
  readonly fact_sources: readonly { readonly rawEventId?: string; readonly quote?: string }[] | null
  readonly ev_entry_id: string | null
  readonly ev_quote_hash: string | null
}

/** One statement: the representatives on a page, re-read through `visibleFactRowsSql` with their quote and dates. */
async function readFactDetails(engine: Engine, auth: AuthContext, spaceId: string, ids: readonly string[]): Promise<ReadonlyMap<string, FactDetailRow>> {
  if (ids.length === 0) return new Map()
  const params: unknown[] = []
  const visible = visibleFactRowsSql(params, auth, { spaceId, memoryIds: ids })
  const tenant = `$${params.push(auth.tenant_id)}`
  const rows = await scopeEngine(engine, auth).db.query<FactDetailRow>(
    `/* knowledge-fact-details */ SELECT vis.*, ${utcTimestampText("src.occurred_at")} AS occurred_at,
            ${utcTimestampText("ver.created_at")} AS written_at, f.sources AS fact_sources, ev.entry_id AS ev_entry_id, ev.quote_hash AS ev_quote_hash
       FROM (${visible}) AS vis
       JOIN entries AS src ON src.tenant = ${tenant} AND src.id = vis.entry_id
       JOIN facts AS f ON f.tenant = src.tenant AND f.id = vis.id
       LEFT JOIN entry_distillations AS ledger ON ledger.tenant = src.tenant AND ledger.entry_id = src.id
       LEFT JOIN versions AS ver ON ver.id = COALESCE(ledger.version_id, src.current_version_id)
       LEFT JOIN LATERAL (
         SELECT p.entry_id, p.quote_hash FROM memory_provenance AS p
          WHERE p.tenant = src.tenant AND p.memory_kind = 'fact' AND p.memory_id = vis.id AND p.entry_id = src.id
            AND p.state IN ('live', 'stale')
          ORDER BY p.state = 'live' DESC, p.byte_start IS NULL, p.created_at LIMIT 1
       ) AS ev ON TRUE`,
    params,
  )
  return new Map(rows.rows.map((row) => [row.id, row]))
}

const QUOTE_CHARS = 120

function quoteOf(row: Pick<FactDetailRow, "fact_sources" | "entry_id">): string | undefined {
  const quote = (row.fact_sources ?? []).find((source) => source.rawEventId === row.entry_id && typeof source.quote === "string" && source.quote !== "")?.quote
  return quote
}

function shortQuote(quote: string): string {
  const chars = [...quote]
  return chars.length <= QUOTE_CHARS ? quote : `${chars.slice(0, QUOTE_CHARS - 1).join("")}…`
}

export type KnowledgeDates = { readonly stated_date?: string; readonly occurred_at?: string; readonly written_at?: string }

/**
 * The three dates kept apart: `stated_date` only when the quote names the day of `valid_from`;
 * `occurred_at` as the caller wrote it; `written_at` when the version was written. Never a single "effective" date.
 */
function datesOf(row: Pick<FactDetailRow, "valid_from" | "occurred_at" | "written_at">, quote: string | undefined): KnowledgeDates {
  const stated = statedDateOf(row.valid_from, quote)
  return {
    ...(stated === undefined ? {} : { stated_date: stated }),
    ...(row.occurred_at === null ? {} : { occurred_at: row.occurred_at }),
    ...(row.written_at === null ? {} : { written_at: row.written_at }),
  }
}

// ── Tables ─────────────────────────────────────────────────────────────────────────────────────────────────────────

type SheetRow = {
  readonly entry_id: string
  readonly version_id: string
  readonly path: string | null
  readonly sheet_name: string | null
  readonly sheet_index: number
  readonly header_row: number | null
  readonly row_count: number
  readonly column_count: number
  readonly columns: readonly string[]
  readonly written_at: string | null
}

/** The tables of these entries in the Space, through the same predicate as the map. */
export async function readKnowledgeTables(engine: Engine, auth: AuthContext, spaceId: string, entryIds: readonly string[]): Promise<readonly KnowledgeTable[]> {
  return entryIds.length === 0 ? [] : (await readSheets(engine, auth, spaceId, entryIds)).map(tableOf)
}

/** One statement: the sheets of the current versions of the caller's documents in the Space, with their paths. */
async function readSheets(engine: Engine, auth: AuthContext, spaceId: string, entryIds?: readonly string[]): Promise<readonly SheetRow[]> {
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const clauses = [
    ...scope.where, "e.deleted = FALSE", `e.collection_id = $${params.push(spaceId)}`,
    `e.source_type = ANY($${params.push([...DOCUMENT_SOURCE_TYPES])}::text[])`, "e.memory_kind IS NULL",
    "COALESCE((sheet.value ->> 'hidden')::boolean, FALSE) = FALSE", `NOT ${entryIsTaskRecordSql("e")}`,
    ...(entryIds === undefined ? [] : [`e.id = ANY($${params.push([...entryIds])}::text[])`]),
  ]
  return boundedQuery<SheetRow>(engine, auth,
    `/* knowledge-sheets */ SELECT e.id AS entry_id, e.current_version_id AS version_id, node.path,
            sheet.value ->> 'name' AS sheet_name, (sheet.value ->> 'index')::int AS sheet_index,
            (sheet.value ->> 'header_row')::int AS header_row, (sheet.value ->> 'row_count')::int AS row_count,
            (sheet.value ->> 'column_count')::int AS column_count,
            ARRAY(SELECT c.value ->> 'name' FROM jsonb_array_elements(COALESCE(sheet.value -> 'columns', '[]'::jsonb)) WITH ORDINALITY AS c(value, position)
                   WHERE c.position <= 8 ORDER BY c.position) AS columns,
            ${utcTimestampText("cur.created_at")} AS written_at
       ${scope.from}
       JOIN versions AS cur ON cur.id = e.current_version_id
       JOIN LATERAL (
         SELECT d.meta -> 'table' -> 'sheets' AS sheets FROM documents AS d
          WHERE d.version_id = e.current_version_id ORDER BY d.created_at DESC LIMIT 1
       ) AS doc ON jsonb_typeof(doc.sheets) = 'array'
       CROSS JOIN LATERAL jsonb_array_elements(doc.sheets) AS sheet(value)
       LEFT JOIN LATERAL (
         SELECT ${NODE_PATH_SQL} AS path,
                COALESCE((SELECT top.name_key FROM path_nodes AS top WHERE top.tenant = n.tenant AND top.id = n.ancestor_ids[1]), n.name_key) AS root_key
           FROM path_nodes AS n WHERE n.tenant = e.tenant AND n.entry_id = e.id LIMIT 1
       ) AS node ON TRUE
      WHERE ${clauses.join(" AND ")} AND node.root_key IS DISTINCT FROM $${params.push(SYSTEM_ROOT_KEY)}
      ORDER BY node.path NULLS LAST, e.id, (sheet.value ->> 'index')::int
      LIMIT ${String(KNOWLEDGE_COUNT_CAP + 1)}`,
    params,
  )
}

export type KnowledgeTable = {
  readonly id: string
  readonly type: "table"
  readonly entry_id: string
  readonly version_id: string
  readonly path?: string
  readonly sheet?: string
  readonly rows: number
  readonly columns: number
  readonly column_names: readonly string[]
  /** False when no header row was detected: the names are column letters. */
  readonly header_detected: boolean
  readonly written_at?: string
}

function tableOf(row: SheetRow): KnowledgeTable {
  const header = row.header_row
  return {
    id: knowledgeItemId({ type: "table", entryId: row.entry_id, sheet: row.sheet_index }), type: "table",
    entry_id: row.entry_id, version_id: row.version_id,
    ...(row.path === null ? {} : { path: row.path }), ...(row.sheet_name === null ? {} : { sheet: row.sheet_name }),
    // Data rows: the header row is not counted.
    rows: Math.max(0, row.row_count - (header === null ? 0 : header)), columns: row.column_count,
    column_names: row.columns, header_detected: header !== null,
    ...(row.written_at === null ? {} : { written_at: row.written_at }),
  }
}

// ── Map ────────────────────────────────────────────────────────────────────────────────────────────────────────────

export type KnowledgeCoverage = {
  /** `on`: this deployment extracts facts. `off` and `unavailable` say the same to different audiences (`forAudience`). */
  readonly extraction: "on" | "off" | "unavailable"
  /** Documents facts should be extracted from (not excluded from memory). */
  readonly sources: number
  readonly extracted: number
  readonly pending: number
  readonly failed: number
  readonly skipped: number
  readonly oldest_pending_at?: string
  /** Only to callers who may see account state, as in `GET /v2/entries/{id}/processing`. */
  readonly paused_until?: string
}

export type KnowledgeMap = {
  readonly space_id: string
  readonly map_id: string
  readonly as_of?: string
  readonly coverage: KnowledgeCoverage
  readonly sources: {
    readonly files: number
    readonly independent: number
    readonly last_written_at?: string
    readonly kinds: Readonly<Partial<Record<SourceKind, number>>>
    readonly folders: readonly { readonly path: string; readonly count: number }[]
  }
  readonly facts: { readonly count: number }
  readonly tables: { readonly count: number; readonly items: readonly KnowledgeTable[] }
  readonly attention: Readonly<Record<"failed" | "duplicate_groups" | "superseded" | "not_extracted", number>>
  /** Only with `MIRABASE_KNOWLEDGE_TOPICS` on: the topics the background grouping found, as this caller may see them. */
  readonly topics?: KnowledgeTopics
  /** Count fields that reached `KNOWLEDGE_COUNT_CAP` and read as the cap. */
  readonly capped?: readonly string[]
  readonly truncated: boolean
}

/**
 * A topic in the map. A topic is a grouping the service computed, and its name is not a statement of any source:
 * `label_source` says where the name comes from, and every rendering marks `model` and `neutral` names as generated.
 */
export type KnowledgeTopic = {
  /** `kt_…`, stable while the topic's core stays. Not a knowledge item id. */
  readonly id: string
  readonly label: string
  /**
   * `model`: generated from the topic's sources; `owner`: set by the Space owner; `neutral`: a stand-in built from
   * the titles this caller can read, given when the caller cannot read every source the stored name was made from.
   */
  readonly label_source: "model" | "owner" | "neutral"
  /** Generated with a `model` label; only with `view=full`. */
  readonly description?: string
  /**
   * What the topic holds that this caller can read: `facts` distinct fact statements (the unit the map's `facts.count`
   * uses), `files` the source files of those facts, `sources` the independent ones among those files.
   */
  readonly facts: number
  readonly sources: number
  readonly files: number
}

export type KnowledgeTopics = { readonly count: number; readonly items: readonly KnowledgeTopic[] }

const MAP_TOPICS = { compact: 8, full: 30 } as const

/**
 * The topics of the map (`MIRABASE_KNOWLEDGE_TOPICS`), or nothing with the switch off: then no statement is sent and
 * the map is byte for byte what it is without topics. Everything about permissions is `listTopicsForCaller`'s: one
 * statement that selects the member facts this caller can read (the map's own fact predicate with the caller's
 * identity: a Space-narrowed key, a member's read root, a key's metadata scope) before it counts or names anything.
 * A topic without a readable fact does not exist here, counts are of readable facts, and a name made from facts the
 * caller cannot all read is replaced. No member ids are read: the map lists topics, not their facts.
 */
async function readMapTopics(engine: Engine, auth: AuthContext, spaceId: string, view: MapView): Promise<KnowledgeTopics | undefined> {
  if (!knowledgeTopicsEnabled(engine.env)) return undefined
  // Generated names and descriptions are document text: a forget request in effect hides the ones it covers (review
  // M2), here for every rendering of the map (the REST map, `INDEX.md`, the MCP map tool, the console).
  const forgotten = directiveMode(engine.env) === "apply" ? await readDirectivesInSpaces(scopeEngine(engine, auth), [spaceId]) : []
  const listed = await bounded(engine, auth, (tx) => topicsForCaller(tx, auth, spaceId, { limit: MAP_TOPICS[view], memberLimit: 0, forgotten }))
  return {
    count: listed.total,
    items: listed.topics.map((topic): KnowledgeTopic => ({
      id: topic.id, label: topic.label, label_source: topic.label_source,
      ...(view === "full" && topic.description !== undefined ? { description: topic.description } : {}),
      facts: topic.facts, sources: topic.sources, files: topic.files,
    })),
  }
}

function coverageOf(docs: readonly KnowledgeDoc[], availability: DistillAvailability, auth: AuthContext): KnowledgeCoverage {
  const expected = docs.filter((doc) => doc.extraction !== undefined && doc.extraction !== "excluded")
  const count = (state: ExtractionState): number => expected.filter((doc) => doc.extraction === state).length
  const pending = expected.filter((doc) => doc.extraction === "pending")
  const oldest = pending.map((doc) => doc.latest_at).filter((at): at is string => at !== null).toSorted()[0]
  const admin = seesDeploymentState(auth)
  const on = availability.enabled && availability.configured && (availability.files === true || availability.ingested === true)
  const paused = admin ? docs.find((doc) => doc.paused_until !== null)?.paused_until ?? undefined : undefined
  return {
    extraction: on ? "on" : admin ? "off" : "unavailable",
    sources: expected.length, extracted: count("extracted"), pending: pending.length, failed: count("failed"), skipped: count("skipped"),
    ...(oldest === undefined ? {} : { oldest_pending_at: oldest }),
    ...(paused === undefined || paused === null ? {} : { paused_until: paused }),
  }
}

export { MAP_DEFAULT_TOKENS, MAP_MAX_TOKENS } from "../knowledge/model.js"
const MAP_TABLES = { compact: 10, full: 50 } as const
const MAP_FOLDERS = { compact: 5, full: 20 } as const

export type MapView = "compact" | "full"

/** The map: what the Space holds, as counts over what the caller can read (§4.2). Three statements. */
export async function readKnowledgeMap(engine: Engine, auth: AuthContext, spaceId: string, view: MapView): Promise<KnowledgeMap> {
  const availability = distillAvailability(engine)
  const [docRows, facts, sheets, topics] = await Promise.all([
    readDocs(engine, auth, spaceId), readFactGroups(engine, auth, spaceId, {}), readSheets(engine, auth, spaceId),
    readMapTopics(engine, auth, spaceId, view),
  ])
  const docs = docsOf(docRows, availability)
  const folded = foldingOf(docs)
  const capped: string[] = []
  const counted = (name: string, value: number): number => {
    const result = cappedCount(value)
    if (result.capped) capped.push(name)
    return result.value
  }
  const kinds: Partial<Record<SourceKind, number>> = {}
  for (const kind of SOURCE_KINDS) {
    const n = docs.filter((doc) => doc.kind === kind).length
    if (n > 0) kinds[kind] = n
  }
  const folders = new Map<string, number>()
  for (const doc of docs) if (doc.top_name !== null) folders.set(doc.top_name, (folders.get(doc.top_name) ?? 0) + 1)
  const lastWritten = docs.map((doc) => doc.written_at).filter((at): at is string => at !== null).toSorted().at(-1)
  const lastFact = facts.map((group) => group.latest).toSorted().at(-1)
  const asOf = [lastWritten, lastFact].filter((at): at is string => at !== undefined).toSorted().at(-1)
  const tables = sheets.slice(0, KNOWLEDGE_COUNT_CAP).map(tableOf)
  const body = {
    space_id: spaceId,
    coverage: coverageOf(docs, availability, auth),
    sources: {
      files: counted("sources.files", docRows.length), independent: independentCount(docs.map((doc) => doc.id), folded),
      ...(lastWritten === undefined ? {} : { last_written_at: lastWritten }),
      kinds,
      folders: [...folders].map(([name, count]) => ({ path: `/${name}`, count }))
        .toSorted((a, b) => b.count - a.count || a.path.localeCompare(b.path)).slice(0, MAP_FOLDERS[view]),
    },
    facts: { count: counted("facts.count", facts.length) },
    tables: { count: counted("tables.count", sheets.length), items: tables.slice(0, MAP_TABLES[view]) },
    attention: {
      failed: docs.filter((doc) => doc.latest_status === "failed").length,
      duplicate_groups: duplicateGroups(docs).length,
      superseded: docs.filter((doc) => doc.superseded_by !== null).length,
      not_extracted: docs.filter((doc) => attentionKindsOf(doc).includes("not_extracted")).length,
    },
    // Last, and absent with the switch off: the digest of a map without topics is what it was before topics.
    ...(topics === undefined ? {} : { topics }),
  }
  return {
    ...body,
    map_id: mapIdOf(body),
    ...(asOf === undefined ? {} : { as_of: asOf }),
    ...(capped.length === 0 ? {} : { capped }),
    truncated: tables.length > MAP_TABLES[view] || folders.size > MAP_FOLDERS[view] || (topics !== undefined && topics.count > topics.items.length),
  }
}

/** Version of a map: a digest of its content, so equal inputs give the same id and the same bytes. */
export function mapIdOf(body: unknown): string {
  return `km1.${createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 24)}`
}

/**
 * The same map with fewer tables, folders or kinds, as a token budget leaves it. Its id is the digest of what is left:
 * `map_id` is the `ETag`, and a caller who holds the cut map and asks again with a larger budget must get the rest,
 * not 304.
 */
export function cutKnowledgeMap(map: KnowledgeMap, cut: Pick<KnowledgeMap, "sources" | "tables" | "topics">): KnowledgeMap {
  const { space_id, coverage, facts, attention } = map
  const topics = cut.topics === undefined ? {} : { topics: cut.topics }
  // The field order of `readKnowledgeMap`'s body: an uncut map digests to the id it already has.
  return { ...map, ...cut, ...topics, map_id: mapIdOf({ space_id, coverage, sources: cut.sources, facts, tables: cut.tables, attention, ...topics }), truncated: true }
}

// ── Items ──────────────────────────────────────────────────────────────────────────────────────────────────────────

export type KnowledgeFactItem = {
  readonly id: string
  readonly type: "fact"
  readonly memory_id: string
  readonly text: string
  readonly kind: string
  readonly status: string
  readonly sources: { readonly files: number; readonly independent: number }
  readonly quote?: string
  readonly dates: KnowledgeDates
  readonly evidence_ref?: string
  /** Only when listing a topic's facts: the readable source files of the statement, at most five. */
  readonly files?: readonly { readonly entry_id: string; readonly path?: string }[]
}

export type KnowledgeAttentionItem = {
  readonly id: string
  readonly type: "attention"
  readonly kind: AttentionKind
  readonly entry_id: string
  readonly path?: string
  /** `duplicate`: the other documents with the same bytes; `superseded`: the document that replaced this one. */
  readonly related?: readonly { readonly entry_id: string; readonly path?: string }[]
  /** `not_extracted`: where extraction stands for this document. */
  readonly extraction?: "pending" | "failed" | "skipped"
  readonly links: { readonly entry: string; readonly processing: string }
}

export type KnowledgeItem = KnowledgeFactItem | KnowledgeTable | KnowledgeAttentionItem

export type ItemsQuery = {
  readonly type: "fact" | "table" | "attention"
  readonly attention?: AttentionKind
  readonly q?: string
  readonly figures?: boolean
  readonly kind?: string
  /** Only the facts of this topic (`kt_…`); an unknown topic, or one the caller has no readable fact of, lists none. */
  readonly topic?: string
  readonly sort: "sources" | "recent"
}

/** Every item of the query in its order; the route pages and budgets them. Facts get their details in `withFactDetails`. */
export async function listKnowledgeItems(engine: Engine, auth: AuthContext, spaceId: string, query: ItemsQuery): Promise<{
  readonly items: readonly KnowledgeItem[] | readonly FactGroup[]
  readonly capped: boolean
}> {
  switch (query.type) {
    case "fact": {
      const [docRows, groups] = await Promise.all([readDocs(engine, auth, spaceId), readFactGroups(engine, auth, spaceId, { ...(query.q === undefined ? {} : { q: query.q }) })])
      const folded = foldingOf(docsOf(docRows, distillAvailability(engine)))
      const inTopic = query.topic === undefined ? undefined
        : new Set(knowledgeTopicsEnabled(engine.env)
          ? await bounded(engine, auth, (tx) => readTopicFactIds(tx, { tenantId: auth.tenant_id, spaceId, topicId: query.topic as string }))
          : [])
      const facts = groups.slice(0, KNOWLEDGE_COUNT_CAP)
        .filter((group) => inTopic === undefined || group.member_ids.some((id) => inTopic.has(id)))
        .filter((group) => (query.figures !== true || hasFigure(group.text)) && (query.kind === undefined || group.kind === query.kind))
        .map((group): FactGroup => ({ ...group, files: group.entry_ids.length, independent: independentCount(group.entry_ids, folded) }))
      const sorted = query.sort === "recent"
        ? facts.toSorted((a, b) => b.latest.localeCompare(a.latest) || a.id.localeCompare(b.id))
        : facts.toSorted((a, b) => b.independent - a.independent || b.files - a.files || a.statement_key.localeCompare(b.statement_key))
      return { items: sorted, capped: groups.length > KNOWLEDGE_COUNT_CAP }
    }
    case "table": {
      const sheets = await readSheets(engine, auth, spaceId)
      const tables = sheets.slice(0, KNOWLEDGE_COUNT_CAP).map(tableOf)
        .filter((table) => query.q === undefined || `${table.path ?? ""} ${table.sheet ?? ""} ${table.column_names.join(" ")}`.toLowerCase().includes(query.q.toLowerCase()))
      return { items: tables, capped: sheets.length > KNOWLEDGE_COUNT_CAP }
    }
    case "attention": {
      const docRows = await readDocs(engine, auth, spaceId)
      const docs = docsOf(docRows, distillAvailability(engine))
      const items = attentionItems(docs, query.attention)
      const paths = await readEntryPaths(scopeEngine(engine, auth).db, auth.tenant_id, [...new Set(items.flatMap((item) => [item.entry_id, ...(item.related ?? []).map((other) => other.entry_id)]))])
      const withPaths = items.map((item) => withAttentionPaths(item, paths))
      return { items: query.q === undefined ? withPaths : withPaths.filter((item) => (item.path ?? "").toLowerCase().includes(query.q?.toLowerCase() ?? "")), capped: docRows.length > KNOWLEDGE_COUNT_CAP }
    }
  }
}

/** Source files listed per fact item of a topic's fact list. */
export const TOPIC_FACT_FILES = 5

export type FactGroup = FactGroupRow & { readonly files: number; readonly independent: number }

function links(entryId: string): KnowledgeAttentionItem["links"] {
  const encoded = encodeURIComponent(entryId)
  return { entry: `/v2/entries/${encoded}`, processing: `/v2/entries/${encoded}/processing` }
}

function attentionItems(docs: readonly KnowledgeDoc[], only: AttentionKind | undefined): readonly KnowledgeAttentionItem[] {
  const visible = new Set(docs.map((doc) => doc.id))
  const items: KnowledgeAttentionItem[] = []
  const wants = (kind: AttentionKind): boolean => only === undefined || only === kind
  for (const doc of docs) {
    for (const kind of attentionKindsOf(doc)) {
      if (!wants(kind)) continue
      items.push({
        id: knowledgeItemId({ type: "attention", kind, entryId: doc.id }), type: "attention", kind, entry_id: doc.id,
        // The replacing document is named only when the caller can read it; otherwise "superseded" stands alone.
        ...(kind === "superseded" && doc.superseded_by !== null && visible.has(doc.superseded_by) ? { related: [{ entry_id: doc.superseded_by }] } : {}),
        ...(kind === "not_extracted" && (doc.extraction === "pending" || doc.extraction === "failed" || doc.extraction === "skipped") ? { extraction: doc.extraction } : {}),
        links: links(doc.id),
      })
    }
  }
  if (wants("duplicate")) {
    for (const group of duplicateGroups(docs)) {
      const [first, ...others] = group
      if (first === undefined) continue
      items.push({
        id: knowledgeItemId({ type: "attention", kind: "duplicate", entryId: first }), type: "attention", kind: "duplicate", entry_id: first,
        related: others.map((entryId) => ({ entry_id: entryId })), links: links(first),
      })
    }
  }
  const order = new Map(ATTENTION_KINDS.map((kind, index) => [kind, index]))
  return items.toSorted((a, b) => (order.get(a.kind) ?? 0) - (order.get(b.kind) ?? 0) || a.entry_id.localeCompare(b.entry_id))
}

function withAttentionPaths(item: KnowledgeAttentionItem, paths: ReadonlyMap<string, { readonly path: string }>): KnowledgeAttentionItem {
  const path = paths.get(item.entry_id)?.path
  return {
    ...item, ...(path === undefined ? {} : { path }),
    ...(item.related === undefined ? {} : {
      related: item.related.map((other) => {
        const otherPath = paths.get(other.entry_id)?.path
        return { entry_id: other.entry_id, ...(otherPath === undefined ? {} : { path: otherPath }) }
      }),
    }),
  }
}

/** The fact items of a page, re-read through the fact predicate. A representative gone since the grouping is dropped. */
export async function withFactDetails(
  engine: Engine, auth: AuthContext, spaceId: string, groups: readonly FactGroup[], options: { readonly files?: boolean } = {},
): Promise<readonly KnowledgeFactItem[]> {
  const details = await readFactDetails(engine, auth, spaceId, groups.map((group) => group.id))
  // The group's entries are its readable members' sources (`readFactGroups`), so their paths are the caller's to see.
  const fileIds = options.files === true ? [...new Set(groups.flatMap((group) => group.entry_ids.toSorted().slice(0, TOPIC_FACT_FILES)))] : []
  const paths = fileIds.length === 0 ? new Map<string, { readonly path: string }>() : await readEntryPaths(scopeEngine(engine, auth).db, auth.tenant_id, fileIds)
  return groups.flatMap((group) => {
    const detail = details.get(group.id)
    if (detail === undefined) return []
    const quote = quoteOf(detail)
    return [{
      id: knowledgeItemId({ type: "fact", memoryId: group.id }), type: "fact" as const, memory_id: group.id, text: detail.text, kind: detail.kind,
      status: detail.status, sources: { files: group.files, independent: group.independent },
      ...(quote === undefined ? {} : { quote: shortQuote(quote) }),
      dates: datesOf(detail, quote),
      ...(detail.ev_entry_id === null || detail.ev_quote_hash === null ? {} : { evidence_ref: evidenceId(detail.ev_entry_id, detail.ev_quote_hash) }),
      ...(options.files === true ? {
        files: group.entry_ids.toSorted().slice(0, TOPIC_FACT_FILES).map((entryId) => {
          const path = paths.get(entryId)?.path
          return { entry_id: entryId, ...(path === undefined ? {} : { path }) }
        }),
      } : {}),
    }]
  })
}

// ── Get ────────────────────────────────────────────────────────────────────────────────────────────────────────────

export type KnowledgeEvidence = {
  readonly evidence_id: string
  readonly entry_id: string
  readonly version_id: string
  readonly path?: string
  readonly quote?: string
  readonly char_start?: number
  readonly char_end?: number
  readonly window_before?: string
  readonly window_after?: string
  /** The quote is not found in the newest version of its source; it stands in the version given. */
  readonly stale: boolean
}

type EvidenceRow = {
  readonly memory_id: string
  readonly entry_id: string
  readonly version_id: string
  readonly quote_hash: string
  readonly state: string
  readonly sources: readonly { readonly rawEventId?: string; readonly quote?: string }[] | null
  /** Code-point offsets of the quote in the cited version, when its byte range lies on character boundaries. */
  readonly char_start: number | null
  readonly char_end: number | null
  /** Base64 of the bytes read before and after the quote (`windowReachBytes` at most), and of the quote when short. */
  readonly before_b64: string | null
  readonly after_b64: string | null
  readonly quoted_b64: string | null
  /** Whether the bytes read stop short of the start or the end of the text. */
  readonly cut_before: boolean | null
  readonly cut_after: boolean | null
  /** When the cited text was written, and the source's own time when it has one (ms). */
  readonly version_ms: number | null
  readonly occurred_ms: number | null
}

export const EVIDENCE_MAX_MEMBERS = 20

export const WINDOW_DEFAULT_CHARS = 300
export const WINDOW_MAX_CHARS = 1000
/**
 * Characters read beyond the window on each side, so that the sentence at the edge of the window is read whole before
 * forget requests are applied to it (`windowsOf`).
 */
const WINDOW_SENTENCE_MARGIN_CHARS = 1000
/** A quote longer than this is not read back from the text; the stored quote stands in for it. */
const QUOTED_MAX_BYTES = 8000

/** Bytes read on each side of a quote for a window of `window` characters: UTF-8 takes at most four per character. */
function windowReachBytes(window: number): number {
  return (window + WINDOW_SENTENCE_MARGIN_CHARS) * 4
}

/**
 * One statement for the group of a fact: the members (same statement, same cell, the caller can read each through
 * `visibleFactRowsSql`), their provenance rows that are live or stale, and with `locate` the place of each quote in the
 * cited version. A held (proposed) version is never read.
 *
 * The text of the cited version never leaves the database (it used to be returned whole for every
 * quote, 4 MB at a time). The statement returns the two code-point offsets and, with `window > 0`, at most
 * `windowReachBytes` bytes on each side of the quote. Nor is the whole text converted: each row
 * converts only the first `byte_end + reach + 1` characters, which hold at least that many bytes, so its work is bounded
 * by where the quote ends, not by the size of the document. Every byte the statement reads lies in that prefix, and
 * the one character past it keeps `cut_after` exact: the prefix is longer than `byte_end + reach` bytes exactly when
 * the text is. Everything that reads the bytes sits in `CASE` arms behind the
 * range check, which PostgreSQL evaluates in order: a byte range that is out of bounds or splits a character gives no
 * offsets instead of an error.
 */
async function readEvidenceRows(
  engine: Engine, auth: AuthContext,
  input: { readonly spaceId: string; readonly statementKey: string; readonly locate: boolean; readonly window: number },
): Promise<readonly EvidenceRow[]> {
  const params: unknown[] = []
  const visible = visibleFactRowsSql(params, auth, { spaceId: input.spaceId })
  const key = `$${params.push(input.statementKey)}`
  const statuses = `$${params.push([...FACT_STATUSES])}::text[]`
  const types = `$${params.push([...DOCUMENT_SOURCE_TYPES])}::text[]`
  const tenant = `$${params.push(auth.tenant_id)}`
  const source = documentSourceSql(params, auth, "vis.entry_id")
  // Bound only when the statement names them: PostgreSQL refuses a parameter it cannot type.
  const reach = input.locate ? `$${params.push(input.window > 0 ? windowReachBytes(input.window) : 0)}::int` : ""
  const quotedMax = input.locate ? `$${params.push(QUOTED_MAX_BYTES)}::int` : ""
  const boundary = (offset: string): string =>
    `CASE WHEN ${offset} < octet_length(doc.bytes) THEN (get_byte(doc.bytes, ${offset}) & 192) <> 128 ELSE TRUE END`
  const located = input.locate
    ? `, CASE WHEN loc.ok THEN char_length(convert_from(substring(doc.bytes FROM 1 FOR p.byte_start), 'UTF8')) END AS char_start,
         CASE WHEN loc.ok THEN char_length(convert_from(substring(doc.bytes FROM 1 FOR p.byte_end), 'UTF8')) END AS char_end,
         CASE WHEN loc.ok AND ${reach} > 0 THEN encode(substring(doc.bytes FROM greatest(0, p.byte_start - ${reach}) + 1 FOR p.byte_start - greatest(0, p.byte_start - ${reach})), 'base64') END AS before_b64,
         CASE WHEN loc.ok AND ${reach} > 0 THEN encode(substring(doc.bytes FROM p.byte_end + 1 FOR ${reach}), 'base64') END AS after_b64,
         CASE WHEN loc.ok AND ${reach} > 0 AND p.byte_end - p.byte_start <= ${quotedMax} THEN encode(substring(doc.bytes FROM p.byte_start + 1 FOR p.byte_end - p.byte_start), 'base64') END AS quoted_b64,
         CASE WHEN loc.ok THEN p.byte_start - ${reach} > 0 END AS cut_before,
         CASE WHEN loc.ok THEN p.byte_end + ${reach} < octet_length(doc.bytes) END AS cut_after,
         (extract(epoch FROM ver.created_at) * 1000)::float8 AS version_ms,
         (SELECT (extract(epoch FROM src.occurred_at) * 1000)::float8 FROM entries AS src WHERE src.tenant = p.tenant AND src.id = p.entry_id) AS occurred_ms`
    : `, NULL::int AS char_start, NULL::int AS char_end, NULL::text AS before_b64, NULL::text AS after_b64, NULL::text AS quoted_b64,
         NULL::boolean AS cut_before, NULL::boolean AS cut_after, NULL::float8 AS version_ms, NULL::float8 AS occurred_ms`
  const joins = input.locate
    ? `LEFT JOIN LATERAL (
         SELECT convert_to(left(d.content, p.byte_end + ${reach} + 1), 'UTF8') AS bytes FROM documents AS d
          WHERE d.version_id = p.version_id AND p.byte_start IS NOT NULL AND p.byte_end IS NOT NULL AND p.byte_end >= 0
          ORDER BY d.created_at DESC LIMIT 1
       ) AS doc ON TRUE
       LEFT JOIN LATERAL (
         SELECT CASE WHEN doc.bytes IS NULL OR p.byte_start < 0 OR p.byte_end < p.byte_start OR p.byte_end > octet_length(doc.bytes) THEN FALSE
                     WHEN ${boundary("p.byte_start")} THEN ${boundary("p.byte_end")}
                     ELSE FALSE END AS ok
       ) AS loc ON TRUE`
    : ""
  return boundedQuery<EvidenceRow>(engine, auth,
    `/* knowledge-evidence */ WITH vis AS MATERIALIZED (${visible}), members AS MATERIALIZED (
       SELECT vis.id, vis.entry_id FROM vis
        WHERE vis.statement_key = ${key} AND vis.cell = 'project' AND vis.status = ANY(${statuses})
          AND ${source} = ANY(${types})
        ORDER BY vis.id LIMIT ${String(EVIDENCE_MAX_MEMBERS)}
     )
     SELECT m.id AS memory_id, p.entry_id, p.version_id, p.quote_hash, p.state, f.sources${located}
       FROM members AS m
       JOIN memory_provenance AS p ON p.tenant = ${tenant} AND p.memory_kind = 'fact' AND p.memory_id = m.id
        AND p.entry_id = m.entry_id AND p.state IN ('live', 'stale')
       JOIN versions AS ver ON ver.id = p.version_id AND ver.entry_id = p.entry_id AND ver.index_state <> 'held'
       JOIN facts AS f ON f.tenant = p.tenant AND f.id = m.id
       ${joins}
      ORDER BY m.id, p.state = 'live' DESC, p.byte_start IS NULL, p.created_at`,
    params,
  )
}

/** UTF-8 text of bytes that may begin or end inside a character: the split character at a cut end is dropped. */
function textOfCutBytes(base64: string, cut: { readonly head: boolean; readonly tail: boolean }): string {
  const bytes = Buffer.from(base64, "base64")
  const continuation = (byte: number | undefined): boolean => byte !== undefined && (byte & 0xc0) === 0x80
  let start = 0
  let end = bytes.length
  if (cut.head) while (start < end && continuation(bytes[start])) start += 1
  if (cut.tail) {
    let lead = end - 1
    while (lead >= start && continuation(bytes[lead])) lead -= 1
    const first = bytes[lead]
    if (first !== undefined && lead >= start) {
      const length = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1
      if (lead + length > end) end = lead
    }
  }
  return bytes.subarray(start, end).toString("utf8")
}

/**
 * The text before and after a quote, `window` characters each, after the forget requests that reach the source
 * (`MIRABASE_MEMORY_DIRECTIVES=apply`). A file is returned as stored when read as a file,
 * but "its passages are still masked in retrieval" (`conversation-masking.ts`), and a window is a passage: without
 * this the sentence a user asked to forget came back next to a fact that survived. Masking judges whole sentences,
 * so with requests in effect a sentence cut off by the edge of what was read is dropped rather than shown in part.
 * The time that decides "written before the request" is the cited version's, or the source's own time when earlier,
 * so a window is masked whenever retrieval would mask the same passage.
 */
function windowsOf(row: EvidenceRow, quote: string | undefined, window: number, directives: readonly Directive[]): { readonly window_before: string; readonly window_after: string } {
  let before = row.before_b64 === null ? "" : textOfCutBytes(row.before_b64, { head: row.cut_before === true, tail: false })
  let after = row.after_b64 === null ? "" : textOfCutBytes(row.after_b64, { head: false, tail: row.cut_after === true })
  const own = directives.filter((directive) => directive.outside?.has(row.entry_id) !== true)
  if (own.length > 0) {
    const times = [row.version_ms, row.occurred_ms].filter((time): time is number => time !== null)
    const quoted = row.quoted_b64 === null ? quote ?? "" : Buffer.from(row.quoted_b64, "base64").toString("utf8")
    const masked = maskAroundQuote({
      before: wholeSentences(before, { leading: row.cut_before === true, trailing: false }), quote: quoted,
      after: wholeSentences(after, { leading: false, trailing: row.cut_after === true }),
    }, own, times.length === 0 ? undefined : Math.min(...times))
    before = masked.before
    after = masked.after
  }
  const beforeChars = [...before]
  return { window_before: beforeChars.slice(Math.max(0, beforeChars.length - window)).join(""), window_after: [...after].slice(0, window).join("") }
}

function evidenceOf(row: EvidenceRow, window: number | undefined, directives: readonly Directive[]): KnowledgeEvidence | undefined {
  const quotes = (row.sources ?? []).filter((source) => source.rawEventId === row.entry_id && typeof source.quote === "string" && source.quote !== "")
  const quote = quotes.find((source) => createHash("sha256").update(source.quote ?? "", "utf8").digest("hex") === row.quote_hash)?.quote
  const base = {
    evidence_id: evidenceId(row.entry_id, row.quote_hash), entry_id: row.entry_id, version_id: row.version_id,
    ...(quote === undefined ? {} : { quote }), stale: row.state === "stale",
  }
  if (row.char_start === null || row.char_end === null) return base
  const place = { ...base, char_start: row.char_start, char_end: row.char_end }
  // No window asked (`window=0`, always so for a console session): no window fields, rather than two empty strings that
  // would read as "the text around the quote is empty".
  return window === undefined || window === 0 ? place : { ...place, ...windowsOf(row, quote, window, directives) }
}

export type KnowledgeFactDetail = KnowledgeFactItem & { readonly evidence?: readonly KnowledgeEvidence[] }

/**
 * A fact item by id: the group it represents (any member id finds it), with `view=evidence` every live or stale quote
 * of the members with its place in the cited version and a window of text around it. 404 when the caller cannot read
 * the fact, or it is not a document fact in the project cell.
 */
export async function readFactItem(
  engine: Engine, auth: AuthContext, memoryId: string, input: { readonly view: "summary" | "evidence"; readonly window: number },
): Promise<{ readonly item: KnowledgeFactDetail; readonly spaceId: string }> {
  const params: unknown[] = []
  const visible = visibleFactRowsSql(params, auth, { memoryIds: [memoryId] })
  const tenant = `$${params.push(auth.tenant_id)}`
  const own = (await scopeEngine(engine, auth).db.query<VisibleFactRow>(
    `/* knowledge-fact */ SELECT vis.* FROM (${visible}) AS vis
       JOIN entries AS src ON src.tenant = ${tenant} AND src.id = vis.entry_id
      WHERE vis.cell = 'project' AND vis.status = ANY($${params.push([...FACT_STATUSES])}::text[])
        AND src.source_type = ANY($${params.push([...DOCUMENT_SOURCE_TYPES])}::text[]) AND src.memory_kind IS NULL
        AND NOT ${entryIsTaskRecordSql("src")}`,
    params,
  )).rows[0]
  if (own === undefined || own.space_id === null) throw itemNotFound()
  const spaceId = own.space_id
  const [rows, docRows] = await Promise.all([
    readEvidenceRows(engine, auth, { spaceId, statementKey: own.statement_key, locate: input.view === "evidence", window: input.window }),
    readDocs(engine, auth, spaceId),
  ])
  const memberIds = [...new Set(rows.map((row) => row.memory_id))]
  const representative = memberIds.toSorted()[0] ?? own.id
  const folded = foldingOf(docsOf(docRows, distillAvailability(engine)))
  const entryIds = [...new Set(rows.map((row) => row.entry_id))]
  const groups: FactGroup[] = [{
    statement_key: own.statement_key, id: representative, text: own.text, kind: own.kind, status: own.status,
    entry_ids: entryIds.length === 0 ? [own.entry_id ?? ""] : entryIds, member_ids: memberIds, latest: own.created_text,
    files: Math.max(1, entryIds.length), independent: Math.max(1, independentCount(entryIds, folded)),
  }]
  const [item] = await withFactDetails(engine, auth, spaceId, groups)
  if (item === undefined) throw itemNotFound()
  if (input.view === "summary") return { item, spaceId }
  const paths = await readEntryPaths(scopeEngine(engine, auth).db, auth.tenant_id, entryIds)
  // Forget requests of this Space, with the sources each one does not reach: read only when a window of text is returned.
  const directives = input.window > 0 && directiveMode(engine.env) === "apply" && rows.some((row) => row.before_b64 !== null || row.after_b64 !== null)
    ? await readDirectivesInSpaces(scopeEngine(engine, auth), [spaceId], entryIds)
    : []
  const seen = new Set<string>()
  const evidence = rows.flatMap((row) => {
    const found = evidenceOf(row, input.window, directives)
    if (found === undefined || seen.has(found.evidence_id)) return []
    seen.add(found.evidence_id)
    const path = paths.get(row.entry_id)?.path
    return [{ ...found, ...(path === undefined ? {} : { path }) }]
  })
  return { item: { ...item, evidence }, spaceId }
}

/** The documents of a Space with only `entryIds`, through the same predicate as the map. */
export async function readKnowledgeDocs(engine: Engine, auth: AuthContext, spaceId: string, entryIds: readonly string[]): Promise<readonly KnowledgeDoc[]> {
  return docsOf(await readDocs(engine, auth, spaceId, entryIds), distillAvailability(engine))
}

/** A table item: the sheet of the current version of a document the caller can read. */
export async function readTableItem(engine: Engine, auth: AuthContext, spaceId: string, entryId: string, sheet: number): Promise<KnowledgeTable> {
  const found = (await readSheets(engine, auth, spaceId, [entryId])).find((row) => row.sheet_index === sheet)
  if (found === undefined) throw itemNotFound()
  return tableOf(found)
}

/** An attention item by id: the current state of that document, or 404 when it no longer needs attention. */
export async function readAttentionItem(engine: Engine, auth: AuthContext, spaceId: string, kind: AttentionKind, entryId: string): Promise<KnowledgeAttentionItem> {
  const docs = docsOf(await readDocs(engine, auth, spaceId), distillAvailability(engine))
  const item = attentionItems(docs, kind).find((candidate) => candidate.entry_id === entryId)
  if (item === undefined) throw itemNotFound()
  const paths = await readEntryPaths(scopeEngine(engine, auth).db, auth.tenant_id, [item.entry_id, ...(item.related ?? []).map((other) => other.entry_id)])
  return withAttentionPaths(item, paths)
}

/** The Space of an entry the caller can read as a document, or 404. */
export async function documentSpaceOf(engine: Engine, auth: AuthContext, entryId: string): Promise<string> {
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const row = (await scopeEngine(engine, auth).db.query<{ readonly space_id: string }>(
    `/* knowledge-entry */ SELECT e.collection_id AS space_id ${scope.from}
      WHERE ${[...scope.where, "e.deleted = FALSE", `e.id = $${params.push(entryId)}`,
        `e.source_type = ANY($${params.push([...DOCUMENT_SOURCE_TYPES])}::text[])`, "e.memory_kind IS NULL"].join(" AND ")}`,
    params,
  )).rows[0]
  if (row === undefined) throw itemNotFound()
  return row.space_id
}

export function itemNotFound(): EngineError {
  return new EngineError("not_found", 404, "Knowledge item not found", "item_id")
}

// ── Context pack ───────────────────────────────────────────────────────────────────────────────────────────────────

/** Most statement-group members read per context request; a statement in more files counts up to this many. */
const CONTEXT_MEMBERS_MAX = 400

type ContextFactRow = { readonly id: string; readonly entry_id: string; readonly space_id: string | null; readonly statement_key: string; readonly fact_sources: unknown }
type ContextMemberRow = { readonly id: string; readonly entry_id: string; readonly space_id: string | null; readonly statement_key: string }

/**
 * The knowledge items behind the distilled facts a context pack carries (`MIRABASE_CONTEXT_KNOWLEDGE`,
 * `recall/context-router/knowledge-facts.ts`): of `facts`, the document facts of the project cell the caller can read
 * (the predicate of `GET /v2/knowledge/items/{id}`), each with its quotes from the entry it was distilled from and the
 * files and independent sources of its statement group, counted over what the caller can read, as the item read counts
 * them. A fact that is not a document fact, or not readable, is absent.
 *
 * Three statements on one connection plus one document read per Space, all bounded by the ids of the pack: the facts
 * themselves; the facts of the same Spaces whose statement key matches (a narrow prefilter on the facts table, then the
 * fact predicate on those ids, so a member the caller cannot read is not counted); and the folding inputs of the
 * members' documents (`readKnowledgeDocs`, the map's predicate).
 */
export async function readContextKnowledgeFacts(
  engine: Engine, auth: AuthContext, facts: readonly { readonly factId: string; readonly entryId: string }[],
): Promise<ReadonlyMap<string, { readonly quotes: readonly string[]; readonly files: number; readonly independent: number }>> {
  const ids = [...new Set(facts.map((fact) => fact.factId))]
  if (ids.length === 0) return new Map()
  const documentFilter = (params: unknown[], alias: string): string => [
    `${alias}.cell = 'project'`, `${alias}.status = ANY($${params.push([...FACT_STATUSES])}::text[])`,
    `${documentSourceSql(params, auth, `${alias}.entry_id`)} = ANY($${params.push([...DOCUMENT_SOURCE_TYPES])}::text[])`,
  ].join(" AND ")
  const { own, members } = await bounded(engine, auth, async (tx) => {
    const ownParams: unknown[] = []
    const ownVisible = visibleFactRowsSql(ownParams, auth, { memoryIds: ids })
    const ownWhere = documentFilter(ownParams, "vis")
    const tenant = `$${ownParams.push(auth.tenant_id)}`
    const own = (await tx.query<ContextFactRow>(
      `/* context-knowledge-facts */ WITH vis AS MATERIALIZED (${ownVisible})
       SELECT vis.id, vis.entry_id, vis.space_id, vis.statement_key, f.sources AS fact_sources
         FROM vis JOIN facts AS f ON f.tenant = ${tenant} AND f.id = vis.id
        WHERE ${ownWhere}`,
      ownParams,
    )).rows.filter((row) => row.space_id !== null)
    if (own.length === 0) return { own, members: [] as readonly ContextMemberRow[] }
    const candidates = (await tx.query<{ readonly id: string }>(
      `/* context-knowledge-members */ SELECT f.id FROM facts AS f
         JOIN entries AS e ON e.tenant = f.tenant AND e.id = split_part(f.id, ':', 2)
        WHERE f.tenant = $1 AND e.collection_id = ANY($2::text[]) AND e.deleted = FALSE AND f.status <> 'deleted'
          AND ${statementKeySql("f.statement")} = ANY($3::text[])
        ORDER BY f.id LIMIT ${String(CONTEXT_MEMBERS_MAX)}`,
      [auth.tenant_id, [...new Set(own.flatMap((row) => row.space_id ?? []))], [...new Set(own.map((row) => row.statement_key))]],
    )).rows.map((row) => row.id)
    const memberParams: unknown[] = []
    const memberVisible = visibleFactRowsSql(memberParams, auth, { memoryIds: [...new Set([...candidates, ...own.map((row) => row.id)])] })
    const memberWhere = documentFilter(memberParams, "vis")
    const members = (await tx.query<ContextMemberRow>(
      `/* context-knowledge-group */ WITH vis AS MATERIALIZED (${memberVisible})
       SELECT vis.id, vis.entry_id, vis.space_id, vis.statement_key FROM vis WHERE ${memberWhere}`,
      memberParams,
    )).rows
    return { own, members }
  })
  if (own.length === 0) return new Map()
  const groupKey = (row: { readonly space_id: string | null; readonly statement_key: string }): string => `${row.space_id ?? ""}\0${row.statement_key}`
  const groups = new Map<string, Set<string>>()
  for (const row of members) groups.set(groupKey(row), (groups.get(groupKey(row)) ?? new Set<string>()).add(row.entry_id))
  // Folding only matters for a statement in more than one file: one file is one independent source.
  const bySpace = new Map<string, Set<string>>()
  for (const row of own) {
    const members = groups.get(groupKey(row))
    if (members === undefined || members.size < 2) continue
    const space = row.space_id ?? ""
    for (const entryId of members) bySpace.set(space, (bySpace.get(space) ?? new Set<string>()).add(entryId))
  }
  const folded = new Map<string, ReadonlyMap<string, string>>()
  for (const [spaceId, entryIds] of bySpace) folded.set(spaceId, foldingOf(await readKnowledgeDocs(engine, auth, spaceId, [...entryIds])))
  const quotesOf = (sources: unknown, entryId: string): readonly string[] => (Array.isArray(sources) ? sources : []).flatMap((source: unknown) => {
    if (typeof source !== "object" || source === null) return []
    const { rawEventId, quote } = source as { readonly rawEventId?: unknown; readonly quote?: unknown }
    return rawEventId === entryId && typeof quote === "string" && quote.trim() !== "" ? [quote] : []
  })
  const wanted = new Map(facts.map((fact) => [fact.factId, fact.entryId]))
  return new Map(own.flatMap((row) => {
    if (wanted.get(row.id) !== row.entry_id) return []
    const quotes = quotesOf(row.fact_sources, row.entry_id)
    if (quotes.length === 0) return []
    const entryIds = [...(groups.get(groupKey(row)) ?? new Set([row.entry_id]))]
    return [[row.id, {
      quotes,
      files: Math.max(1, entryIds.length),
      independent: Math.max(1, independentCount(entryIds, folded.get(row.space_id ?? "") ?? new Map<string, string>())),
    }] as const]
  }))
}
