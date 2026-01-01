import { createHash } from "node:crypto"

import type { Db, Queryable, Transaction } from "@mirabase/database"
import { runAcrossAllTenants } from "@mirabase/database"
import { z } from "zod"

import { entryIdOfDistilledFact } from "../consolidation/entry-distillation.js"
import { newId } from "../ids.js"
import { utcTimestampText } from "../lifecycle/llm-usage-events.js"
import { agentOfCell, entryInCellSql, type DreamCell } from "./cells.js"
import { D4_DISCARD_REASONS, D4_RELATIONS, type D4DiscardReason, type D4EvidenceRow, type D4Plan, type D4TimeRow } from "./d4-validate.js"
import { MEMORY_LAYERS } from "./layers.js"
import { dormantMarkSql, factDigestSql } from "./marks.js"

/**
 * Dream proposals (migration 0105): the only writer of `memory_dream_proposals`. Read SQL needs the requester's
 * visibility rule, which lives in `cloud-api/` and is not imported by `dreaming/`, so reads are in
 * `cloud-api/memory-proposals.ts`; columns and response shapes are here.
 *
 * Writes: plain inserts, D4 judgments (`insertDreamJudgment`: `open`, `shadow`, `discarded`), rejection (writes a
 * veto), approval, `stale` when members changed, withdrawal when a run is undone, erasure by member or source on forget
 * and purge, and retention. Proposals hold statements and verbatim quotes, which are user text: when a member is
 * forgotten or a source purged the whole row is deleted, with no tombstone.
 *
 * Time is compared and computed only in SQL, never through a JS Date.
 */

export const DREAM_PROPOSAL_ID_PREFIX = "mpr_"
export const DREAM_PROPOSAL_KINDS = ["merge", "supersede", "conflict", "promote"] as const
export type DreamProposalKind = (typeof DREAM_PROPOSAL_KINDS)[number]
export const DREAM_PROPOSAL_STATUSES = ["open", "approved", "rejected", "stale", "withdrawn"] as const
export type DreamProposalStatus = (typeof DREAM_PROPOSAL_STATUSES)[number]
/**
 * The two extra outcomes visible on the `judgments` endpoint, `shadow` and `discarded`, never appear on the proposals
 * endpoint.
 */
export const DREAM_JUDGMENT_OUTCOMES = [...DREAM_PROPOSAL_STATUSES, "shadow", "discarded"] as const
export type DreamJudgmentOutcome = (typeof DREAM_JUDGMENT_OUTCOMES)[number]
/** Maximum members of a proposal, the same number as the CHECK constraint. */
export const DREAM_PROPOSAL_MAX_MEMBERS = 100
export const DREAM_PROPOSAL_RETENTION_DAYS = 90

export function isDreamProposalId(id: string): boolean {
  return id.startsWith(DREAM_PROPOSAL_ID_PREFIX)
}

/**
 * sha256 of the sorted, deduplicated member ids: the same members give the same value in any order. Also the subject of
 * `proposal:<kind>` vetoes.
 */
export function memberDigest(memberIds: readonly string[]): string {
  return createHash("sha256").update(normalizedMembers(memberIds).join("\n")).digest("hex")
}

function normalizedMembers(memberIds: readonly string[]): readonly string[] {
  return [...new Set(memberIds)].toSorted()
}

export const DreamProposalEvidenceSchema = z.array(z.object({
  memory_id: z.string(),
  entry_id: z.string(),
  version_id: z.string(),
  quote: z.string(),
}).strict())
export type DreamProposalEvidence = z.infer<typeof DreamProposalEvidenceSchema>

export const DreamProposalTimesSchema = z.array(z.object({
  memory_id: z.string(),
  entry_id: z.string(),
  date: z.string(),
  quote: z.string(),
}).strict())
export type DreamProposalTimes = z.infer<typeof DreamProposalTimesSchema>

export const DreamProposalPlanSchema = z.object({ keep: z.string(), close: z.array(z.string()) }).strict()
export type DreamProposalPlan = z.infer<typeof DreamProposalPlanSchema>

