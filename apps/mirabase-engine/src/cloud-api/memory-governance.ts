import type { Queryable, Transaction } from "@mirabase/database"
import { eraseKnowledgeOfFacts, markTopicsOfFactsStale } from "../lifecycle/knowledge-erase.js"
import { z } from "zod"

import { forgetAccountMemory } from "../memory-store/deletion.js"
import {
  relinkRetractedAttributeCells, retractAttributeEdgesOf, settleAttributeRevisions,
} from "../consolidation/attribute-revision.js"
import {
  CANDIDATE_REVIEW_STATE, DISTILLED_FACT_ID_PREFIX, dropRelationsTouching, entryIdOfDistilledFact, liveFactSql, tombstones,
} from "../consolidation/entry-distillation.js"
import {
  isPrivateMemoryScope, lockSuppressionScopeExclusive, suppressFact, suppressionScopes,
} from "../consolidation/fact-suppressions.js"
import {
  closedFactSql, factLinkStepSql, factsFoldedInto, isClosedReviewState, SUPERSEDED_CANDIDATE_STATE_PREFIX, SUPERSEDED_STATE_PREFIX,
} from "../consolidation/fact-links.js"
import { DORMANT_REASONS } from "../dreaming/marks.js"
import { eraseProposalsOfFacts } from "../dreaming/proposals.js"
import { dropForgotten, dropMemoryProvenance, forgottenOwnSql, readForgottenWith, retireProvenance } from "../memory/provenance.js"
import { ingestFacts } from "../memory/facts.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { deleteEntryInTransaction } from "../entries/entries.js"
import type { EntryRow } from "../entries/entry-state.js"
import { lockEntryWriteTarget } from "../entries/entry-write-authority.js"
import { versionAuthorship } from "../entries/version-metadata.js"
import type { MemoryFactInput } from "../memory-model/facts.js"
import { statementKeySql } from "../memory-model/statement-key.js"
import { assertPathlessWrite } from "../paths/write-root.js"
import { recordGovernanceEvent } from "../access/access-events.js"
import type { AuthContext } from "../access/auth/index.js"
import { cloudInputString } from "../requests/cloud-input-string.js"
import { forgetMemoryReplays } from "../requests/idempotency.js"
import { withSpaceWriteSlot } from "./developer-limits.js"
import { lockOwnedEntry, openEntryWrite, storedBytesOf, type EntryCommandContext, type EntryWrite } from "./entry-commands.js"
import { entryVisibility, readVisibleEntry } from "../entries/entry-store.js"
import { retryWhileRowBusy, spaceWriteTransaction } from "./space-write-transaction.js"
import { engineInTransaction, scopeEngine } from "../access/tenant-scope.js"
import { proposalBoundary, proposalRequired } from "./tree-operations.js"
import { releaseStoredBytes } from "./usage-counters.js"

/**
 * Forgetting and correcting memories. Account memories go through `account-memory/`; this file dispatches by id to
 * distilled facts and memory entries.
 *
 * - Erasing (`eraseMemory`, `DELETE …?mode=erase`) is physical deletion: the fact row, its claims and evidence edges,
 *   and quotes no other claim uses. The source entry is untouched; it is knowledge, not memory. A suppression row is
 *   written (`consolidation/fact-suppressions.ts`), so restore, republish and re-distillation do not revive the fact.
 *   The reversible forget that `DELETE` does by default is in `memory-forgetting.ts`; "forgetting" below means erasing.
 * - Correcting keeps history: the old fact is marked `deleted`, its claims' validity is closed, and `review_state`
 *   points to the replacing entry; the old fact is removed when that entry is purged. The replacement is an ordinary
 *   memory entry excluded from distillation: it is already the user-confirmed statement.
 * - The same statement may be distilled from several entries of one Space. All copies the caller can read are forgotten
 *   together; otherwise the statement would survive until the other entry is next re-distilled. Copies in entries the
 *   caller cannot read (outside its read root or tag scope, another agent's private memory) stay as they are
 *   (`readableEntrySql`): a narrowed caller must neither change nor learn about what it cannot see. When such copies
 *   exist the suppression is written per entry only (`suppressInReach`), so their next distillation is not blocked.
 * - A memory entry is itself the statement the user wrote: forgetting purges it, and correcting writes a new one and
 *   closes the old one with `superseded_by`.
 *
 * Lock order: Space, target entry (`NOWAIT`), exclusive suppression lock, other entries (`NOWAIT`). A distillation
 * commit takes the entry and then the shared lock, so a distillation waiting on the entry lets this side finish first.
 * When a distillation waits on the shared lock while holding an entry this side needs, the caller gets `space_busy` and
 * retries.
 */
export const CORRECTION_MAX_CHARS = 2_000

export const CorrectMemoryRequestSchema = z.object({
  text: cloudInputString(CORRECTION_MAX_CHARS, "trim", "nonempty"),
}).strict()

