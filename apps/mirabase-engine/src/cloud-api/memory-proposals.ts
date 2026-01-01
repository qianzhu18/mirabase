import type { Queryable } from "@mirabase/database"
import { withdrawnAtUserRequestSql } from "../memory/provenance.js"
import { z } from "zod"

import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"
import { lockSuppressionScopeExclusiveIn } from "../consolidation/fact-suppressions.js"
import { agentCell, isDreamCell, suppressionScopeOfCell } from "../dreaming/cells.js"
import {
  developerDreamJudgment, developerMemoryProposal, DeveloperMemoryProposalSchema, dreamJudgmentColumns, dreamProposalColumns,
  isDreamProposalId, lockDreamProposal, rejectDreamProposal, type DeveloperDreamJudgment, type DeveloperMemoryProposal,
  type DreamJudgmentRow, type DreamProposalKind, type DreamProposalRow, type DreamProposalStatus,
} from "../dreaming/proposals.js"
import { isDreamRunId } from "../dreaming/runs-store.js"
import { entryIdOfDistilledFact } from "../consolidation/entry-distillation.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { agentMemoryRef } from "../entries/agent-memory-policy.js"
import { decodeUsageCursor, encodeUsageCursor } from "../lifecycle/llm-usage-events.js"
import { recordGovernanceEvent } from "../access/access-events.js"
import type { AuthContext } from "../access/auth/index.js"
import { withSpaceWriteSlot, type DeveloperLimiter } from "./developer-limits.js"
import { openEntryWrite } from "./entry-commands.js"
import { beginOptionalIdempotentCommand, completeOptionalIdempotentCommand } from "../requests/idempotency.js"
import { landDreamProposal } from "./memory-dream-landing.js"
import { assertMayDream } from "./memory-dreams.js"
import { lockEntriesNowait, type DeveloperMemory } from "./memory-governance.js"
import { queryError } from "./resources/developer-page.js"
import { entryVisibility } from "../entries/entry-store.js"
import { authSpaceBound, spaceAccessMode, spaceAccessPredicate, spaceOwnerExpression } from "../access/space-access.js"
import { spaceWriteTransaction } from "./space-write-transaction.js"
import { engineInTransaction, scopeEngine } from "../access/tenant-scope.js"

/**
 * Reads, approval and rejection of dreaming proposals on `/v2`. Table writes are in `dreaming/proposals.ts`; identity,
 * visibility, idempotency and audit live here, because `dreaming/` does not import `cloud-api/`.
 *
 * Visibility: the Space must be visible to the caller, including key narrowing and the delegated Space set. Agent-cell
 * proposals are visible only to that agent and the Space owner. Every source entry must also be visible to the caller
 * (`entryVisibility`, which applies the read root): one member outside the read root makes the whole proposal a 404 and
 * hides it from lists. A proposal contains verbatim quotes, so a caller who cannot see every member sees nothing.
 *
 * Reject and approve require the same rights as undo for the same cell (`assertMayDream`). Approval lands in
 * `memory-dream-landing.ts`.
 */

export const RejectMemoryProposalRequestSchema = z.object({}).strict()
export const ApproveMemoryProposalRequestSchema = z.object({}).strict()

export function proposalNotFound(): EngineError {
  return new EngineError("not_found", 404, "Proposal not found", "proposal_id")
}

function proposalClosed(): EngineError {
  return new EngineError("proposal_closed", 409, "this proposal is no longer open")
}

type ProposalQuery = { readonly params: unknown[]; readonly sql: string }

/**
 * Builds the proposal SELECT with visibility. `filters` are extra WHERE conditions (alias `p` for the proposal); only
 * this file passes them, as constants and placeholders. "Every source visible" is expressed as "no source invisible":
 * each id in `entry_ids` must be found under `entryVisibility` and not be in the trash.
 */
