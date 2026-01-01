import type { Transaction } from "@mirabase/database"
import { z } from "zod"

import { recordGovernanceEvent } from "../access/access-events.js"
import type { AuthContext } from "../access/auth/index.js"
import { requireCapability } from "../access/auth/index.js"
import { authContentNarrowed } from "../access/space-access.js"
import { engineInTransaction, scopeEngine } from "../access/tenant-scope.js"
import { attributePartition, settleAttributeRevisions } from "../consolidation/attribute-revision.js"
import { directivesStillCovering, keepWithdrawnAtUserRequest, withdrawnAtUserRequest } from "../consolidation/directive-retirement.js"
import { CANDIDATE_REVIEW_STATE, DISTILLED_FACT_ID_PREFIX, entryIdOfDistilledFact } from "../consolidation/entry-distillation.js"
import { factsFoldedInto, isClosedReviewState } from "../consolidation/fact-links.js"
import { isPrivateMemoryScope, lockSuppressionScopeExclusive, suppressionScopes } from "../consolidation/fact-suppressions.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { deleteEntryInTransaction, prepareRestoreEntry, requeueCancelledCleanup, restoreEntryInTransaction } from "../entries/entries.js"
import type { EntryRow } from "../entries/entry-state.js"
import { lockEntryWriteTarget } from "../entries/entry-write-authority.js"
import { readVisibleEntry } from "../entries/entry-store.js"
import { eraseProposalsOfFacts } from "../dreaming/proposals.js"
import {
  dropForgotten, forgetHolderId, FORGOTTEN_RELATION, type ForgottenBy, isForgottenThroughApi, readForgottenWith, recordForgotten, releaseStandingProvenance, suspendWithdrawnProvenance,
} from "../memory/provenance.js"
import { withSpaceWriteSlot } from "./developer-limits.js"
import { forgottenErasesAt } from "./forgotten-retention.js"
import { lockOwnedEntry, openEntryWrite, type EntryCommandContext } from "./entry-commands.js"
import { forgottenMemoriesOf, priorStatus, restoreWithdrawnFacts, retiredBy, standing } from "./forget-requests.js"
import {
  assertMemoryEntry, assertMemoryManager, closedFactCopies, DeveloperMemorySchema, lockEntriesNowait, lockFactCopies, lockFactEntry,
  memoryEntryChain, memoryNotFound, memoryTargetOf, readableFactIds, readForgettableFact, refuseForgetRequestWithRetiredMemories, supersededStates,
  type DeveloperMemory, type MemoryForgetReceipt,
} from "./memory-governance.js"
import { readDeveloperMemory } from "./memory-view.js"
import { retryWhileRowBusy, spaceWriteTransaction } from "./space-write-transaction.js"

