import type { Queryable } from "@mirabase/database"

import {
  accountMemorySourceEntryIds, authorizeAccountMemory, liveMemorySourcesPredicate, requireAccountOwner,
} from "../memory-store/store.js"
import { readAccountMemory } from "../memory-store/service.js"
import { attributeSuccessorsOf } from "../consolidation/attribute-revision.js"
import { CANDIDATE_REVIEW_STATE, DISTILLED_FACT_ID_PREFIX, EDIT_SUPERSEDE_SUFFIX, liveFactSql } from "../consolidation/entry-distillation.js"
import { entryCellSql } from "../dreaming/cells.js"
import { dormantMarkSql, readDormantMarks } from "../dreaming/marks.js"
import type { Engine } from "../engine.js"
import { AGENT_CONVERSATION_SOURCE_TYPE } from "../entries/source-types.js"
import { DIRECTIVE_KIND } from "../memory/directive-guard.js"
import { EngineError } from "../engine-error.js"
import { decodeUsageCursor, encodeUsageCursor, utcTimestampText } from "../lifecycle/llm-usage-events.js"
import type { MemoryFactInput } from "../memory-model/facts.js"
import { statementKeySql } from "../memory-model/statement-key.js"
import type { AuthContext } from "../access/auth/index.js"
import {
  DeveloperMemorySchema, memoryNotFound, memoryTargetOf, mergeLinkStepSql, SUPERSEDED_CANDIDATE_STATE_PREFIX, SUPERSEDED_STATE_PREFIX,
  type DeveloperMemory, type MemoryTarget,
} from "./memory-governance.js"
import { queryError } from "./resources/developer-page.js"
import { entryVisibility } from "../entries/entry-store.js"
import { authContentNarrowed } from "../access/space-access.js"
import { TENANT_ADMIN_ROLE } from "./api-key-service.js"
import { scopeEngine } from "../access/tenant-scope.js"
import { forgetHolderIdSql, forgottenByOf, forgottenOwnSql, forgottenWithAnotherSql, withdrawnAtUserRequestSql } from "../memory/provenance.js"
import { trashedAtSql } from "../paths/as-of.js"
import { versionAtSql } from "../entries/as-of.js"
import { assertWithinPathHistory, asOfOutOfRange, type AsOf } from "./as-of.js"

/**
 * Reads for `/v2/memories`: three sources in one shape, not a new table.
 *
 * - Account memories: `account_memory_items`, visible only to their owner and subject to `liveMemorySourcesPredicate`.
 * - Memory entries: entries with `memory_kind`; whoever can see the entry can see the memory.
 * - Distilled facts: `facts`, with the visibility of their source entry. The ledger (`entry_distillations.fact_ids`)
 *   decides what is a current conclusion; correction and rejection take a fact out of the ledger and keep it in history
 *   through `review_state`. The id contains the source entry.
 *
 * One SQL statement reads everything, so text and permissions are judged in the same snapshot. Times stay text
 * throughout: cursors never pass through a JS Date, which would lose microseconds.
 */
export type MemoryStatus = DeveloperMemory["status"]
export type MemoryScope = DeveloperMemory["scope"]

export type MemoryListQuery = {
  readonly limit: number
  readonly cursor?: string
  readonly scope?: MemoryScope
  readonly spaceId?: string
  readonly status?: MemoryStatus
  /** Only this kind (`preference`, `decision`, `event`, …). Compared verbatim; an unknown kind yields an empty list. */
  readonly kind?: string
  /**
   * Only memories from this entry: the memory entry itself or facts distilled from it. An invisible entry yields the
   * same empty list as one without memories.
   */
  readonly entryId?: string
  /**
   * Only memories whose text contains this string (case-insensitive literal match, not semantic search; for that use
   * `search` with `include: ["memory"]`).
   */
  readonly q?: string
  /**
   * With dreaming enabled, groups distilled facts: visible facts with the same Space, cell, statement
   * (`statementKeySql`) and status are listed as one row whose `id` is the smallest visible id and whose `sources`
   * lists the visible members. Pagination is over groups. When off, the SQL is unchanged.
   */
  readonly grouped?: boolean
  /**
   * The memories as they stood at this moment (see `MemoryAsOf`). Account memories are left out: their changes carry
   * no time, so their earlier state cannot be told.
   */
  readonly asOf?: AsOf
}

/**
 * Reading memories at an earlier moment. It is a filter and a relabelling over the rows these reads return without it,
 * never a wider set: a forgotten memory is gone from the tables, and one retired because its source was edited,
 * excluded or withdrawn at the user's request is not returned today and so not at any moment either.
 *
 * - Recorded by then: `created_at` is not later than the moment.
 * - Its source was not in the trash then (`trashedAtSql`, from the change feed).
 * - Status at the moment: a distilled fact closed since (rejected, corrected, merged away) reads as it was before the
 *   closing, which is when its provenance rows were retired (`memory_provenance.state_changed_at`); a memory entry
 *   superseded since reads as confirmed. A candidate confirmed since reads as confirmed: reviews carry no time.
 * - Text of a memory entry: its version at the moment.
 * - `valid_to` and `replaced_by` only say what was known then (`withRevisions`).
 *
 * `moment` is the positional parameter of the moment and `trashed` the name of the CTE holding the entries that were
 * in the trash then.
 */
type MemoryAsOf = { readonly moment: string; readonly trashed: string }

const AS_OF_TRASHED_CTE = "as_of_trashed"

function memoryAsOf(params: unknown[], asOf: AsOf | undefined): MemoryAsOf | undefined {
  return asOf === undefined ? undefined : { moment: `$${String(params.push(asOf.text))}`, trashed: AS_OF_TRASHED_CTE }
}

/**
 * The trash scan reads change events; `only` keeps it to the Space or the facts the request is about instead of the
 * whole tenant.
 */
function asOfCtes(
  params: unknown[],
  auth: AuthContext,
  at: MemoryAsOf | undefined,
  only: { readonly spaceId?: string | undefined; readonly factIds?: readonly string[] | undefined; readonly entryId?: string | undefined } = {},
): readonly string[] {
  if (at === undefined) return []
  const tenant = `$${String(params.push(auth.tenant_id))}`
  const narrowed = {
    ...(only.spaceId === undefined ? {} : { spaceIds: `$${String(params.push([only.spaceId]))}` }),
    ...(only.factIds === undefined ? {} : { factIds: `$${String(params.push([...only.factIds]))}` }),
    ...(only.entryId === undefined ? {} : { entryIds: `$${String(params.push([only.entryId]))}` }),
  }
  return [`${at.trashed} AS MATERIALIZED (${trashedAtSql(tenant, at.moment, narrowed)})`]
}

function asOfEntryClauses(at: MemoryAsOf | undefined, createdAt: string): readonly string[] {
  return at === undefined ? [] : [
    `${createdAt} <= ${at.moment}::timestamptz`,
    `NOT EXISTS (SELECT 1 FROM ${at.trashed} AS gone WHERE gone.entry_id = e.id)`,
  ]
}

/**
 * Memory history is on record from the provenance ledger (migration 0137) on: for facts closed before it, the ledger
 * holds the time of its backfill, not of the closing. A moment before the ledger's first row is refused when the
 * tenant had facts before it. The moment must also lie within the change feed's retention, which decides the trash
 * state.
 */
export async function assertWithinMemoryHistory(db: Queryable, auth: AuthContext, asOf: AsOf): Promise<void> {
  assertWithinPathHistory(asOf)
  const row = (await db.query<{ readonly started: string | null; readonly earlier: boolean }>(
    `SELECT ${utcTimestampText("ledger.started")} AS started,
            EXISTS (SELECT 1 FROM facts f WHERE f.tenant = $1 AND f.created_at < ledger.started - interval '1 minute') AS earlier
       FROM (SELECT min(created_at) AS started FROM memory_provenance WHERE tenant = $1) AS ledger`,
    [auth.tenant_id],
  )).rows[0]
  if (row?.started == null || !row.earlier) return
  if (asOf.at.getTime() < new Date(row.started).getTime()) {
    // The start itself is a fact about the whole tenant and is not put in the message.
    throw asOfOutOfRange("as_of is earlier than the history of memories on record")
  }
}