export const DeveloperMemorySchema = z.object({
  id: z.string(),
  entry_id: z.string().optional(),
  space_id: z.string().optional(),
  scope: z.enum(["project", "agent", "account"]),
  kind: z.string(),
  /** `forgotten` appears only in `GET /v2/memories?status=forgotten`: hidden from every other read until restored. */
  status: z.enum(["candidate", "confirmed", "rejected", "superseded", "forgotten"]),
  text: z.string(),
  pinned: z.boolean(),
  supersedes: z.string().optional(),
  valid_from: z.string().optional(),
  valid_to: z.string().optional(),
  created_at: z.string(),
  updated_at: z.string(),
  /** When the memory was forgotten. Present only with `status: "forgotten"`. */
  forgotten_at: z.string().optional(),
  /**
   * Who forgot it: the principal, and the key when it was forgotten with one. Present only with `status: "forgotten"`,
   * for a tenant admin with `knowledge:manage` on an unnarrowed credential, and only for forgets recorded since the engine
   * began storing who forgot.
   */
  forgotten_by: z.object({ principal_id: z.string(), key_id: z.string().optional() }).strict().optional(),
  /**
   * On deployments with evidence enabled, the current value of the attribute when a distilled fact has been replaced by
   * a newer value (`withRevisions` in `memory-view.ts`). Present only on read routes (list, by id). The status does not
   * change; `valid_to` is when the new value took effect. A fact an edit of its own source superseded (`status:
   * "superseded"`) carries the fact the edit wrote, or its current value (`editReplacementsOf`).
   */
  replaced_by: z.object({ id: z.string(), text: z.string() }).strict().optional(),
  /**
   * On deployments with dreaming enabled, set on a distilled fact that dreaming marked dormant. Present only on read
   * routes (list, by id); absent when dreaming is off. When both reasons apply, `quote_missing` is reported.
   * `marked_at` is when the dream wrote the mark.
   */
  dormant: z.object({ reason: z.enum(DORMANT_REASONS), dream_id: z.string(), marked_at: z.string().optional() }).strict().optional(),
  /**
   * On deployments with dreaming enabled, on distilled facts from list and by-id reads: when the memory was last handed
   * to a requester at a `/v2` exit (search, context, answer, read by id), to the minute. A grouped row reports the latest
   * of its visible members. Absent when it was never served or dreaming is off (`withLastServed` in `memory-view.ts`).
   */
  last_served_at: z.string().optional(),
  /**
   * On deployments with dreaming enabled, the group of a distilled fact: visible facts with the same Space, cell and
   * statement form one group. `group_id` is the smallest visible id in the group and `sources` lists the visible
   * members, including this one. Present only on read routes; both keys are absent when dreaming is off.
   */
  group_id: z.string().optional(),
  sources: z.array(z.object({ memory_id: z.string(), entry_id: z.string() }).strict()).optional(),
  /**
   * On deployments with dreaming enabled, the `open` proposals visible to the caller that involve this memory or, when
   * grouped, its group members. Present only on read routes; absent when there are none.
   */
  pending_proposals: z.array(z.string()).optional(),
  /**
   * With the knowledge layer on (`MIRABASE_KNOWLEDGE_MAP`), where the memory came from: `document` for a fact distilled
   * from a file, text or web page, `conversation` for a fact distilled from a conversation batch, `direct` for a memory
   * written directly (and account memory). Read-only, computed on read, never stored; absent when the switch is off.
   */
  origin: z.enum(["document", "conversation", "direct"]).optional(),
}).strict()

export type DeveloperMemory = Readonly<z.infer<typeof DeveloperMemorySchema>>

export function memoryNotFound(): EngineError {
  return new EngineError("not_found", 404, "Memory not found", "memory_id")
}

/**
 * Prefix of account memory ids, issued by `memory-store/service.ts`. For distilled fact ids see `distilledFactId`.
 */
const ACCOUNT_MEMORY_ID_PREFIX = "mem_"

export type MemoryTarget =
  | { readonly kind: "account" }
  | { readonly kind: "fact"; readonly entryId: string }
  | { readonly kind: "entry"; readonly entryId: string }

/**
 * Three kinds of id: account memory `mem_…`, distilled fact `distill:<entry>:<id>`, and anything else is the id of a
 * memory entry.
 */
export function memoryTargetOf(memoryId: string): MemoryTarget {
  if (memoryId.startsWith(ACCOUNT_MEMORY_ID_PREFIX)) return { kind: "account" }
  if (!memoryId.startsWith(DISTILLED_FACT_ID_PREFIX)) return { kind: "entry", entryId: memoryId }
  const entryId = entryIdOfDistilledFact(memoryId)
  if (entryId === undefined) throw memoryNotFound()
  return { kind: "fact", entryId }
}

export type FactRow = {
  readonly id: string
  readonly kind: string
  readonly statement: string
  readonly review_state: string | null
  readonly valid_from: string | Date | null
  readonly sources: NonNullable<MemoryFactInput["sources"]> | null
}

/**
 * Reads the target fact. The ledger decides whether a fact is the current conclusion of its entry: retired tombstones
 * and facts written by other paths cannot be forgotten here, because they are either no longer in effect or not owned
 * by this code.
 */
export async function readLiveFact(tx: Transaction, tenant: string, entryId: string, factId: string): Promise<FactRow> {
  const row = (await tx.query<FactRow>(
    `SELECT f.id, f.kind, f.statement, f.review_state, f.valid_from, f.sources
       FROM entry_distillations d
       JOIN facts f ON f.tenant = d.tenant AND f.id = $3
      WHERE d.tenant = $1 AND d.entry_id = $2 AND $3 = ANY(d.fact_ids) AND ${liveFactSql("f")}`,
    [tenant, entryId, factId],
  )).rows[0]
  if (row === undefined) throw memoryNotFound()
  return row
}

/** The fact was forgotten through the API under its own id: hidden, text kept, still there to erase or restore. */
const FORGOTTEN_TARGET_SQL = `(f.status = 'deleted' AND EXISTS (SELECT 1 FROM memory_relations own WHERE ${forgottenOwnSql("own", "f")}))`

/**
 * Reads the target of a forget or an erase: the current conclusion (same check as `readLiveFact`), a row closed by
 * correction or rejection, or a fact forgotten through the API. Closed rows are not in the ledger but still hold text
 * readable through `?status=superseded|rejected`, and a forgotten fact keeps its text for a restore; erasing is the only
 * way to remove either. The id contains the source entry, so ownership needs no separate check.
 */
export async function readForgettableFact(tx: Transaction, tenant: string, entryId: string, factId: string): Promise<FactRow> {
  const row = (await tx.query<FactRow>(
    `SELECT f.id, f.kind, f.statement, f.review_state, f.valid_from, f.sources
       FROM facts f
       LEFT JOIN entry_distillations d ON d.tenant = f.tenant AND d.entry_id = $2
      WHERE f.tenant = $1 AND f.id = $3
        AND ((f.id = ANY(d.fact_ids) AND ${liveFactSql("f")}) OR ${closedFactSql("f")} OR ${FORGOTTEN_TARGET_SQL})`,
    [tenant, entryId, factId],
  )).rows[0]
  if (row === undefined) throw memoryNotFound()
  return row
}

/**
 * Space-level suppression affects other people's sources, so an agent in `proposal` mode may not touch them. A private
 * memory affects only the agent itself.
 */
export async function lockFactEntry(write: EntryWrite, entryId: string, options: { readonly includeDeleted?: boolean } = {}): Promise<EntryRow> {
  const { policy, writer } = write
  const entry = await lockEntryWriteTarget(policy, { entryId, spaceId: writer.spaceId, ...(options.includeDeleted === true ? { includeDeleted: true } : {}) })
  if (entry === undefined) throw memoryNotFound()
  // Fact suppression is Space-level and can reach sources outside the write root, so a member with a write root is
  // judged as for a write without a path. Private memories are exempt.
  assertPathlessWrite(writer, entry.memory_scope, "memory_id")
  if (!isPrivateMemoryScope(entry.memory_scope) && await proposalBoundary(writer, policy) !== undefined) throw proposalRequired()
  return entry
}

