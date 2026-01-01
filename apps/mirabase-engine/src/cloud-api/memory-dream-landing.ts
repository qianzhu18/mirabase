import type { Transaction } from "@mirabase/database"
import { runAcrossAllTenants, runInTenantScope } from "@mirabase/database"

import { CANDIDATE_REVIEW_STATE, entryIdOfDistilledFact, liveFactSql } from "../consolidation/entry-distillation.js"
import {
  liftCorrectionSuppression, lockSuppressionScopeExclusiveIn, sourcesWithoutQuotesOf, suppressedAmong,
} from "../consolidation/fact-suppressions.js"
import { suppressionScopeOfCell, type DreamCell } from "../dreaming/cells.js"
import { confirmedFactSql, factDigestSql } from "../dreaming/marks.js"
import {
  dreamProposalMembersUnchanged, DreamProposalPlanSchema, markDreamProposalApproved, markDreamProposalStale, type DreamProposalRow,
} from "../dreaming/proposals.js"
import type { RevertLandedActions } from "../dreaming/undo.js"
import type { Engine } from "../engine.js"
import { withEngineTenant } from "../engine.js"
import { EngineError } from "../engine-error.js"
import type { EntryRow } from "../entries/entry-state.js"
import { applyUserDirectives, keepWithdrawnAtUserRequest, withdrawnAtUserRequest } from "../consolidation/directive-retirement.js"
import { directiveMode } from "../memory/capability-switches.js"
import { ingestFacts } from "../memory/facts.js"
import { dropMemoryRelationsTo, inheritMergedProvenance, recordMemoryRelations, releaseMergedProvenance } from "../memory/provenance.js"
import type { MemoryFactInput } from "../memory-model/facts.js"
import type { AuthContext } from "../access/auth/index.js"
import {
  closeFacts, dropFromLedger, factText, lockEntriesNowait, lockFactCopies, restoreClosedValidity, revivedFact, stillCorrected, suppress, supersededStates,
  SUPERSEDED_CANDIDATE_STATE_PREFIX, SUPERSEDED_STATE_PREFIX,
  type FactRow, type StillCorrected,
} from "./memory-governance.js"
import { engineInTransaction } from "../access/tenant-scope.js"

/**
 * Landing an approved dreaming proposal, and its undo. It needs functions of `memory-governance.ts` and therefore lives
 * in `cloud-api/`; `dreaming/` does not import `cloud-api/`, so undo is wired back to `dreaming/undo.ts` through a
 * callback.
 *
 * An approved supersede or merge is a correction using existing facts: each fact to close gets a `correct` suppression,
 * leaves the ledger and goes through `closeFacts` with status `superseded:dream:<run>`. Readers judge by `status` and
 * `recorded_to`, as for corrections. Copies of the same statement are closed together (`lockFactCopies`, the same rule
 * as for corrections): suppression is per statement within a Space cell, so closing one copy would leave the others
 * listed until their entry is distilled again and would block other proposals on the suppression forever. Every closed
 * fact has its own link row and action row, and undo decides per fact.
 *
 * Links (`memory_fact_links`) form the union of sources of a merge: the text and `sources` of `facts` are never
 * changed, and `provenance` reads the source quotes through the links.
 *
 * Lock order. Approve: write authority, Space, idempotency, member entries (ascending, `NOWAIT`), suppression exclusive
 * lock of the cell, run row, proposal row, then change facts and write suppressions, then links and actions. Undo:
 * write authority, Space, idempotency, suppression exclusive lock, run row, proposals, then marks, actions and vetoes,
 * then source entries (`NOWAIT`), then restore facts and lift suppressions. Any path that takes an entry lock while
 * holding the suppression exclusive lock uses `NOWAIT`, so it cannot join a wait cycle.
 */

const LANDED_ACTION_SQL = "('supersede', 'merge')"

function dreamClosedStates(runId: string): { readonly live: string; readonly candidate: string } {
  return supersededStates(`dream:${runId}`)
}

type MemberRow = FactRow & { readonly version_id: string; readonly digest: string }

/**
 * Reads the current state of the members (version of the ledger row, content digest). The caller holds their entry
 * locks and the suppression exclusive lock.
 */
async function readMembers(tx: Transaction, tenant: string, memberIds: readonly string[]): Promise<ReadonlyMap<string, MemberRow>> {
  const rows = await tx.query<MemberRow>(
    `SELECT f.id, f.kind, f.statement, f.review_state, f.valid_from, f.sources, ledger.version_id, ${factDigestSql("f")} AS digest
       FROM facts AS f
       JOIN entry_distillations AS ledger ON ledger.tenant = f.tenant AND ledger.entry_id = split_part(f.id, ':', 2)
      WHERE f.tenant = $1 AND f.id = ANY($2::text[])`,
    [tenant, [...memberIds]],
  )
  return new Map(rows.rows.map((row) => [row.id, row]))
}

