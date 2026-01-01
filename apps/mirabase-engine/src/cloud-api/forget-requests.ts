import type { Queryable, Transaction } from "@mirabase/database"
import { z } from "zod"

import { attributePartition, settleAttributeRevisions } from "../consolidation/attribute-revision.js"
import { directivesStillCovering, FORGETS_RELATION, USER_REQUEST_REASON } from "../consolidation/directive-retirement.js"
import { isClosedReviewState } from "../consolidation/fact-links.js"
import { FORGOTTEN_RELATION, releaseStandingProvenance, restoreWithdrawnProvenance, suspendWithdrawnProvenance } from "../memory/provenance.js"
import { authContentNarrowed } from "../access/space-access.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { directiveKeywords } from "../memory/directive-keywords.js"
import { markTopicsForRenaming } from "../knowledge/topics/forget.js"
import { markSpaceTopicsStale } from "../lifecycle/knowledge-erase.js"
import { ingestFacts } from "../memory/facts.js"
import type { MemoryFactInput } from "../memory-model/facts.js"
import { recordGovernanceEvent } from "../access/access-events.js"
import type { AuthContext } from "../access/auth/index.js"
import { withSpaceWriteSlot } from "./developer-limits.js"
import { openEntryWrite, type EntryCommandContext } from "./entry-commands.js"
import {
  DeveloperMemorySchema, dropFromLedger, eraseFacts, lockEntriesNowait, lockFactEntry, memoryNotFound, memoryTargetOf, readLiveFact,
  suppress, type DeveloperMemory,
} from "./memory-governance.js"
import { entryScopeClauses, parseCursor, readDeveloperMemory } from "./memory-view.js"
import { entryVisibility, readVisibleEntry } from "../entries/entry-store.js"
import { CANDIDATE_REVIEW_STATE, DISTILLED_FACT_ID_PREFIX } from "../consolidation/entry-distillation.js"
import { encodeUsageCursor, utcTimestampText } from "../lifecycle/llm-usage-events.js"
import { retryWhileRowBusy, spaceWriteTransaction } from "./space-write-transaction.js"
import { engineInTransaction, scopeEngine } from "../access/tenant-scope.js"

/**
 * `/v2/forget-requests`: what the user asked, in a conversation, to forget (`MIRABASE_MEMORY_DIRECTIVES=apply`), and the
 * way back.
 *
 * A request is a distilled fact of kind `directive`; the memories it retired carry provenance reason `user_request` and
 * a `forgets` relation from the request (`consolidation/directive-retirement.ts`). Listing shows each request in effect
 * with the memories it retired. Undoing one:
 *
 * - brings back every memory it retired that nothing else keeps retired (another request in effect, a source purged or
 *   distilled again without it), with the status it had;
 * - lets the memories it covered that were on record without being in effect (a candidate, a fact corrected or
 *   rejected earlier, an older wording) be read again as what they were; they do not come into effect;
 * - withdraws the request itself the way `DELETE /v2/memories/{id}` forgets a fact (erased and suppressed, so
 *   distilling the conversation again does not write it back), which also ends the masking on the read path;
 * - records `memory.forget_request.undo` in the audit log.
 *
 * Lock order as for forgetting a fact: Space, the request's entry (`NOWAIT`), the exclusive suppression lock, the
 * entries of the restored memories (`NOWAIT`).
 */

export const ForgottenMemorySchema = z.object({
  id: z.string(),
  entry_id: z.string(),
  kind: z.string(),
  text: z.string(),
  forgotten_at: z.string(),
}).strict()

export const ForgetRequestSchema = z.object({
  id: z.string(),
  space_id: z.string(),
  entry_id: z.string(),
  text: z.string(),
  keywords: z.array(z.string()),
  requested_at: z.string(),
  memories: z.array(ForgottenMemorySchema),
}).strict()

export type ForgetRequest = Readonly<z.infer<typeof ForgetRequestSchema>>

export const ForgetRequestUndoReceiptSchema = z.object({
  id: z.string(),
  status: z.literal("undone"),
  restored: z.array(DeveloperMemorySchema),
}).strict()

export type ForgetRequestUndoReceipt = Readonly<z.infer<typeof ForgetRequestUndoReceiptSchema>>