/**
 * The SQL normalization is coarser than the fingerprint. It is used only to find copies; a statement it misses is
 * blocked by the fingerprint at the next distillation. Dreaming groups facts by the same key.
 */
const STATEMENT_KEY = statementKeySql

type FactCopy = { readonly entry_id: string; readonly id: string }

/**
 * SQL: the entry under `alias` is one the caller may read (`entryVisibility`: Space, read root, tag scope, private
 * memory), whether or not it is in the trash. `params` is appended to in place.
 */
export function readableEntrySql(params: unknown[], auth: AuthContext, alias: string): string {
  const scope = entryVisibility(params, auth)
  return `${alias}.id IN (SELECT e.id ${scope.from} WHERE ${scope.where.join(" AND ")})`
}

/** Among these distilled facts, the ones whose source entry the caller may read. */
export async function readableFactIds(tx: Transaction, auth: AuthContext, factIds: readonly string[]): Promise<ReadonlySet<string>> {
  if (factIds.length === 0) return new Set()
  const params: unknown[] = [auth.tenant_id, [...new Set(factIds)]]
  const readable = readableEntrySql(params, auth, "owner")
  const rows = await tx.query<{ readonly id: string }>(
    `SELECT f.id FROM facts f
       JOIN entries owner ON owner.tenant = f.tenant AND owner.id = split_part(f.id, ':', 2)
      WHERE f.tenant = $1 AND f.id = ANY($2::text[]) AND f.id LIKE '${DISTILLED_FACT_ID_PREFIX}%' AND ${readable}`,
    params,
  )
  return new Set(rows.rows.map((row) => row.id))
}

function copyScopeSql(params: unknown[], entry: Pick<EntryRow, "memory_scope">): string {
  return isPrivateMemoryScope(entry.memory_scope)
    ? `e.memory_scope = $${String(params.push(entry.memory_scope))}`
    : "(e.memory_scope IS NULL OR e.memory_scope = 'project')"
}

/**
 * Locks the live facts in the same suppression scope that make the same statement, including the target. If a row lock
 * on another entry is unavailable, the caller must retry. With `reach`, only copies in entries that caller may read:
 * a forget, an erase, a rejection or a correction acts on what its caller can see.
 */
export async function lockFactCopies(tx: Transaction, entry: EntryRow, fact: FactRow, reach?: AuthContext): Promise<readonly FactCopy[]> {
  const params: unknown[] = [entry.tenant, entry.collection_id, fact.statement, fact.id]
  const scope = copyScopeSql(params, entry)
  const readable = reach === undefined ? "" : `AND (f.id = $4 OR ${readableEntrySql(params, reach, "e")})`
  const copies = (await tx.query<FactCopy>(
    `SELECT d.entry_id, f.id
       FROM entries e
       JOIN entry_distillations d ON d.tenant = e.tenant AND d.entry_id = e.id
       JOIN facts f ON f.tenant = d.tenant AND f.id = ANY(d.fact_ids)
      WHERE e.tenant = $1 AND e.collection_id = $2 AND ${scope}
        AND ${liveFactSql("f")}
        AND (f.id = $4 OR ${STATEMENT_KEY("f.statement")} = ${STATEMENT_KEY("$3")}) ${readable}
      ORDER BY d.entry_id, f.id`,
    params,
  )).rows
  await lockEntriesNowait(tx, entry.tenant, [...new Set(copies.map((copy) => copy.entry_id))].filter((id) => id !== entry.id))
  return copies
}

/**
 * Whether the sentence also stands, as a fact in effect or a candidate, in a live knowledge entry of the same suppression
 * scope that the caller cannot read: a copy the Space fingerprint would block at its next distillation. Entries in the
 * trash, entries without a version and closed or forgotten facts do not count: counting
 * them would make an unnarrowed erase write entry-only suppressions, and a later entry could distill the sentence
 * again. Asked only to decide how to suppress (`suppressInReach`); nothing about those entries reaches the caller.
 */
export async function sentenceOutsideReach(tx: Queryable, entry: EntryRow, fact: Pick<FactRow, "statement">, reach: AuthContext): Promise<boolean> {
  const params: unknown[] = [entry.tenant, entry.collection_id, fact.statement]
  const scope = copyScopeSql(params, entry)
  const readable = readableEntrySql(params, reach, "e")
  const rows = await tx.query(
    `SELECT 1 FROM entries e
       JOIN facts f ON f.tenant = e.tenant AND f.id LIKE '${DISTILLED_FACT_ID_PREFIX}%' AND split_part(f.id, ':', 2) = e.id
      WHERE e.tenant = $1 AND e.collection_id = $2 AND ${scope}
        AND e.deleted = FALSE AND e.tier = 'knowledge' AND e.latest_version_id IS NOT NULL AND ${liveFactSql("f")}
        AND ${STATEMENT_KEY("f.statement")} = ${STATEMENT_KEY("$3")} AND NOT (${readable})
      LIMIT 1`,
    params,
  )
  return rows.rows.length > 0
}

/**
 * Suppresses the sentence on behalf of a caller whose reach may not cover the Space: the Space fingerprint as before
 * when no copy stands outside the caller's reach, otherwise only the fingerprints of the target entry and of each copy's
 * entry (`entryOnly`), so the copies outside are distilled again as before. Takes the exclusive suppression lock first,
 * as `suppress` does.
 */
export async function suppressInReach(
  engine: Engine,
  auth: AuthContext,
  input: {
    readonly entry: EntryRow
    readonly fact: Pick<FactRow, "statement" | "sources">
    readonly reason: "forget" | "correct"
    readonly copies: readonly FactCopy[]
  },
): Promise<void> {
  const { entry, fact, reason } = input
  await lockSuppressionScopeExclusive(engine, suppressionScopes(entry).shared)
  const outside = await sentenceOutsideReach(engine.db, entry, fact, auth)
  const owners = outside ? [...new Set([entry.id, ...input.copies.map((copy) => copy.entry_id)])] : [entry.id]
  for (const id of owners) {
    await suppressFact(engine, {
      entry: { id, collection_id: entry.collection_id, memory_scope: entry.memory_scope }, spaceId: entry.collection_id ?? "",
      reason, createdBy: auth.principal_id, ...(outside ? { entryOnly: true } : {}),
      fact: { statement: fact.statement, ...(fact.sources === null ? {} : { sources: fact.sources }) },
    })
  }
}