/**
 * Forgetting a memory through the API and taking it back (`DELETE /v2/memories/{id}`, `POST /v2/memories/{id}/restore`).
 *
 * Forgetting hides; it does not delete. The memory leaves every read (list, by id, retrieval, answers, context,
 * `MEMORY.md`, MCP) in the transaction of the request and keeps its text, so a restore brings back exactly what was
 * there. Erasing (`DELETE …?mode=erase`, `memory-governance.ts`) is the step that removes the text, and works on a
 * memory in effect and on a forgotten one alike. No new state is stored: each kind of memory uses the reversible state
 * it already has, and a `forgotten` relation (`memory/provenance.ts`) records what one forget hid.
 *
 * - A distilled fact is withdrawn the way a request to forget made in a conversation withdraws it
 *   (`consolidation/directive-retirement.ts`): marked `deleted`, kept in its entry's ledger, its provenance rows
 *   `retired` with reason `user_request` and the status to give back. Every read already leaves such a fact out
 *   (`withdrawnAtUserRequestSql`), every writer that puts facts back leaves it withdrawn (`keepWithdrawnAtUserRequest`,
 *   `writeEntryDistillation`), and distillation does not write the sentence again under another id
 *   (`forgottenThroughApi` in `entry-distillation.ts`). As with erasing, the forget takes the whole sentence as far as
 *   the caller can read it: live copies distilled from other entries of the Space, closed copies, and the wordings a
 *   dreaming approval closed in its favour, each only when its source entry is visible to the caller
 *   (`readableEntrySql`). A copy outside the caller's read root or tag scope stays in effect.
 * - A memory written as an Entry goes to the trash without the cleanup that follows an ordinary soft delete
 *   (`deferCleanup`): the tombstone hides it everywhere at once, its text and index rows stay, and restoring it is the
 *   ordinary restore of a tombstone still pending cleanup, which is immediate. The older wordings it superseded go with
 *   it, and the distilled facts a correction closed in its favour are marked withdrawn.
 * - An account memory has no reversible state (`memory-store/deletion.ts` erases it and the evidence entry it owns);
 *   `DELETE` erases it as before and the receipt says so.
 *
 * Restoring needs what forgetting needs: write capability, the editor role in the Space with direct write mode for a
 * shared memory, and for a memory written as an Entry the owner of the Space or its author. It brings back only what is
 * within the caller's read scope; what a wider forget hid outside it stays forgotten under the same record (`kept`),
 * for a caller who can read it to restore under the same id. The answer is the same whether or not such memories
 * exist, so a restore says nothing about what the caller cannot read (security review 1129 #4).
 *
 * A forgotten memory is restorable for `MIRABASE_DEVELOPER_FORGOTTEN_RETENTION_DAYS` (30 by default; the receipt's
 * `erases_at`), then erased (`forgotten-retention.ts`). Who forgot is recorded on the forget (`ForgottenBy`).
 *
 * Lock order as for erasing: Space, target entry (`NOWAIT`), exclusive suppression lock, other entries (`NOWAIT`).
 */

export const MemoryRestoreReceiptSchema = z.object({
  memory_id: z.string(),
  status: z.literal("restored"),
  restored: z.array(DeveloperMemorySchema),
}).strict()

export type MemoryRestoreReceipt = Readonly<z.infer<typeof MemoryRestoreReceiptSchema>>

/**
 * Restoring puts a statement back in effect for everyone who reads the Space, which is what `memory:confirm` guards
 * (creating a project memory, undoing a request to forget). An agent's private memory affects only that agent, and the
 * write capability the route already required is enough, as for writing one.
 */
function assertMayRestore(auth: AuthContext, entry: Pick<EntryRow, "memory_scope">): void {
  if (!isPrivateMemoryScope(entry.memory_scope)) requireCapability(auth, "memory:confirm")
}

/** Who is forgetting, as recorded on the forget (`forgotten_by` in the list of forgotten memories, for admins). */
function forgetterOf(auth: AuthContext): ForgottenBy {
  return { principal_id: auth.principal_id, ...(auth.api_key === undefined ? {} : { key_id: auth.api_key.key_id }) }
}

function notRestorable(message: string): EngineError {
  return new EngineError("memory_not_restorable", 409, message, "memory_id")
}