function quotesOf(fact: Pick<FactRow, "sources">): readonly string[] {
  return (fact.sources ?? []).flatMap((source) => source.quote === undefined || source.quote.trim() === "" ? [] : [source.quote])
}

type ClosedSnapshot = {
  readonly id: string
  readonly entry_id: string
  readonly version_id: string
  readonly digest: string
  readonly review_state: string | null
}

/** Snapshots the facts to close before closing them; undo uses it to tell whether they changed after the approval. */
async function snapshotClosing(
  tx: Transaction,
  tenant: string,
  copies: readonly { readonly entry_id: string; readonly id: string }[],
): Promise<readonly ClosedSnapshot[]> {
  return (await tx.query<ClosedSnapshot>(
    `SELECT f.id, copy.entry_id, ledger.version_id, ${factDigestSql("f")} AS digest, f.review_state
       FROM unnest($2::text[], $3::text[]) AS copy (id, entry_id)
       JOIN facts AS f ON f.tenant = $1 AND f.id = copy.id
       JOIN entry_distillations AS ledger ON ledger.tenant = f.tenant AND ledger.entry_id = copy.entry_id
      ORDER BY f.id`,
    [tenant, copies.map((copy) => copy.id), copies.map((copy) => copy.entry_id)],
  )).rows
}

type Copy = { readonly entry_id: string; readonly id: string }

/**
 * Reports whether a copy outside the proposal is confirmed (`confirmedFactSql`; `close` and `keep` excluded). Such
 * copies are not in the proposal, so the reviewer cannot see them and the confirmation check covers only the two
 * members. Closing them along would bypass that check, so the proposal becomes `stale`.
 */
async function confirmedOutsidePlan(tx: Transaction, tenant: string, copies: readonly Copy[], members: readonly string[]): Promise<boolean> {
  const outside = copies.filter((copy) => !members.includes(copy.id))
  if (outside.length === 0) return false
  return (await tx.query(
    `SELECT 1
       FROM unnest($2::text[], $3::text[]) AS copy (id, entry_id)
       JOIN facts AS f ON f.tenant = $1 AND f.id = copy.id
       JOIN entry_distillations AS ledger ON ledger.tenant = f.tenant AND ledger.entry_id = copy.entry_id
      WHERE ${confirmedFactSql("f", "ledger")}
      LIMIT 1`,
    [tenant, outside.map((copy) => copy.id), outside.map((copy) => copy.entry_id)],
  )).rows.length > 0
}

/**
 * Returns the facts that stay in the ledgers of these entries besides those to close (`keep` and any third fact from
 * the same quote included). Their quotes must not be suppressed.
 */
async function factsStayingIn(
  tx: Transaction,
  tenant: string,
  entryIds: readonly string[],
  closing: readonly string[],
): Promise<ReadonlyMap<string, readonly Pick<FactRow, "sources">[]>> {
  const rows = (await tx.query<Pick<FactRow, "sources"> & { readonly entry_id: string }>(
    `SELECT d.entry_id, f.sources
       FROM entry_distillations AS d
       JOIN facts AS f ON f.tenant = d.tenant AND f.id = ANY(d.fact_ids)
      WHERE d.tenant = $1 AND d.entry_id = ANY($2::text[]) AND NOT (f.id = ANY($3::text[])) AND ${liveFactSql("f")}`,
    [tenant, [...new Set(entryIds)], [...closing]],
  )).rows
  const byEntry = new Map<string, Pick<FactRow, "sources">[]>()
  for (const row of rows) byEntry.set(row.entry_id, [...(byEntry.get(row.entry_id) ?? []), { sources: row.sources }])
  return byEntry
}

type ApprovedPlan = { readonly keep: string; readonly close: readonly string[] }

function validPlan(proposal: DreamProposalRow): ApprovedPlan | undefined {
  const parsed = DreamProposalPlanSchema.safeParse(proposal.plan)
  if (!parsed.success) return undefined
  const { keep, close } = parsed.data
  const expected = new Set([keep, ...close])
  // `keep` and `close` partition the members exactly.
  if (close.length === 0 || close.includes(keep) || expected.size !== proposal.member_ids.length) return undefined
  return proposal.member_ids.every((member) => expected.has(member)) ? { keep, close } : undefined
}

