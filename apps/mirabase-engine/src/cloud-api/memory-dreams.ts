import type { Queryable } from "@mirabase/database"
import { z } from "zod"

import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"
import { agentCell, agentOfCell, isDreamCell, PROJECT_CELL, type DreamCell } from "../dreaming/cells.js"
import {
  actionCursor, developerDream, developerDreamAction, dreamForAudience, DeveloperDreamSchema, parseActionCursor,
  type DeveloperDream, type DeveloperDreamAction, type DreamActionRow, type DreamReportRow,
} from "../dreaming/report.js"
import { countsOf, DREAM_UNDO_WINDOW_DAYS, insertManualRun, isDreamRunId, undoAnchorSql, undoWindowOpenSql, type DreamStatus } from "../dreaming/runs-store.js"
import { readMemorySettings } from "../dreaming/settings.js"
import { dreamRunInFlight, undoDreamRun, type RevertLandedActions } from "../dreaming/undo.js"
import { wakeDreamRunner } from "../dreaming/wakeup.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { agentMemoryRef } from "../entries/agent-memory-policy.js"
import { decodeUsageCursor, encodeUsageCursor, utcTimestampText } from "../lifecycle/llm-usage-events.js"
import { assertPathlessWrite } from "../paths/write-root.js"
import { recordGovernanceEvent } from "../access/access-events.js"
import { seesDeploymentState } from "./memory-processing.js"
import { requireCapability, type AuthContext } from "../access/auth/index.js"
import { assertDelegatedSpaces } from "./delegation-bounds.js"
import { withSpaceWriteSlot, type DeveloperLimiter } from "./developer-limits.js"
import { openEntryWrite, type EntryWrite } from "./entry-commands.js"
import { beginOptionalIdempotentCommand, completeOptionalIdempotentCommand } from "../requests/idempotency.js"
import { queryError } from "./resources/developer-page.js"
import { entryVisibility } from "../entries/entry-store.js"
import { authSpaceBound, readRootAccess, spaceAccessMode, spaceAccessPredicate, spaceOwnerExpression } from "../access/space-access.js"
import { spaceWriteTransaction } from "./space-write-transaction.js"
import { scopeEngine } from "../access/tenant-scope.js"
import { proposalBoundary, proposalRequired } from "./tree-operations.js"

/**
 * Reads and commands for memory dreaming on `/v2`: start, undo, run reports, actions and `GET /v2/jobs/{drm_}`. Tables
 * and execution live in `dreaming/`; identity, visibility, idempotency and audit live here, because `dreaming/` does
 * not import `cloud-api/`.
 *
 * Visibility: a run requires its Space to be visible to the caller, including key narrowing. An agent cell is visible
 * only to that agent and the Space owner; everyone else gets 404. Actions are filtered by the visibility of their
 * source entry (`entryVisibility`, which applies the read root), and report counts are computed from the actions the
 * caller can see. Whole-cell counts and `view` are given only to callers without a read root in this Space, except for
 * an agent's own cell.
 */

export const DREAM_SCOPES = ["project", "agent"] as const
export type DreamScope = (typeof DREAM_SCOPES)[number]

export const StartDreamRequestSchema = z.object({
  scope: z.enum(DREAM_SCOPES, { error: () => "scope is project or agent" }).optional(),
}).strict()

export const UndoDreamRequestSchema = z.object({}).strict()

export const DreamReceiptSchema = z.object({ job_id: z.string() }).strict()
export type DreamReceipt = z.infer<typeof DreamReceiptSchema>

export function dreamNotFound(): EngineError {
  return new EngineError("not_found", 404, "dream not found", "dream_id")
}

/**
 * A key bound to an agent principal defaults to its own cell; every other identity defaults to the project cell. A
 * non-agent caller naming the agent cell gets 422: only agents have a private cell.
 */
function cellOf(auth: AuthContext, scope: DreamScope | undefined): DreamCell {
  const agent = auth.delegation === undefined ? agentMemoryRef(auth) : undefined
  const requested = scope ?? (agent === undefined ? "project" : "agent")
  if (requested === "project") return PROJECT_CELL
  if (agent === undefined) throw queryError("scope agent is an Agent key's own memory", "scope")
  return agentCell(agent)
}