function proposalQuery(
  auth: AuthContext,
  build: (params: unknown[]) => readonly string[],
  options: { readonly columns?: string; readonly includeJudgmentsOnly?: boolean } = {},
): ProposalQuery {
  const params: unknown[] = []
  const tenant = `$${String(params.push(auth.tenant_id))}`
  const principal = `$${String(params.push(auth.principal_id))}`
  const agent = agentMemoryRef(auth)
  const ownCell = agent === undefined ? "NULL::text" : `$${String(params.push(agentCell(agent)))}`
  const mode = spaceAccessMode(auth)
  const owner = `${spaceOwnerExpression("s")} = ${principal}`
  const visibility = entryVisibility(params, auth)
  const filters = build(params)
  return {
    params,
    sql: `SELECT ${options.columns ?? dreamProposalColumns("p")}
      FROM memory_dream_proposals AS p
      JOIN collections AS s ON s.tenant = p.tenant AND s.id = p.space_id AND s.deleted = FALSE
       AND ${spaceAccessPredicate("s", principal, mode)}
     WHERE p.tenant = ${tenant} AND (p.cell = 'project' OR p.cell = ${ownCell} OR ${owner})
       ${options.includeJudgmentsOnly === true ? "" : "AND p.state NOT IN ('shadow', 'discarded')"}
       AND NOT EXISTS (
         SELECT 1 FROM unnest(p.entry_ids) AS source (entry_id)
          WHERE NOT EXISTS (
            SELECT 1 ${visibility.from}
             WHERE ${visibility.where.join(" AND ")} AND e.deleted = FALSE AND e.id = source.entry_id))
       -- A proposal holds the text of its members (proposed_text, evidence). While a request to forget covers a member
       -- (retired or marked) the proposal is not read; it is kept, so undoing the request brings it back.
       AND NOT EXISTS (
         SELECT 1 FROM facts AS member
          WHERE member.tenant = p.tenant AND member.id = ANY(p.member_ids)
            AND member.status = 'deleted' AND ${withdrawnAtUserRequestSql("member")})
       ${filters.map((filter) => `AND ${filter}`).join("\n       ")}`,
  }
}

/**
 * `spaceAccessPredicate` applies key narrowing. The delegated Space set is checked again here, and a row outside it is
 * treated as absent.
 */
function withinBound(auth: AuthContext, row: { readonly space_id: string }): boolean {
  const bound = authSpaceBound(auth)
  return bound === undefined || bound.includes(row.space_id)
}

async function readProposalRow(db: Queryable, auth: AuthContext, proposalId: string): Promise<DreamProposalRow | undefined> {
  if (!isDreamProposalId(proposalId)) return undefined
  const query = proposalQuery(auth, (params) => [`p.id = $${String(params.push(proposalId))}`])
  const row = (await db.query<DreamProposalRow>(query.sql, query.params)).rows[0]
  return row !== undefined && withinBound(auth, row) ? row : undefined
}

/** `GET /v2/memory/proposals/{id}`. Invisible and missing proposals return the same 404. */
export async function readMemoryProposal(db: Queryable, auth: AuthContext, proposalId: string): Promise<DeveloperMemoryProposal> {
  const row = await readProposalRow(db, auth, proposalId)
  if (row === undefined) throw proposalNotFound()
  return developerMemoryProposal(row)
}

/**
 * With dreaming enabled, adds to each memory the `open` proposals visible to the caller. A grouped memory matches when
 * a proposal involves any group member. The memories passed in are already checked for visibility; proposal visibility
 * is checked separately (the sources of all members must be visible).
 */
export async function withPendingProposals(
  db: Queryable,
  auth: AuthContext,
  memories: readonly DeveloperMemory[],
): Promise<readonly DeveloperMemory[]> {
  const memberIds = (memory: DeveloperMemory): readonly string[] => [memory.id, ...(memory.sources ?? []).map((source) => source.memory_id)]
  const factIds = [...new Set(memories.flatMap(memberIds))].filter((id) => entryIdOfDistilledFact(id) !== undefined)
  if (factIds.length === 0) return memories
  const query = proposalQuery(auth, (params) => ["p.state = 'open'", `p.member_ids && $${String(params.push(factIds))}::text[]`], {
    columns: "p.id, p.space_id, p.member_ids, p.created_at",
  })
  const rows = (await db.query<{ readonly id: string; readonly space_id: string; readonly member_ids: readonly string[] }>(
    `${query.sql}\n     ORDER BY p.created_at, p.id`, query.params,
  )).rows.filter((row) => withinBound(auth, row))
  if (rows.length === 0) return memories
  return memories.map((memory) => {
    const ids = new Set(memberIds(memory))
    const pending = rows.filter((row) => row.member_ids.some((member) => ids.has(member))).map((row) => row.id)
    return pending.length === 0 ? memory : { ...memory, pending_proposals: pending }
  })
}