/**
 * Metadata kept for a judgment (the `judgment` column of migration 0108): model name, prompt version, conclusion kind,
 * tokens, cache hit. No free text.
 */
export const DreamJudgmentRecordSchema = z.object({
  relation: z.enum(D4_RELATIONS).optional(),
  model: z.string().optional(),
  prompt_version: z.number().int().nonnegative(),
  tokens: z.number().int().nonnegative(),
  cached: z.boolean(),
  layer: z.enum(MEMORY_LAYERS),
}).strict()
export type DreamJudgmentRecord = z.infer<typeof DreamJudgmentRecordSchema>

export const DeveloperMemoryProposalSchema = z.object({
  id: z.string(),
  space_id: z.string(),
  scope: z.enum(["project", "agent"]),
  agent_principal_id: z.string().optional(),
  dream_id: z.string(),
  kind: z.enum(DREAM_PROPOSAL_KINDS),
  member_ids: z.array(z.string()),
  proposed_text: z.string().optional(),
  evidence: DreamProposalEvidenceSchema.optional(),
  plan: DreamProposalPlanSchema.optional(),
  layer: z.enum(MEMORY_LAYERS).optional(),
  times: DreamProposalTimesSchema.optional(),
  status: z.enum(DREAM_PROPOSAL_STATUSES),
  reviewed_by_principal_id: z.string().optional(),
  reviewed_at: z.string().optional(),
  closed_at: z.string().optional(),
  created_at: z.string(),
}).strict()
export type DeveloperMemoryProposal = z.infer<typeof DeveloperMemoryProposalSchema>

export const DeveloperDreamJudgmentSchema = z.object({
  id: z.string(),
  dream_id: z.string(),
  outcome: z.enum(DREAM_JUDGMENT_OUTCOMES),
  kind: z.enum(DREAM_PROPOSAL_KINDS).optional(),
  member_ids: z.array(z.string()),
  layer: z.enum(MEMORY_LAYERS),
  signals: z.array(z.string()),
  discard_reason: z.enum(D4_DISCARD_REASONS).optional(),
  plan: DreamProposalPlanSchema.optional(),
  evidence: DreamProposalEvidenceSchema.optional(),
  times: DreamProposalTimesSchema.optional(),
  model: z.string().optional(),
  prompt_version: z.number().int().nonnegative(),
  cached: z.boolean(),
  created_at: z.string(),
}).strict()
export type DeveloperDreamJudgment = z.infer<typeof DeveloperDreamJudgmentSchema>

/**
 * A judgment row as read: `kind` is nullable (a discarded judgment has no conclusion kind) and `state` covers all seven
 * values.
 */
export type DreamJudgmentRow = Omit<DreamProposalRow, "kind" | "state"> & {
  readonly kind: DreamProposalKind | null
  readonly state: DreamJudgmentOutcome
  readonly signals: readonly string[] | null
  readonly discard_reason: D4DiscardReason | null
}

export function dreamJudgmentColumns(alias: string): string {
  return `${dreamProposalColumns(alias)}, ${alias}.signals, ${alias}.discard_reason`
}

export function developerDreamJudgment(row: DreamJudgmentRow): DeveloperDreamJudgment {
  const record = DreamJudgmentRecordSchema.parse(row.judgment)
  const evidence = row.evidence === null ? undefined : DreamProposalEvidenceSchema.parse(row.evidence)
  const plan = row.plan === null ? undefined : DreamProposalPlanSchema.parse(row.plan)
  const times = row.times === null ? undefined : DreamProposalTimesSchema.parse(row.times)
  return {
    id: row.id,
    dream_id: row.dream_run_id,
    outcome: row.state,
    ...(row.kind === null ? {} : { kind: row.kind }),
    member_ids: [...row.member_ids],
    layer: record.layer,
    signals: row.signals === null ? [] : [...row.signals],
    ...(row.discard_reason === null ? {} : { discard_reason: row.discard_reason }),
    ...(plan === undefined ? {} : { plan }),
    ...(evidence === undefined ? {} : { evidence }),
    ...(times === undefined ? {} : { times }),
    ...(record.model === undefined ? {} : { model: record.model }),
    prompt_version: record.prompt_version,
    cached: record.cached,
    created_at: row.created_at,
  }
}