/**
 * Checks whether the caller may start or undo dreaming for this cell, or reject its proposals. The caller already holds
 * write authority (`trash` access, editor) and the Space row lock.
 * - Project cell: requires `memory:confirm`; an agent in `proposal` mode gets 403 `proposal_required`; a caller with a
 *   write root or read root in this Space gets 403 `outside_write_root`, because a cell-level action is judged as a
 *   write without a path, as forgetting a distilled fact is.
 * - Agent cell: only that agent itself; a Space owner who can see it gets 403. An agent's own private cell is not
 *   constrained by roots.
 */
export async function assertMayDream(
  write: EntryWrite,
  auth: AuthContext,
  cell: DreamCell,
  field: "dream_id" | "proposal_id" = "dream_id",
): Promise<void> {
  if (cell === PROJECT_CELL) {
    requireCapability(auth, "memory:confirm")
    if (await proposalBoundary(write.writer, write.policy) !== undefined) throw proposalRequired()
    assertPathlessWrite(write.writer, PROJECT_CELL, "space_id")
    return
  }
  if (auth.delegation !== undefined || agentMemoryRef(auth) !== agentOfCell(cell)) {
    throw new EngineError("forbidden", 403, "only the Agent itself dreams over its private memory", field)
  }
  assertPathlessWrite(write.writer, cell, "space_id")
}

/**
 * `POST /v2/spaces/{s}/memory/dreams`. Order: write authority, Space `FOR UPDATE` (`openEntryWrite`, `trash` access),
 * idempotency, checks for `proposal` mode, roots and settings, insert the run row (a unique-index conflict is 409
 * `dream_run_in_flight`), audit, then wake the in-process executor after commit.
 */
export async function startDreamCommand(
  engine: Engine,
  auth: AuthContext,
  command: { readonly spaceId: string; readonly scope: DreamScope | undefined; readonly idempotencyKey: string | undefined },
): Promise<DreamReceipt> {
  const cell = cellOf(auth, command.scope)
  const scoped = scopeEngine(engine, auth)
  const { spaceId } = command
  assertDelegatedSpaces(auth, [spaceId])
  const receipt = await spaceWriteTransaction(scoped, async (tx): Promise<DreamReceipt> => {
    await guardTenantLifecycleWrite(tx, auth.tenant_id)
    const write = await openEntryWrite(tx, scoped, auth, { access: "trash", spaceId })
    const decision = await beginOptionalIdempotentCommand(tx, {
      auth, key: command.idempotencyKey, operation: "v2:memory-dreams:start",
      input: { space_id: spaceId, scope: command.scope ?? null }, responseSchema: DreamReceiptSchema,
    })
    if (decision?.kind === "replay") return decision.body
    await assertMayDream(write, auth, cell)
    const settings = await readMemorySettings(tx, { tenantId: auth.tenant_id, spaceId })
    if (settings.mode === "off") {
      throw new EngineError("dreaming_disabled", 409, "memory dreaming is off for this Space", "memory_dreaming")
    }
    const id = await insertManualRun(tx, {
      tenantId: auth.tenant_id, spaceId, cell, principalId: auth.principal_id, keyId: auth.api_key?.key_id,
    })
    if (id === undefined) throw dreamRunInFlight()
    await recordGovernanceEvent(tx, scoped, auth, { action: "memory.dream.start", resourceKind: "dream", resourceId: id, spaceId })
    const body = { job_id: id }
    await completeOptionalIdempotentCommand({ tx, decision, status: 202, body })
    return body
  })
  wakeDreamRunner()
  return receipt
}

type ReportQuery = { readonly params: unknown[]; readonly sql: string }

/**
 * Builds the report SELECT. `filters` are extra WHERE conditions (aliases: `r` run, `s` Space); only this file passes
 * them, as constants and placeholders. All times are UTC text produced by SQL.
 */
