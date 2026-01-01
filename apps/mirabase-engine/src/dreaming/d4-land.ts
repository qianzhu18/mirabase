import type { Transaction } from "@mirabase/database"

import { suppressedAmong } from "../consolidation/fact-suppressions.js"
import type { Engine } from "../engine.js"
import { CANDIDATE_REVIEW_STATE } from "../consolidation/entry-distillation.js"
import { entryInCellSql, suppressionScopeOfCell } from "./cells.js"
import type { D1Scope } from "./d1-quotes.js"
import type { D4Pair } from "./d4-nominate.js"
import { concludeJudgment, type D4Conclusion, type D4Member } from "./d4-validate.js"
import { MEMORY_LAYERS, type MemoryLayer } from "./layers.js"
import { dormantMarkSql, factDigestSql } from "./marks.js"
import {
  insertDreamJudgment, readD4ShadowRow, DreamProposalEvidenceSchema, DreamProposalPlanSchema, DreamProposalTimesSchema,
  DreamJudgmentRecordSchema, type DreamJudgmentRecord, type DreamProposalKind,
} from "./proposals.js"
import type { MemorySettingsRecord } from "./settings.js"

/**
 * Applies D4 results one group at a time. The caller (`runner.ts`) holds the Space row `FOR KEY SHARE`, then the cell's
 * exclusive suppression lock, then the run row. Under those locks both members are confirmed again: still in the
 * ledger, same version and digest, still current, not a candidate, no effective dormant mark. A changed group counts as
 * `stale_skipped` and writes no judgment. Then the suppression check runs and one row is written. No fact is modified:
 * D4 only proposes, and changes land on approval.
 */

export type D4LandOutcome = "proposed" | "shadow" | "discarded" | "stale" | "stopped"

export type D4LandInput = {
  readonly scope: D1Scope & { readonly runId: string }
  readonly pair: D4Pair
  readonly members: readonly [D4Member, D4Member]
  readonly conclusion: D4Conclusion
  readonly judgment: Pick<DreamJudgmentRecord, "relation" | "model" | "tokens" | "cached" | "prompt_version">
}

function pairLayer(members: readonly [D4Member, D4Member]): MemoryLayer {
  const [left, right] = members
  return MEMORY_LAYERS.indexOf(left.layer) <= MEMORY_LAYERS.indexOf(right.layer) ? left.layer : right.layer
}

function membersState(members: readonly [D4Member, D4Member]): readonly { readonly id: string; readonly version_id: string; readonly digest: string; readonly review_state: string | null }[] {
  return members.map((member) => ({
    id: member.id, version_id: member.versionId, digest: member.factDigest, review_state: member.reviewState,
  }))
}

async function membersStillFresh(tx: Transaction, scope: D1Scope, members: readonly D4Member[]): Promise<boolean> {
  const row = (await tx.query<{ readonly fresh: number }>(
    `SELECT count(*)::int AS fresh
       FROM unnest($4::text[], $5::text[], $6::text[], $7::text[]) AS m (id, entry_id, version_id, digest)
       JOIN entries AS e ON e.tenant = $1 AND e.id = m.entry_id AND e.collection_id = $2 AND e.deleted = FALSE
        AND e.source_type <> 'agent_profile' AND ${entryInCellSql("e", "$3")}
       JOIN entry_distillations AS ledger ON ledger.tenant = e.tenant AND ledger.entry_id = e.id
        AND ledger.version_id = m.version_id AND m.id = ANY(ledger.fact_ids)
       JOIN facts AS f ON f.tenant = e.tenant AND f.id = m.id AND f.status <> 'deleted'
        AND f.review_state IS DISTINCT FROM '${CANDIDATE_REVIEW_STATE}' AND ${factDigestSql("f")} = m.digest
      WHERE NOT ${dormantMarkSql("f", "ledger")}`,
    [
      scope.tenant, scope.spaceId, scope.cell,
      members.map((member) => member.id), members.map((member) => member.entryId), members.map((member) => member.versionId),
      members.map((member) => member.factDigest),
    ],
  )).rows[0]
  return (row?.fresh ?? 0) === members.length
}