export type DreamProposalRow = {
  readonly id: string
  readonly space_id: string
  readonly cell: string
  readonly dream_run_id: string
  readonly kind: DreamProposalKind
  readonly member_ids: readonly string[]
  readonly member_digest: string
  readonly proposed_text: string | null
  readonly evidence: unknown
  readonly plan: unknown
  readonly times: unknown
  readonly judgment: unknown
  readonly state: DreamProposalStatus
  readonly decided_by: string | null
  readonly decided_at: string | null
  readonly closed_at: string | null
  readonly created_at: string
}

export function dreamProposalColumns(alias: string): string {
  return `${alias}.id, ${alias}.space_id, ${alias}.cell, ${alias}.dream_run_id, ${alias}.kind, ${alias}.member_ids,
    ${alias}.member_digest, ${alias}.proposed_text, ${alias}.evidence, ${alias}.plan, ${alias}.times, ${alias}.judgment,
    ${alias}.state, ${alias}.decided_by,
    ${utcTimestampText(`${alias}.decided_at`)} AS decided_at, ${utcTimestampText(`${alias}.closed_at`)} AS closed_at,
    ${utcTimestampText(`${alias}.created_at`)} AS created_at`
}

export function developerMemoryProposal(row: DreamProposalRow): DeveloperMemoryProposal {
  const agent = agentOfCell(row.cell)
  const evidence = row.evidence === null ? undefined : DreamProposalEvidenceSchema.parse(row.evidence)
  const plan = row.plan === null ? undefined : DreamProposalPlanSchema.parse(row.plan)
  const times = row.times === null ? undefined : DreamProposalTimesSchema.parse(row.times)
  const judgment = row.judgment === null ? undefined : DreamJudgmentRecordSchema.parse(row.judgment)
  return {
    id: row.id,
    space_id: row.space_id,
    scope: agent === undefined ? "project" : "agent",
    ...(agent === undefined ? {} : { agent_principal_id: agent }),
    dream_id: row.dream_run_id,
    kind: row.kind,
    member_ids: [...row.member_ids],
    ...(row.proposed_text === null ? {} : { proposed_text: row.proposed_text }),
    ...(evidence === undefined ? {} : { evidence }),
    ...(plan === undefined ? {} : { plan }),
    ...(judgment === undefined ? {} : { layer: judgment.layer }),
    ...(times === undefined ? {} : { times }),
    status: row.state,
    ...(row.decided_by === null ? {} : { reviewed_by_principal_id: row.decided_by }),
    ...(row.decided_at === null ? {} : { reviewed_at: row.decided_at }),
    ...(row.closed_at === null ? {} : { closed_at: row.closed_at }),
    created_at: row.created_at,
  }
}

export type NewDreamProposal = {
  readonly tenantId: string
  readonly spaceId: string
  readonly cell: DreamCell
  readonly dreamRunId: string
  readonly kind: DreamProposalKind
  readonly memberIds: readonly string[]
  readonly proposedText?: string | undefined
  readonly evidence?: DreamProposalEvidence | undefined
  readonly plan?: DreamProposalPlan | undefined
}

export class InvalidDreamProposal extends Error {
  override readonly name = "InvalidDreamProposal"
}

/**
 * Inserts an `open` proposal and returns its id. Returns undefined and writes nothing when the same cell, kind and
 * members already have an `open` proposal or were rejected (`proposal:<kind>` veto): a rejected proposal is not raised
 * again for the same members. Members must be distilled facts and quotes may only quote members. `entry_ids` are the
 * source entries of members and quotes: visibility requires all of them, and purge erases by them.
 *
 * The caller owns the lock order: after the cell's suppression lock, before marks and vetoes.
 */