/**
 * Locks these entries `FOR UPDATE NOWAIT` in ascending id order and returns the rows obtained; missing entries are
 * omitted. While holding the exclusive suppression lock this is the only safe way to lock an entry: waiting could
 * deadlock with a distillation, which locks the entry first and suppression second. A failed lock is `conflict`
 * (`field: entry_id`), which `spaceWriteTransaction` turns into `space_busy`.
 */
export async function lockEntriesNowait(
  tx: Transaction,
  tenant: string,
  entryIds: readonly string[],
): Promise<ReadonlyMap<string, EntryRow>> {
  if (entryIds.length === 0) return new Map()
  try {
    const rows = await tx.query<EntryRow>(
      "SELECT * FROM entries WHERE tenant = $1 AND id = ANY($2::text[]) ORDER BY id FOR UPDATE NOWAIT",
      [tenant, [...new Set(entryIds)]],
    )
    return new Map(rows.rows.map((row) => [row.id, row]))
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "55P03") {
      throw new EngineError("conflict", 409, "Another write holds this Entry", "entry_id")
    }
    throw error
  }
}

/**
 * One close writes two state strings: `superseded:<x>` for live facts and `superseded-candidate:<x>` for candidates;
 * correction and dreaming approval both close both kinds. Matching only the identical `review_state` would forget one
 * kind and leave the text of the other, which an undo could then restore. `rejected` has no such pair.
 */
function closedStatePeers(reviewState: string): readonly string[] {
  const suffix = reviewState.startsWith(SUPERSEDED_STATE_PREFIX) ? reviewState.slice(SUPERSEDED_STATE_PREFIX.length)
    : reviewState.startsWith(SUPERSEDED_CANDIDATE_STATE_PREFIX) ? reviewState.slice(SUPERSEDED_CANDIDATE_STATE_PREFIX.length)
    : undefined
  if (suffix === undefined) return [reviewState]
  const { live, candidate } = supersededStates(suffix)
  return [live, candidate]
}

/**
 * Closed rows in the same suppression scope that make the same statement as the fact being forgotten. For a closed
 * target: the rows closed by the same correction or rejection. For a target in effect: every closed row with the
 * statement (a copy rejected or corrected earlier is the same sentence, still readable under
 * `status=rejected|superseded`, and forgetting the sentence must not leave it).
 * They are not in the ledger and distillation will not rewrite them because suppression blocks it, so their source
 * entries are not locked: the caller holds the exclusive suppression lock, and any in-flight distillation has either
 * committed or will see the suppression at commit.
 */
export async function closedFactCopies(tx: Transaction, entry: EntryRow, fact: FactRow, reach?: AuthContext): Promise<readonly FactCopy[]> {
  // A value such as `none`, copied by the model from the prompt, is not a closed state; treating it as one would make
  // forgetting a fact also close live facts in other entries that make the same statement with the same `none`.
  const states = fact.review_state !== null && isClosedReviewState(fact.review_state) ? closedStatePeers(fact.review_state) : null
  const params: unknown[] = [entry.tenant, entry.collection_id, fact.statement, states]
  const scope = copyScopeSql(params, entry)
  const readable = reach === undefined ? "" : `AND ${readableEntrySql(params, reach, "e")}`
  return (await tx.query<FactCopy>(
    `SELECT e.id AS entry_id, f.id
       FROM entries e
       JOIN facts f ON f.tenant = e.tenant AND f.id LIKE '${DISTILLED_FACT_ID_PREFIX}%' AND split_part(f.id, ':', 2) = e.id
      WHERE e.tenant = $1 AND e.collection_id = $2 AND ${scope}
        AND (CASE WHEN $4::text[] IS NULL THEN f.status = 'deleted' AND ${closedFactSql("f")} ELSE f.review_state = ANY($4::text[]) END)
        AND ${STATEMENT_KEY("f.statement")} = ${STATEMENT_KEY("$3")} ${readable}
      ORDER BY e.id, f.id`,
    params,
  )).rows
}

export async function dropFromLedger(tx: Transaction, tenant: string, copies: readonly FactCopy[]): Promise<void> {
  await tx.query(
    `UPDATE entry_distillations AS d
        SET fact_ids = ARRAY(SELECT id FROM unnest(d.fact_ids) AS kept (id) WHERE id <> ALL($3::text[]))
      WHERE d.tenant = $1 AND d.entry_id = ANY($2::text[])`,
    [tenant, [...new Set(copies.map((copy) => copy.entry_id))], copies.map((copy) => copy.id)],
  )
}

/**
 * Physically deletes facts, with purge semantics: foreign keys remove claims, evidence edges, relations and embeddings;
 * quotes are collected explicitly, and `task_states` has no foreign key. Dreaming proposals containing these facts
 * (statements and verbatim quotes) are deleted in the same transaction, as are supersede and merge links touching these
 * facts at either end. All callers are on `/v2`: forget, forgetting the replacement of a correction, and undoing a
 * correction.
 */
export async function eraseFacts(tx: Transaction, tenant: string, factIds: readonly string[]): Promise<void> {
  await eraseProposalsOfFacts(tx, tenant, factIds)
  // Knowledge topics: members and generated topic text made from these facts (migration 0146).
  await eraseKnowledgeOfFacts(tx, tenant, factIds)
  await tx.query(
    "DELETE FROM memory_fact_links WHERE tenant = $1 AND (fact_id = ANY($2::text[]) OR target_fact_id = ANY($2::text[]))",
    [tenant, factIds],
  )
  const observations = (await tx.query<{ readonly observation_id: string }>(
    `SELECT DISTINCT evidence.observation_id FROM claim_evidence evidence
       JOIN claims c ON c.id = evidence.claim_id AND c.tenant = evidence.tenant
      WHERE c.tenant = $1 AND c.source_fact_id = ANY($2::text[])`,
    [tenant, factIds],
  )).rows.map((row) => row.observation_id)
  await tx.query("DELETE FROM task_states WHERE tenant = $1 AND fact_id = ANY($2::text[])", [tenant, factIds])
  // Deleting a claim cascades to its attribute revision edges. Record the affected cells before deleting, then relink
  // the remaining values afterwards.
  const revisedCells = await retractAttributeEdgesOf(tx, tenant, factIds)
  await tx.query("DELETE FROM facts WHERE tenant = $1 AND id = ANY($2::text[])", [tenant, factIds])
  await dropMemoryProvenance(tx, tenant, factIds)
  await relinkRetractedAttributeCells(tx, tenant, revisedCells)
  await tx.query(
    `DELETE FROM observations o WHERE o.tenant = $1 AND o.id = ANY($2::text[])
       AND NOT EXISTS (SELECT 1 FROM claim_evidence evidence WHERE evidence.observation_id = o.id)`,
    [tenant, observations],
  )
}