function reportQuery(auth: AuthContext, build: (params: unknown[]) => readonly string[]): ReportQuery {
  const params: unknown[] = []
  const tenant = `$${String(params.push(auth.tenant_id))}`
  const principal = `$${String(params.push(auth.principal_id))}`
  const agent = agentMemoryRef(auth)
  const ownCell = agent === undefined ? "NULL::text" : `$${String(params.push(agentCell(agent)))}`
  const mode = spaceAccessMode(auth)
  const owner = `${spaceOwnerExpression("s")} = ${principal}`
  const scopedReader = readRootAccess(mode) === undefined ? "FALSE" : `(EXISTS (
      SELECT 1 FROM space_acl AS reader WHERE reader.tenant = r.tenant AND reader.space_id = r.space_id
         AND reader.principal_id = ${principal} AND reader.read_root_node_id IS NOT NULL)
      AND NOT (${owner}) AND r.cell IS DISTINCT FROM ${ownCell})`
  const visibility = entryVisibility(params, auth)
  const filters = build(params)
  return {
    params,
    sql: `SELECT r.id, r.space_id, r.cell, r.status, r.trigger, r.principal_id, r.counts, r.view, r.error_code, r.error_field,
        ${utcTimestampText("r.created_at")} AS created_at, ${utcTimestampText("r.started_at")} AS started_at,
        ${utcTimestampText("r.finished_at")} AS finished_at, ${utcTimestampText("r.undone_at")} AS undone_at, r.undone_by,
        ${utcTimestampText(`(${undoAnchorSql("r")} + make_interval(days => ${String(DREAM_UNDO_WINDOW_DAYS)}))`)} AS undo_expires_at,
        ${utcTimestampText("COALESCE(r.undone_at, r.finished_at, r.lease_expires_at - interval '60 seconds', r.started_at, r.created_at)")} AS updated_at,
        ${undoWindowOpenSql("r")} AS undoable,
        NOT ${scopedReader} AS full,
        COALESCE(acts.visible_actions, 0) AS visible_actions, COALESCE(acts.visible_undone, 0) AS visible_undone,
        COALESCE(acts.visible_conflicts, 0) AS visible_conflicts, COALESCE(acts.visible_unused, 0) AS visible_unused,
        COALESCE(acts.visible_unused_marked, 0) AS visible_unused_marked,
        COALESCE(acts.visible_superseded, 0) AS visible_superseded, COALESCE(acts.visible_merged, 0) AS visible_merged
      FROM memory_dream_runs AS r
      JOIN collections AS s ON s.tenant = r.tenant AND s.id = r.space_id AND s.deleted = FALSE
       AND ${spaceAccessPredicate("s", principal, mode)}
      LEFT JOIN LATERAL (
        SELECT (count(*) FILTER (WHERE a.reason = 'quote_missing'))::int AS visible_actions,
               (count(*) FILTER (WHERE a.reason = 'unused'))::int AS visible_unused,
               (count(*) FILTER (WHERE a.reason = 'unused' AND a.state <> 'reported'))::int AS visible_unused_marked,
               (count(*) FILTER (WHERE a.action = 'supersede'))::int AS visible_superseded,
               (count(*) FILTER (WHERE a.action = 'merge'))::int AS visible_merged,
               (count(*) FILTER (WHERE a.state = 'undone'))::int AS visible_undone,
               (count(*) FILTER (WHERE a.state = 'conflict_skipped'))::int AS visible_conflicts
          ${visibility.from}
          JOIN memory_dream_actions AS a ON a.tenant = e.tenant AND a.entry_id = e.id
         WHERE ${visibility.where.join(" AND ")} AND e.deleted = FALSE AND a.run_id = r.id
      ) AS acts ON TRUE
     WHERE r.tenant = ${tenant} AND (r.cell = 'project' OR r.cell = ${ownCell} OR ${owner})
       ${filters.map((filter) => `AND ${filter}`).join("\n       ")}`,
  }
}

type ReportRow = DreamReportRow & { readonly updated_at: string }

/**
 * `spaceAccessPredicate` applies key narrowing. The delegated Space set is checked again here, and a row outside it is
 * treated as absent.
 */
function withinBound(auth: AuthContext, row: { readonly space_id: string }): boolean {
  const bound = authSpaceBound(auth)
  return bound === undefined || bound.includes(row.space_id)
}

async function readReportRow(db: Queryable, auth: AuthContext, dreamId: string): Promise<ReportRow | undefined> {
  if (!isDreamRunId(dreamId)) return undefined
  const query = reportQuery(auth, (params) => [`r.id = $${String(params.push(dreamId))}`])
  const row = (await db.query<ReportRow>(query.sql, query.params)).rows[0]
  return row !== undefined && withinBound(auth, row) ? row : undefined
}