type ForgottenMemoryRow = Readonly<z.infer<typeof ForgottenMemorySchema>>

type ForgetRequestRow = {
  readonly id: string
  readonly entry_id: string
  readonly space_id: string
  readonly text: string
  readonly keywords: string | null
  readonly requested_at: string
  readonly created_text: string
  readonly memories: readonly ForgottenMemoryRow[]
}

/**
 * Requests in effect that the caller can see, newest first, each with the memories it retired. Visibility is the same
 * as `GET /v2/memories`: the request's own entry for the request, and each retired memory's entry for that memory, so a
 * narrowed caller does not learn the text of a memory outside its reach.
 */
async function listForgetRequestRows(
  db: Queryable,
  auth: AuthContext,
  query: { readonly spaceId?: string; readonly directiveId?: string; readonly cursor?: string; readonly limit: number },
): Promise<{ readonly rows: readonly ForgetRequestRow[]; readonly next_cursor?: string }> {
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const clauses = [
    ...scope.where, ...entryScopeClauses(params, query.spaceId),
    "f.kind = 'directive'", "f.status = 'active'",
    ...(query.directiveId === undefined ? [] : [`f.id = $${String(params.push(query.directiveId))}`]),
  ]
  if (query.cursor !== undefined) {
    const cursor = parseCursor(query.cursor)
    clauses.push(`(f.created_at, f.id) < ($${String(params.push(cursor.createdAt))}::timestamptz, $${String(params.push(cursor.id))})`)
  }
  const directives = (await db.query<Omit<ForgetRequestRow, "memories">>(
    `SELECT f.id, e.id AS entry_id, e.collection_id AS space_id, f.statement AS text, claim.predicate ->> 'object' AS keywords,
            ${utcTimestampText("COALESCE(f.valid_from, claim.valid_from, f.created_at)")} AS requested_at,
            ${utcTimestampText("f.created_at")} AS created_text
      ${scope.from}
      JOIN facts f ON f.tenant = e.tenant AND f.id LIKE '${DISTILLED_FACT_ID_PREFIX}%' AND split_part(f.id, ':', 2) = e.id
      JOIN entry_distillations ledger ON ledger.tenant = e.tenant AND ledger.entry_id = e.id AND f.id = ANY(ledger.fact_ids)
      LEFT JOIN LATERAL (
        SELECT c.predicate, c.valid_from FROM claims c
         WHERE c.tenant = f.tenant AND c.source_fact_id = f.id ORDER BY c.recorded_from DESC LIMIT 1
      ) AS claim ON TRUE
     WHERE ${clauses.join(" AND ")}
     ORDER BY f.created_at DESC, f.id DESC
     LIMIT $${String(params.push(query.limit + 1))}`,
    params,
  )).rows
  const page = directives.slice(0, query.limit)
  const last = page.at(-1)
  const memories = await forgottenMemoriesOf(db, auth, page.map((row) => row.id))
  return {
    rows: page.map((row) => ({ ...row, memories: memories.get(row.id) ?? [] })),
    ...(directives.length > query.limit && last !== undefined ? { next_cursor: encodeUsageCursor(last.created_text, last.id) } : {}),
  }
}

/** The memories each request retired that are still retired and visible to the caller, oldest retirement first. */
export async function forgottenMemoriesOf(
  db: Queryable,
  auth: AuthContext,
  directiveIds: readonly string[],
  relation: WithdrawalHolder["relation"] = FORGETS_RELATION,
): Promise<ReadonlyMap<string, readonly ForgottenMemoryRow[]>> {
  if (directiveIds.length === 0) return new Map()
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const rows = (await db.query<ForgottenMemoryRow & { readonly directive_id: string }>(
    `SELECT r.memory_id AS directive_id, f.id, e.id AS entry_id, f.kind, f.statement AS text,
            ${utcTimestampText("r.created_at")} AS forgotten_at
      ${scope.from}
      JOIN facts f ON f.tenant = e.tenant AND f.id LIKE '${DISTILLED_FACT_ID_PREFIX}%' AND split_part(f.id, ':', 2) = e.id
      JOIN memory_relations r ON r.tenant = f.tenant AND r.related_memory_id = f.id AND r.relation = '${relation}'
     WHERE ${[...scope.where, "e.deleted = FALSE"].join(" AND ")}
       AND r.memory_id = ANY($${String(params.push([...directiveIds]))}::text[])
       AND f.status = 'deleted'
       AND EXISTS (
         SELECT 1 FROM memory_provenance p
          WHERE p.tenant = f.tenant AND p.memory_kind = 'fact' AND p.memory_id = f.id
            AND p.state = 'retired' AND p.reason = '${USER_REQUEST_REASON}')
     ORDER BY r.created_at, f.id`,
    params,
  )).rows
  const byDirective = new Map<string, ForgottenMemoryRow[]>()
  for (const { directive_id: directiveId, ...memory } of rows) {
    byDirective.set(directiveId, [...(byDirective.get(directiveId) ?? []), memory])
  }
  return byDirective
}