type MemoryRow = {
  readonly id: string
  readonly entry_id: string | null
  readonly space_id: string | null
  readonly scope: MemoryScope
  readonly kind: string
  readonly status: MemoryStatus
  readonly text: string
  readonly pinned: boolean
  readonly supersedes: string | null
  readonly valid_from: string | null
  readonly valid_to: string | null
  readonly created_at: string
  readonly updated_at: string
}

const OUTPUT_COLUMNS = `id, entry_id, space_id, scope, kind, status, text, pinned, supersedes,
  ${utcTimestampText("valid_from")} AS valid_from, ${utcTimestampText("valid_to")} AS valid_to,
  ${utcTimestampText("created_at")} AS created_text, ${utcTimestampText("updated_at")} AS updated_text`

/** Extra column in the list of forgotten memories. */
const FORGOTTEN_OUTPUT_COLUMNS = `${OUTPUT_COLUMNS}, ${utcTimestampText("forgotten_at")} AS forgotten_text, forgotten_reason`

/** Extra column when grouping: the members in ascending id order, present only for distilled facts. */
const GROUPED_OUTPUT_COLUMNS = `${OUTPUT_COLUMNS}, sources`

/**
 * The thirteen columns of one branch. When grouping, other sources get an empty `sources` because `UNION ALL` needs
 * equal column counts.
 */
const BRANCH_COLUMNS = "id, entry_id, space_id, scope, kind, status, text, pinned, supersedes, valid_from, valid_to, created_at, updated_at"

export type MemorySource = { readonly memory_id: string; readonly entry_id: string }

type OutputRow = Omit<MemoryRow, "created_at" | "updated_at"> & {
  readonly created_text: string
  readonly updated_text: string
  /** Only in the list of forgotten memories. */
  readonly forgotten_text?: string | null
  /** Only in the list of forgotten memories: the `reason` of its own `forgotten` row (`forgottenByOf`). */
  readonly forgotten_reason?: string | null
  readonly sources?: readonly MemorySource[] | null
}

/**
 * Only the owner in person gets the account branch. Other identities simply lack it in lists; asking for it explicitly
 * is 403.
 */
function mayListAccount(auth: AuthContext): boolean {
  return !authContentNarrowed(auth) && !auth.roles.includes("agent")
}

function accountBranch(params: unknown[], auth: AuthContext, memoryId: string | undefined): string {
  const tenant = `$${params.push(auth.tenant_id)}`
  const principal = `$${params.push(auth.principal_id)}`
  return `SELECT m.id, m.entry_id, NULL::text AS space_id, 'account' AS scope, m.kind,
      CASE WHEN m.status = 'candidate' THEN 'candidate' WHEN m.status = 'rejected' THEN 'rejected'
           WHEN m.superseded_by IS NOT NULL THEN 'superseded' ELSE 'confirmed' END AS status,
      CASE WHEN m.status = 'active' THEN f.statement ELSE candidate.content END AS text,
      FALSE AS pinned, m.supersedes_id AS supersedes,
      COALESCE(c.valid_from, m.valid_from) AS valid_from,
      CASE WHEN m.status = 'active' THEN c.valid_to ELSE m.valid_to END AS valid_to,
      m.created_at, m.updated_at
    FROM account_memory_items m
    LEFT JOIN facts f ON f.tenant = m.tenant AND f.id = m.fact_id
    LEFT JOIN claims c ON c.tenant = m.tenant AND c.id = m.claim_id
    LEFT JOIN entries e ON e.tenant = m.tenant AND e.id = m.entry_id
    LEFT JOIN memory_candidates candidate ON candidate.tenant = m.tenant AND candidate.id = m.candidate_id
    WHERE m.tenant = ${tenant} AND m.principal_id = ${principal} AND m.status <> 'forgotten'
      AND (m.status <> 'active' OR (f.id IS NOT NULL AND c.id IS NOT NULL AND e.deleted = FALSE))
      AND ${liveMemorySourcesPredicate("m", principal)}
      ${memoryId === undefined ? "" : `AND m.id = $${params.push(memoryId)}`}`
}

/** Agent profiles have `memory_scope` but are not memories, and account memory evidence is not on `tier=knowledge`. */
export function entryScopeClauses(params: unknown[], spaceId: string | undefined): readonly string[] {
  return [
    "e.deleted = FALSE", "e.source_type <> 'agent_profile'",
    ...(spaceId === undefined ? [] : [`e.collection_id = $${params.push(spaceId)}`]),
  ]
}

const SCOPE_SQL = "CASE WHEN e.memory_scope IS NULL OR e.memory_scope = 'project' THEN 'project' ELSE 'agent' END"

/**
 * Until processing finishes there is no `documents` row and the text is in the fresh buffer (`writeMemoryEntry`). An
 * entry with neither is not readable.
 */
function entryBranch(params: unknown[], auth: AuthContext, input: {
  readonly memoryId?: string | undefined; readonly spaceId?: string | undefined; readonly at?: MemoryAsOf | undefined
  /**
   * Instead of the memories in effect, the forgotten ones: memory entries in the trash (`memory-forgetting.ts`), read as
   * `forgotten`. One hidden together with a newer wording is not listed on its own; it comes back with that one.
   */
  readonly forgotten?: boolean
}): string {
  const scope = entryVisibility(params, auth)
  const { at } = input
  const present = input.forgotten === true
    ? entryScopeClauses(params, input.spaceId).map((clause) => clause === "e.deleted = FALSE"
      ? `e.deleted = TRUE AND e.deletion_mode IS NOT DISTINCT FROM 'delete'
         AND EXISTS (SELECT 1 FROM memory_relations own WHERE ${forgottenOwnSql("own", "e")}) AND NOT ${forgottenWithAnotherSql("e")}`
      : clause)
    : entryScopeClauses(params, input.spaceId)
  const clauses = [
    ...scope.where, "e.memory_kind IS NOT NULL", ...present,
    ...(input.memoryId === undefined ? [] : [`e.id = $${params.push(input.memoryId)}`]),
    ...asOfEntryClauses(at, "e.created_at"),
  ]
  // At a moment: superseded only if the replacement had been written by then, and the text of the version of then (the
  // fresh buffer holds the latest version only).
  const superseded = at === undefined ? "e.superseded_by IS NOT NULL" : `closing.created_at <= ${at.moment}::timestamptz`
  const document = at === undefined
    ? `SELECT d.content FROM documents d
       WHERE d.version_id IN (e.latest_version_id, e.current_version_id)
       ORDER BY d.version_id = e.latest_version_id DESC, d.created_at DESC LIMIT 1`
    : `SELECT d.content, d.version_id FROM documents d
       WHERE d.version_id = ${versionAtSql("e", at.moment)}
       ORDER BY d.created_at DESC LIMIT 1`
  const text = at === undefined ? "COALESCE(doc.content, fresh.text)"
    : `COALESCE(doc.content, CASE WHEN ${versionAtSql("e", at.moment)} = e.latest_version_id THEN fresh.text END)`
  return `SELECT e.id, e.id AS entry_id, e.collection_id AS space_id, ${SCOPE_SQL} AS scope,
      COALESCE(${memoryEntryFactKindSql("e")}, e.memory_kind) AS kind,
      ${input.forgotten === true ? "'forgotten'" : `CASE WHEN ${superseded} THEN 'superseded' ELSE 'confirmed' END`} AS status,
      ${text} AS text, e.memory_pinned AS pinned,
      COALESCE((SELECT min(prior.id) FROM entries prior WHERE prior.tenant = e.tenant AND prior.superseded_by = e.id),
               corrected.fact_id) AS supersedes,
      e.created_at AS valid_from, ${at === undefined ? "closing.created_at" : `CASE WHEN ${superseded} THEN closing.created_at END`} AS valid_to, e.created_at, e.updated_at
    ${scope.from}
    LEFT JOIN LATERAL (
      ${document}
    ) AS doc ON TRUE
    LEFT JOIN entry_fresh_text fresh ON fresh.tenant = e.tenant AND fresh.entry_id = e.id
    LEFT JOIN entries closing ON closing.tenant = e.tenant AND closing.id = e.superseded_by
    LEFT JOIN corrected ON corrected.entry_id = e.id
    WHERE ${clauses.join(" AND ")}`
}

