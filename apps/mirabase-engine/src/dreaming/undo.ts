import type { Transaction } from "@mirabase/database"

import { lockSuppressionScopeExclusiveIn } from "../consolidation/fact-suppressions.js"
import { EngineError } from "../engine-error.js"
import { suppressionScopeOfCell, type DreamCell } from "./cells.js"
import { confirmedFactSql, dormantVetoActionSql, dormantVetoSubjectSql, factDigestSql } from "./marks.js"
import { withdrawRunProposals } from "./proposals.js"
import { undoWindowOpenSql } from "./runs-store.js"

/**
 * Undoes one run by compensating each action the run applied, not by restoring a snapshot. The caller holds write
 * authority and the Space row lock (`FOR UPDATE`, so the veto's foreign-key check on `collections` does not wait) and
 * has passed idempotency and permission checks. Locks taken here, in order: the cell's exclusive suppression lock (the
 * one forget takes), the run row, proposals, then marks, actions and vetoes as leaves. `open` proposals of the run are
 * withdrawn (`withdrawn`); closed ones are left alone.
 *
 * Skipped (`conflict_skipped`): the fact row is gone (forget, purge); the ledger version changed or the fact left the
 * ledger (re-distillation, correction); the same version was distilled again and rewrote the fact (digest changed);
 * `review_state` differs from the time of the action (confirm, reject, correct) or the fact now counts as confirmed
 * (`confirmedFactSql`); the mark was taken over by another run or is gone. A forgotten fact has nothing to undo and
 * does not come back. Each undone action writes a veto keyed by version and content digest, so later runs never mark
 * the same version and content again.
 *
 * Each reason is undone separately: a `quote_missing` mark is deleted with a `dormant` veto, an `unused` mark with a
 * `dormant:unused` veto, and undoing one does not block the other. Both check `review_state` and confirmation: a mark
 * has no effect once a person confirmed the fact, so undo skips it and writes no veto. `reported` actions (dormancy in
 * `report` mode) applied nothing and are neither undone nor counted.
 *
 * Approved supersessions and merges are undone here too. They need functions from `memory-governance.ts`, so the caller
 * passes them as `revertLanded` (`revertLandedActions` in `cloud-api/memory-dream-landing.ts`; `dreaming/` does not
 * import `cloud-api/`). They run after the marks.
 */

export type DreamUndoTarget = { readonly tenant: string; readonly id: string; readonly spaceId: string; readonly cell: DreamCell }

export type DreamUndoOutcome =
  | { readonly kind: "undone"; readonly undone: number; readonly conflictSkipped: number }
  | { readonly kind: "already_undone" }

export function dreamRunInFlight(): EngineError {
  return new EngineError("dream_run_in_flight", 409, "this memory cell has a dream queued or running", "dream_id", true)
}

export function undoWindowClosed(): EngineError {
  return new EngineError("conflict", 409, "the undo window of this dream has closed", "dream_id")
}

type ActionRow = { readonly seq: number; readonly undoable: boolean }

/**
 * Undoes the approved actions of the run and returns the counts. It writes the action `state`, links and vetoes itself.
 */
export type RevertLandedActions = (tx: Transaction, run: DreamUndoTarget, principalId: string) => Promise<{
  readonly undone: number
  readonly conflictSkipped: number
}>