async function forgetFact(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  factId: string,
  entryId: string,
): Promise<MemoryForgetReceipt> {
  const visible = await readVisibleEntry(engine.db, auth, entryId)
  if (visible === undefined) throw memoryNotFound()
  const { spaceId } = visible
  const scoped = scopeEngine(engine, auth)
  return withSpaceWriteSlot(context.limiter, auth, spaceId, () => retryWhileRowBusy(() => spaceWriteTransaction(scoped, async (tx) => {
    const write = await openEntryWrite(tx, scoped, auth, { access: "trash", spaceId })
    const entry = await lockFactEntry(write, entryId)
    const fact = await readForgettableFact(tx, auth.tenant_id, entryId, factId)
    // Already withdrawn (by a request to forget, or forgotten before): no read returns it, so there is nothing to forget.
    if ((await withdrawnAtUserRequest(tx, auth.tenant_id, [factId])).has(factId)) throw memoryNotFound()
    if (fact.kind === "directive") await refuseForgetRequestWithRetiredMemories(tx, auth.tenant_id, factId)
    const inTx = engineInTransaction(scoped, tx)
    // The lock a distillation commit shares: one in flight has either committed its copies of the sentence (found
    // below) or will see this forget when it filters what it writes.
    await lockSuppressionScopeExclusive(inTx, suppressionScopes(entry).shared)
    // Only the copies the caller may read: one outside its read root or tag scope stays in effect, and nothing about it
    // reaches the caller (a restore that then refused would tell it the sentence exists there).
    const copies = await lockFactCopies(tx, entry, fact, auth)
    const closed = await closedFactCopies(tx, entry, fact, auth)
    const sentence = [...new Set([factId, ...copies.map((copy) => copy.id), ...closed.map((copy) => copy.id)])]
    const folded = await factsFoldedInto(tx, auth.tenant_id, sentence)
    const foldedReadable = await readableFactIds(tx, auth, folded.map((source) => source.id))
    const hidden = [...new Set([...sentence, ...folded.map((source) => source.id).filter((id) => foldedReadable.has(id))])]
    // Facts in effect are retired with the status to give back; candidates and closed facts keep their row and have
    // their provenance marked. Both read as withdrawn at the user's request from here on.
    await keepWithdrawnAtUserRequest(inTx, new Set(hidden))
    // Dreaming proposals hold the statements and quotes of their members: they go, as with an erase. The next run
    // proposes again from what is in effect after a restore.
    await eraseProposalsOfFacts(tx, auth.tenant_id, hidden)
    await recordForgotten(tx, auth.tenant_id, factId, hidden, forgetterOf(auth))
    const partition = attributePartition(entry)
    await settleAttributeRevisions(inTx, hidden, partition === undefined ? false : { ...partition, contended: "wait" })
    await recordGovernanceEvent(tx, scoped, auth, { action: "memory.forget", resourceKind: "memory", resourceId: factId, spaceId })
    return { memory_id: factId, status: "forgotten" as const, restorable: true, erases_at: forgottenErasesAt(engine.env) }
  })))
}

/** The facts closed by corrections that these memory entries wrote, with the wordings merged into them. */
async function factsCorrectedBy(tx: Transaction, tenant: string, entryIds: readonly string[]): Promise<readonly string[]> {
  const states = entryIds.flatMap((id) => { const { live, candidate } = supersededStates(id); return [live, candidate] })
  const corrected = (await tx.query<{ readonly id: string }>(
    "SELECT id FROM facts WHERE tenant = $1 AND review_state = ANY($2::text[]) ORDER BY id",
    [tenant, states],
  )).rows.map((row) => row.id)
  if (corrected.length === 0) return []
  return [...new Set([...corrected, ...(await factsFoldedInto(tx, tenant, corrected)).map((fact) => fact.id)])]
}

async function forgetMemoryEntry(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  entryId: string,
): Promise<MemoryForgetReceipt> {
  const visible = await readVisibleEntry(engine.db, auth, entryId)
  if (visible === undefined) throw memoryNotFound()
  const { spaceId } = visible
  const scoped = scopeEngine(engine, auth)
  return withSpaceWriteSlot(context.limiter, auth, spaceId, () => retryWhileRowBusy(() => spaceWriteTransaction(scoped, async (tx) => {
    const write = await openEntryWrite(tx, scoped, auth, { access: "trash", spaceId })
    const { entry } = await lockOwnedEntry(write, entryId)
    assertMemoryEntry(entry)
    const inTx = engineInTransaction(scoped, tx)
    // The older wordings this memory superseded are hidden with it: they read as `superseded` today, and a forget that
    // left them would leave the matter on record. Ones already in the trash are left as they are.
    const chain = await memoryEntryChain(tx, auth.tenant_id, entryId)
    const hiding: EntryRow[] = []
    for (const id of chain) {
      const row = id === entryId ? entry : await lockEntryWriteTarget(write.policy, { entryId: id, spaceId })
      if (row === undefined) continue
      await assertMemoryManager(write, row)
      hiding.push(row)
    }
    for (const row of hiding) {
      if (await deleteEntryInTransaction(tx, inTx, { entryId: row.id, mode: "delete", deferCleanup: true }) === undefined) throw memoryNotFound()
    }
    const corrected = await factsCorrectedBy(tx, auth.tenant_id, chain)
    await keepWithdrawnAtUserRequest(inTx, new Set(corrected))
    await eraseProposalsOfFacts(tx, auth.tenant_id, corrected)
    await recordForgotten(tx, auth.tenant_id, entryId, [...hiding.map((row) => row.id), ...corrected], forgetterOf(auth))
    await recordGovernanceEvent(tx, scoped, auth, { action: "memory.forget", resourceKind: "memory", resourceId: entryId, spaceId })
    return { memory_id: entryId, status: "forgotten" as const, restorable: true, erases_at: forgottenErasesAt(engine.env) }
  })))
}