export async function insertDreamProposal(tx: Transaction, input: NewDreamProposal): Promise<string | undefined> {
  if (input.kind !== "conflict" && input.kind !== "promote" && input.plan === undefined) {
    throw new InvalidDreamProposal("a merge or supersede has a plan")
  }
  const members = normalizedMembers(input.memberIds)
  if (members.length === 0 || members.length > DREAM_PROPOSAL_MAX_MEMBERS) {
    throw new InvalidDreamProposal(`a proposal has 1 to ${String(DREAM_PROPOSAL_MAX_MEMBERS)} members`)
  }
  const memberEntries = members.map((member) => entryIdOfDistilledFact(member))
  if (memberEntries.some((entry) => entry === undefined)) throw new InvalidDreamProposal("members are distilled memories")
  if (input.evidence?.some((quote) => !members.includes(quote.memory_id)) === true) {
    throw new InvalidDreamProposal("evidence quotes only members")
  }
  if (input.kind === "conflict" && input.proposedText !== undefined) {
    throw new InvalidDreamProposal("a conflict proposes no text")
  }
  const entries = [...new Set([
    ...memberEntries.flatMap((entry) => entry === undefined ? [] : [entry]),
    ...(input.evidence ?? []).map((quote) => quote.entry_id),
  ])].toSorted()
  const digest = memberDigest(members)
  const rows = await tx.query<{ readonly id: string }>(
    `INSERT INTO memory_dream_proposals (tenant, id, space_id, cell, dream_run_id, kind, member_ids, entry_ids, member_digest,
                                         proposed_text, evidence, plan)
     SELECT $1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text[], $8::text[], $9::text, $10::text, $11::jsonb, $12::jsonb
      WHERE NOT EXISTS (
        SELECT 1 FROM memory_dream_vetoes AS veto
         WHERE veto.tenant = $1::text AND veto.space_id = $3::text AND veto.cell = $4::text
           AND veto.action = 'proposal:' || $6::text AND veto.subject = $9::text)
     ON CONFLICT (tenant, space_id, cell, kind, member_digest) WHERE state = 'open' DO NOTHING
     RETURNING id`,
    [
      input.tenantId, newId("mpr"), input.spaceId, input.cell, input.dreamRunId, input.kind, members, entries, digest,
      input.proposedText ?? null, input.evidence === undefined ? null : JSON.stringify(input.evidence),
      input.plan === undefined ? null : JSON.stringify(input.plan),
    ],
  )
  return rows.rows[0]?.id
}

export type DreamMemberState = {
  readonly id: string
  readonly version_id: string
  readonly digest: string
  readonly review_state: string | null
}

export type NewDreamJudgment = {
  readonly tenantId: string
  readonly spaceId: string
  readonly cell: DreamCell
  readonly dreamRunId: string
  readonly state: "open" | "shadow" | "discarded"
  readonly kind: DreamProposalKind | null
  readonly memberIds: readonly string[]
  readonly entryIds: readonly string[]
  readonly memberDigest: string
  readonly contentDigest: string
  readonly signals: readonly string[]
  readonly membersState: readonly DreamMemberState[]
  readonly judgment: DreamJudgmentRecord
  readonly evidence?: readonly D4EvidenceRow[] | undefined
  readonly times?: readonly D4TimeRow[] | undefined
  readonly plan?: D4Plan | undefined
  readonly discardReason?: D4DiscardReason | undefined
}

/**
 * Inserts a D4 judgment row: `open`, `shadow` or `discarded`. A `discarded` row keeps no text (enforced by a CHECK).
 * All three live in this table, so erasure on forget, purge and run retention covers them. Returns undefined when an
 * `open` row hits the partial unique index or a veto. The caller holds the cell's exclusive suppression lock and the
 * run row.
 */