export type MemoryProposalListQuery = {
  readonly limit: number
  readonly cursor?: string | undefined
  /** Defaults to `open`. */
  readonly status: DreamProposalStatus
  readonly dreamId?: string | undefined
}

/** `GET /v2/spaces/{s}/memory/proposals`, oldest first. The caller has already checked that the Space is visible. */
export async function listMemoryProposals(db: Queryable, auth: AuthContext, spaceId: string, query: MemoryProposalListQuery): Promise<{
  readonly data: readonly DeveloperMemoryProposal[]
  readonly next_cursor?: string
}> {
  const cursor = query.cursor === undefined ? undefined : parseListCursor(query.cursor)
  const built = proposalQuery(auth, (params) => [
    `p.space_id = $${String(params.push(spaceId))}`,
    `p.state = $${String(params.push(query.status))}`,
    ...(query.dreamId === undefined ? [] : [`p.dream_run_id = $${String(params.push(query.dreamId))}`]),
    ...(cursor === undefined ? [] : [
      `(p.created_at, p.id) > ($${String(params.push(cursor.createdAt))}::timestamptz, $${String(params.push(cursor.id))})`,
    ]),
  ])
  const rows = (await db.query<DreamProposalRow>(
    `${built.sql}\n     ORDER BY p.created_at, p.id LIMIT $${String(built.params.push(query.limit + 1))}`,
    built.params,
  )).rows.filter((row) => withinBound(auth, row))
  const page = rows.slice(0, query.limit)
  const last = page.at(-1)
  return {
    data: page.map(developerMemoryProposal),
    ...(rows.length > query.limit && last !== undefined ? { next_cursor: encodeUsageCursor(last.created_at, last.id) } : {}),
  }
}

/**
 * `GET /v2/memory/dreams/{id}/judgments`: all judgments of this run (`open` and later states, `shadow`, `discarded`),
 * ordered by `created_at, id`. Visibility is the same as for proposal reads: all member sources visible, and agent
 * cells only for that agent and the owner. The caller has already read the report, which returns 404 when the run is
 * invisible.
 */
export async function listDreamJudgments(db: Queryable, auth: AuthContext, dreamId: string, query: {
  readonly limit: number
  readonly cursor?: string | undefined
}): Promise<{ readonly data: readonly DeveloperDreamJudgment[]; readonly next_cursor?: string }> {
  if (!isDreamRunId(dreamId)) return { data: [] }
  const cursor = query.cursor === undefined ? undefined : parseListCursor(query.cursor)
  const built = proposalQuery(auth, (params) => [
    `p.dream_run_id = $${String(params.push(dreamId))}`,
    // Only rows written by the D4 step carry judgment metadata.
    "p.judgment IS NOT NULL",
    ...(cursor === undefined ? [] : [
      `(p.created_at, p.id) > ($${String(params.push(cursor.createdAt))}::timestamptz, $${String(params.push(cursor.id))})`,
    ]),
  ], { columns: dreamJudgmentColumns("p"), includeJudgmentsOnly: true })
  const rows = (await db.query<DreamJudgmentRow>(
    `${built.sql}\n     ORDER BY p.created_at, p.id LIMIT $${String(built.params.push(query.limit + 1))}`,
    built.params,
  )).rows.filter((row) => withinBound(auth, row))
  const page = rows.slice(0, query.limit)
  const last = page.at(-1)
  return {
    data: page.map(developerDreamJudgment),
    ...(rows.length > query.limit && last !== undefined ? { next_cursor: encodeUsageCursor(last.created_at, last.id) } : {}),
  }
}