/**
 * Forgets a memory so that it can be restored. An account memory is the exception and is handled by the caller
 * (`eraseMemory`): it has no reversible state.
 */
export function forgetMemoryReversibly(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  memoryId: string,
): Promise<MemoryForgetReceipt> {
  const target = memoryTargetOf(memoryId)
  switch (target.kind) {
    case "account":
      throw new EngineError("internal_error", 500, "an account memory has no reversible forget")
    case "fact":
      return forgetFact(engine, auth, context, memoryId, target.entryId)
    case "entry":
      return forgetMemoryEntry(engine, auth, context, target.entryId)
  }
}

function isFactId(id: string): boolean {
  return id.startsWith(DISTILLED_FACT_ID_PREFIX)
}

/**
 * Puts back the facts a forget hid, the way undoing a request to forget does (`undoForgetRequest`): facts that were in
 * effect come into effect again with the status they had, facts on record (closed, candidates) read again as what they
 * were, and a fact whose sources are all in the trash is left suspended as the trash would have left it. A fact
 * something else keeps withdrawn (a request to forget in effect, another forget) stays withdrawn. Returns the ids that
 * are in effect again.
 */
async function bringBackFacts(
  tx: Transaction,
  inTx: Engine,
  auth: AuthContext,
  input: { readonly memoryId: string; readonly spaceId: string; readonly entry: EntryRow; readonly lockedEntryIds: readonly string[] },
): Promise<{ readonly back: readonly string[]; readonly kept: readonly string[] }> {
  const { memoryId, spaceId } = input
  const holder = forgetHolderId(memoryId)
  const hidden = await retiredBy(tx, auth.tenant_id, { id: holder, relation: FORGOTTEN_RELATION })
  if (hidden.length === 0) return { back: [], kept: [] }
  // Only what the caller may read comes back, the mirror of the forget: bringing back a memory it cannot read would be
  // a write outside its scope. The rest stays forgotten under this record (`kept`), for a caller who can read it, and
  // the restore succeeds either way, so the answer says nothing about memories outside the caller's scope.
  const reachable = new Set((await forgottenMemoriesOf(tx, auth, [holder], FORGOTTEN_RELATION)).get(holder)?.map((memory) => memory.id) ?? [])
  const inReach = (fact: (typeof hidden)[number]): boolean => fact.supported ? reachable.has(fact.id) : !authContentNarrowed(auth)
  const kept = hidden.filter((fact) => !inReach(fact)).map((fact) => fact.id)
  const touched = hidden.filter((fact) => inReach(fact) && (standing(fact) ? fact.releasable : fact.restorable))
  await lockSuppressionScopeExclusive(inTx, suppressionScopes(input.entry).shared)
  const stillCovered = await directivesStillCovering(inTx, { spaceId, factIds: touched.map((fact) => fact.id), excluding: holder })
  const undone = touched.filter((fact) => !stillCovered.has(fact.id))
  const released = undone.filter(standing)
  const revived = undone.filter((fact) => !standing(fact))
  const restorable = revived.filter((fact) => fact.supported)
  await lockEntriesNowait(tx, auth.tenant_id, [...new Set(undone.flatMap((fact) => entryIdOfDistilledFact(fact.id) ?? []))]
    .filter((id) => !input.lockedEntryIds.includes(id)))
  await suspendWithdrawnProvenance(tx, auth.tenant_id, revived.filter((fact) => !fact.supported).map((fact) => ({ id: fact.id, status: priorStatus(fact) })))
  await restoreWithdrawnFacts(tx, inTx, auth.tenant_id, restorable)
  await releaseStandingProvenance(tx, auth.tenant_id, {
    closedIds: released.filter((fact) => isClosedReviewState(fact.review_state)).map((fact) => fact.id),
    candidateIds: released.filter((fact) => fact.review_state === CANDIDATE_REVIEW_STATE).map((fact) => fact.id),
  })
  const partition = attributePartition(input.entry)
  await settleAttributeRevisions(inTx, restorable.map((fact) => fact.id), partition === undefined ? false : { ...partition, contended: "wait" })
  return { back: [...restorable, ...released].map((fact) => fact.id), kept }
}