function viewOf(row: ForgetRequestRow): ForgetRequest {
  return ForgetRequestSchema.parse({
    id: row.id, space_id: row.space_id, entry_id: row.entry_id, text: row.text,
    keywords: [...directiveKeywords(row.keywords)], requested_at: row.requested_at, memories: row.memories,
  })
}

export async function listForgetRequests(
  engine: Engine,
  auth: AuthContext,
  query: { readonly spaceId?: string; readonly cursor?: string; readonly limit: number },
): Promise<{ readonly data: readonly ForgetRequest[]; readonly next_cursor?: string }> {
  const page = await listForgetRequestRows(scopeEngine(engine, auth).db, auth, query)
  return { data: page.rows.map(viewOf), ...(page.next_cursor === undefined ? {} : { next_cursor: page.next_cursor }) }
}

export type RetiredFact = {
  readonly id: string
  readonly kind: string
  readonly statement: string
  readonly review_state: string | null
  readonly valid_from: string | Date | null
  readonly sources: NonNullable<MemoryFactInput["sources"]> | null
  readonly prior_status: string | null
  readonly restorable: boolean
  /**
   * On record without being in effect when the request covered it (a candidate or a closed fact): its rows are marked
   * and nothing else was done. `releasable`: still so marked, and nothing else keeps it withdrawn (`held`).
   */
  readonly releasable: boolean
  /** One of its withdrawn rows names an entry that is not in the trash: it can be in effect right away. */
  readonly supported: boolean
  /**
   * Something other than this holder keeps the memory withdrawn: another request to forget in effect that is linked to
   * it, or a forget made through the API (`FORGOTTEN_RELATION`). Undoing this holder leaves it withdrawn.
   */
  readonly held: boolean
}

/** Who keeps memories withdrawn: a request to forget (`forgets`) or a forget made through the API (`forgotten`). */
export type WithdrawalHolder = { readonly id: string; readonly relation: typeof FORGETS_RELATION | typeof FORGOTTEN_RELATION }

/**
 * The memories this holder keeps withdrawn. `restorable`: still a tombstone with a `user_request` row, still a current
 * result of its entry (in the ledger, entry not purged: an entry in the trash suspends it instead, see
 * `undoForgetRequest`), and no other holder is linked to it (`directivesStillCovering` checks the rest at undo time).
 */