type FactBranchInput = {
  readonly memoryId?: string | undefined
  /** Fetches a batch of ids at once (the facts behind retrieval hits). */
  readonly memoryIds?: readonly string[]
  readonly spaceId?: string | undefined
  /** Adds the `cell` and `statement_key` columns used for grouping. */
  readonly grouping?: boolean
  /** Excludes facts under an effective dormant mark (`RECENT.md`). */
  readonly excludeDormant?: boolean
  /**
   * Only facts written within the window (`RECENT.md`). Filtered before grouping, so groups and their representatives
   * contain only members inside the window.
   */
  readonly createdWithin?: string
  /** Reads the facts as they stood at a moment. The admission clause is unchanged; this only narrows and relabels. */
  readonly at?: MemoryAsOf | undefined
}

/**
 * A fact that is closed now (rejected, corrected, merged away) but was still open at the moment: every provenance row
 * it has is retired, and the last of them was retired after the moment. A closed fact without rows, or whose rows were
 * retired by then, was already closed.
 */
function openAtSql(at: MemoryAsOf): string {
  return `(closure.retired_all IS TRUE AND closure.ended_at > ${at.moment}::timestamptz)`
}

function factBranch(params: unknown[], auth: AuthContext, input: FactBranchInput): string {
  const scope = entryVisibility(params, auth)
  const { at } = input
  const clauses = [
    ...scope.where, ...entryScopeClauses(params, input.spaceId),
    `(f.id = ANY(ledger.fact_ids) AND ${liveFactSql("f")}
      OR f.review_state = 'rejected'
      OR f.review_state LIKE '${SUPERSEDED_STATE_PREFIX}%' OR f.review_state LIKE '${SUPERSEDED_CANDIDATE_STATE_PREFIX}%')`,
    // A request to forget covers facts on record that are not in effect too (a candidate, a fact corrected or rejected
    // before the request, the older wording a covered fact replaced): `directive-retirement.ts` marks their rows, and no
    // read returns them, now or at any moment, until the request is undone. A fact in effect is never `deleted`.
    `NOT (f.status = 'deleted' AND ${withdrawnAtUserRequestSql("f")})`,
    ...(input.excludeDormant === true ? [`NOT ${dormantMarkSql("f", "ledger")}`] : []),
    ...(input.createdWithin === undefined ? [] : [`f.created_at > now() - ${input.createdWithin}`]),
    ...asOfEntryClauses(at, "f.created_at"),
    ...(at === undefined ? [] : [
      // The row keeps its id and `created_at` when a later distillation rewrites the statement under the same id, so
      // "recorded by then" alone could return wording of later. A rewritten statement cites a new quote, which is a
      // new provenance row: a fact with a source row newer than the moment is left out. (A quote that still stands in
      // an edited text is re-anchored in place and adds no row.)
      `NOT EXISTS (SELECT 1 FROM memory_provenance later
                    WHERE later.tenant = f.tenant AND later.memory_kind = 'fact' AND later.memory_id = f.id
                      AND later.origin = 'source' AND later.created_at > ${at.moment}::timestamptz)`,
      // A source excluded from memory since keeps its closed facts on record; none of them is read at a moment.
      "e.memory_exclude = FALSE",
    ]),
  ]
  const groupColumns = input.grouping === true ? `, ${entryCellSql("e")} AS cell, ${statementKeySql("f.statement")} AS statement_key` : ""
  // Before its closing a rejected fact was a candidate, a corrected candidate a candidate, a corrected fact confirmed.
  // Without a moment the statement is byte-identical to what it was before `as_of` existed, so the fragments carry
  // their own line breaks.
  const openAt = at === undefined ? "" : `WHEN f.review_state = 'rejected' AND ${openAtSql(at)} THEN 'candidate'
           WHEN f.review_state LIKE '${SUPERSEDED_CANDIDATE_STATE_PREFIX}%' AND ${openAtSql(at)} THEN 'candidate'
           WHEN f.review_state LIKE '${SUPERSEDED_STATE_PREFIX}%' AND ${openAtSql(at)} THEN 'confirmed'
           `
  // Closing a fact ends its claim at that instant; at an earlier moment that end was not known yet.
  const validTo = at === undefined ? "claim.valid_to" : `CASE WHEN claim.valid_to <= ${at.moment}::timestamptz THEN claim.valid_to END AS valid_to`
  const closure = at === undefined ? "" : `
    LEFT JOIN LATERAL (
      SELECT bool_and(p.state = 'retired') AS retired_all, max(p.state_changed_at) AS ended_at
        FROM memory_provenance p
       WHERE p.tenant = f.tenant AND p.memory_kind = 'fact' AND p.memory_id = f.id
    ) AS closure ON TRUE`
  return `SELECT f.id, e.id AS entry_id, e.collection_id AS space_id, ${SCOPE_SQL} AS scope, f.kind,
      CASE ${openAt}WHEN f.review_state = 'rejected' THEN 'rejected'
           WHEN f.review_state = '${CANDIDATE_REVIEW_STATE}' THEN 'candidate'
           WHEN f.review_state LIKE '${SUPERSEDED_STATE_PREFIX}%' OR f.review_state LIKE '${SUPERSEDED_CANDIDATE_STATE_PREFIX}%' THEN 'superseded'
           -- Historical facts the model marked as superseded during distillation ("used to live in Shanghai"): no longer current, so the default list leaves them out.
           WHEN f.status = 'superseded' THEN 'superseded'
           ELSE 'confirmed' END AS status,
      f.statement AS text, FALSE AS pinned, ${editSupersedesSql("f")} AS supersedes,
      COALESCE(claim.valid_from, f.valid_from) AS valid_from, ${validTo}, f.created_at, f.created_at AS updated_at${groupColumns}
    ${scope.from}
    JOIN facts f ON f.tenant = e.tenant AND f.id LIKE '${DISTILLED_FACT_ID_PREFIX}%' AND split_part(f.id, ':', 2) = e.id
      ${input.memoryId === undefined ? "" : `AND f.id = $${params.push(input.memoryId)}`}
      ${input.memoryIds === undefined ? "" : `AND f.id = ANY($${params.push([...input.memoryIds])}::text[])`}
    LEFT JOIN entry_distillations ledger ON ledger.tenant = e.tenant AND ledger.entry_id = e.id
    LEFT JOIN LATERAL (
      SELECT c.valid_from, c.valid_to FROM claims c
       WHERE c.tenant = f.tenant AND c.source_fact_id = f.id ORDER BY c.recorded_from DESC LIMIT 1
    ) AS claim ON TRUE${closure}
    WHERE ${clauses.join(" AND ")}`
}

/**
 * SQL for the original kind recorded on a memory entry's first version that has one (`memoryFactKind`), or NULL. Used
 * by `memory-view.ts`, so the list, the read by id and the correction response agree.
 */
export function memoryEntryFactKindSql(entry: string): string {
  return `(SELECT kind_cap.provenance ->> 'memoryFactKind' FROM versions kind_v
            JOIN captures kind_cap ON kind_cap.version_id = kind_v.id AND kind_cap.provenance ? 'memoryFactKind'
           WHERE kind_v.entry_id = ${entry}.id ORDER BY kind_v.created_at, kind_v.id LIMIT 1)`
}

/**
 * The fact an edit of the same source replaced with this one (`editReplacements` in `entry-distillation.ts`): the
 * `updates` relation it recorded, checked against the old fact's closing state so a fact id reused by a later
 * distillation does not inherit the link. Primary-key lookups only.
 */
export function editSupersedesSql(fact: string): string {
  return `(SELECT min(r.related_memory_id) FROM memory_relations r
            JOIN facts replaced ON replaced.tenant = r.tenant AND replaced.id = r.related_memory_id
             AND replaced.review_state = '${SUPERSEDED_STATE_PREFIX}${EDIT_SUPERSEDE_SUFFIX}' || ${fact}.id
           WHERE r.tenant = ${fact}.tenant AND r.memory_id = ${fact}.id AND r.relation = 'updates')`
}

/**
 * Maps memory entries written by corrections back to the facts they supersede. Scans `id` once instead of running a
 * subquery per row.
 */
function correctedCte(params: unknown[], tenant: string): string {
  const live = SUPERSEDED_STATE_PREFIX
  const candidate = SUPERSEDED_CANDIDATE_STATE_PREFIX
  return `corrected AS (
    SELECT CASE WHEN review_state LIKE '${live}%' THEN substr(review_state, ${String(live.length + 1)})
                ELSE substr(review_state, ${String(candidate.length + 1)}) END AS entry_id,
           min(id) AS fact_id
      FROM facts
     WHERE tenant = $${params.push(tenant)}
       AND (review_state LIKE '${live}%' OR review_state LIKE '${candidate}%')
     GROUP BY 1
  )`
}