function parseListCursor(raw: string): { readonly createdAt: string; readonly id: string } {
  try {
    const cursor = decodeUsageCursor(raw)
    if (!isDreamProposalId(cursor.id)) throw queryError("cursor does not belong to this listing", "cursor")
    return cursor
  } catch (error) {
    if (error instanceof EngineError) throw queryError("cursor does not belong to this listing", "cursor")
    throw error
  }
}

function landable(proposal: DreamProposalRow): proposal is DreamProposalRow & { readonly kind: Exclude<DreamProposalKind, "conflict" | "promote"> } {
  return proposal.kind === "merge" || proposal.kind === "supersede"
}

/**
 * The receipt stored in the idempotency ledger carries no user text: the ledger keeps rows for 24 hours and forget or
 * purge cannot erase them. A replay re-reads the proposal row (`replayedProposal`); a proposal does not change after
 * approval or rejection, so the result matches the first response, and an erased proposal is 404.
 */
function withoutUserText(body: DeveloperMemoryProposal): DeveloperMemoryProposal {
  const { evidence: _evidence, times: _times, proposed_text: _proposedText, ...receipt } = body
  return receipt
}

async function replayedProposal(tx: Queryable, auth: AuthContext, proposalId: string): Promise<DeveloperMemoryProposal> {
  const row = await readProposalRow(tx, auth, proposalId)
  if (row === undefined) throw proposalNotFound()
  return developerMemoryProposal(row)
}

/**
 * `POST /v2/memory/proposals/{id}/approve`. The path has no Space, so the proposal is read without a lock first to find
 * it (404 if invisible); then a slot is taken and the write transaction opens. Order: write authority, Space `FOR
 * UPDATE`, idempotency (replay precedes every check), checks, member entries (ascending, `NOWAIT`; `space_busy` on
 * failure), the exclusive suppression lock of this cell, run row, proposal row, then a re-read as the caller after
 * locking (404 if erased). A proposal that is not `open` is 409 `proposal_closed`; `conflict` and `promote` are 422. If
 * the members changed, the proposal becomes `stale` in the same transaction, which commits, and the response is 409
 * `proposal_closed`. Approval does not count toward the `writes` quota or bytes and emits no change event.
 */
export async function approveMemoryProposalCommand(
  engine: Engine,
  auth: AuthContext,
  command: { readonly proposalId: string; readonly idempotencyKey: string | undefined; readonly limiter: DeveloperLimiter },
): Promise<DeveloperMemoryProposal> {
  const scoped = scopeEngine(engine, auth)
  const found = await readProposalRow(scoped.db, auth, command.proposalId)
  if (found === undefined || !isDreamCell(found.cell)) throw proposalNotFound()
  const { space_id: spaceId } = found
  const cell = found.cell
  const memberEntries = found.member_ids.flatMap((member) => entryIdOfDistilledFact(member) ?? [])
  const outcome = await withSpaceWriteSlot(command.limiter, auth, spaceId, () => spaceWriteTransaction(scoped, async (tx) => {
    await guardTenantLifecycleWrite(tx, auth.tenant_id)
    const write = await openEntryWrite(tx, scoped, auth, { access: "trash", spaceId })
    const decision = await beginOptionalIdempotentCommand(tx, {
      auth, key: command.idempotencyKey, operation: "v2:memory-proposals:approve",
      input: { proposal_id: command.proposalId }, responseSchema: DeveloperMemoryProposalSchema,
    })
    if (decision?.kind === "replay") return { kind: "done" as const, body: await replayedProposal(tx, auth, command.proposalId) }
    await assertMayDream(write, auth, cell, "proposal_id")
    const entries = await lockEntriesNowait(tx, auth.tenant_id, memberEntries.toSorted())
    await lockSuppressionScopeExclusiveIn(tx, auth.tenant_id, suppressionScopeOfCell(spaceId, cell))
    await tx.query("SELECT 1 FROM memory_dream_runs WHERE tenant = $1 AND id = $2 FOR UPDATE", [auth.tenant_id, found.dream_run_id])
    const locked = await lockDreamProposal(tx, auth.tenant_id, command.proposalId)
    if (locked === undefined || await readProposalRow(tx, auth, command.proposalId) === undefined) throw proposalNotFound()
    if (locked.state !== "open") throw proposalClosed()
    if (!landable(locked)) {
      throw new EngineError("validation_error", 422, "a conflict is settled by correcting or forgetting one of its members; reject it if you do not want it", "proposal_id")
    }
    const landed = await landDreamProposal(tx, engineInTransaction(scoped, tx), auth, { proposal: locked, cell, entries })
    // Marking the proposal `stale` must commit, so return from the transaction and raise the error after commit.
    // Nothing is recorded in the idempotency ledger: the next attempt finds a proposal that is not `open`.
    if (landed === "stale") return { kind: "stale" as const }
    await recordGovernanceEvent(tx, scoped, auth, {
      action: "memory.proposal.approve", resourceKind: "proposal", resourceId: command.proposalId, spaceId,
    })
    const row = await readProposalRow(tx, auth, command.proposalId)
    if (row === undefined) throw proposalNotFound()
    const body = developerMemoryProposal(row)
    await completeOptionalIdempotentCommand({ tx, decision, status: 200, body: withoutUserText(body) })
    return { kind: "done" as const, body }
  }))
  if (outcome.kind === "stale") throw proposalClosed()
  return outcome.body
}