/** `GET /v2/memory/dreams/{id}`. Invisible and missing runs return the same 404. */
export async function readDream(db: Queryable, auth: AuthContext, dreamId: string): Promise<DeveloperDream> {
  const row = await readReportRow(db, auth, dreamId)
  if (row === undefined) throw dreamNotFound()
  return dreamForAudience(developerDream(row), seesDeploymentState(auth))
}

export type DreamListQuery = {
  readonly limit: number
  readonly cursor?: string | undefined
  readonly scope?: DreamScope | undefined
  readonly status?: DreamStatus | undefined
}

/** `GET /v2/spaces/{s}/memory/dreams`, newest first. The caller has already checked that the Space is visible. */
export async function listDreams(db: Queryable, auth: AuthContext, spaceId: string, query: DreamListQuery): Promise<{
  readonly data: readonly DeveloperDream[]
  readonly next_cursor?: string
}> {
  const cursor = query.cursor === undefined ? undefined : parseListCursor(query.cursor)
  const built = reportQuery(auth, (params) => [
    `r.space_id = $${String(params.push(spaceId))}`,
    ...(query.scope === undefined ? [] : [query.scope === "project" ? "r.cell = 'project'" : "r.cell <> 'project'"]),
    ...(query.status === undefined ? [] : [`r.status = $${String(params.push(query.status))}`]),
    ...(cursor === undefined ? [] : [
      `(r.created_at, r.id) < ($${String(params.push(cursor.createdAt))}::timestamptz, $${String(params.push(cursor.id))})`,
    ]),
  ])
  const rows = (await db.query<ReportRow>(
    `${built.sql}\n     ORDER BY r.created_at DESC, r.id DESC LIMIT $${String(built.params.push(query.limit + 1))}`,
    built.params,
  )).rows.filter((row) => withinBound(auth, row))
  const page = rows.slice(0, query.limit)
  const last = page.at(-1)
  return {
    data: page.map((row) => dreamForAudience(developerDream(row), seesDeploymentState(auth))),
    ...(rows.length > query.limit && last !== undefined ? { next_cursor: encodeUsageCursor(last.created_at, last.id) } : {}),
  }
}

function parseListCursor(raw: string): { readonly createdAt: string; readonly id: string } {
  try {
    const cursor = decodeUsageCursor(raw)
    if (!isDreamRunId(cursor.id)) throw queryError("cursor does not belong to this listing", "cursor")
    return cursor
  } catch (error) {
    if (error instanceof EngineError) throw queryError("cursor does not belong to this listing", "cursor")
    throw error
  }
}

/**
 * `GET /v2/memory/dreams/{id}/actions`: the actions of this run whose source entry is visible to the caller, ordered by
 * `seq`.
 */
export async function listDreamActions(db: Queryable, auth: AuthContext, dreamId: string, query: {
  readonly limit: number
  readonly cursor?: string | undefined
}): Promise<{ readonly data: readonly DeveloperDreamAction[]; readonly next_cursor?: string }> {
  const after = query.cursor === undefined ? undefined : parseActionCursor(query.cursor)
  if (query.cursor !== undefined && after === undefined) throw queryError("cursor does not belong to this listing", "cursor")
  const run = await readReportRow(db, auth, dreamId)
  if (run === undefined) throw dreamNotFound()
  const params: unknown[] = []
  const visibility = entryVisibility(params, auth)
  // The kept fact may live in an entry the caller cannot see, and its id contains the entry id, so it is returned only
  // if it passes the same visibility check.
  const targetVisible = `EXISTS (SELECT 1 ${visibility.from} WHERE ${visibility.where.join(" AND ")}
      AND e.deleted = FALSE AND e.id = split_part(a.target_fact_id, ':', 2))`
  const rows = (await db.query<DreamActionRow>(
    `SELECT a.seq, a.fact_id, a.entry_id, a.action, a.reason, a.state, a.proposal_id,
            CASE WHEN a.target_fact_id IS NOT NULL AND ${targetVisible} THEN a.target_fact_id END AS target_fact_id,
            ${utcTimestampText("a.created_at")} AS created_at
       ${visibility.from}
       JOIN memory_dream_actions AS a ON a.tenant = e.tenant AND a.entry_id = e.id
      WHERE ${visibility.where.join(" AND ")} AND e.deleted = FALSE
        AND a.run_id = $${String(params.push(dreamId))} AND a.seq > $${String(params.push(after ?? 0))}
      ORDER BY a.seq
      LIMIT $${String(params.push(query.limit + 1))}`,
    params,
  )).rows
  const page = rows.slice(0, query.limit)
  const last = page.at(-1)
  return {
    data: page.map(developerDreamAction),
    ...(rows.length > query.limit && last !== undefined ? { next_cursor: actionCursor(last.seq) } : {}),
  }
}