/**
 * Who forgot a memory, in the list of forgotten memories: only for a tenant admin with `knowledge:manage` on an
 * unnarrowed credential, the rule that shows who wrote a version (`lineage.ts`). Absent for forgets recorded before it
 * was kept.
 */
function withForgottenBy(memory: DeveloperMemory, row: OutputRow, auth: AuthContext): DeveloperMemory {
  if (row.forgotten_reason === undefined) return memory
  if (!(auth.roles.includes(TENANT_ADMIN_ROLE) && auth.capabilities.includes("knowledge:manage") && !authContentNarrowed(auth))) return memory
  const by = forgottenByOf(row.forgotten_reason)
  return by === undefined ? memory : { ...memory, forgotten_by: by }
}

function viewOf(row: OutputRow): DeveloperMemory {
  return {
    id: row.id,
    ...(row.entry_id === null ? {} : { entry_id: row.entry_id }),
    ...(row.space_id === null ? {} : { space_id: row.space_id }),
    scope: row.scope, kind: row.kind, status: row.status, text: row.text, pinned: row.pinned,
    ...(row.supersedes === null ? {} : { supersedes: row.supersedes }),
    ...(row.valid_from === null ? {} : { valid_from: row.valid_from }),
    ...(row.valid_to === null ? {} : { valid_to: row.valid_to }),
    created_at: row.created_text,
    updated_at: row.updated_text,
    ...(row.forgotten_text == null ? {} : { forgotten_at: row.forgotten_text }),
    // In a grouped list this row is the group representative, so the group id is its own id.
    ...(row.sources == null ? {} : { group_id: row.id, sources: [...row.sources] }),
  }
}

async function queryMemory(db: Queryable, auth: AuthContext, target: MemoryTarget, memoryId: string, asOf?: AsOf): Promise<DeveloperMemory | undefined> {
  const params: unknown[] = []
  const cte = correctedCte(params, auth.tenant_id)
  const at = memoryAsOf(params, asOf)
  const branch = target.kind === "account" ? accountBranch(params, auth, memoryId)
    : target.kind === "entry" ? entryBranch(params, auth, { memoryId, at }) : factBranch(params, auth, { memoryId, at })
  const row = (await db.query<OutputRow>(
    `WITH ${[cte, ...asOfCtes(params, auth, at, target.kind === "fact" ? { factIds: [memoryId] } : { entryId: memoryId })].join(",\n")} SELECT ${OUTPUT_COLUMNS} FROM (${branch}) AS memory WHERE text IS NOT NULL`, params,
  )).rows[0]
  return row === undefined ? undefined : DeveloperMemorySchema.parse(viewOf(row))
}

/**
 * Same rule as `readAccountMemory`: a restricted identity reading an account memory gets 403; other sources that are
 * not visible are 404.
 */
export async function readDeveloperMemory(engine: Engine, auth: AuthContext, memoryId: string, db?: Queryable, asOf?: AsOf): Promise<DeveloperMemory> {
  const target = memoryTargetOf(memoryId)
  const scoped = scopeEngine(engine, auth)
  // Changes to an account memory carry no time, so its state at an earlier moment cannot be told.
  if (asOf !== undefined && target.kind === "account") throw queryError("as_of is not available for account memories", "as_of")
  if (asOf !== undefined) await assertWithinMemoryHistory(db ?? scoped.db, auth, asOf)
  const memory = target.kind === "account" && db === undefined
    ? await scoped.db.transaction(async (tx) => {
      await authorizeAccountMemory(tx, auth, false)
      return queryMemory(tx, auth, target, memoryId)
    })
    : await queryMemory(db ?? scoped.db, auth, target, memoryId, asOf)
  if (memory === undefined) throw memoryNotFound()
  return memory
}

/**
 * The distilled memory attached to a retrieval hit (`MIRABASE_MEMORY_EVIDENCE` read path). A subset of the
 * `DeveloperMemory` fields with the same id.
 */
export type RoutedMemory = {
  readonly id: string
  readonly kind: string
  readonly text: string
  readonly valid_from?: string
  readonly valid_to?: string
  readonly replaced_by?: { readonly id: string; readonly text: string }
}

/**
 * Returns those of a batch of distilled facts that the caller can read now and that are confirmed. Same rule as the
 * fact branch of `GET /v2/memories/{id}`: source entry visible, in the ledger, not suppressed; candidates, rejected and
 * superseded facts are excluded. Dormant facts are included because they remain retrievable.
 *
 * For a fact whose attribute later got a new value (attribute revision edge), `valid_to` is when the new value took
 * effect and `replaced_by` is the current value of the attribute. The memory still exists and is confirmed; it is just
 * no longer current.
 */
export async function readConfirmedFactMemories(engine: Engine, auth: AuthContext, factIds: readonly string[], asOf?: AsOf): Promise<ReadonlyMap<string, RoutedMemory>> {
  const ids = [...new Set(factIds)]
  if (ids.length === 0) return new Map()
  const db = scopeEngine(engine, auth).db
  const rows = await confirmedFactRows(db, auth, ids, asOf)
  const revised = await revisionsOf(db, auth, rows.map((row) => row.id), asOf)
  return new Map(rows.map((row) => {
    const revision = revised.get(row.id)
    const validTo = row.valid_to ?? revision?.since
    return [row.id, {
      id: row.id, kind: row.kind, text: row.text,
      ...(row.valid_from === null ? {} : { valid_from: row.valid_from }),
      ...(validTo === undefined ? {} : { valid_to: validTo }),
      ...(revision === undefined ? {} : { replaced_by: { id: revision.current.id, text: revision.current.text } }),
    }]
  }))
}

/**
 * For each of `texts`, the earliest current memory that says the same sentence (`statementKeySql`) in this Space and
 * was distilled from another Entry. Visibility is the list endpoint's: a memory the caller cannot read is not found.
 */
export async function readEarlierSameStatements(engine: Engine, auth: AuthContext, input: {
  readonly spaceId: string
  readonly entryId: string
  readonly texts: readonly string[]
}): Promise<ReadonlyMap<string, Pick<DeveloperMemory, "id" | "kind" | "text" | "status">>> {
  if (input.texts.length === 0) return new Map()
  const params: unknown[] = []
  const branch = factBranch(params, auth, { spaceId: input.spaceId, grouping: true })
  const rows = (await scopeEngine(engine, auth).db.query<Pick<MemoryRow, "id" | "kind" | "text" | "status"> & { readonly mine: string }>(
    `SELECT mine.text AS mine, earlier.id, earlier.kind, earlier.text, earlier.status
       FROM unnest($${params.push([...new Set(input.texts)])}::text[]) AS mine(text)
       JOIN (${branch}) AS earlier ON earlier.statement_key = ${statementKeySql("mine.text")}
      WHERE earlier.entry_id <> $${params.push(input.entryId)} AND earlier.text IS NOT NULL
        AND earlier.status IN ('candidate', 'confirmed')
      ORDER BY earlier.created_at DESC, earlier.id DESC`,
    params,
  )).rows
  // Rows arrive newest first, so the last write per sentence is the earliest memory.
  return new Map(rows.map((row) => [row.mine, { id: row.id, kind: row.kind, text: row.text, status: row.status }]))
}

async function confirmedFactRows(db: Engine["db"], auth: AuthContext, ids: readonly string[], asOf?: AsOf): Promise<readonly OutputRow[]> {
  return visibleFactRows(db, auth, ids, asOf, "status = 'confirmed'")
}

/** The facts of `ids` the caller can read (the list's visibility, at `asOf` when given) whose status passes `status`. */
async function visibleFactRows(db: Engine["db"], auth: AuthContext, ids: readonly string[], asOf: AsOf | undefined, status: string): Promise<readonly OutputRow[]> {
  const params: unknown[] = []
  const at = memoryAsOf(params, asOf)
  const branch = factBranch(params, auth, { memoryIds: ids, at })
  const ctes = asOfCtes(params, auth, at, { factIds: ids })
  return (await db.query<OutputRow>(
    `${ctes.length === 0 ? "" : `WITH ${ctes.join(",\n")} `}SELECT ${OUTPUT_COLUMNS} FROM (${branch}) AS memory WHERE text IS NOT NULL AND ${status}`, params,
  )).rows
}