async function insertLanding(
  tx: Transaction,
  input: {
    readonly tenant: string
    readonly proposal: DreamProposalRow & { readonly kind: "merge" | "supersede" }
    readonly cell: DreamCell
    readonly principalId: string
    readonly keep: MemberRow
    readonly closed: readonly ClosedSnapshot[]
  },
): Promise<void> {
  const { tenant, proposal, cell, principalId, keep, closed } = input
  await tx.query(
    `INSERT INTO memory_fact_links (tenant, fact_id, target_fact_id, space_id, cell, kind, dream_run_id, proposal_id, created_by,
                                    fact_digest, fact_version_id, target_digest)
     SELECT $1, closing.id, $3, $4, $5, $6, $7, $8, $9, closing.digest, closing.version_id, $12
       FROM unnest($2::text[], $10::text[], $11::text[]) AS closing (id, digest, version_id)
     ON CONFLICT (tenant, fact_id) DO UPDATE
       SET target_fact_id = EXCLUDED.target_fact_id, space_id = EXCLUDED.space_id, cell = EXCLUDED.cell, kind = EXCLUDED.kind,
           dream_run_id = EXCLUDED.dream_run_id, proposal_id = EXCLUDED.proposal_id, created_by = EXCLUDED.created_by, created_at = now(),
           fact_digest = EXCLUDED.fact_digest, fact_version_id = EXCLUDED.fact_version_id, target_digest = EXCLUDED.target_digest`,
    [
      tenant, closed.map((fact) => fact.id), keep.id, proposal.space_id, cell, proposal.kind, proposal.dream_run_id, proposal.id, principalId,
      closed.map((fact) => fact.digest), closed.map((fact) => fact.version_id), keep.digest,
    ],
  )
  await tx.query(
    `INSERT INTO memory_dream_actions (tenant, run_id, seq, fact_id, entry_id, action, reason, version_id, fact_digest, review_state_at,
                                       proposal_id, target_fact_id, target_version_id, target_digest)
     SELECT $1, $2, base.top + item.ordinal, item.fact_id, item.entry_id, $3, 'proposal', item.version_id, item.digest, item.review_state,
            $4, $5, $6, $7
       FROM unnest($8::text[], $9::text[], $10::text[], $11::text[], $12::text[])
            WITH ORDINALITY AS item (fact_id, entry_id, version_id, digest, review_state, ordinal)
      CROSS JOIN (SELECT COALESCE(max(seq), 0) AS top FROM memory_dream_actions WHERE tenant = $1 AND run_id = $2) AS base`,
    [
      tenant, proposal.dream_run_id, proposal.kind, proposal.id, keep.id, keep.version_id, keep.digest,
      closed.map((fact) => fact.id), closed.map((fact) => fact.entry_id), closed.map((fact) => fact.version_id),
      closed.map((fact) => fact.digest), closed.map((fact) => fact.review_state),
    ],
  )
}

/**
 * Checks and lands a proposal. The caller holds the member entries, the suppression exclusive lock of the cell, the run
 * row and the proposal row, and has verified that the proposal is `open` and of an approvable kind. If a member changed
 * relative to `members_state` or a suppression matches, the proposal is marked `stale` and `stale` is returned; the
 * caller commits and responds 409 `proposal_closed`.
 */
export async function landDreamProposal(
  tx: Transaction,
  inTx: Engine,
  auth: AuthContext,
  input: {
    readonly proposal: DreamProposalRow & { readonly kind: "merge" | "supersede" }
    readonly cell: DreamCell
    readonly entries: ReadonlyMap<string, EntryRow>
  },
): Promise<"approved" | "stale"> {
  const { proposal, cell, entries } = input
  const tenant = auth.tenant_id
  const markStale = async (): Promise<"stale"> => {
    await markDreamProposalStale(tx, tenant, proposal.id)
    return "stale"
  }
  const plan = validPlan(proposal)
  if (plan === undefined || !await dreamProposalMembersUnchanged(tx, tenant, proposal.id)) return markStale()
  const members = await readMembers(tx, tenant, proposal.member_ids)
  const keep = members.get(plan.keep)
  if (keep === undefined) return markStale()
  const suppressedMembers = await suppressedAmong(inTx, tx, {
    sharedScope: suppressionScopeOfCell(proposal.space_id, cell),
    members: [...members.values()].map((member) => ({
      id: member.id, entryId: entryIdOfDistilledFact(member.id) ?? "", statement: member.statement, quotes: quotesOf(member),
    })),
  })
  if (suppressedMembers.length > 0) return markStale()

  // All checks run before any write: marking `stale` commits, and a suppression written midway would commit with it.
  const closing: { readonly entry_id: string; readonly id: string }[] = []
  const suppressing: { readonly entry: EntryRow; readonly fact: MemberRow }[] = []
  for (const closeId of plan.close) {
    const fact = members.get(closeId)
    const entry = entries.get(entryIdOfDistilledFact(closeId) ?? "")
    if (fact === undefined || entry === undefined) return markStale()
    const copies = await lockFactCopies(tx, entry, fact)
    // The kept fact states the same as one to close, so a suppression would block it too. Nomination excludes identical
    // statements; this is the fallback.
    if (copies.some((copy) => copy.id === keep.id)) return markStale()
    closing.push(...copies)
    suppressing.push({ entry, fact })
  }
  if (await confirmedOutsidePlan(tx, tenant, closing, proposal.member_ids)) return markStale()
  // Quotes still used by facts that stay in the same entry (`keep`, a third fact) are not suppressed, or the next
  // distillation would filter those facts too. Undo lifts suppressions by reason and tolerates rows that were never
  // written.
  const staying = await factsStayingIn(tx, tenant, suppressing.map(({ entry }) => entry.id), closing.map((copy) => copy.id))
  for (const { entry, fact } of suppressing) {
    await suppress(inTx, auth, entry, { ...fact, sources: sourcesWithoutQuotesOf(inTx, fact.sources, staying.get(entry.id) ?? []) }, "correct")
  }
  const closed = await snapshotClosing(tx, tenant, closing)
  await dropFromLedger(tx, tenant, closing)
  // A merge joins the sources: before the merged facts' own rows are retired by the close, the kept fact inherits them,
  // so what supports it no longer depends on its own entry alone. A supersede does not: the old value's text does not
  // support the new value.
  if (proposal.kind === "merge") {
    await inheritMergedProvenance(tx, tenant, { keepId: keep.id, mergedIds: closed.map((fact) => fact.id) })
  } else {
    await recordMemoryRelations(tx, tenant, { memoryId: keep.id, relatedIds: closed.map((fact) => fact.id), relation: "updates", reason: "dream" })
  }
  await closeFacts(inTx, tx, closed.map((fact) => fact.id), dreamClosedStates(proposal.dream_run_id))
  await insertLanding(tx, { tenant, proposal, cell, principalId: auth.principal_id, keep, closed })
  await markDreamProposalApproved(tx, tenant, proposal.id, auth.principal_id)
  return "approved"
}