export async function insertDreamJudgment(tx: Transaction, input: NewDreamJudgment): Promise<string | undefined> {
  const members = normalizedMembers(input.memberIds)
  const closed = input.state !== "open"
  const rows = await tx.query<{ readonly id: string }>(
    `INSERT INTO memory_dream_proposals (tenant, id, space_id, cell, dream_run_id, kind, member_ids, entry_ids, member_digest,
                                         evidence, times, plan, members_state, judgment, content_digest, discard_reason, signals,
                                         state, closed_at)
     SELECT $1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text[], $8::text[], $9::text,
            $10::jsonb, $11::jsonb, $12::jsonb, $13::jsonb, $14::jsonb, $15::text, $16::text, $17::text[], $18::text,
            CASE WHEN $19::boolean THEN now() END
      WHERE $18::text <> 'open' OR NOT EXISTS (
        SELECT 1 FROM memory_dream_vetoes AS veto
         WHERE veto.tenant = $1::text AND veto.space_id = $3::text AND veto.cell = $4::text
           AND veto.action = 'proposal:' || $6::text AND veto.subject = $9::text)
     ON CONFLICT (tenant, space_id, cell, kind, member_digest) WHERE state = 'open' DO NOTHING
     RETURNING id`,
    [
      input.tenantId, newId("mpr"), input.spaceId, input.cell, input.dreamRunId, input.kind, members, [...new Set(input.entryIds)].toSorted(),
      input.memberDigest,
      input.evidence === undefined ? null : JSON.stringify(input.evidence),
      input.times === undefined ? null : JSON.stringify(input.times),
      input.plan === undefined ? null : JSON.stringify(input.plan),
      JSON.stringify(input.membersState),
      JSON.stringify(input.judgment),
      input.contentDigest,
      input.discardReason ?? null,
      [...input.signals],
      input.state,
      closed,
    ],
  )
  return rows.rows[0]?.id
}

export type D4ShadowRow = {
  readonly kind: DreamProposalKind | null
  readonly evidence: unknown
  readonly times: unknown
  readonly plan: unknown
  readonly judgment: unknown
  readonly signals: readonly string[]
}

export async function readD4ShadowRow(tx: Queryable, tenantId: string, proposalId: string): Promise<D4ShadowRow | undefined> {
  return (await tx.query<D4ShadowRow>(
    "SELECT kind, evidence, times, plan, judgment, signals FROM memory_dream_proposals WHERE tenant = $1 AND id = $2",
    [tenantId, proposalId],
  )).rows[0]
}

/**
 * SQL for member `member` (a row of `jsonb_to_recordset(members_state)`) being unchanged since the snapshot at insert:
 * the entry is live and in this cell, the ledger is at that version, the fact is still in the ledger and current,
 * content digest and `review_state` are unchanged, and no dormant mark is in effect. The SQL expression arguments are
 * passed only from this file.
 */
function memberUnchangedSql(member: string, tenant: string, space: string, cell: string): string {
  return `EXISTS (
    SELECT 1 FROM entries AS e
      JOIN entry_distillations AS ledger ON ledger.tenant = e.tenant AND ledger.entry_id = e.id
      JOIN facts AS f ON f.tenant = e.tenant AND f.id = ${member}.id AND f.id = ANY(ledger.fact_ids)
     WHERE e.tenant = ${tenant} AND e.collection_id = ${space} AND e.deleted = FALSE AND ${entryInCellSql("e", cell)}
       AND ledger.version_id = ${member}.version_id AND f.status <> 'deleted'
       AND ${factDigestSql("f")} = ${member}.digest AND f.review_state IS NOT DISTINCT FROM ${member}.review_state
       AND NOT ${dormantMarkSql("f", "ledger")})`
}

/**
 * Marks `open` dream proposals of the cell as `stale` when a member has changed since the snapshot at insert, at most
 * `limit` per run. Rows with empty `members_state` are not checked. The caller holds the exclusive suppression lock and
 * the run row.
 */