/**
 * `since`: when the next value took effect. `current`: the current value of the attribute, found by following revisions
 * to the end.
 */
type Revision = { readonly since: string; readonly current: OutputRow }

/** Maximum revisions followed for one attribute; beyond this, `replaced_by` is the last value reached. */
const REVISION_HOPS = 8

/**
 * For facts replaced by a newer value: when each ended and the current value of the attribute. The memory of the new
 * value must be readable by the caller at every hop; otherwise these two fields would leak whether and when a newer
 * value exists outside the read root. When a fact has several newer values the earliest is used. Without revision edges
 * this is a single query.
 */
export async function revisionsOf(db: Engine["db"], auth: AuthContext, factIds: readonly string[], asOf?: AsOf): Promise<ReadonlyMap<string, Revision>> {
  const next = new Map<string, Revision>()
  let frontier = factIds
  for (let hop = 0; hop < REVISION_HOPS && frontier.length > 0; hop += 1) {
    // At a moment, a newer value replaces an older one only if it had taken effect by then (`since`) and had been
    // recorded and confirmed by then (the as-of read of the successor): what was learned later is not shown.
    const edges = (await attributeSuccessorsOf(db, auth.tenant_id, frontier))
      .filter((edge) => asOf === undefined || new Date(edge.since).getTime() <= asOf.at.getTime())
    if (edges.length === 0) break
    const readable = new Map((await confirmedFactRows(db, auth, [...new Set(edges.map((edge) => edge.successorFactId))], asOf)).map((row) => [row.id, row]))
    const reached = new Set<string>()
    for (const edge of edges) {
      const current = readable.get(edge.successorFactId)
      if (current === undefined) continue
      const known = next.get(edge.factId)
      if (known === undefined || edge.since < known.since) next.set(edge.factId, { since: edge.since, current })
    }
    for (const id of frontier) {
      const successor = next.get(id)?.current.id
      if (successor !== undefined && !next.has(successor)) reached.add(successor)
    }
    frontier = [...reached]
  }
  return new Map(factIds.flatMap((id) => {
    const first = next.get(id)
    if (first === undefined) return []
    let current = first.current
    for (let hop = 1; hop < REVISION_HOPS; hop += 1) {
      const further = next.get(current.id)
      if (further === undefined) break
      current = further.current
    }
    return [[id, { since: first.since, current }] as const]
  }))
}

/** `review_state` of a fact closed by an edit of its own source; the replacing fact's id follows it. */
const EDIT_SUPERSEDED_STATE = `${SUPERSEDED_STATE_PREFIX}${EDIT_SUPERSEDE_SUFFIX}`

/**
 * For facts closed by an edit of their own source (`superseded:edit:<new id>`, `editReplacements` in
 * `entry-distillation.ts`): the confirmed fact that holds the value now, following later edits of the same source. The
 * same rule as `revisionsOf`: every fact on the way must be readable by the caller (an intermediate one as superseded,
 * the last as confirmed, at `asOf` when given), otherwise nothing is given. A chain that ends anywhere else (the new
 * fact was rejected, forgotten or retired since) gives nothing.
 */
async function editReplacementsOf(db: Engine["db"], auth: AuthContext, factIds: readonly string[], asOf?: AsOf): Promise<ReadonlyMap<string, OutputRow>> {
  const successor = new Map<string, string>()
  let frontier = [...new Set(factIds)]
  for (let hop = 0; hop < REVISION_HOPS && frontier.length > 0; hop += 1) {
    const rows = (await db.query<{ readonly id: string; readonly successor: string }>(
      `SELECT id, substr(review_state, ${String(EDIT_SUPERSEDED_STATE.length + 1)}) AS successor
         FROM facts WHERE tenant = $1 AND id = ANY($2::text[]) AND starts_with(review_state, $3)`,
      [auth.tenant_id, frontier, EDIT_SUPERSEDED_STATE],
    )).rows
    for (const row of rows) if (row.successor !== "") successor.set(row.id, row.successor)
    frontier = [...new Set(rows.map((row) => row.successor))].filter((id) => id !== "" && !successor.has(id))
  }
  if (successor.size === 0) return new Map()
  const visible = new Map((await visibleFactRows(db, auth, [...new Set(successor.values())], asOf, "status IN ('confirmed', 'superseded')"))
    .map((row) => [row.id, row]))
  return new Map(factIds.flatMap((id) => {
    let next = successor.get(id)
    for (let hop = 0; hop < REVISION_HOPS && next !== undefined; hop += 1) {
      const row = visible.get(next)
      if (row === undefined) return []
      if (row.status === "confirmed") return [[id, row] as const]
      next = row.status === "superseded" ? successor.get(next) : undefined
    }
    return []
  }))
}

export function parseCursor(raw: string): { readonly createdAt: string; readonly id: string } {
  try {
    return decodeUsageCursor(raw)
  } catch (error) {
    if (error instanceof EngineError) throw queryError("cursor is not a cursor this service issued", "cursor")
    throw error
  }
}

type ListSql = { readonly ctes: readonly string[]; readonly branches: readonly string[] }

/**
 * The grouped fact branch: `fact_rows` are the visible facts, and `fact_groups` collapses them by cell and statement,
 * keeping the row with the smallest id.
 */
function groupedFactSql(params: unknown[], auth: AuthContext, input: FactBranchInput): ListSql {
  return {
    ctes: [
      `fact_rows AS (${factBranch(params, auth, { ...input, grouping: true })})`,
      `fact_groups AS (
        SELECT min(id) AS group_id,
               jsonb_agg(jsonb_build_object('memory_id', id, 'entry_id', entry_id) ORDER BY id) AS sources
          FROM fact_rows
         GROUP BY space_id, cell, statement_key, status
      )`,
    ],
    branches: [`SELECT ${BRANCH_COLUMNS.split(", ").map((column) => `r.${column}`).join(", ")}, g.sources
      FROM fact_rows r JOIN fact_groups g ON g.group_id = r.id`],
  }
}

function ungroupedBranch(branch: string, grouped: boolean): string {
  return grouped ? `SELECT ${BRANCH_COLUMNS}, NULL::jsonb AS sources FROM (${branch}) AS ungrouped` : branch
}

function listBranches(params: unknown[], auth: AuthContext, query: MemoryListQuery): ListSql {
  const { scope, spaceId } = query
  const grouped = query.grouped === true
  if (scope === "account") {
    if (query.asOf !== undefined) throw queryError("as_of is not available for account memories", "as_of")
    requireAccountOwner(auth)
    return { ctes: [], branches: spaceId === undefined ? [ungroupedBranch(accountBranch(params, auth, undefined), grouped)] : [] }
  }
  const at = memoryAsOf(params, query.asOf)
  // Account memories have no history to read at a moment; with `as_of` the list is project and agent memories.
  const account = scope === undefined && spaceId === undefined && mayListAccount(auth) && at === undefined
    ? [ungroupedBranch(accountBranch(params, auth, undefined), grouped)] : []
  const entries = ungroupedBranch(entryBranch(params, auth, { spaceId, at }), grouped)
  const moment = asOfCtes(params, auth, at, { spaceId })
  if (!grouped) return { ctes: moment, branches: [...account, entries, factBranch(params, auth, { spaceId, at })] }
  const facts = groupedFactSql(params, auth, { spaceId, at })
  return { ctes: [...moment, ...facts.ctes], branches: [...account, entries, ...facts.branches] }
}

/**
 * Distilled facts forgotten through the API, read as `forgotten`: the fact the caller named (`forgottenOwnSql`;
 * what was hidden with it comes back with it and is not listed), still withdrawn, from a source the caller can see.
 * The fourteenth column is when it was forgotten.
 */