export async function retiredBy(db: Queryable, tenant: string, holder: WithdrawalHolder): Promise<readonly RetiredFact[]> {
  const withdrawn = `EXISTS (SELECT 1 FROM memory_provenance p
                           WHERE p.tenant = f.tenant AND p.memory_kind = 'fact' AND p.memory_id = f.id
                             AND p.state = 'retired' AND p.reason = '${USER_REQUEST_REASON}')`
  const held = `EXISTS (SELECT 1 FROM memory_relations other LEFT JOIN facts o ON o.tenant = other.tenant AND o.id = other.memory_id
                               WHERE other.tenant = f.tenant AND other.related_memory_id = f.id
                                 AND NOT (other.memory_id = $2 AND other.relation = $3)
                                 AND ((other.relation = '${FORGETS_RELATION}' AND o.kind = 'directive' AND o.status = 'active')
                                   OR other.relation = '${FORGOTTEN_RELATION}'))`
  return (await db.query<RetiredFact>(
    `SELECT f.id, f.kind, f.statement, f.review_state, f.valid_from, f.sources,
            (SELECT max(p.memory_status) FROM memory_provenance p
              WHERE p.tenant = f.tenant AND p.memory_kind = 'fact' AND p.memory_id = f.id AND p.reason = '${USER_REQUEST_REASON}') AS prior_status,
            (f.status = 'deleted'
              AND ${withdrawn}
              AND EXISTS (SELECT 1 FROM entry_distillations d JOIN entries e ON e.tenant = d.tenant AND e.id = d.entry_id
                           WHERE d.tenant = f.tenant AND d.entry_id = split_part(f.id, ':', 2) AND f.id = ANY(d.fact_ids)
                             AND e.deletion_mode IS DISTINCT FROM 'purge')
              AND NOT ${held}) AS restorable,
            (f.status = 'deleted'
              AND ${withdrawn}
              AND NOT ${held}) AS releasable,
            ${held} AS held,
            EXISTS (SELECT 1 FROM memory_provenance p JOIN entries e ON e.tenant = p.tenant AND e.id = p.entry_id
                     WHERE p.tenant = f.tenant AND p.memory_kind = 'fact' AND p.memory_id = f.id
                       AND p.state = 'retired' AND p.reason = '${USER_REQUEST_REASON}' AND e.deleted = FALSE) AS supported
       FROM memory_relations r
       JOIN facts f ON f.tenant = r.tenant AND f.id = r.related_memory_id
      WHERE r.tenant = $1 AND r.memory_id = $2 AND r.relation = $3
      ORDER BY f.id`,
    [tenant, holder.id, holder.relation],
  )).rows
}

const RESTORABLE_STATUSES = new Set(["active", "superseded"])

/** A candidate or a closed fact: the request only marked it (`withdrawStandingProvenance`), there is no status to give back. */
export function standing(fact: RetiredFact): boolean {
  return fact.review_state === CANDIDATE_REVIEW_STATE || isClosedReviewState(fact.review_state)
}

export function priorStatus(fact: RetiredFact): NonNullable<MemoryFactInput["status"]> {
  return (fact.prior_status !== null && RESTORABLE_STATUSES.has(fact.prior_status) ? fact.prior_status : "active") as NonNullable<MemoryFactInput["status"]>
}

export async function restoreWithdrawnFacts(tx: Transaction, inTx: Engine, tenant: string, facts: readonly RetiredFact[]): Promise<void> {
  if (facts.length === 0) return
  await ingestFacts(inTx, facts.map((fact): MemoryFactInput => ({
    id: fact.id, kind: fact.kind, statement: fact.statement,
    status: priorStatus(fact),
    ...(fact.review_state === null ? {} : { reviewState: fact.review_state }),
    ...(fact.valid_from === null ? {} : { validFrom: new Date(fact.valid_from).toISOString() }),
    ...(fact.sources === null ? {} : { sources: fact.sources }),
  })))
  // `ingestFacts` wrote the rows back as `live` (`written`); the reason says why they came back.
  await tx.query(
    `UPDATE memory_provenance SET reason = 'restored', memory_status = NULL
      WHERE tenant = $1 AND memory_kind = 'fact' AND memory_id = ANY($2::text[]) AND state = 'live' AND reason = 'written'`,
    [tenant, facts.map((fact) => fact.id)],
  )
  // Rows `ingestFacts` does not rewrite (inherited from a merge, on an entry in the trash, no longer cited).
  await restoreWithdrawnProvenance(tx, tenant, facts.map((fact) => fact.id))
}