async function suppressedInCell(
  engine: Pick<Engine, "tenant" | "accountMemoryFingerprint">,
  tx: Transaction,
  scope: D1Scope,
  members: readonly [D4Member, D4Member],
): Promise<boolean> {
  const hits = await suppressedAmong(engine, tx, {
    sharedScope: suppressionScopeOfCell(scope.spaceId, scope.cell),
    members: members.map((member) => ({ id: member.id, entryId: member.entryId, statement: member.statement, quotes: member.sourceQuotes })),
  })
  return hits.length > 0
}

export async function landD4Group(
  tx: Transaction,
  engine: Pick<Engine, "tenant" | "accountMemoryFingerprint">,
  settings: MemorySettingsRecord,
  input: D4LandInput,
): Promise<D4LandOutcome> {
  if (settings.d4 === "off") return "stopped"
  if (!await membersStillFresh(tx, input.scope, input.members)) return "stale"
  const record: DreamJudgmentRecord = { ...input.judgment, layer: pairLayer(input.members) }
  const base = {
    tenantId: input.scope.tenant, spaceId: input.scope.spaceId, cell: input.scope.cell, dreamRunId: input.scope.runId,
    memberIds: input.pair.ids, entryIds: input.members.map((member) => member.entryId), memberDigest: input.pair.memberDigestValue,
    contentDigest: input.pair.contentDigest, signals: input.pair.signals, membersState: membersState(input.members),
  }
  let conclusion = input.conclusion
  if (conclusion.outcome === "proposal" && await suppressedInCell(engine, tx, input.scope, input.members)) {
    conclusion = { outcome: "discard", reason: "suppressed" }
  }
  if (conclusion.outcome === "discard") {
    await insertDreamJudgment(tx, { ...base, state: "discarded", kind: null, judgment: record, discardReason: conclusion.reason })
    return "discarded"
  }
  const state = settings.d4 === "propose" ? "open" : "shadow"
  const id = await insertDreamJudgment(tx, {
    ...base, state, kind: conclusion.kind, judgment: record, evidence: conclusion.evidence, times: conclusion.times,
    ...(conclusion.plan === undefined ? {} : { plan: conclusion.plan }),
  })
  if (id === undefined) return "stale"
  return state === "open" ? "proposed" : "shadow"
}

/**
 * Turns a cached shadow judgment into a proposal without asking the model again (the mode was `shadow` and is now
 * `propose`). Same apply phase: members are re-checked, suppression is applied, and the conclusion is recomputed from
 * the members' current state.
 */
export async function landD4FromShadow(
  tx: Transaction,
  engine: Pick<Engine, "tenant" | "accountMemoryFingerprint">,
  settings: MemorySettingsRecord,
  input: {
    readonly scope: D1Scope & { readonly runId: string }
    readonly pair: D4Pair
    readonly members: readonly [D4Member, D4Member]
    readonly shadowId: string
  },
): Promise<D4LandOutcome> {
  if (settings.d4 !== "propose") return "stopped"
  const row = await readD4ShadowRow(tx, input.scope.tenant, input.shadowId)
  if (row === undefined || row.kind === null) return "stale"
  const kind: DreamProposalKind = row.kind
  const plan = row.plan === null ? undefined : DreamProposalPlanSchema.parse(row.plan)
  const evidence = DreamProposalEvidenceSchema.parse(row.evidence ?? [])
  const times = DreamProposalTimesSchema.parse(row.times ?? [])
  const record = DreamJudgmentRecordSchema.parse(row.judgment)
  // The cache holds the model's relation; the conclusion is recomputed from the members' current state. The content
  // digest does not cover confirmation: a member confirmed since the shadow judgment must be the one kept, and two
  // confirmed members are discarded.
  const conclusion: D4Conclusion = kind === "merge" || (kind === "supersede" && plan !== undefined)
    ? concludeJudgment({
      relation: kind === "merge" ? "same" : "supersede",
      ...(kind === "supersede" && plan !== undefined ? { newer: plan.keep } : {}),
      evidence: evidence.map(({ memory_id, quote }) => ({ memory_id, quote })),
      times: times.map(({ memory_id, date, quote }) => ({ memory_id, date, quote })),
    }, input.members)
    : { outcome: "proposal", kind: "conflict", evidence, times, relation: record.relation ?? "conflict" }
  return landD4Group(tx, engine, settings, {
    scope: input.scope, pair: input.pair, members: input.members, conclusion,
    judgment: { ...record, cached: true },
  })
}