type LandedAction = {
  readonly seq: number
  readonly fact_id: string
  readonly entry_id: string
  readonly target_fact_id: string
  readonly proposal_id: string
  readonly review_state_at: string | null
}

type JudgedAction = LandedAction & {
  readonly still_closed: boolean
  /** Every condition on the closed fact holds. */
  readonly closed_ok: boolean
  /** The kept fact is as it was at approval. */
  readonly keep_live: boolean
  /**
   * The kept fact was closed by a later action of this run (a merge chain) with unchanged content: if that action can
   * be undone, so can this one. The value is that action's `seq`.
   */
  readonly keep_closed_by: number | null
}

/**
 * Evaluates what can be undone; the SQL compares facts and `undoableActions` concludes in descending `seq` order.
 * Conditions: the closed fact row still exists, was closed by this run, has unchanged content and a live source, and
 * its ledger was not rewritten since the approval and is still at that version. The kept fact still exists with the
 * same version and digest, and is either still current, in the ledger and with an unchanged `review_state`, or was
 * closed by a later action of this run that can itself be undone. The link row still exists. An action that fails any
 * condition is skipped and nothing of it changes.
 */
async function judgeLanded(tx: Transaction, tenant: string, runId: string, states: readonly string[]): Promise<readonly JudgedAction[]> {
  const memberStateMatches = (actual: string): string =>
    `EXISTS (SELECT 1 FROM jsonb_to_recordset(p.members_state) AS m (id text, review_state text)
              WHERE m.id = a.target_fact_id AND m.review_state IS NOT DISTINCT FROM ${actual})`
  const keepUnchanged = `keep.id IS NOT NULL AND keep_entry.deleted = FALSE AND keep_ledger.version_id = a.target_version_id
              AND ${factDigestSql("keep")} = a.target_digest`
  return (await tx.query<JudgedAction>(
    `SELECT a.seq, a.fact_id, a.entry_id, a.target_fact_id, a.proposal_id, a.review_state_at,
            (closed.review_state = ANY($3::text[])) IS TRUE AS still_closed,
            (closed.id IS NOT NULL AND closed.review_state = ANY($3::text[]) AND ${factDigestSql("closed")} = a.fact_digest
              AND source.deleted = FALSE AND ledger.version_id = a.version_id AND ledger.distilled_at <= a.created_at
              AND link.fact_id IS NOT NULL AND link.target_fact_id = a.target_fact_id AND link.dream_run_id = a.run_id) IS TRUE AS closed_ok,
            (${keepUnchanged} AND keep.status <> 'deleted' AND keep.review_state IS DISTINCT FROM '${CANDIDATE_REVIEW_STATE}'
              AND keep.id = ANY(keep_ledger.fact_ids) AND ${memberStateMatches("keep.review_state")}) IS TRUE AS keep_live,
            CASE WHEN (${keepUnchanged} AND keep.review_state = ANY($3::text[])) IS TRUE THEN
              (SELECT max(later.seq) FROM memory_dream_actions AS later
                WHERE later.tenant = a.tenant AND later.run_id = a.run_id AND later.fact_id = a.target_fact_id AND later.seq > a.seq
                  AND later.state = 'applied' AND later.action IN ${LANDED_ACTION_SQL}
                  AND ${memberStateMatches("later.review_state_at")})
            END AS keep_closed_by
       FROM memory_dream_actions AS a
       LEFT JOIN facts AS closed ON closed.tenant = a.tenant AND closed.id = a.fact_id
       LEFT JOIN entries AS source ON source.tenant = a.tenant AND source.id = a.entry_id
       LEFT JOIN entry_distillations AS ledger ON ledger.tenant = a.tenant AND ledger.entry_id = a.entry_id
       LEFT JOIN facts AS keep ON keep.tenant = a.tenant AND keep.id = a.target_fact_id
       LEFT JOIN entries AS keep_entry ON keep_entry.tenant = a.tenant AND keep_entry.id = split_part(a.target_fact_id, ':', 2)
       LEFT JOIN entry_distillations AS keep_ledger ON keep_ledger.tenant = a.tenant AND keep_ledger.entry_id = keep_entry.id
       LEFT JOIN memory_fact_links AS link ON link.tenant = a.tenant AND link.fact_id = a.fact_id
       LEFT JOIN memory_dream_proposals AS p ON p.tenant = a.tenant AND p.id = a.proposal_id
      WHERE a.tenant = $1 AND a.run_id = $2 AND a.state = 'applied' AND a.action IN ${LANDED_ACTION_SQL}
      ORDER BY a.seq`,
    [tenant, runId, [...states]],
  )).rows
}