export async function undoForgetRequest(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  requestId: string,
): Promise<ForgetRequestUndoReceipt> {
  const target = memoryTargetOf(requestId)
  if (target.kind !== "fact") throw memoryNotFound()
  const { entryId } = target
  const visible = await readVisibleEntry(engine.db, auth, entryId)
  if (visible === undefined) throw memoryNotFound()
  const { spaceId } = visible
  const scoped = scopeEngine(engine, auth)
  return withSpaceWriteSlot(context.limiter, auth, spaceId, () => retryWhileRowBusy(() => spaceWriteTransaction(scoped, async (tx) => {
    const write = await openEntryWrite(tx, scoped, auth, { access: "trash", spaceId })
    const entry = await lockFactEntry(write, entryId)
    const listed = (await listForgetRequestRows(tx, auth, { directiveId: requestId, limit: 1 })).rows[0]
    if (listed === undefined) throw memoryNotFound()
    const request = await readLiveFact(tx, auth.tenant_id, entryId, requestId)
    const inTx = engineInTransaction(scoped, tx)
    const retired = await retiredBy(tx, auth.tenant_id, { id: requestId, relation: FORGETS_RELATION })
    // Every memory the request retired must be within the caller's reach: an undo that restored what the caller
    // cannot read would be a write outside its scope, and leaving them retired without the request would strand them.
    const reachable = new Set(listed.memories.map((memory) => memory.id))
    // What the undo would act on: memories it puts back in effect, and standing ones it lets be read again.
    const touched = retired.filter((fact) => standing(fact) ? fact.releasable : fact.restorable)
    // A memory whose sources are all in the trash is not listed (nobody reads it now); undoing suspends it like the trash
    // did, so only a caller not narrowed to part of the content may do that.
    if (touched.some((fact) => fact.supported ? !reachable.has(fact.id) : authContentNarrowed(auth))) {
      throw new EngineError("forbidden", 403, "This request retired memories outside your read scope", "request_id")
    }
    // Same order as forgetting: the exclusive suppression lock, then the other entries `NOWAIT`.
    await suppress(inTx, auth, entry, request, "forget")
    // Another request in effect that covers a memory keeps it forgotten, linked or not.
    const stillCovered = await directivesStillCovering(inTx, { spaceId, factIds: touched.map((fact) => fact.id), excluding: requestId })
    const undone = touched.filter((fact) => !stillCovered.has(fact.id))
    const released = undone.filter(standing)
    const revived = undone.filter((fact) => !standing(fact))
    const restorable = revived.filter((fact) => fact.supported)
    await lockEntriesNowait(tx, auth.tenant_id, [...new Set(undone.map((fact) => fact.id.split(":")[1] ?? ""))].filter((id) => id !== "" && id !== entryId))
    // Every source in the trash: suspended as the trash would have left it; restoring the entry brings it back.
    await suspendWithdrawnProvenance(tx, auth.tenant_id, revived.filter((fact) => !fact.supported).map((fact) => ({ id: fact.id, status: priorStatus(fact) })))
    if (restorable.length > 0) await restoreWithdrawnFacts(tx, inTx, auth.tenant_id, restorable)
    // Standing memories are read again as what they are: the fact row never changed, only its rows were marked.
    await releaseStandingProvenance(tx, auth.tenant_id, {
      closedIds: released.filter((fact) => isClosedReviewState(fact.review_state)).map((fact) => fact.id),
      candidateIds: released.filter((fact) => fact.review_state === CANDIDATE_REVIEW_STATE).map((fact) => fact.id),
    })
    await tx.query(
      "DELETE FROM memory_relations WHERE tenant = $1 AND memory_id = $2 AND relation = $3",
      [auth.tenant_id, requestId, FORGETS_RELATION],
    )
    await dropFromLedger(tx, auth.tenant_id, [{ entry_id: entryId, id: requestId }])
    await eraseFacts(tx, auth.tenant_id, [requestId])
    // Topics named while the request was in effect were named from masked material: the next run names them again
    //.
    await markTopicsForRenaming(tx, { tenant: auth.tenant_id, spaceId, requests: [{ keywords: [...directiveKeywords(listed.keywords)] }], unnamed: true })
    // The facts the request withdrew are back in effect: the Space's topics run again so they rejoin (migration 0146).
    await markSpaceTopicsStale(tx, auth.tenant_id, spaceId)
    const partition = attributePartition(entry)
    await settleAttributeRevisions(inTx, restorable.map((fact) => fact.id), partition === undefined ? false : { ...partition, contended: "wait" })
    await recordGovernanceEvent(tx, scoped, auth, { action: "memory.forget_request.undo", resourceKind: "memory", resourceId: requestId, spaceId })
    const restored: DeveloperMemory[] = []
    for (const fact of restorable) restored.push(await readDeveloperMemory(engine, auth, fact.id, tx))
    return ForgetRequestUndoReceiptSchema.parse({ id: requestId, status: "undone", restored })
  })))
}