export async function staleChangedProposals(
  tx: Transaction,
  scope: { readonly tenantId: string; readonly spaceId: string; readonly cell: DreamCell },
  limit: number,
): Promise<number> {
  return (await tx.query(
    `WITH candidate AS (
       SELECT p.tenant, p.id, p.members_state FROM memory_dream_proposals AS p
        WHERE p.tenant = $1 AND p.space_id = $2 AND p.cell = $3 AND p.state = 'open' AND p.members_state IS NOT NULL
        ORDER BY p.created_at, p.id
        LIMIT $4
        FOR UPDATE OF p SKIP LOCKED
     ), changed AS (
       SELECT c.id FROM candidate AS c
        WHERE EXISTS (
          SELECT 1 FROM jsonb_to_recordset(c.members_state) AS m (id text, version_id text, digest text, review_state text)
           WHERE NOT ${memberUnchangedSql("m", "c.tenant", "$2", "$3")}
        )
     )
     UPDATE memory_dream_proposals AS p
        SET state = 'stale', closed_at = now()
       FROM changed
      WHERE p.tenant = $1 AND p.id = changed.id
     RETURNING p.id`,
    [scope.tenantId, scope.spaceId, scope.cell, limit],
  )).rows.length
}

/**
 * Re-check before approval: every member is unchanged against `members_state`. A row with empty `members_state` has no
 * snapshot to compare and counts as changed. The caller holds the member entries, the cell's exclusive suppression lock
 * and the proposal row.
 */
export async function dreamProposalMembersUnchanged(tx: Queryable, tenantId: string, proposalId: string): Promise<boolean> {
  const row = (await tx.query<{ readonly unchanged: boolean }>(
    `SELECT p.members_state IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM jsonb_to_recordset(p.members_state) AS m (id text, version_id text, digest text, review_state text)
               WHERE NOT ${memberUnchangedSql("m", "p.tenant", "p.space_id", "p.cell")}
            ) AS unchanged
       FROM memory_dream_proposals AS p WHERE p.tenant = $1 AND p.id = $2`,
    [tenantId, proposalId],
  )).rows[0]
  return row?.unchanged === true
}

/**
 * Marks a proposal `approved` after its changes are applied. The caller holds the proposal row and has checked it is
 * `open`.
 */
export async function markDreamProposalApproved(tx: Transaction, tenantId: string, proposalId: string, principalId: string): Promise<void> {
  await tx.query(
    `UPDATE memory_dream_proposals SET state = 'approved', decided_by = $3, decided_at = now(), closed_at = now()
      WHERE tenant = $1 AND id = $2 AND state = 'open'`,
    [tenantId, proposalId, principalId],
  )
}

/**
 * Marks a proposal `stale` when approval finds changed members; no veto is written. The caller holds the proposal row
 * and has checked it is `open`.
 */
export async function markDreamProposalStale(tx: Transaction, tenantId: string, proposalId: string): Promise<void> {
  await tx.query(
    "UPDATE memory_dream_proposals SET state = 'stale', closed_at = now() WHERE tenant = $1 AND id = $2 AND state = 'open'",
    [tenantId, proposalId],
  )
}

/**
 * Locks the row before a rejection. Visibility is not checked here; the caller reads it separately in the same
 * transaction.
 */
export async function lockDreamProposal(tx: Transaction, tenantId: string, proposalId: string): Promise<DreamProposalRow | undefined> {
  return (await tx.query<DreamProposalRow>(
    `SELECT ${dreamProposalColumns("p")} FROM memory_dream_proposals AS p WHERE p.tenant = $1 AND p.id = $2 FOR UPDATE`,
    [tenantId, proposalId],
  )).rows[0]
}

/**
 * Rejects a proposal: no suppression is written; the row becomes `rejected` and a veto (`proposal:<kind>`, subject is
 * the member digest) is written so the same members are not proposed again. The caller holds the Space row lock (so the
 * veto's foreign-key check on `collections` does not wait) and this row's lock, and has checked it is `open`.
 */