/**
 * A corrected fact points to the entry that replaces it. A fact that was a candidate is recorded separately so that
 * undo returns it to a candidate, not a live fact.
 */
export { SUPERSEDED_CANDIDATE_STATE_PREFIX, SUPERSEDED_STATE_PREFIX }

export function supersededStates(entryId: string): { readonly live: string; readonly candidate: string } {
  return { live: `${SUPERSEDED_STATE_PREFIX}${entryId}`, candidate: `${SUPERSEDED_CANDIDATE_STATE_PREFIX}${entryId}` }
}

/**
 * Closes the claims through `ingestFacts`, then closes the validity interval: `valid_to` requires `valid_from`, which
 * distilled claims often lack. Candidates are already `deleted` and `tombstones` skips them, so their state is updated
 * separately.
 */
export async function closeFacts(
  engine: Engine,
  tx: Transaction,
  factIds: readonly string[],
  states: { readonly live: string; readonly candidate: string },
): Promise<void> {
  await dropRelationsTouching(engine, factIds)
  // Knowledge topics holding these facts run again; the read path already leaves them out (migration 0146).
  await markTopicsOfFactsStale(tx, engine.tenant, factIds)
  const retired = await tombstones(engine, factIds)
  await ingestFacts(engine, retired.map((fact) => ({ ...fact, reviewState: states.live })))
  await tx.query(
    `UPDATE facts SET review_state = $3 WHERE tenant = $1 AND id = ANY($2::text[]) AND review_state = '${CANDIDATE_REVIEW_STATE}'`,
    [engine.tenant, factIds, states.candidate],
  )
  // Closed candidates were not rewritten through `ingestFacts`, so their provenance rows are retired here.
  await retireProvenance(tx, engine.tenant, { memoryIds: factIds, reason: "closed" })
  await tx.query(
    `UPDATE claims SET valid_from = COALESCE(valid_from, recorded_from),
                       valid_to = GREATEST(now(), COALESCE(valid_from, recorded_from))
      WHERE tenant = $1 AND source_fact_id = ANY($2::text[]) AND valid_to IS NULL`,
    [engine.tenant, factIds],
  )
  // Retracts attribute revision edges touching the closed claims: once Berlin is rejected, Paris must not stay
  // superseded by it. Edges linked per cell on `/v2` record their partition, and that cell is relinked. Without such
  // edges this is a DELETE that matches no rows.
  await settleAttributeRevisions(engine, factIds, false)
}

/**
 * When undo restores a fact (`ingestFacts` opens a new claim with `valid_to` NULL), carries a validity interval set by
 * `PATCH` over to the new claim. An interval written by `closeFacts` itself is not carried: it has `valid_to =
 * recorded_to` (`now()` in the same transaction), or `valid_to = valid_from` when `valid_from` is in the future, and
 * `PATCH` requires `valid_to > valid_from`, so neither can come from `PATCH`. Restoring a candidate opens no claim and
 * matches nothing here.
 */
export async function restoreClosedValidity(tx: Transaction, tenant: string, factIds: readonly string[]): Promise<void> {
  if (factIds.length === 0) return
  await tx.query(
    `UPDATE claims AS fresh
        SET valid_from = COALESCE(fresh.valid_from, prior.valid_from), valid_to = prior.valid_to
       FROM (
         SELECT DISTINCT ON (c.source_fact_id) c.source_fact_id, c.valid_from, c.valid_to, c.recorded_to
           FROM claims AS c
          WHERE c.tenant = $1 AND c.source_fact_id = ANY($2::text[]) AND c.recorded_to IS NOT NULL
          ORDER BY c.source_fact_id, c.recorded_from DESC, c.id
       ) AS prior
      WHERE fresh.tenant = $1 AND fresh.source_fact_id = prior.source_fact_id
        AND fresh.recorded_to IS NULL AND fresh.valid_to IS NULL
        AND prior.valid_to IS NOT NULL
        AND prior.valid_to IS DISTINCT FROM prior.recorded_to
        AND prior.valid_to IS DISTINCT FROM prior.valid_from`,
    [tenant, [...factIds]],
  )
}

/**
 * The exclusive lock and the suppression write are taken together, so any fact stored after release is guaranteed to
 * see this row.
 */
export async function suppress(
  engine: Engine,
  auth: AuthContext,
  entry: Pick<EntryRow, "id" | "collection_id" | "memory_scope">,
  fact: Pick<FactRow, "statement" | "sources">,
  reason: "forget" | "correct",
  options: { readonly entryOnly?: boolean } = {},
): Promise<void> {
  await lockSuppressionScopeExclusive(engine, suppressionScopes(entry).shared)
  await suppressFact(engine, {
    entry, spaceId: entry.collection_id ?? "", reason, createdBy: auth.principal_id,
    fact: { statement: fact.statement, ...(fact.sources === null ? {} : { sources: fact.sources }) },
    ...(options.entryOnly === true ? { entryOnly: true } : {}),
  })
}

type FactText = Pick<MemoryFactInput, "statement" | "sources">

export function factText(fact: { readonly statement: string; readonly sources: MemoryFactInput["sources"] | null }): FactText {
  return { statement: fact.statement, ...(fact.sources == null ? {} : { sources: fact.sources }) }
}

type CorrectedFact = { readonly entry_id: string; readonly statement: string; readonly sources: MemoryFactInput["sources"] | null }

export type StillCorrected = { readonly entry: readonly FactText[]; readonly shared: readonly FactText[] }

/**
 * Facts in the same suppression scope that another correction still keeps closed. The fingerprint they share must
 * survive an undo; see `liftCorrectionSuppression`. `except` is the `review_state` of the undo in progress. Dreaming
 * supersedes (`superseded:dream:<run>`) take the same path as corrections, so neither lifts the other.
 */