/**
 * Concludes in descending `seq` order: if A merged into B and B into C, undoing B→C restores B, which is the `keep` of
 * A→B, so the `keep` of an earlier action counts as restored when the later one can be undone. Everything is decided
 * before any write so that the suppression logic sees all skipped actions. Returns the `seq` of the actions that can be
 * undone.
 */
function undoableActions(judged: readonly JudgedAction[], forgotten: ReadonlySet<string>): ReadonlySet<number> {
  const undoable = new Set<number>()
  for (const action of judged.toSorted((left, right) => right.seq - left.seq)) {
    if (!action.closed_ok || forgotten.has(action.fact_id)) continue
    if (action.keep_live || (action.keep_closed_by !== null && undoable.has(action.keep_closed_by))) undoable.add(action.seq)
  }
  return undoable
}

/**
 * Builds the row written back by undo: a former candidate returns to candidate (`deleted` + `pending`), others to their
 * `review_state` before the approval.
 */
function restoredFact(fact: FactRow, reviewStateAt: string | null): MemoryFactInput {
  return reviewStateAt === CANDIDATE_REVIEW_STATE
    ? { ...revivedFact(fact, CANDIDATE_REVIEW_STATE), status: "deleted" }
    : revivedFact(fact, reviewStateAt)
}

function withSkipped(kept: StillCorrected, source: EntryRow, skipped: readonly (FactRow & { readonly entry_id: string })[]): StillCorrected {
  return {
    entry: [...kept.entry, ...skipped.filter((fact) => fact.entry_id === source.id).map(factText)],
    shared: [...kept.shared, ...skipped.map(factText)],
  }
}

/**
 * Undoes the landed actions of an approval for `POST /v2/memory/dreams/{id}/undo`. The entries involved are locked with
 * `NOWAIT` before evaluating, since an evaluation made before locking may be outdated. For actions that can be undone,
 * the suppression is lifted, the fact restored and returned to the ledger, the link deleted and a veto written
 * (`proposal:<kind>`, so the same pair is not proposed again). Others are recorded as `conflict_skipped` and keep their
 * suppression and closed state. The approval's `status` stays `approved`; whether it is in effect is given by the
 * `state` of its actions.
 */