async function readRestored(engine: Engine, auth: AuthContext, tx: Transaction, ids: readonly string[]): Promise<readonly DeveloperMemory[]> {
  const restored: DeveloperMemory[] = []
  for (const id of ids) {
    try {
      restored.push(await readDeveloperMemory(engine, auth, id, tx))
    } catch (error) {
      // Back on record but not readable right now (a source in the trash, text still being processed): not listed.
      if (!(error instanceof EngineError && error.status === 404)) throw error
    }
  }
  return restored
}

async function restoreFact(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  factId: string,
  entryId: string,
): Promise<MemoryRestoreReceipt> {
  const visible = await readVisibleEntry(engine.db, auth, entryId)
  if (visible === undefined) throw memoryNotFound()
  const { spaceId } = visible
  const scoped = scopeEngine(engine, auth)
  return withSpaceWriteSlot(context.limiter, auth, spaceId, () => retryWhileRowBusy(() => spaceWriteTransaction(scoped, async (tx) => {
    const write = await openEntryWrite(tx, scoped, auth, { access: "trash", spaceId })
    const entry = await lockFactEntry(write, entryId)
    assertMayRestore(auth, entry)
    const hidden = await retiredBy(tx, auth.tenant_id, { id: forgetHolderId(factId), relation: FORGOTTEN_RELATION })
    const target = hidden.find((fact) => fact.id === factId)
    // Not forgotten through the API (never, restored already, or erased since): there is nothing to restore. A record
    // without the target holds what a narrower caller's restore or erase left (`kept`): a caller who can read it
    // finishes the restore under the same id.
    if (target === undefined && hidden.length === 0) throw memoryNotFound()
    const inTx = engineInTransaction(scoped, tx)
    if (target !== undefined && (target.held || (await directivesStillCovering(inTx, { spaceId, factIds: [factId], excluding: forgetHolderId(factId) })).has(factId))) {
      throw new EngineError(
        "memory_held_by_forget_request", 409,
        "A request to forget made in a conversation also covers this memory; undo it with POST /v2/forget-requests/{request_id}/undo, then restore",
        "memory_id",
      )
    }
    if (target !== undefined && !(standing(target) ? target.releasable : target.restorable)) {
      throw notRestorable("The source of this memory was distilled again without it or erased; it can no longer be restored")
    }
    const { back, kept } = await bringBackFacts(tx, inTx, auth, { memoryId: factId, spaceId, entry, lockedEntryIds: [entryId] })
    // Nothing the caller may read was left to bring back: the record is untouched and, as for any memory not
    // forgotten, there is nothing to restore.
    if (target === undefined && back.length === 0) throw memoryNotFound()
    await dropForgotten(tx, auth.tenant_id, factId, { keep: kept })
    await recordGovernanceEvent(tx, scoped, auth, { action: "memory.restore", resourceKind: "memory", resourceId: factId, spaceId })
    return MemoryRestoreReceiptSchema.parse({ memory_id: factId, status: "restored", restored: await readRestored(engine, auth, tx, back) })
  })))
}