function forgottenFactBranch(params: unknown[], auth: AuthContext, spaceId: string | undefined): string {
  const scope = entryVisibility(params, auth)
  const clauses = [...scope.where, ...entryScopeClauses(params, spaceId), "f.status = 'deleted'", withdrawnAtUserRequestSql("f")]
  return `SELECT f.id, e.id AS entry_id, e.collection_id AS space_id, ${SCOPE_SQL} AS scope, f.kind, 'forgotten' AS status,
      f.statement AS text, FALSE AS pinned, NULL::text AS supersedes,
      COALESCE(claim.valid_from, f.valid_from) AS valid_from, NULL::timestamptz AS valid_to, f.created_at, f.created_at AS updated_at,
      own.created_at AS forgotten_at, own.reason AS forgotten_reason
    ${scope.from}
    JOIN facts f ON f.tenant = e.tenant AND f.id LIKE '${DISTILLED_FACT_ID_PREFIX}%' AND split_part(f.id, ':', 2) = e.id
    JOIN memory_relations own ON ${forgottenOwnSql("own", "f")}
    LEFT JOIN LATERAL (
      SELECT c.valid_from FROM claims c
       WHERE c.tenant = f.tenant AND c.source_fact_id = f.id ORDER BY c.recorded_from DESC LIMIT 1
    ) AS claim ON TRUE
    WHERE ${clauses.join(" AND ")}`
}

/**
 * `GET /v2/memories?status=forgotten`: what the caller can restore. Forgotten memories are in no other list and no other
 * read. Account memories are never here (forgetting one erases it). Visibility is the list's own: a distilled fact
 * needs its source entry visible; a memory written as an Entry is in the trash, where a member narrowed to a read root
 * sees nothing.
 */
function forgottenBranches(params: unknown[], auth: AuthContext, query: MemoryListQuery): ListSql {
  if (query.asOf !== undefined) throw queryError("as_of is not available with status=forgotten", "as_of")
  if (query.scope === "account") return { ctes: [], branches: [] }
  // When it was forgotten: the time of its record (the tombstone's `updated_at` moves with other bookkeeping).
  const tenant = `$${params.push(auth.tenant_id)}`
  const entries = `SELECT ${BRANCH_COLUMNS},
      (SELECT min(own.created_at) FROM memory_relations own
        WHERE own.tenant = ${tenant} AND own.memory_id = ${forgetHolderIdSql("trashed.id")}
          AND own.related_memory_id = trashed.id AND own.relation = 'forgotten') AS forgotten_at,
      (SELECT min(own.reason) FROM memory_relations own
        WHERE own.tenant = ${tenant} AND own.memory_id = ${forgetHolderIdSql("trashed.id")}
          AND own.related_memory_id = trashed.id AND own.relation = 'forgotten') AS forgotten_reason
    FROM (${entryBranch(params, auth, { spaceId: query.spaceId, forgotten: true })}) AS trashed`
  return { ctes: [], branches: [entries, forgottenFactBranch(params, auth, query.spaceId)] }
}

/**
 * Lists only what holds now by default: candidates and confirmed. Rejected and superseded must be requested explicitly.
 * Forgotten memories are listed only under `status=forgotten` (`forgottenBranches`); erased ones are gone.
 *
 * Paginates by `(created_at, id)` descending. The alias must not be `created_at`: ORDER BY prefers output columns and
 * would sort the text.
 */
export async function listDeveloperMemories(engine: Engine, auth: AuthContext, query: MemoryListQuery): Promise<{
  readonly data: readonly DeveloperMemory[]
  readonly next_cursor?: string
}> {
  const params: unknown[] = []
  const cte = correctedCte(params, auth.tenant_id)
  if (query.asOf !== undefined) await assertWithinMemoryHistory(scopeEngine(engine, auth).db, auth, query.asOf)
  const forgotten = query.status === "forgotten"
  const { ctes, branches } = forgotten ? forgottenBranches(params, auth, query) : listBranches(params, auth, query)
  if (branches.length === 0) return { data: [] }
  const clauses = ["text IS NOT NULL"]
  clauses.push(query.status === undefined ? "status IN ('candidate', 'confirmed')" : `status = $${params.push(query.status)}`)
  if (query.scope !== undefined) clauses.push(`scope = $${params.push(query.scope)}`)
  if (query.kind !== undefined) clauses.push(`kind = $${params.push(query.kind)}`)
  // A forget request ("forget that my editor is Helix") is recorded as a fact of kind `directive`, listed with what it
  // retired under `/v2/forget-requests`. It is not a memory about the user: listed here it would restate what the user
  // asked to forget. `?kind=directive` and `GET /v2/memories/{id}` still read it. A
  // request held as a candidate (sent through an MCP tool call, `directive-guard.ts`) stays listed: it awaits review.
  else if (!forgotten) clauses.push(`NOT (kind = '${DIRECTIVE_KIND}' AND status = 'confirmed')`)
  // Case-insensitive literal containment. `strpos` instead of `ILIKE` so `%` and `_` from the caller are plain
  // characters and need no escaping.
  if (query.q !== undefined) clauses.push(`strpos(lower(text), lower($${params.push(query.q)})) > 0`)
  if (query.entryId !== undefined) {
    const entry = `$${params.push(query.entryId)}`
    // After grouping, `entry_id` on a row is only that of the representative; also match when the entry is the source
    // of another group member.
    clauses.push(query.grouped === true && !forgotten
      ? `(entry_id = ${entry} OR sources @> jsonb_build_array(jsonb_build_object('entry_id', ${entry}::text)))`
      : `entry_id = ${entry}`)
  }
  if (query.cursor !== undefined) {
    const cursor = parseCursor(query.cursor)
    clauses.push(`(created_at, id) < ($${params.push(cursor.createdAt)}::timestamptz, $${params.push(cursor.id)})`)
  }
  // Without grouping `ctes` is empty and the statement is unchanged.
  const rows = (await scopeEngine(engine, auth).db.query<OutputRow>(
    `WITH ${[cte, ...ctes].join(",\n")} SELECT ${forgotten ? FORGOTTEN_OUTPUT_COLUMNS : query.grouped === true ? GROUPED_OUTPUT_COLUMNS : OUTPUT_COLUMNS}
       FROM (${branches.join("\nUNION ALL\n")}) AS memory
      WHERE ${clauses.join(" AND ")}
      ORDER BY created_at DESC, id DESC
      LIMIT $${params.push(query.limit + 1)}`,
    params,
  )).rows
  const page = rows.slice(0, query.limit)
  const last = page.at(-1)
  return {
    data: page.map((row) => DeveloperMemorySchema.parse(withForgottenBy(viewOf(row), row, auth))),
    ...(rows.length > query.limit && last !== undefined ? { next_cursor: encodeUsageCursor(last.created_text, last.id) } : {}),
  }
}

/**
 * With dreaming enabled, adds its group to a distilled fact read by `GET /v2/memories/{id}`: `group_id` is the smallest
 * id among the visible members and `sources` lists them, including this one. The memory passed in has already been
 * checked for visibility.
 */
export async function withGroup(engine: Engine, auth: AuthContext, memory: DeveloperMemory): Promise<DeveloperMemory> {
  if (!memory.id.startsWith(DISTILLED_FACT_ID_PREFIX) || memory.space_id === undefined) return memory
  const params: unknown[] = []
  const rows = (await scopeEngine(engine, auth).db.query<MemorySource>(
    `WITH fact_rows AS (${factBranch(params, auth, { spaceId: memory.space_id, grouping: true })}),
          target AS (SELECT space_id, cell, statement_key, status FROM fact_rows WHERE id = $${params.push(memory.id)})
     SELECT r.id AS memory_id, r.entry_id
       FROM fact_rows r
       JOIN target t ON t.space_id = r.space_id AND t.cell = r.cell AND t.statement_key = r.statement_key AND t.status = r.status
      ORDER BY r.id`,
    params,
  )).rows
  const first = rows[0]
  return first === undefined ? memory : { ...memory, group_id: first.memory_id, sources: [...rows] }
}

/** The `RECENT.md` window, on the database clock. A constant; only this file interpolates it into SQL. */
const RECENT_WINDOW_SQL = "interval '7 days'"

/** One `RECENT.md` item: a group representative. */
export type RecentMemory = {
  readonly id: string
  readonly kind: string
  readonly status: "candidate" | "confirmed"
  readonly text: string
}

/**
 * Reads for `RECENT.md`: project and agent memories written in this Space in the last 7 days (database clock), both
 * memory entries and distilled facts, candidates included. Account memories are excluded and visibility is the same as
 * `GET /v2/memories?space_id=`. Dormant facts are dropped, facts inside the window are grouped, newest first. `total`
 * is the number of groups in the window visible to the caller, used for the overflow line.
 */