export function revertLandedActions(scoped: Engine): RevertLandedActions {
  return async (tx, run, principalId) => {
    const { tenant, id: runId } = run
    const listed = (await tx.query<Pick<LandedAction, "entry_id" | "target_fact_id">>(
      `SELECT entry_id, target_fact_id FROM memory_dream_actions
        WHERE tenant = $1 AND run_id = $2 AND state = 'applied' AND action IN ${LANDED_ACTION_SQL}`,
      [tenant, runId],
    )).rows
    if (listed.length === 0) return { undone: 0, conflictSkipped: 0 }
    const entries = await lockEntriesNowait(tx, tenant, [
      ...listed.map((action) => action.entry_id),
      ...listed.flatMap((action) => entryIdOfDistilledFact(action.target_fact_id) ?? []),
    ])
    const states = dreamClosedStates(runId)
    const stateList = [states.live, states.candidate]
    const judged = await judgeLanded(tx, tenant, runId, stateList)
    const facts = new Map((await tx.query<FactRow>(
      `SELECT id, kind, statement, review_state, valid_from, sources FROM facts
        WHERE tenant = $1 AND id = ANY($2::text[])`,
      [tenant, judged.map((action) => action.fact_id)],
    )).rows.map((row) => [row.id, row]))
    const inTx = engineInTransaction(scoped, tx)
    // The statement was forgotten later, for example through another copy. A `correct` suppression can be lifted but a
    // `forget` cannot: restoring the fact would bring back a forgotten statement.
    const forgotten = new Set(await suppressedAmong(inTx, tx, {
      sharedScope: suppressionScopeOfCell(run.spaceId, run.cell),
      reason: "forget",
      members: judged.flatMap((action) => {
        const fact = facts.get(action.fact_id)
        return fact === undefined ? [] : [{ id: fact.id, entryId: action.entry_id, statement: fact.statement, quotes: quotesOf(fact) }]
      }),
    }))
    const undoable = undoableActions(judged, forgotten)
    const undoing = judged.filter((action) => undoable.has(action.seq))
    const skipped = judged.filter((action) => !undoable.has(action.seq))
    // Skipped actions stay closed, so the fingerprints they share must be kept.
    const stillClosedSkipped = skipped.flatMap((action) => {
      const fact = facts.get(action.fact_id)
      return action.still_closed && fact !== undefined ? [{ ...fact, entry_id: action.entry_id }] : []
    })
    const kept = new Map<string, StillCorrected>()
    const revived: MemoryFactInput[] = []
    for (const action of undoing) {
      const fact = facts.get(action.fact_id)
      const source = entries.get(action.entry_id)
      if (fact === undefined || source === undefined) continue
      const others = kept.get(source.id) ?? withSkipped(await stillCorrected(tx, source, stateList), source, stillClosedSkipped)
      kept.set(source.id, others)
      await liftCorrectionSuppression(inTx, { entry: source, fact: factText(fact), stillCorrected: others })
      revived.push(restoredFact(fact, action.review_state_at))
      await tx.query(
        "UPDATE entry_distillations SET fact_ids = array_append(fact_ids, $3) WHERE tenant = $1 AND entry_id = $2",
        [tenant, action.entry_id, action.fact_id],
      )
    }
    // A fact a forget request covers stays withdrawn through this undo (`keepWithdrawnAtUserRequest`).
    const withdrawn = await withdrawnAtUserRequest(tx, tenant, revived.map((fact) => fact.id))
    await ingestFacts(inTx, revived)
    await restoreClosedValidity(tx, tenant, revived.flatMap((fact) => fact.status === "active" ? [fact.id] : []))
    await keepWithdrawnAtUserRequest(inTx, withdrawn)
    if (undoing.length > 0) {
      await releaseMergedProvenance(tx, tenant, undoing.map((action) => action.fact_id))
      await dropMemoryRelationsTo(tx, tenant, undoing.map((action) => action.fact_id), "updates")
      await tx.query("DELETE FROM memory_fact_links WHERE tenant = $1 AND fact_id = ANY($2::text[])", [tenant, undoing.map((action) => action.fact_id)])
      await tx.query(
        `INSERT INTO memory_dream_vetoes (tenant, space_id, cell, action, subject, dream_run_id, created_by)
         SELECT DISTINCT p.tenant, p.space_id, p.cell, 'proposal:' || p.kind, p.member_digest, $2::text, $3::text
           FROM memory_dream_proposals AS p
          WHERE p.tenant = $1 AND p.id = ANY($4::text[])
         ON CONFLICT (tenant, space_id, cell, action, subject) DO NOTHING`,
        [tenant, runId, principalId, undoing.map((action) => action.proposal_id)],
      )
      await tx.query(
        "UPDATE memory_dream_actions SET state = 'undone' WHERE tenant = $1 AND run_id = $2 AND seq = ANY($3::int[])",
        [tenant, runId, undoing.map((action) => action.seq)],
      )
    }
    if (skipped.length > 0) {
      await tx.query(
        "UPDATE memory_dream_actions SET state = 'conflict_skipped' WHERE tenant = $1 AND run_id = $2 AND seq = ANY($3::int[])",
        [tenant, runId, skipped.map((action) => action.seq)],
      )
    }
    return { undone: undoing.length, conflictSkipped: skipped.length }
  }
}

type LostKeeperLink = {
  readonly tenant: string
  readonly space_id: string
  readonly cell: DreamCell
  readonly fact_id: string
  readonly target_fact_id: string
  readonly dream_run_id: string
}

const LOST_KEEPER_BATCH = 50

/**
 * Finds approved supersedes and merges whose kept fact is gone while the fact it closed could still stand: the kept
 * fact's row was deleted (its entry was purged) or it was retired or suspended because its own source no longer
 * supports it (edited away, entry in the trash), and the closed fact's entry is live. A kept fact that was closed by a
 * later approval, rejected or is a pending candidate is not lost; nor is one the user withdrew (`user_request`, or
 * `policy`): what the user asked to forget must not come back as its merged twin. Undoing the request
 * restores the keeper, and the merge stands as it was.
 */