/** Shape of `GET /v2/jobs/{drm_…}`. It has no `result`; the report is at `GET /v2/memory/dreams/{id}`. */
export type DeveloperDreamJob = {
  readonly id: string
  readonly kind: "dream"
  readonly status: DreamStatus
  readonly stage: "memory.dream"
  readonly space_id: string
  readonly progress?: { readonly done: number }
  readonly error?: DeveloperDream["error"]
  readonly created_at: string
  readonly updated_at: string
}

export async function readDreamJob(db: Queryable, auth: AuthContext, dreamId: string): Promise<DeveloperDreamJob | undefined> {
  const row = await readReportRow(db, auth, dreamId)
  if (row === undefined) return undefined
  const report = dreamForAudience(developerDream(row), seesDeploymentState(auth))
  return {
    id: row.id,
    kind: "dream" as const,
    status: row.status,
    stage: "memory.dream",
    space_id: row.space_id,
    ...(row.full ? { progress: { done: countsOf(row).checked ?? 0 } } : {}),
    ...(report.error === undefined ? {} : { error: report.error }),
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

/**
 * `POST /v2/memory/dreams/{id}/undo`. The path has no Space, so the run is read without a lock first to find it (404 if
 * invisible); then a slot is taken and the write transaction opens. Order: write authority, Space `FOR UPDATE`,
 * idempotency, checks (same as start), exclusive suppression lock, run row, then actions, marks and vetoes. Undoing an
 * already undone run returns 200 with the original report and writes no second audit event.
 */
export async function undoDreamCommand(
  engine: Engine,
  auth: AuthContext,
  command: {
    readonly dreamId: string
    readonly idempotencyKey: string | undefined
    readonly limiter: DeveloperLimiter
    /**
     * Reverts actions landed by approval (`revertLandedActions` in `memory-dream-landing.ts`). Passed in by the route
     * instead of imported: landing imports `memory-governance.ts` → `file-write.ts` → `developer-entry.ts`, which
     * imports this file, and in that cycle `DeveloperEntrySchema` is still undefined when `FileWriteResponseSchema` is
     * evaluated.
     */
    readonly revertLanded: (scoped: Engine) => RevertLandedActions
  },
): Promise<DeveloperDream> {
  const scoped = scopeEngine(engine, auth)
  const found = await readReportRow(scoped.db, auth, command.dreamId)
  if (found === undefined || !isDreamCell(found.cell)) throw dreamNotFound()
  const { space_id: spaceId } = found
  const cell = found.cell
  return withSpaceWriteSlot(command.limiter, auth, spaceId, () => spaceWriteTransaction(scoped, async (tx) => {
    await guardTenantLifecycleWrite(tx, auth.tenant_id)
    const write = await openEntryWrite(tx, scoped, auth, { access: "trash", spaceId })
    const decision = await beginOptionalIdempotentCommand(tx, {
      auth, key: command.idempotencyKey, operation: "v2:memory-dreams:undo",
      input: { dream_id: command.dreamId }, responseSchema: DeveloperDreamSchema,
    })
    if (decision?.kind === "replay") return dreamForAudience(decision.body, seesDeploymentState(auth))
    await assertMayDream(write, auth, cell)
    const outcome = await undoDreamRun(
      tx, { tenant: auth.tenant_id, id: command.dreamId, spaceId, cell }, auth.principal_id, command.revertLanded(scoped),
    )
    if (outcome.kind === "undone") {
      await recordGovernanceEvent(tx, scoped, auth, {
        action: "memory.dream.undo", resourceKind: "dream", resourceId: command.dreamId, spaceId,
      })
    }
    const row = await readReportRow(tx, auth, command.dreamId)
    if (row === undefined) throw dreamNotFound()
    const body = dreamForAudience(developerDream(row), seesDeploymentState(auth))
    await completeOptionalIdempotentCommand({ tx, decision, status: 200, body })
    return body
  }))
}