export async function listRecentMemories(engine: Engine, auth: AuthContext, spaceId: string, limit: number): Promise<{
  readonly data: readonly RecentMemory[]
  readonly total: number
}> {
  const params: unknown[] = []
  const cte = correctedCte(params, auth.tenant_id)
  // The window is applied before grouping. Filtering by the time of the representative afterwards (smallest id,
  // unrelated to age) would drop a whole group written this week when it contains an older copy with a smaller id.
  // Memory entries are not grouped, so the outer window suffices.
  const facts = groupedFactSql(params, auth, { spaceId, excludeDormant: true, createdWithin: RECENT_WINDOW_SQL })
  const branches = [ungroupedBranch(entryBranch(params, auth, { spaceId }), true), ...facts.branches]
  const rows = (await scopeEngine(engine, auth).db.query<RecentMemory & { readonly total: number }>(
    `WITH ${[cte, ...facts.ctes].join(",\n")}
     SELECT id, kind, status, text, (count(*) OVER ())::int AS total
       FROM (${branches.join("\nUNION ALL\n")}) AS memory
      WHERE text IS NOT NULL AND status IN ('candidate', 'confirmed') AND scope IN ('project', 'agent')
        AND created_at > now() - ${RECENT_WINDOW_SQL}
      ORDER BY created_at DESC, id DESC
      LIMIT $${params.push(limit)}`,
    params,
  )).rows
  return { data: rows.map(({ total: _total, ...memory }) => memory), total: rows[0]?.total ?? 0 }
}

/**
 * With evidence enabled, adds `replaced_by` to distilled facts in lists and by-id reads, read the same way as `memory`
 * on retrieval hits (`revisionsOf`), and to facts an edit of their own source superseded (`editReplacementsOf`).
 *
 * The status is unchanged, so pagination and `status` filters are unaffected. A grouped row counts as replaced only
 * when every visible member is replaced: if the statement was made again later with no newer value, it is still
 * current. Without revision edges this adds one query.
 */
export async function withRevisions(
  engine: Engine,
  auth: AuthContext,
  memories: readonly DeveloperMemory[],
  asOf?: AsOf,
): Promise<readonly DeveloperMemory[]> {
  const membersOf = (memory: DeveloperMemory): readonly string[] => memory.sources === undefined
    ? [memory.id] : memory.sources.map((source) => source.memory_id)
  const distilled = (memory: DeveloperMemory, status: DeveloperMemory["status"]): boolean =>
    memory.status === status && memory.id.startsWith(DISTILLED_FACT_ID_PREFIX)
  const candidates = memories.filter((memory) => distilled(memory, "confirmed"))
  const edited = memories.filter((memory) => distilled(memory, "superseded"))
  if (candidates.length === 0 && edited.length === 0) return memories
  const db = scopeEngine(engine, auth).db
  // A fact closed by an edit of its source (`status: "superseded"`) is replaced by the fact the edit wrote; when that
  // value was itself revised since, by the current one (`revisionsOf`, as for the newer value of a conversation).
  const byEdit = edited.length === 0 ? new Map<string, OutputRow>() : await editReplacementsOf(db, auth, [...new Set(edited.flatMap(membersOf))], asOf)
  const reached = [...new Set([...byEdit.values()].map((row) => row.id))]
  const revised = await revisionsOf(db, auth, [...new Set([...candidates.flatMap(membersOf), ...reached])], asOf)
  if (revised.size === 0 && byEdit.size === 0) return memories
  const currentAfterEdit = (id: string): OutputRow | undefined => {
    const replacing = byEdit.get(id)
    return replacing === undefined ? undefined : revised.get(replacing.id)?.current ?? replacing
  }
  return memories.map((memory) => {
    if (distilled(memory, "superseded")) {
      // A grouped row counts as replaced only when every member is.
      const currents = membersOf(memory).map(currentAfterEdit)
      const first = currents[0]
      if (first === undefined || currents.includes(undefined)) return memory
      return { ...memory, replaced_by: { id: first.id, text: first.text } }
    }
    if (!distilled(memory, "confirmed")) return memory
    const revisions = membersOf(memory).map((id) => revised.get(id))
    const first = revisions[0]
    if (first === undefined || revisions.includes(undefined)) return memory
    return {
      ...memory,
      ...(memory.valid_to === undefined ? { valid_to: first.since } : {}),
      replaced_by: { id: first.current.id, text: first.current.text },
    }
  })
}

/**
 * With dreaming enabled, adds effective dormant marks to distilled facts. The memories passed in are already checked
 * for visibility. Only distilled facts are queried; account memories and memory entries are never marked.
 */
export async function withDormancy(
  engine: Engine,
  auth: AuthContext,
  memories: readonly DeveloperMemory[],
): Promise<readonly DeveloperMemory[]> {
  const factIds = memories.filter((memory) => memory.id.startsWith(DISTILLED_FACT_ID_PREFIX)).map((memory) => memory.id)
  const marks = await readDormantMarks(scopeEngine(engine, auth).db, auth.tenant_id, factIds)
  if (marks.size === 0) return memories
  return memories.map((memory) => {
    const mark = marks.get(memory.id)
    return mark === undefined ? memory : { ...memory, dormant: { reason: mark.reason, dream_id: mark.dreamRunId, marked_at: mark.markedAt } }
  })
}

/**
 * With dreaming enabled, `last_served_at`: when a distilled fact was last handed to a requester (`memory_served`,
 * written at the `/v2` exits only, `dreaming/served.ts`), truncated to the minute. The memories passed in are already
 * checked for visibility, and a grouped row reports the latest of the members it lists (`sources`, which holds only
 * members the caller can see), so a member outside the caller's view never moves the time. One statement for the whole
 * page; nothing for account memories and memory entries, which are never recorded as served.
 */
export async function withLastServed(
  engine: Engine,
  auth: AuthContext,
  memories: readonly DeveloperMemory[],
): Promise<readonly DeveloperMemory[]> {
  const membersOf = (memory: DeveloperMemory): readonly string[] =>
    (memory.sources?.map((source) => source.memory_id) ?? [memory.id]).filter((id) => id.startsWith(DISTILLED_FACT_ID_PREFIX))
  const factIds = [...new Set(memories.flatMap(membersOf))]
  if (factIds.length === 0) return memories
  const rows = await scopeEngine(engine, auth).db.query<{ readonly fact_id: string; readonly served_at: string }>(
    `/* memory-last-served */ SELECT fact_id,
            to_char(date_trunc('minute', last_served_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS served_at
       FROM memory_served WHERE tenant = $1 AND fact_id = ANY($2::text[])`,
    [auth.tenant_id, factIds],
  )
  if (rows.rows.length === 0) return memories
  const served = new Map(rows.rows.map((row) => [row.fact_id, row.served_at]))
  return memories.map((memory) => {
    // Fixed-width ISO text in UTC, so the string order is the time order.
    const latest = membersOf(memory).map((id) => served.get(id)).filter((at): at is string => at !== undefined).toSorted().at(-1)
    return latest === undefined ? memory : { ...memory, last_served_at: latest }
  })
}

export type MemoryProvenance = {
  readonly memory_id: string
  readonly sources: readonly {
    readonly entry_id: string
    readonly version_id: string
    readonly quote?: string
    /** With dreaming enabled, the memory this quote came from, which was merged into this one by approval. */
    readonly merged_from?: string
  }[]
}

type SourceVersion = { readonly id: string; readonly version_id: string | null }

async function versionsOf(db: Queryable, tenant: string, entryIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
  const rows = await db.query<SourceVersion>(
    "SELECT id, COALESCE(current_version_id, latest_version_id) AS version_id FROM entries WHERE tenant = $1 AND id = ANY($2::text[])",
    [tenant, [...entryIds]],
  )
  return new Map(rows.rows.flatMap((row) => row.version_id === null ? [] : [[row.id, row.version_id] as const]))
}

async function accountProvenance(engine: Engine, auth: AuthContext, memoryId: string): Promise<MemoryProvenance> {
  const memory = await readAccountMemory(engine, auth, memoryId)
  const entryIds = [...new Set([...(memory.entry_id === null ? [] : [memory.entry_id]), ...accountMemorySourceEntryIds(memory.source)])]
  const versions = await versionsOf(scopeEngine(engine, auth).db, auth.tenant_id, entryIds)
  return {
    memory_id: memoryId,
    sources: entryIds.flatMap((entryId) => {
      const versionId = versions.get(entryId)
      return versionId === undefined ? [] : [{ entry_id: entryId, version_id: versionId, quote: memory.source.quote }]
    }),
  }
}