export async function stillCorrected(
  tx: Transaction,
  source: EntryRow,
  except: readonly string[],
  /** Facts being restored in the same step: they do not keep their own fingerprints suppressed. */
  exceptFactIds: readonly string[] = [],
): Promise<StillCorrected> {
  const params: unknown[] = [source.tenant, [...except], source.id, source.collection_id]
  const notRestoring = exceptFactIds.length === 0 ? "" : `AND f.id <> ALL($${String(params.push([...exceptFactIds]))}::text[])`
  const scope = isPrivateMemoryScope(source.memory_scope)
    ? `e.memory_scope = $${String(params.push(source.memory_scope))}`
    : "(e.memory_scope IS NULL OR e.memory_scope = 'project')"
  const rows = (await tx.query<CorrectedFact>(
    `SELECT e.id AS entry_id, f.statement, f.sources
       FROM facts f
       JOIN entries e ON e.tenant = f.tenant AND e.id = split_part(f.id, ':', 2)
      WHERE f.tenant = $1 AND f.id LIKE '${DISTILLED_FACT_ID_PREFIX}%'
        AND (f.review_state LIKE '${SUPERSEDED_STATE_PREFIX}%' OR f.review_state LIKE '${SUPERSEDED_CANDIDATE_STATE_PREFIX}%')
        AND f.review_state <> ALL($2::text[]) ${notRestoring}
        AND (e.id = $3 OR (e.collection_id IS NOT DISTINCT FROM $4 AND ${scope}))`,
    params,
  )).rows
  return { entry: rows.filter((row) => row.entry_id === source.id).map(factText), shared: rows.map(factText) }
}

/**
 * Builds the row that restores a closed fact. A NULL `reviewState` returns it to an unreviewed distilled fact; undoing
 * a dream restores the `review_state` from before approval.
 */
export function revivedFact(
  fact: Pick<MemoryFactInput, "id" | "kind" | "statement"> & {
    readonly valid_from: string | Date | null
    readonly sources: NonNullable<MemoryFactInput["sources"]> | null
  },
  reviewState: string | null,
): MemoryFactInput {
  return {
    id: fact.id, kind: fact.kind, statement: fact.statement, status: "active",
    ...(reviewState === null ? {} : { reviewState }),
    ...(fact.valid_from === null ? {} : { validFrom: new Date(fact.valid_from).toISOString() }),
    ...(fact.sources === null ? {} : { sources: fact.sources }),
  }
}

/** One step along the merge links that still count; the rule is in `factLinkStepSql` (`consolidation/fact-links.ts`). */
export function mergeLinkStepSql(input: { readonly tenant: string; readonly join?: string; readonly where?: string }): string {
  return factLinkStepSql({ ...input, kinds: "merge" })
}

/**
 * A forget request (`cloud-api/forget-requests.ts`) that still keeps memories retired cannot be erased as a plain
 * memory: its `forgets` links go with it, and the memories would stay retired with no request to list or undo them.
 * The undo withdraws it and brings them back; a request that retired nothing (or whose memories came back) is erased
 * as usual.
 */
export async function refuseForgetRequestWithRetiredMemories(tx: Transaction, tenant: string, requestId: string): Promise<void> {
  const holds = await tx.query(
    `SELECT 1 FROM memory_relations r
       JOIN memory_provenance p ON p.tenant = r.tenant AND p.memory_kind = 'fact' AND p.memory_id = r.related_memory_id
      WHERE r.tenant = $1 AND r.memory_id = $2 AND r.relation = 'forgets'
        AND p.state = 'retired' AND p.reason = 'user_request'
      LIMIT 1`,
    [tenant, requestId],
  )
  if (holds.rows.length > 0) {
    throw new EngineError(
      "conflict", 409,
      "This memory is a forget request that keeps other memories retired; undo it with POST /v2/forget-requests/{request_id}/undo, which also restores them",
      "memory_id",
    )
  }
}

/**
 * Receipt of `DELETE /v2/memories/{id}`. `forgotten` is hidden from every read and can be restored until `erases_at`,
 * when the hourly memory lifecycle sweep erases it (`cloud-api/forgotten-retention.ts`); `erased` is gone for good.
 */
export const MemoryForgetReceiptSchema = z.object({
  memory_id: z.string(),
  status: z.enum(["forgotten", "erased"]),
  restorable: z.boolean(),
  /** When a forgotten memory is erased, if it is not restored before (`MIRABASE_DEVELOPER_FORGOTTEN_RETENTION_DAYS`). */
  erases_at: z.string().optional(),
}).strict()

export type MemoryForgetReceipt = Readonly<z.infer<typeof MemoryForgetReceiptSchema>>

/**
 * How an erase runs. `retention`: the sweep of forgotten memories (`forgotten-retention.ts`) erases what the forget
 * recorded and nothing else. Its source entry may be in the trash since (privacy wins over the trash: the text goes). Copies of the sentence that are in effect now were not hidden by that forget (said
 * again since, or outside its maker's reach), so they are neither erased nor suppressed: while one exists, the erased
 * facts are suppressed under their own entries only, not with the Space fingerprint.
 */
export type EraseMode = { readonly retention?: boolean }

/**
 * Erases a distilled fact for good. The target is a fact in effect, a closed one, or one forgotten through the API
 * earlier; in the last case what that forget hid with it (`readForgottenWith`) is erased with it, each fact suppressed
 * under its own entry like a merged source.
 */