async function findLostKeepers(engine: Engine, limit: number): Promise<readonly LostKeeperLink[]> {
  return runAcrossAllTenants("memory-lost-keepers", async () => (await engine.db.query<LostKeeperLink>(
    `SELECT link.tenant, link.space_id, link.cell, link.fact_id, link.target_fact_id, link.dream_run_id
       FROM memory_fact_links AS link
       JOIN facts AS closed ON closed.tenant = link.tenant AND closed.id = link.fact_id
       JOIN entries AS source ON source.tenant = link.tenant AND source.id = split_part(link.fact_id, ':', 2)
       LEFT JOIN facts AS keep ON keep.tenant = link.tenant AND keep.id = link.target_fact_id
      WHERE closed.review_state IN ('${SUPERSEDED_STATE_PREFIX}dream:' || link.dream_run_id, '${SUPERSEDED_CANDIDATE_STATE_PREFIX}dream:' || link.dream_run_id)
        AND source.deleted = FALSE
        AND (keep.id IS NULL OR (
          keep.status = 'deleted'
          AND (keep.review_state IS NULL OR (keep.review_state <> '${CANDIDATE_REVIEW_STATE}' AND keep.review_state <> 'rejected'
            AND keep.review_state NOT LIKE '${SUPERSEDED_STATE_PREFIX}%' AND keep.review_state NOT LIKE '${SUPERSEDED_CANDIDATE_STATE_PREFIX}%'))
          AND NOT EXISTS (
            SELECT 1 FROM memory_provenance AS own
             WHERE own.tenant = keep.tenant AND own.memory_kind = 'fact' AND own.memory_id = keep.id
               AND own.origin = 'source' AND own.state IN ('live', 'stale'))
          AND NOT EXISTS (
            SELECT 1 FROM memory_provenance AS withdrawn
             WHERE withdrawn.tenant = keep.tenant AND withdrawn.memory_kind = 'fact' AND withdrawn.memory_id = keep.id
               AND withdrawn.state = 'retired' AND withdrawn.reason IN ('user_request', 'policy'))
        ))
        AND NOT EXISTS (
          SELECT 1 FROM tenant_lifecycle_state AS state WHERE state.tenant = link.tenant AND state.state <> 'active')
      ORDER BY link.tenant, link.space_id, link.cell, link.fact_id
      LIMIT $1`,
    [limit],
  )).rows)
}

/**
 * Brings back facts that a dreaming approval closed in favour of a fact that no longer stands.
 *
 * A and B say the same thing; the merge keeps A and closes B with a `correct` suppression, so B's entry never distils
 * it again. When A's source is later purged, edited or trashed, A goes and nothing would bring B back although B's
 * entry still states it: the memory would be lost. This is the undo of that one landed action, without the checks on
 * the kept fact (it is gone, which is the reason): the suppression is lifted, the fact restored to the state it had
 * before the approval and returned to its ledger, the link and the inherited provenance rows deleted, and the action
 * marked `undone`. No veto is written: with the kept fact gone the pair cannot be proposed again.
 *
 * Runs outside the request path, from the memory lifecycle sweep, one transaction per cell. Lock order as in the undo
 * of an approval: suppression exclusive lock of the cell, then the source entries with `NOWAIT`; a cell whose entries
 * are busy is left for the next round. A fact whose statement was forgotten meanwhile is not restored. Returns the
 * number of facts brought back.
 */
export async function reviveMembersOfLostKeepers(engine: Engine, options: { readonly limit?: number } = {}): Promise<number> {
  const lost = await findLostKeepers(engine, options.limit ?? LOST_KEEPER_BATCH)
  const cells = new Map<string, LostKeeperLink[]>()
  for (const link of lost) {
    const key = JSON.stringify([link.tenant, link.space_id, link.cell])
    cells.set(key, [...(cells.get(key) ?? []), link])
  }
  let revivedCount = 0
  for (const links of cells.values()) {
    const first = links[0]
    if (first === undefined) continue
    const scoped = withEngineTenant(engine, first.tenant)
    try {
      revivedCount += await runInTenantScope(first.tenant, () => scoped.db.transaction((tx) => reviveInCell(tx, scoped, links)))
    } catch (error) {
      // Entries held by another write (`NOWAIT`): the next round takes this cell again.
      if (error instanceof EngineError && error.code === "conflict") continue
      throw error
    }
  }
  return revivedCount
}