async function restoreMemoryEntry(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  entryId: string,
): Promise<MemoryRestoreReceipt> {
  const visible = await readVisibleEntry(engine.db, auth, entryId, { includeDeleted: true })
  // A memory in effect is not forgotten: 404, as for a second restore.
  if (visible === undefined || !visible.deleted) throw memoryNotFound()
  const { spaceId } = visible
  const scoped = scopeEngine(engine, auth)
  const recorded = await readForgottenWith(scoped.db, auth.tenant_id, entryId)
  // Only a memory forgotten under its own id is restored here. One trashed with `DELETE /v2/entries/{id}`, or hidden by
  // the forget of a newer wording, is not: nothing below runs for it, not even the cleanup cancellation.
  if (!recorded.includes(entryId)) throw memoryNotFound()
  const entryIds = [...new Set([entryId, ...recorded.filter((id) => !isFactId(id))])]
  return withSpaceWriteSlot(context.limiter, auth, spaceId, async () => {
    // Outside the transaction, as for any restore from the trash: a cleanup job (there is none for a forgotten memory,
    // but one may have been queued by an older engine or by `DELETE /v2/entries/{id}`) is asked to stop first.
    const prepared: string[] = []
    for (const id of entryIds) {
      try {
        if (await prepareRestoreEntry(scoped, id) !== undefined) prepared.push(id)
      } catch (error) {
        if (error instanceof EngineError && error.status === 404 && id !== entryId) continue
        if (error instanceof EngineError && error.status === 404) throw memoryNotFound()
        if (error instanceof EngineError && error.field === "deletion_mode") {
          if (id === entryId) throw memoryNotFound()
          continue
        }
        throw error
      }
    }
    let applied = false
    try {
      return await retryWhileRowBusy(() => spaceWriteTransaction(scoped, async (tx) => {
        const write = await openEntryWrite(tx, scoped, auth, { access: "trash", spaceId })
        const { entry } = await lockOwnedEntry(write, entryId, { includeDeleted: true })
        assertMemoryEntry(entry)
        assertMayRestore(auth, entry)
        await assertMemoryManager(write, entry)
        if (!entry.deleted || entry.deletion_mode === "purge") throw memoryNotFound()
        const inTx = engineInTransaction(scoped, tx)
        const back: string[] = []
        for (const id of entryIds) {
          const row = id === entryId ? entry : await lockEntryWriteTarget(write.policy, { entryId: id, spaceId, includeDeleted: true })
          if (row === undefined || !row.deleted || row.deletion_mode === "purge" || row.memory_kind === null || !prepared.includes(id)) continue
          await assertMemoryManager(write, row)
          await restoreEntryInTransaction(tx, inTx, id, { forgottenMemory: true })
          back.push(id)
        }
        const { back: facts, kept } = await bringBackFacts(tx, inTx, auth, { memoryId: entryId, spaceId, entry, lockedEntryIds: entryIds })
        await dropForgotten(tx, auth.tenant_id, entryId, { keep: kept })
        await recordGovernanceEvent(tx, scoped, auth, { action: "memory.restore", resourceKind: "memory", resourceId: entryId, spaceId })
        const receipt = MemoryRestoreReceiptSchema.parse({
          memory_id: entryId, status: "restored", restored: await readRestored(engine, auth, tx, [...back, ...facts]),
        })
        applied = true
        return receipt
      }))
    } finally {
      // A restore that did not commit leaves the tombstones; the cleanup it cancelled is queued again where one was due.
      if (!applied) for (const id of prepared) await requeueCancelledCleanupUnlessForgotten(scoped, id)
    }
  })
}

/** `requeueCancelledCleanup` for a tombstone that is not a forgotten memory (those never had a cleanup to cancel). */
async function requeueCancelledCleanupUnlessForgotten(scoped: Engine, entryId: string): Promise<void> {
  if (await isForgottenThroughApi(scoped.db, scoped.tenant, entryId)) return
  await requeueCancelledCleanup(scoped, entryId)
}

export function restoreMemory(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  memoryId: string,
): Promise<MemoryRestoreReceipt> {
  const target = memoryTargetOf(memoryId)
  switch (target.kind) {
    case "account":
      // An account memory is erased when forgotten; there is never one to restore.
      return Promise.reject(memoryNotFound())
    case "fact":
      return restoreFact(engine, auth, context, memoryId, target.entryId)
    case "entry":
      return restoreMemoryEntry(engine, auth, context, target.entryId)
  }
}