async function eraseFact(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  factId: string,
  entryId: string,
  mode: EraseMode = {},
): Promise<MemoryForgetReceipt> {
  const retention = mode.retention === true
  const visible = await readVisibleEntry(engine.db, auth, entryId, retention ? { includeDeleted: true } : {})
  if (visible === undefined) throw memoryNotFound()
  const { spaceId } = visible
  const scoped = scopeEngine(engine, auth)
  // Forgetting a memory right after it is written and distilled is a common sequence, and the worker is likely still
  // holding the row, so wait briefly on behalf of the caller. Nothing in the transaction has effects outside it.
  return withSpaceWriteSlot(context.limiter, auth, spaceId, () => retryWhileRowBusy(() => spaceWriteTransaction(scoped, async (tx) => {
    const write = await openEntryWrite(tx, scoped, auth, { access: "trash", spaceId })
    const entry = await lockFactEntry(write, entryId, retention ? { includeDeleted: true } : {})
    const fact = await readForgettableFact(tx, auth.tenant_id, entryId, factId)
    if (fact.kind === "directive") await refuseForgetRequestWithRetiredMemories(tx, auth.tenant_id, factId)
    const inTx = engineInTransaction(scoped, tx)
    // Copies are those the caller may read; the suppression covers the Space only when no copy stands outside that.
    await lockSuppressionScopeExclusive(inTx, suppressionScopes(entry).shared)
    const live = await lockFactCopies(tx, entry, fact, auth)
    const copies = retention ? [] : live
    const closed = retention ? [] : await closedFactCopies(tx, entry, fact, auth)
    // The retention sweep leaves copies in effect alone, so it must not write the fingerprint that blocks them.
    const entryOnly = retention && live.some((copy) => copy.id !== factId)
    if (entryOnly) await suppress(inTx, auth, entry, fact, "forget", { entryOnly: true })
    else await suppressInReach(inTx, auth, { entry, fact, reason: "forget", copies: [...copies, ...closed] })
    const erased = [...new Set([factId, ...copies.map((copy) => copy.id), ...closed.map((copy) => copy.id)])]
    // What an earlier forget of this fact hid with it: copies of the sentence and wordings it replaced. They are
    // withdrawn, so the two queries above no longer find them. Those the caller cannot read stay forgotten under the
    // record of this forget (`keep` below), for a caller who can read them to restore or erase.
    const recorded = (await readForgottenWith(tx, auth.tenant_id, factId)).filter((id) => !erased.includes(id))
    const readable = await readableFactIds(tx, auth, recorded)
    const hidden = recorded.filter((id) => readable.has(id))
    const kept = recorded.filter((id) => !readable.has(id))
    const hiddenRows = hidden.length === 0 ? [] : (await tx.query<FactRow>(
      "SELECT id, kind, statement, review_state, valid_from, sources FROM facts WHERE tenant = $1 AND id = ANY($2::text[]) ORDER BY id",
      [auth.tenant_id, hidden],
    )).rows
    // The target itself is listed: one forgotten earlier is still in its entry's ledger and no longer among the copies.
    await dropFromLedger(tx, auth.tenant_id, [{ entry_id: entryId, id: factId }, ...copies, ...hiddenRows.flatMap((row) => {
      const owner = entryIdOfDistilledFact(row.id)
      return owner === undefined ? [] : [{ entry_id: owner, id: row.id }]
    })])
    const folded = await factsFoldedInto(tx, auth.tenant_id, [...erased, ...hiddenRows.map((row) => row.id)])
    const foldedReadable = await readableFactIds(tx, auth, folded.map((source) => source.id))
    const merged = folded.filter((source) => foldedReadable.has(source.id))
    // Merged sources and the older wordings these facts replaced: the provenance of `keep` holds a merged source's
    // wording, and a replaced wording left on record would be the same matter still readable under `status=superseded`,
    // so forgetting `keep` must forget them too. Each is suppressed under its own entry; otherwise re-distilling that entry would write the statement back. Other
    // entries can only be locked `NOWAIT` while the exclusive suppression lock is held.
    const others = [...new Map([...hiddenRows, ...merged].map((source) => [source.id, source])).values()]
    const sources = await lockEntriesNowait(tx, auth.tenant_id, others.flatMap((source) => entryIdOfDistilledFact(source.id) ?? []).filter((id) => id !== entryId))
    for (const source of others) {
      const owner = entryIdOfDistilledFact(source.id) === entryId ? entry : sources.get(entryIdOfDistilledFact(source.id) ?? "")
      if (owner !== undefined) await suppress(inTx, auth, owner, source, "forget", { entryOnly })
    }
    await eraseFacts(tx, auth.tenant_id, [...new Set([...erased, ...others.map((source) => source.id)])])
    await dropForgotten(tx, auth.tenant_id, factId, { keep: kept })
    await forgetMemoryReplays(tx, auth.tenant_id, [...new Set([...erased, ...others.map((source) => source.id)])])
    await recordGovernanceEvent(tx, scoped, auth, { action: "memory.erase", resourceKind: "memory", resourceId: factId, spaceId })
    return { memory_id: factId, status: "erased" as const, restorable: false }
  })))
}

/**
 * Erases the distilled facts closed by corrections from these memory entries (`review_state` points to them). Their
 * source is the original entry, so purging the replacement does not reach them; they are physically deleted with it,
 * and the suppression reason written by the correction is upgraded to `forget`: without the replacement there is no
 * undo, and undoing another correction must not bring the statement back. Lock order as for forgetting: the caller
 * holds the Space and the replacement, this takes the exclusive suppression lock and does not lock source entries (see
 * `closedFactCopies`).
 */
export async function eraseFactsCorrectedBy(
  tx: Transaction,
  inTx: Engine,
  auth: AuthContext,
  replacementIds: readonly string[],
): Promise<void> {
  const states = replacementIds.flatMap((id) => { const { live, candidate } = supersededStates(id); return [live, candidate] })
  const corrected = (await tx.query<FactRow>(
    `SELECT id, kind, statement, review_state, valid_from, sources FROM facts
      WHERE tenant = $1 AND review_state = ANY($2::text[]) ORDER BY id`,
    [auth.tenant_id, states],
  )).rows
  if (corrected.length === 0) return
  // A fact closed by correction may be the `keep` of an approved merge; its sources are included, as when forgetting
  // `keep`.
  const closed = [...corrected, ...await factsFoldedInto(tx, auth.tenant_id, corrected.map((fact) => fact.id))]
  const sourceIds = [...new Set(closed.flatMap((fact) => entryIdOfDistilledFact(fact.id) ?? []))]
  const sources = new Map((await tx.query<Pick<EntryRow, "id" | "collection_id" | "memory_scope">>(
    "SELECT id, collection_id, memory_scope FROM entries WHERE tenant = $1 AND id = ANY($2::text[]) ORDER BY id",
    [auth.tenant_id, sourceIds],
  )).rows.map((row) => [row.id, row]))
  // Take all exclusive locks first, sorted by scope, so two interleaved forgets cannot deadlock.
  const scopes = [...new Set([...sources.values()].map((source) => suppressionScopes(source).shared))].sort()
  for (const scope of scopes) await lockSuppressionScopeExclusive(inTx, scope)
  for (const fact of closed) {
    const source = sources.get(entryIdOfDistilledFact(fact.id) ?? "")
    if (source !== undefined) await suppress(inTx, auth, source, fact, "forget")
  }
  await eraseFacts(tx, auth.tenant_id, closed.map((fact) => fact.id))
}