export async function undoDreamRun(
  tx: Transaction,
  run: DreamUndoTarget,
  principalId: string,
  revertLanded: RevertLandedActions,
): Promise<DreamUndoOutcome> {
  await lockSuppressionScopeExclusiveIn(tx, run.tenant, suppressionScopeOfCell(run.spaceId, run.cell))
  const locked = (await tx.query<{ readonly status: string; readonly undone: boolean }>(
    "SELECT status, undone_at IS NOT NULL AS undone FROM memory_dream_runs WHERE tenant = $1 AND id = $2 FOR UPDATE",
    [run.tenant, run.id],
  )).rows[0]
  if (locked === undefined) throw new EngineError("not_found", 404, "dream not found", "dream_id")
  if (locked.status === "queued" || locked.status === "running") throw dreamRunInFlight()
  if (locked.undone) return { kind: "already_undone" }
  const open = (await tx.query<{ readonly open: boolean }>(
    `SELECT ${undoWindowOpenSql("run")} AS open FROM memory_dream_runs AS run WHERE run.tenant = $1 AND run.id = $2`,
    [run.tenant, run.id],
  )).rows[0]
  if (open?.open !== true) throw undoWindowClosed()
  // Lock order: proposals before marks, actions and vetoes.
  await withdrawRunProposals(tx, run.tenant, run.id)
  const actions = (await tx.query<ActionRow>(
    `SELECT a.seq,
            (f.id IS NOT NULL AND ledger.version_id IS NOT DISTINCT FROM a.version_id AND a.fact_id = ANY(ledger.fact_ids)
              AND a.fact_digest = ${factDigestSql("f")}
              AND mark.dream_run_id IS NOT DISTINCT FROM a.run_id AND mark.version_id IS NOT DISTINCT FROM a.version_id
              AND mark.entry_id IS NOT DISTINCT FROM a.entry_id AND mark.fact_digest IS NOT DISTINCT FROM a.fact_digest
              AND f.review_state IS NOT DISTINCT FROM a.review_state_at
              AND NOT ${confirmedFactSql("f", "ledger")}) IS TRUE AS undoable
       FROM memory_dream_actions AS a
       LEFT JOIN facts AS f ON f.tenant = a.tenant AND f.id = a.fact_id
       LEFT JOIN entry_distillations AS ledger ON ledger.tenant = a.tenant AND ledger.entry_id = a.entry_id
       LEFT JOIN memory_fact_marks AS mark ON mark.tenant = a.tenant AND mark.fact_id = a.fact_id AND mark.reason = a.reason
      WHERE a.tenant = $1 AND a.run_id = $2 AND a.state = 'applied' AND a.action = 'dormant'
      ORDER BY a.seq`,
    [run.tenant, run.id],
  )).rows
  const undone = actions.filter((action) => action.undoable).map((action) => action.seq)
  const skipped = actions.filter((action) => !action.undoable).map((action) => action.seq)
  if (undone.length > 0) {
    await tx.query(
      `DELETE FROM memory_fact_marks AS mark USING memory_dream_actions AS a
        WHERE a.tenant = $1 AND a.run_id = $2 AND a.seq = ANY($3::int[])
          AND mark.tenant = a.tenant AND mark.fact_id = a.fact_id AND mark.reason = a.reason AND mark.dream_run_id = a.run_id`,
      [run.tenant, run.id, undone],
    )
    await tx.query(
      `INSERT INTO memory_dream_vetoes (tenant, space_id, cell, action, subject, dream_run_id, created_by)
       SELECT a.tenant, $3, $4, ${dormantVetoActionSql("a.reason")}, ${dormantVetoSubjectSql("a.fact_id", "a.version_id", "a.fact_digest")},
              a.run_id, $5
         FROM memory_dream_actions AS a
        WHERE a.tenant = $1 AND a.run_id = $2 AND a.seq = ANY($6::int[])
       ON CONFLICT (tenant, space_id, cell, action, subject) DO NOTHING`,
      [run.tenant, run.id, run.spaceId, run.cell, principalId, undone],
    )
    await tx.query(
      "UPDATE memory_dream_actions SET state = 'undone' WHERE tenant = $1 AND run_id = $2 AND seq = ANY($3::int[])",
      [run.tenant, run.id, undone],
    )
  }
  if (skipped.length > 0) {
    await tx.query(
      "UPDATE memory_dream_actions SET state = 'conflict_skipped' WHERE tenant = $1 AND run_id = $2 AND seq = ANY($3::int[])",
      [run.tenant, run.id, skipped],
    )
  }
  const landed = await revertLanded(tx, run, principalId)
  await tx.query(
    "UPDATE memory_dream_runs SET undone_at = now(), undone_by = $3 WHERE tenant = $1 AND id = $2",
    [run.tenant, run.id, principalId],
  )
  return { kind: "undone", undone: undone.length + landed.undone, conflictSkipped: skipped.length + landed.conflictSkipped }
}