async function reviveInCell(tx: Transaction, scoped: Engine, links: readonly LostKeeperLink[]): Promise<number> {
  const first = links[0]
  if (first === undefined) return 0
  const tenant = first.tenant
  const scope = suppressionScopeOfCell(first.space_id, first.cell)
  await lockSuppressionScopeExclusiveIn(tx, tenant, scope)
  const entries = await lockEntriesNowait(tx, tenant, links.flatMap((link) => entryIdOfDistilledFact(link.fact_id) ?? []))
  const inTx = engineInTransaction(scoped, tx)
  // Read again under the locks: an undo, a forget or a new approval may have changed the link since discovery.
  const current = (await tx.query<FactRow & { readonly dream_run_id: string; readonly review_state_at: string | null; readonly ledger: boolean }>(
    `SELECT closed.id, closed.kind, closed.statement, closed.review_state, closed.valid_from, closed.sources, link.dream_run_id,
            (SELECT action.review_state_at FROM memory_dream_actions AS action
              WHERE action.tenant = link.tenant AND action.run_id = link.dream_run_id AND action.fact_id = link.fact_id
                AND action.state = 'applied' AND action.action IN ${LANDED_ACTION_SQL}
              ORDER BY action.seq DESC LIMIT 1) AS review_state_at,
            EXISTS (SELECT 1 FROM entry_distillations AS ledger
                     WHERE ledger.tenant = link.tenant AND ledger.entry_id = split_part(link.fact_id, ':', 2)) AS ledger
       FROM memory_fact_links AS link
       JOIN facts AS closed ON closed.tenant = link.tenant AND closed.id = link.fact_id
       LEFT JOIN facts AS keep ON keep.tenant = link.tenant AND keep.id = link.target_fact_id
      WHERE link.tenant = $1 AND link.fact_id = ANY($2::text[]) AND link.target_fact_id = ANY($3::text[])
        AND closed.review_state IN ('${SUPERSEDED_STATE_PREFIX}dream:' || link.dream_run_id, '${SUPERSEDED_CANDIDATE_STATE_PREFIX}dream:' || link.dream_run_id)
        AND (keep.id IS NULL OR keep.status = 'deleted')
      ORDER BY closed.id`,
    [tenant, links.map((link) => link.fact_id), links.map((link) => link.target_fact_id)],
  )).rows
  const forgotten = new Set(await suppressedAmong(inTx, tx, {
    sharedScope: scope,
    reason: "forget",
    members: current.map((fact) => ({
      id: fact.id, entryId: entryIdOfDistilledFact(fact.id) ?? "", statement: fact.statement, quotes: quotesOf(fact),
    })),
  }))
  const reviving = current.filter((fact) => !forgotten.has(fact.id) && fact.ledger && entries.get(entryIdOfDistilledFact(fact.id) ?? "")?.deleted === false)
  if (reviving.length === 0) return 0
  const revivingIds = new Set(reviving.map((fact) => fact.id))
  const revived: MemoryFactInput[] = []
  for (const fact of reviving) {
    const source = entries.get(entryIdOfDistilledFact(fact.id) ?? "")
    if (source === undefined) continue
    // Facts that stay closed (by this run or any other correction) share fingerprints with this one and keep them;
    // the facts brought back in this step do not.
    const stillClosed = await stillCorrected(tx, source, [], [...revivingIds])
    await liftCorrectionSuppression(inTx, { entry: source, fact: factText(fact), stillCorrected: stillClosed })
    revived.push(restoredFact(fact, fact.review_state_at))
    await tx.query(
      `UPDATE entry_distillations SET fact_ids = array_append(fact_ids, $3)
        WHERE tenant = $1 AND entry_id = $2 AND NOT ($3 = ANY(fact_ids))`,
      [tenant, source.id, fact.id],
    )
  }
  const withdrawn = await withdrawnAtUserRequest(tx, tenant, revived.map((fact) => fact.id))
  await ingestFacts(inTx, revived)
  await restoreClosedValidity(tx, tenant, revived.flatMap((fact) => fact.status === "active" ? [fact.id] : []))
  // A member a forget request covers stays withdrawn, whether or not it contains the keyword itself (it may have been
  // covered through the keeper).
  await keepWithdrawnAtUserRequest(inTx, withdrawn)
  const ids = revived.map((fact) => fact.id)
  await releaseMergedProvenance(tx, tenant, ids)
  await dropMemoryRelationsTo(tx, tenant, ids, "updates")
  await tx.query("DELETE FROM memory_fact_links WHERE tenant = $1 AND fact_id = ANY($2::text[])", [tenant, ids])
  await tx.query(
    `UPDATE memory_dream_actions SET state = 'undone'
      WHERE tenant = $1 AND fact_id = ANY($2::text[]) AND state = 'applied' AND action IN ${LANDED_ACTION_SQL}`,
    [tenant, ids],
  )
  // A fact coming back is held to the Space's forget requests like a new distillation: the keeper may be gone (purged)
  // while the request that covered it still stands.
  if (directiveMode(scoped.env) === "apply") await applyUserDirectives(inTx, { spaceId: first.space_id, written: [], factIds: ids })
  return ids.length
}