/** Uses the version that was distilled: the ledger row identifies it and remains after the fact is corrected. */
async function factProvenance(engine: Engine, auth: AuthContext, memoryId: string, entryId: string): Promise<MemoryProvenance> {
  const db = scopeEngine(engine, auth).db
  const row = (await db.query<{ readonly sources: NonNullable<MemoryFactInput["sources"]> | null; readonly version_id: string | null }>(
    `SELECT f.sources, COALESCE(ledger.version_id, e.current_version_id, e.latest_version_id) AS version_id
       FROM facts f
       JOIN entries e ON e.tenant = f.tenant AND e.id = $3
       LEFT JOIN entry_distillations ledger ON ledger.tenant = e.tenant AND ledger.entry_id = e.id
      WHERE f.tenant = $1 AND f.id = $2`,
    [auth.tenant_id, memoryId, entryId],
  )).rows[0]
  if (row === undefined || row.version_id === null) throw memoryNotFound()
  const { version_id: versionId } = row
  const sources = (row.sources ?? []).flatMap((source) => source.rawEventId === entryId
    ? [{ entry_id: entryId, version_id: versionId, ...(source.quote === undefined || source.quote === "" ? {} : { quote: source.quote }) }]
    : [])
  return { memory_id: memoryId, sources: sources.length === 0 ? [{ entry_id: entryId, version_id: versionId }] : sources }
}

type MergedSourceRow = {
  readonly id: string
  readonly entry_id: string
  readonly sources: NonNullable<MemoryFactInput["sources"]> | null
  readonly version_id: string | null
}

/**
 * Quotes of the sources merged into this fact by approval (`memory_fact_links`, followed transitively, with the same
 * validity rule as forgetting: `mergeLinkStepSql`) that the caller can see. The version is the one containing the
 * quote, not the current one in the ledger. `sources` on `facts` is not modified; the union is read here and each item
 * carries `merged_from`. Sources whose entry is invisible are omitted.
 */
async function mergedProvenance(engine: Engine, auth: AuthContext, memoryId: string): Promise<MemoryProvenance["sources"]> {
  const params: unknown[] = [auth.tenant_id, memoryId]
  const visibility = entryVisibility(params, auth)
  const rows = (await scopeEngine(engine, auth).db.query<MergedSourceRow>(
    `WITH RECURSIVE merged (fact_id, fact_version_id) AS (
       ${mergeLinkStepSql({ tenant: "$1", where: "AND link.target_fact_id = $2" })}
       UNION
       ${mergeLinkStepSql({ tenant: "$1", join: "JOIN merged ON link.target_fact_id = merged.fact_id" })}
     )
     SELECT f.id, e.id AS entry_id, f.sources, COALESCE(merged.fact_version_id, ledger.version_id, e.current_version_id, e.latest_version_id) AS version_id
       ${visibility.from}
       JOIN facts AS f ON f.tenant = e.tenant AND split_part(f.id, ':', 2) = e.id
       JOIN merged ON merged.fact_id = f.id
       LEFT JOIN entry_distillations AS ledger ON ledger.tenant = e.tenant AND ledger.entry_id = e.id
      WHERE ${visibility.where.join(" AND ")} AND e.deleted = FALSE
        AND NOT (f.status = 'deleted' AND ${withdrawnAtUserRequestSql("f")})
      ORDER BY f.id`,
    params,
  )).rows
  return rows.flatMap((row) => {
    const { version_id: versionId } = row
    if (versionId === null) return []
    const quoted = (row.sources ?? []).flatMap((source) => source.rawEventId === row.entry_id
      ? [{ entry_id: row.entry_id, version_id: versionId, ...(source.quote === undefined || source.quote === "" ? {} : { quote: source.quote }), merged_from: row.id }]
      : [])
    return quoted.length === 0 ? [{ entry_id: row.entry_id, version_id: versionId, merged_from: row.id }] : quoted
  })
}

/**
 * Returns which entry and version a memory comes from. Calls `readDeveloperMemory` first, so an invisible memory has no
 * provenance answer. The memory is returned too, so the route can record a read event against its Space: provenance
 * contains the original wording and must leave the same trace as reading the memory.
 */
export async function readMemoryProvenance(
  engine: Engine,
  auth: AuthContext,
  memoryId: string,
  options: { readonly merged?: boolean } = {},
): Promise<{ readonly memory: DeveloperMemory; readonly provenance: MemoryProvenance }> {
  const memory = await readDeveloperMemory(engine, auth, memoryId)
  const provenance = await provenanceOf(engine, auth, memoryId)
  // This statement is not issued when dreaming is off.
  if (options.merged !== true || memoryTargetOf(memoryId).kind !== "fact") return { memory, provenance }
  const merged = await mergedProvenance(engine, auth, memoryId)
  return { memory, provenance: merged.length === 0 ? provenance : { ...provenance, sources: [...provenance.sources, ...merged] } }
}

async function provenanceOf(engine: Engine, auth: AuthContext, memoryId: string): Promise<MemoryProvenance> {
  const target = memoryTargetOf(memoryId)
  switch (target.kind) {
    case "account":
      return accountProvenance(engine, auth, memoryId)
    case "fact":
      return factProvenance(engine, auth, memoryId, target.entryId)
    case "entry": {
      const version = (await versionsOf(scopeEngine(engine, auth).db, auth.tenant_id, [target.entryId])).get(target.entryId)
      if (version === undefined) throw memoryNotFound()
      return { memory_id: memoryId, sources: [{ entry_id: target.entryId, version_id: version }] }
    }
  }
}

/**
 * The fact branch and its row shape for `memory-relations-view.ts` and `profile-view.ts`, so that a memory reached
 * through a relation or listed in a profile passes exactly the predicate of `GET /v2/memories/{id}`. Nothing else may
 * build its own copy of this visibility rule.
 */
export type VisibleFactRow = OutputRow & { readonly cell: string; readonly statement_key: string }

export function visibleFactRowsSql(params: unknown[], auth: AuthContext, input: {
  readonly memoryIds?: readonly string[]; readonly spaceId?: string; readonly excludeDormant?: boolean
}): string {
  const branch = factBranch(params, auth, { ...input, grouping: true })
  return `SELECT ${OUTPUT_COLUMNS}, cell, statement_key FROM (${branch}) AS memory WHERE text IS NOT NULL`
}

/** The memory-entry branch (memories written directly) of one Space, in the same output shape. */
export function visibleEntryMemoryRowsSql(params: unknown[], auth: AuthContext, spaceId: string): string {
  const cte = correctedCte(params, auth.tenant_id)
  return `WITH ${cte} SELECT ${OUTPUT_COLUMNS} FROM (${entryBranch(params, auth, { spaceId })}) AS memory WHERE text IS NOT NULL`
}

export function developerMemoryOfRow(row: OutputRow): DeveloperMemory {
  return DeveloperMemorySchema.parse(viewOf(row))
}

/**
 * The read-only `origin` of each memory (`MIRABASE_KNOWLEDGE_MAP`): a distilled fact is `conversation` when its source
 * entry is a conversation batch and `document` otherwise; memory entries and account memories are `direct`. The ids
 * come from a list the caller was already allowed to read; this reads one column of their source entries.
 */
export async function withOrigins(engine: Engine, auth: AuthContext, memories: readonly DeveloperMemory[]): Promise<readonly DeveloperMemory[]> {
  const factEntries = [...new Set(memories.flatMap((memory) => {
    const target = memoryTargetOf(memory.id)
    return target.kind === "fact" ? [target.entryId] : []
  }))]
  const types = factEntries.length === 0 ? new Map<string, string>() : new Map((await scopeEngine(engine, auth).db.query<{ readonly id: string; readonly source_type: string }>(
    "/* memory-origins */ SELECT id, source_type FROM entries WHERE tenant = $1 AND id = ANY($2::text[])", [auth.tenant_id, factEntries],
  )).rows.map((row) => [row.id, row.source_type]))
  return memories.map((memory) => {
    const target = memoryTargetOf(memory.id)
    const origin = target.kind !== "fact" ? "direct" : types.get(target.entryId) === AGENT_CONVERSATION_SOURCE_TYPE ? "conversation" : "document"
    return { ...memory, origin }
  })
}