/**
 * The id of the memory entry plus the chain of entries it superseded. Forgetting covers the whole chain; keeping an
 * older wording would not be forgetting.
 */
export async function memoryEntryChain(tx: Transaction, tenant: string, entryId: string): Promise<readonly string[]> {
  return (await tx.query<{ readonly id: string }>(
    `WITH RECURSIVE chain (id) AS (
       SELECT id FROM entries WHERE tenant = $1 AND id = $2
       UNION
       SELECT prior.id FROM entries prior JOIN chain ON prior.superseded_by = chain.id WHERE prior.tenant = $1
     ) SELECT id FROM chain ORDER BY id`,
    [tenant, entryId],
  )).rows.map((row) => row.id)
}

/** Quota is returned immediately, for the same reason as in `purgeEntryCommand`: the entry cannot come back. */
export async function purgeMemoryEntry(tx: Transaction, scoped: Engine, auth: AuthContext, entry: EntryRow): Promise<void> {
  const stored = await storedBytesOf(tx, entry.id)
  if (await deleteEntryInTransaction(tx, scoped, { entryId: entry.id, mode: "purge" }) === undefined) throw memoryNotFound()
  await releaseStoredBytes(tx, { tenantId: auth.tenant_id, spaceId: entry.collection_id ?? "", amount: stored })
}

/**
 * An agent in `proposal` mode cannot write to a cell that others can read; create and correct share this check. A
 * private memory affects only the agent and is allowed.
 */
export async function assertMayWriteScope(write: EntryWrite, memoryScope: string): Promise<void> {
  if (!isPrivateMemoryScope(memoryScope) && await proposalBoundary(write.writer, write.policy) !== undefined) throw proposalRequired()
}

/** Only entries with `memory_kind` are memory entries: ordinary files cannot be purged through `/v2/memories`. */
export function assertMemoryEntry(entry: EntryRow): void {
  if (entry.memory_kind === null) throw memoryNotFound()
}

/**
 * Only the Space owner and agents can write project memories (`attachAgentMemory`). Withdrawing one (pin, forget, undo)
 * changes the startup context of the Space or purges, which is stronger than the trashing an editor may do. So the
 * caller must be the Space owner or the author removing its own memory: an agent qualifies only where `owner_actor` is
 * itself. `direct` mode does not relax this; `lockOwnedEntry` handles only `proposal`.
 */
export async function assertMemoryManager(write: EntryWrite, entry: EntryRow): Promise<void> {
  const author = versionAuthorship(write.policy.actor)
  if (author.kind === "agent" && author.ref !== null && entry.owner_actor === `agent:${author.ref}`) return
  const owner = await write.writer.tx.query(
    "SELECT 1 FROM collections WHERE tenant = $1 AND id = $2 AND owner_principal_id = $3",
    [entry.tenant, entry.collection_id, write.policy.actor.principalId],
  )
  if (owner.rows.length === 0) throw new EngineError("forbidden", 403, "Only the owner can manage this memory")
}

async function eraseMemoryEntry(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  entryId: string,
): Promise<MemoryForgetReceipt> {
  // A forgotten memory is a tombstone in the trash and is erased from there.
  const visible = await readVisibleEntry(engine.db, auth, entryId, { includeDeleted: true })
  if (visible === undefined) throw memoryNotFound()
  const { spaceId } = visible
  const scoped = scopeEngine(engine, auth)
  return withSpaceWriteSlot(context.limiter, auth, spaceId, () => retryWhileRowBusy(() => spaceWriteTransaction(scoped, async (tx) => {
    const write = await openEntryWrite(tx, scoped, auth, { access: "trash", spaceId })
    const { entry } = await lockOwnedEntry(write, entryId, { includeDeleted: true })
    assertMemoryEntry(entry)
    // Already being purged: erased before, and a second erase is a 404 like a second forget was.
    if (entry.deletion_mode === "purge") throw memoryNotFound()
    const inTx = engineInTransaction(scoped, tx)
    // Proceed only if the whole chain is reachable. Older wordings already in the trash (`delete` mode) are purged too:
    // a tombstone can be restored, so leaving it would not forget. Entries already being purged are skipped so quota is
    // returned once (same check as `firstRequest` in `purgeEntryCommand`).
    const chain = await memoryEntryChain(tx, auth.tenant_id, entryId)
    const purging: EntryRow[] = []
    for (const id of chain) {
      const row = id === entryId ? entry : await lockEntryWriteTarget(write.policy, { entryId: id, spaceId, includeDeleted: true })
      if (row === undefined || row.deletion_mode === "purge") continue
      await assertMemoryManager(write, row)
      purging.push(row)
    }
    await eraseFactsCorrectedBy(tx, inTx, auth, chain)
    for (const row of purging) await purgeMemoryEntry(tx, inTx, auth, row)
    await dropForgotten(tx, auth.tenant_id, entryId)
    await forgetMemoryReplays(tx, auth.tenant_id, chain)
    await recordGovernanceEvent(tx, scoped, auth, { action: "memory.erase", resourceKind: "memory", resourceId: entryId, spaceId })
    return { memory_id: entryId, status: "erased" as const, restorable: false }
  })))
}

/**
 * Erases a memory for good (`DELETE /v2/memories/{id}?mode=erase`): the text is removed and nothing brings it back. For
 * the reversible forget see `memory-forgetting.ts`. An account memory has no reversible state, so both modes end here.
 */
export async function eraseMemory(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  memoryId: string,
  mode: EraseMode = {},
): Promise<MemoryForgetReceipt> {
  const target = memoryTargetOf(memoryId)
  switch (target.kind) {
    case "account": {
      const receipt = await forgetAccountMemory(engine, auth, memoryId)
      await forgetMemoryReplays(scopeEngine(engine, auth).db, auth.tenant_id, [memoryId])
      return { memory_id: receipt.memory_id, status: "erased", restorable: false }
    }
    case "fact":
      return eraseFact(engine, auth, context, memoryId, target.entryId, mode)
    case "entry":
      return eraseMemoryEntry(engine, auth, context, target.entryId)
  }
}