export async function rejectDreamProposal(tx: Transaction, tenantId: string, proposal: DreamProposalRow, principalId: string): Promise<void> {
  await tx.query(
    `UPDATE memory_dream_proposals SET state = 'rejected', decided_by = $3, decided_at = now(), closed_at = now()
      WHERE tenant = $1 AND id = $2 AND state = 'open'`,
    [tenantId, proposal.id, principalId],
  )
  await tx.query(
    `INSERT INTO memory_dream_vetoes (tenant, space_id, cell, action, subject, dream_run_id, created_by)
     VALUES ($1, $2, $3, 'proposal:' || $4::text, $5, $6, $7)
     ON CONFLICT (tenant, space_id, cell, action, subject) DO NOTHING`,
    [tenantId, proposal.space_id, proposal.cell, proposal.kind, proposal.member_digest, proposal.dream_run_id, principalId],
  )
}

/**
 * Withdraws the `open` proposals of a run being undone (`withdrawn`). No veto is written: nothing was applied, so a
 * later run may propose again. Called by undo after the exclusive suppression lock and the run row. Returns the number
 * withdrawn.
 */
export async function withdrawRunProposals(tx: Transaction, tenantId: string, runId: string): Promise<number> {
  return (await tx.query(
    `UPDATE memory_dream_proposals SET state = 'withdrawn', closed_at = now()
      WHERE tenant = $1 AND dream_run_id = $2 AND state = 'open'
     RETURNING id`,
    [tenantId, runId],
  )).rows.length
}

/**
 * Forget: deletes every proposal containing a forgotten fact, whatever its state, since closed proposals hold quotes
 * and statements too. Runs in the same transaction as the fact erasure (`eraseFacts` in `memory-governance.ts`), on
 * `/v2` only.
 */
export async function eraseProposalsOfFacts(tx: Queryable, tenantId: string, factIds: readonly string[]): Promise<void> {
  if (factIds.length === 0) return
  await tx.query(
    "DELETE FROM memory_dream_proposals WHERE tenant = $1 AND member_ids && $2::text[]",
    [tenantId, [...new Set(factIds)]],
  )
}

/**
 * Purge: deletes proposals whose source is this entry. Called only when the developer API is enabled, after the Space
 * lock.
 */
export async function eraseProposalsOfEntry(tx: Queryable, tenantId: string, entryId: string): Promise<void> {
  await tx.query(
    "DELETE FROM memory_dream_proposals WHERE tenant = $1 AND entry_ids @> ARRAY[$2::text]",
    [tenantId, entryId],
  )
}

const RETENTION_BATCH = 500
const RETENTION_MAX_BATCHES = 20

/**
 * Retention: deletes closed proposals 90 days after `closed_at`. Runs across tenants and skips tenants being deleted,
 * whose rows are covered by the lifecycle write fence.
 */
export async function sweepClosedDreamProposals(
  db: Db,
  input: { readonly signal?: AbortSignal; readonly retentionDays?: number } = {},
): Promise<number> {
  const days = input.retentionDays ?? DREAM_PROPOSAL_RETENTION_DAYS
  let deleted = 0
  for (let batch = 0; batch < RETENTION_MAX_BATCHES; batch += 1) {
    if (input.signal?.aborted === true) break
    const removed = await runAcrossAllTenants("memory-dream-proposals-retention", () =>
      db.transaction(async (tx) => (await tx.query(
        `WITH expired AS (
           SELECT p.tenant, p.id FROM memory_dream_proposals AS p
            WHERE p.closed_at < now() - make_interval(days => $1)
              AND NOT EXISTS (
                SELECT 1 FROM tenant_lifecycle_state AS state WHERE state.tenant = p.tenant AND state.state <> 'active')
            ORDER BY p.closed_at
            LIMIT $2
            FOR UPDATE OF p SKIP LOCKED
         )
         DELETE FROM memory_dream_proposals AS p USING expired
          WHERE p.tenant = expired.tenant AND p.id = expired.id
         RETURNING p.id`,
        [days, RETENTION_BATCH],
      )).rows.length))
    deleted += removed
    if (removed < RETENTION_BATCH) break
  }
  return deleted
}