/**
 * `POST /v2/memory/proposals/{id}/reject`. The path has no Space, so the proposal is read without a lock first to find
 * it (404 if invisible); then a slot is taken and the write transaction opens. Order: write authority, Space `FOR
 * UPDATE` (`trash` access), idempotency, checks (same as undo), proposal row `FOR UPDATE`, veto. A proposal that is no
 * longer `open` is 409 `proposal_closed`, but a replay with the same idempotency key takes precedence. Rejection writes
 * no suppression.
 */
export async function rejectMemoryProposalCommand(
  engine: Engine,
  auth: AuthContext,
  command: { readonly proposalId: string; readonly idempotencyKey: string | undefined; readonly limiter: DeveloperLimiter },
): Promise<DeveloperMemoryProposal> {
  const scoped = scopeEngine(engine, auth)
  const found = await readProposalRow(scoped.db, auth, command.proposalId)
  if (found === undefined || !isDreamCell(found.cell)) throw proposalNotFound()
  const { space_id: spaceId } = found
  const cell = found.cell
  return withSpaceWriteSlot(command.limiter, auth, spaceId, () => spaceWriteTransaction(scoped, async (tx) => {
    await guardTenantLifecycleWrite(tx, auth.tenant_id)
    const write = await openEntryWrite(tx, scoped, auth, { access: "trash", spaceId })
    const decision = await beginOptionalIdempotentCommand(tx, {
      auth, key: command.idempotencyKey, operation: "v2:memory-proposals:reject",
      input: { proposal_id: command.proposalId }, responseSchema: DeveloperMemoryProposalSchema,
    })
    if (decision?.kind === "replay") return replayedProposal(tx, auth, command.proposalId)
    await assertMayDream(write, auth, cell, "proposal_id")
    const locked = await lockDreamProposal(tx, auth.tenant_id, command.proposalId)
    // Re-read as the caller after locking: a proposal erased by forget or purge since the unlocked read, or whose
    // sources left the read root, is treated as missing.
    if (locked === undefined || await readProposalRow(tx, auth, command.proposalId) === undefined) throw proposalNotFound()
    if (locked.state !== "open") throw proposalClosed()
    await rejectDreamProposal(tx, auth.tenant_id, locked, auth.principal_id)
    await recordGovernanceEvent(tx, scoped, auth, {
      action: "memory.proposal.reject", resourceKind: "proposal", resourceId: command.proposalId, spaceId,
    })
    const row = await readProposalRow(tx, auth, command.proposalId)
    if (row === undefined) throw proposalNotFound()
    const body = developerMemoryProposal(row)
    await completeOptionalIdempotentCommand({ tx, decision, status: 200, body: withoutUserText(body) })
    return body
  }))
}
