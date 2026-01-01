import type { Transaction } from "@mirabase/database"
import { z } from "zod"

import { undoAccountMemory } from "../memory-store/deletion.js"
import { DEVELOPER_ACCOUNT_MEMORY_KINDS, type AccountMemoryKind } from "../memory-store/contract.js"
import {
  closeAccountMemoryValidity, confirmAccountMemory, createAccountMemory, readAccountMemory, rejectAccountMemory,
} from "../memory-store/service.js"
import { memoryRow } from "../memory-store/store.js"
import { CANDIDATE_REVIEW_STATE, entryIdOfDistilledFact } from "../consolidation/entry-distillation.js"
import { liftCorrectionSuppression, lockSuppressionScopeExclusive, suppressionScopes } from "../consolidation/fact-suppressions.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import type { AgentMemoryKind } from "../entries/agent-memory-policy.js"
import type { EntryRow } from "../entries/entry-state.js"
import { versionAuthorship } from "../entries/version-metadata.js"
import { newId } from "../ids.js"
import { assertPathlessWrite } from "../paths/write-root.js"
import { hashParts } from "../processing/lineage-hash.js"
import { releaseSupersededBy } from "../ingest/stage-relate.js"
import { ingestFacts } from "../memory/facts.js"
import { directiveMode } from "../memory/capability-switches.js"
import { applyUserDirectives, keepWithdrawnAtUserRequest, withdrawnAtUserRequest } from "../consolidation/directive-retirement.js"
import type { MemoryFactInput } from "../memory-model/facts.js"
import { entryWriteActor } from "../entries/authorized-entry-writes.js"
import { recordGovernanceEvent } from "../access/access-events.js"
import type { AuthContext } from "../access/auth/index.js"
import { requireCapability } from "../access/auth/index.js"
import { cloudInputString } from "../requests/cloud-input-string.js"
import { withSpaceWriteSlot } from "./developer-limits.js"
import { accountMemoryView, chargeMemoryWrite, withPreparedMemory, writeMemoryEntry } from "./memory-correction.js"
import {
  assertMayWriteScope, assertMemoryEntry, assertMemoryManager, closeFacts, CORRECTION_MAX_CHARS, restoreClosedValidity,
  DeveloperMemorySchema, dropFromLedger, eraseFacts, factText, lockFactCopies, lockFactEntry, memoryNotFound, memoryTargetOf, purgeMemoryEntry,
  readLiveFact, revivedFact, stillCorrected, suppress, supersededStates, type DeveloperMemory,
} from "./memory-governance.js"
import { readDeveloperMemory } from "./memory-view.js"
import { lockOwnedEntry, openEntryWrite, type EntryCommandContext } from "./entry-commands.js"
import { textPlan } from "./entry-ingest.js"
import { beginOptionalIdempotentCommand, completeOptionalIdempotentCommand } from "../requests/idempotency.js"
import { readVisibleEntry } from "../entries/entry-store.js"
import { spaceWriteTransaction } from "./space-write-transaction.js"
import { engineInTransaction, scopeEngine } from "../access/tenant-scope.js"
import { MAX_APPLICABILITY_CUE_CHARS, MAX_APPLICABILITY_CUES } from "../memory-model/applicability-cues.js"

/**
 * The remaining writes of `/v2/memories`: create, update policy, review, undo. Forget and correct are in
 * `memory-governance.ts`.
 *
 * Access: account and project memories record statements confirmed by the user and require `memory:confirm`. An agent's
 * own scope affects only that agent, so `knowledge:write` is enough. Review requires `memory:confirm`; a rejection
 * writes a Space-level suppression like forget, which an agent in `proposal` mode cannot do.
 */
const ENTRY_MEMORY_KINDS: readonly string[] = ["preference", "decision", "progress"]

export const CreateMemoryRequestSchema = z.object({
  scope: z.enum(["project", "agent", "account"]),
  space_id: cloudInputString(256, "trim", "nonempty").optional(),
  kind: cloudInputString(64, "trim", "nonempty"),
  text: cloudInputString(CORRECTION_MAX_CHARS, "trim", "nonempty"),
  pinned: z.boolean().optional(),
  /**
   * Situations in which an agent acting for the person should recall this memory unasked ("book a restaurant",
   * 「点外卖」): short phrases, matched against the task of a context request (`memory-model/applicability-cues.ts`).
   */
  applies_when: z.array(cloudInputString(MAX_APPLICABILITY_CUE_CHARS, "trim", "nonempty")).max(MAX_APPLICABILITY_CUES).optional(),
}).strict()

export type CreateMemoryRequest = z.infer<typeof CreateMemoryRequestSchema>

export const UpdateMemoryRequestSchema = z.object({
  pinned: z.boolean().optional(),
  valid_to: z.iso.datetime({ offset: true }).optional(),
}).strict().refine((input) => input.pinned !== undefined || input.valid_to !== undefined, "nothing to update")

export type UpdateMemoryRequest = z.infer<typeof UpdateMemoryRequestSchema>

export const ReviewMemoryRequestSchema = z.object({ decision: z.enum(["confirm", "reject"]) }).strict()

export const MemoryUndoReceiptSchema = z.object({
  memory_id: z.string(),
  status: z.literal("undone"),
  restored: z.array(DeveloperMemorySchema),
}).strict()

export type MemoryUndoReceipt = Readonly<z.infer<typeof MemoryUndoReceiptSchema>>

function invalidField(message: string, field: string): EngineError {
  return new EngineError("validation_error", 422, message, field)
}

/** Only the developer kinds (`DEVELOPER_ACCOUNT_MEMORY_KINDS`): the App's onboarding and UI kinds are not part of `/v2`. */
function isAccountKind(kind: string): kind is AccountMemoryKind {
  return (DEVELOPER_ACCOUNT_MEMORY_KINDS as readonly string[]).includes(kind)
}

function isEntryKind(kind: string): kind is AgentMemoryKind {
  return ENTRY_MEMORY_KINDS.includes(kind)
}

async function createAccount(
  engine: Engine,
  auth: AuthContext,
  request: CreateMemoryRequest,
  idempotencyKey: string | undefined,
): Promise<DeveloperMemory> {
  if (request.space_id !== undefined) throw invalidField("account memory belongs to no Space", "space_id")
  if (request.pinned === true) throw invalidField("account memory cannot be pinned", "pinned")
  if (!isAccountKind(request.kind)) throw invalidField(`account memory kind must be one of ${DEVELOPER_ACCOUNT_MEMORY_KINDS.join(", ")}`, "kind")
  // Idempotency of account memories hashes the whole input, source included: `turn_id` must be derived
  // deterministically from the idempotency key so that a retry with the same key is a replay, not a 409.
  const key = idempotencyKey ?? newId("req")
  const created = await createAccountMemory(engine, auth, {
    kind: request.kind, text: request.text, mode: "explicit",
    source: { kind: "turn", turn_id: `v2-create:${hashParts([key])}`, quote: request.text },
    idempotency_key: key,
  }, request.applies_when === undefined ? {} : { appliesWhen: request.applies_when })
  return accountMemoryView(created)
}

/**
 * Returns the value this identity writes to `entries.memory_scope`. An agent can only write its own scope, and a person
 * cannot write the `agent` scope, which requires an agent.
 */
function entryMemoryScope(auth: AuthContext, scope: "project" | "agent"): string {
  if (scope === "project") return "project"
  const author = versionAuthorship(entryWriteActor(auth))
  if (author.kind !== "agent" || author.ref === null) throw invalidField("agent memory is written by an Agent key", "scope")
  return `agent:${author.ref}`
}

/**
 * Result of writing a memory. `created: false` means the same statement already exists in this scope: the existing
 * memory is returned and nothing is written.
 */
export type CreatedMemory = { readonly memory: DeveloperMemory; readonly created: boolean }

/**
 * Finds the current memory with identical text in this cell (same Space, scope and kind). Leading and trailing
 * whitespace is ignored.
 *
 * A memory is a statement, and storing it twice only duplicates lines in `MEMORY.md` and retrieval hits and makes
 * correct and forget apply twice; agents often rewrite the same memory on retries. Superseded and trashed memories do
 * not count: they were deliberately dropped, so writing them again is a new memory. Text not yet processed is still in
 * the fresh buffer, so both places are checked. The transaction holds the Space write lock, so two concurrent requests
 * cannot both miss.
 */
async function existingEntryMemory(
  tx: Transaction,
  input: { readonly tenantId: string; readonly spaceId: string; readonly memoryScope: string; readonly kind: string; readonly text: string },
): Promise<string | undefined> {
  const found = await tx.query<{ readonly id: string }>(
    `SELECT e.id
       FROM entries e
       LEFT JOIN LATERAL (
         SELECT d.content FROM documents d
          WHERE d.version_id IN (e.latest_version_id, e.current_version_id)
          ORDER BY d.version_id = e.latest_version_id DESC, d.created_at DESC LIMIT 1
       ) AS doc ON TRUE
       LEFT JOIN entry_fresh_text fresh ON fresh.tenant = e.tenant AND fresh.entry_id = e.id
      WHERE e.tenant = $1 AND e.collection_id = $2 AND e.deleted = FALSE AND e.superseded_by IS NULL
        AND e.memory_kind = $3 AND COALESCE(e.memory_scope, 'project') = $4
        AND btrim(COALESCE(doc.content, fresh.text), E' \\t\\n\\r') = btrim($5, E' \\t\\n\\r')
      ORDER BY e.created_at, e.id LIMIT 1`,
    [input.tenantId, input.spaceId, input.kind, input.memoryScope, input.text],
  )
  return found.rows[0]?.id
}

async function createEntryMemory(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  request: CreateMemoryRequest & { readonly scope: "project" | "agent" },
  idempotencyKey: string | undefined,
): Promise<CreatedMemory> {
  const { text, kind } = request
  if (request.space_id === undefined) throw invalidField("space_id is required", "space_id")
  if (!isEntryKind(kind)) throw invalidField(`kind must be one of ${ENTRY_MEMORY_KINDS.join(", ")}`, "kind")
  const spaceId = request.space_id
  const memoryScope = entryMemoryScope(auth, request.scope)
  const scoped = scopeEngine(engine, auth)
  const plan = textPlan({ kind: "text", text }, scoped.env)
  const ledger = {
    key: idempotencyKey, operation: "v2:memories:create", input: request, responseSchema: DeveloperMemorySchema,
  }
  return withSpaceWriteSlot(context.limiter, auth, spaceId, () => withPreparedMemory(scoped, auth, context.limits, plan, (preparation) =>
    spaceWriteTransaction(scoped, async (tx) => {
      const write = await openEntryWrite(tx, scoped, auth, { access: "write", spaceId })
      const decision = await beginOptionalIdempotentCommand(tx, { ...ledger, auth })
      // If the first call returned the existing memory (200), the replay is a 200 too, not a 201.
      if (decision?.kind === "replay") return { memory: decision.body, created: decision.status === 201 }
      await assertMayWriteScope(write, memoryScope)
      assertPathlessWrite(write.writer, memoryScope)
      // The statement already exists in this cell: the existing memory is returned, nothing is written and no usage is
      // charged. If the request asks to pin it and it is not pinned, it is only pinned.
      const existingId = await existingEntryMemory(tx, { tenantId: auth.tenant_id, spaceId, memoryScope, kind, text })
      if (existingId !== undefined) {
        if (request.pinned === true) {
          await tx.query("UPDATE entries SET memory_pinned = TRUE, updated_at = now() WHERE tenant = $1 AND id = $2 AND memory_pinned = FALSE", [auth.tenant_id, existingId])
        }
        const existing = await readDeveloperMemory(engine, auth, existingId, tx)
        await completeOptionalIdempotentCommand({ tx, decision, status: 200, body: existing })
        return { memory: existing, created: false }
      }
      const prepared = preparation.take()
      await chargeMemoryWrite(tx, context.limits, { tenantId: auth.tenant_id, spaceId, storedBytes: plan.storedBytes })
      const body = await writeMemoryEntry(tx, engineInTransaction(scoped, tx), {
        spaceId, memoryScope, kind, text, pinned: request.pinned === true, plan, prepared, actor: write.policy.actor,
        ...(request.applies_when === undefined ? {} : { appliesWhen: request.applies_when }),
      })
      await recordGovernanceEvent(tx, scoped, auth, { action: "memory.create", resourceKind: "memory", resourceId: body.id, spaceId })
      await completeOptionalIdempotentCommand({ tx, decision, status: 201, body })
      return { memory: body, created: true }
    })))
}

export async function createMemory(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  command: { readonly request: CreateMemoryRequest; readonly idempotencyKey: string | undefined },
): Promise<CreatedMemory> {
  const { request, idempotencyKey } = command
  switch (request.scope) {
    case "account":
      requireCapability(auth, "memory:confirm")
      // Account memories use the write path shared with the App, whose own idempotency handles duplicates.
      return { memory: await createAccount(engine, auth, request, idempotencyKey), created: true }
    case "project":
      requireCapability(auth, "memory:confirm")
      requireCapability(auth, "knowledge:write")
      return createEntryMemory(engine, auth, context, { ...request, scope: "project" }, idempotencyKey)
    case "agent":
      requireCapability(auth, "knowledge:write")
      return createEntryMemory(engine, auth, context, { ...request, scope: "agent" }, idempotencyKey)
  }
}

async function requireMemorySpace(engine: Engine, auth: AuthContext, entryId: string): Promise<string> {
  const visible = await readVisibleEntry(engine.db, auth, entryId)
  if (visible === undefined) throw memoryNotFound()
  return visible.spaceId
}

async function updateEntryMemory(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  command: { readonly entryId: string; readonly request: UpdateMemoryRequest },
): Promise<DeveloperMemory> {
  const { entryId, request } = command
  // A memory entry has no validity column; it is closed by forget or correct.
  if (request.valid_to !== undefined) throw invalidField("a memory written as an Entry has no valid_to; forget or correct it", "valid_to")
  const spaceId = await requireMemorySpace(engine, auth, entryId)
  const scoped = scopeEngine(engine, auth)
  return withSpaceWriteSlot(context.limiter, auth, spaceId, () => spaceWriteTransaction(scoped, async (tx) => {
    const write = await openEntryWrite(tx, scoped, auth, { access: "write", spaceId })
    const { entry } = await lockOwnedEntry(write, entryId)
    assertMemoryEntry(entry)
    await assertMemoryManager(write, entry)
    await tx.query(
      "UPDATE entries SET memory_pinned = $3, updated_at = now() WHERE tenant = $1 AND id = $2",
      [auth.tenant_id, entryId, request.pinned],
    )
    await recordGovernanceEvent(tx, scoped, auth, { action: "memory.update", resourceKind: "memory", resourceId: entryId, spaceId })
    return readDeveloperMemory(engine, auth, entryId, tx)
  }))
}

/**
 * Closes only the current claim. A fact without a claim (no original quote found in the source) has no validity period
 * to close.
 */
async function updateFact(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  command: { readonly factId: string; readonly entryId: string; readonly request: UpdateMemoryRequest },
): Promise<DeveloperMemory> {
  const { factId, entryId, request } = command
  if (request.pinned !== undefined) throw invalidField("a distilled fact cannot be pinned", "pinned")
  const spaceId = await requireMemorySpace(engine, auth, entryId)
  const scoped = scopeEngine(engine, auth)
  return withSpaceWriteSlot(context.limiter, auth, spaceId, () => spaceWriteTransaction(scoped, async (tx) => {
    const write = await openEntryWrite(tx, scoped, auth, { access: "trash", spaceId })
    await lockFactEntry(write, entryId)
    const fact = await readLiveFact(tx, auth.tenant_id, entryId, factId)
    if (fact.review_state === CANDIDATE_REVIEW_STATE) throw new EngineError("memory_pending_review", 409, "Review this memory first", "memory_id")
    const closed = await tx.query<{ readonly in_range: boolean }>(
      `UPDATE claims SET valid_from = COALESCE(valid_from, recorded_from), valid_to = $3::timestamptz
        WHERE tenant = $1 AND source_fact_id = $2 AND recorded_to IS NULL
          AND $3::timestamptz > COALESCE(valid_from, recorded_from)
        RETURNING TRUE AS in_range`,
      [auth.tenant_id, factId, request.valid_to],
    )
    if (closed.rows.length === 0) throw invalidField("valid_to must be after valid_from", "valid_to")
    await recordGovernanceEvent(tx, scoped, auth, { action: "memory.update", resourceKind: "memory", resourceId: factId, spaceId })
    return readDeveloperMemory(engine, auth, factId, tx)
  }))
}

export async function updateMemory(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  command: { readonly memoryId: string; readonly request: UpdateMemoryRequest },
): Promise<DeveloperMemory> {
  const { memoryId, request } = command
  const target = memoryTargetOf(memoryId)
  switch (target.kind) {
    case "account": {
      if (request.pinned !== undefined || request.valid_to === undefined) throw invalidField("account memory cannot be pinned", "pinned")
      await closeAccountMemoryValidity(engine, auth, memoryId, request.valid_to)
      return readDeveloperMemory(engine, auth, memoryId)
    }
    case "fact":
      return updateFact(engine, auth, context, { factId: memoryId, entryId: target.entryId, request })
    case "entry":
      return updateEntryMemory(engine, auth, context, { entryId: target.entryId, request })
  }
}

function noLongerPending(): EngineError {
  return new EngineError("memory_already_reviewed", 409, "This memory is no longer pending review", "memory_id")
}

/**
 * Confirm: the fact goes live through `ingestFacts`; only then does its claim exist and the fact enter recall. Reject:
 * the same suppression as forget, so the statement is not distilled again, but the row stays, `GET` reports `rejected`,
 * and purge removes it.
 *
 * The suppression `reason` allows only `forget` and `correct` (CHECK from migration 0094); a rejection records
 * `forget`, whose effect it wants.
 */
async function reviewFact(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  command: { readonly factId: string; readonly entryId: string; readonly decision: "confirm" | "reject" },
): Promise<DeveloperMemory> {
  const { factId, entryId, decision } = command
  const current = await readDeveloperMemory(engine, auth, factId)
  const settled = decision === "confirm" ? "confirmed" : "rejected"
  if (current.status === settled) return current
  if (current.status !== "candidate") throw noLongerPending()
  const spaceId = await requireMemorySpace(engine, auth, entryId)
  const scoped = scopeEngine(engine, auth)
  return withSpaceWriteSlot(context.limiter, auth, spaceId, () => spaceWriteTransaction(scoped, async (tx) => {
    const write = await openEntryWrite(tx, scoped, auth, { access: "trash", spaceId })
    const entry = await lockFactEntry(write, entryId)
    const fact = await readLiveFact(tx, auth.tenant_id, entryId, factId)
    if (fact.review_state !== CANDIDATE_REVIEW_STATE) throw noLongerPending()
    // A request to forget may have covered the candidate since it was read above; under the entry lock it is not
    // there to review (the request's undo brings it back).
    if ((await withdrawnAtUserRequest(tx, auth.tenant_id, [factId])).has(factId)) throw memoryNotFound()
    const inTx = engineInTransaction(scoped, tx)
    if (decision === "confirm") {
      await ingestFacts(inTx, [revivedFact(fact, "confirmed")])
      // A confirmed "forget X" takes effect now, as it would have at distillation (`MIRABASE_MEMORY_DIRECTIVES=apply`).
      // Confirming an ordinary memory is the user's own decision and retires nothing.
      if (fact.kind === "directive" && directiveMode(engine.env) === "apply") {
        await applyUserDirectives(inTx, { spaceId, entryId, written: [factId], newDirectivesOnly: true })
      }
    } else {
      await suppress(inTx, auth, entry, fact, "forget")
      const copies = await lockFactCopies(tx, entry, fact)
      await dropFromLedger(tx, auth.tenant_id, copies)
      await closeFacts(inTx, tx, copies.map((copy) => copy.id), { live: "rejected", candidate: "rejected" })
    }
    await recordGovernanceEvent(tx, scoped, auth, { action: "memory.review", resourceKind: "memory", resourceId: factId, spaceId })
    return readDeveloperMemory(engine, auth, factId, tx)
  }))
}

export async function reviewMemory(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  command: { readonly memoryId: string; readonly decision: "confirm" | "reject" },
): Promise<DeveloperMemory> {
  const { memoryId, decision } = command
  const target = memoryTargetOf(memoryId)
  switch (target.kind) {
    case "account":
      await (decision === "confirm" ? confirmAccountMemory : rejectAccountMemory)(engine, auth, memoryId)
      return readDeveloperMemory(engine, auth, memoryId)
    case "fact":
      return reviewFact(engine, auth, context, { factId: memoryId, entryId: target.entryId, decision })
    case "entry": {
      // A written memory is already confirmed. Rejecting a confirmed memory is a forget.
      const current = await readDeveloperMemory(engine, auth, memoryId)
      if (decision === "confirm" && current.status === "confirmed") return current
      throw noLongerPending()
    }
  }
}

const UNDO_WINDOW_SQL = "created_at > now() - interval '30 minutes'"

type ClosedFact = Parameters<typeof revivedFact>[0] & { readonly review_state: string }

/**
 * Restores the facts closed by a correction: only those whose source is alive and whose ledger was not rewritten after
 * the correction. If the ledger is gone or the source was distilled again since (new text, fingerprint upgrade,
 * exclusion toggled), the old fact may no longer describe it and the next distillation decides. The comparison uses two
 * database timestamps, never a JS Date.
 * Facts that cannot be restored are deleted physically: the replacement is purged, and a kept row would be readable
 * history pointing to a missing entry.
 * In both cases the suppression written by the correction is lifted: undo means the correction never happened.
 * A fact a forget request covers (`directive-retirement.ts` marked it while it was closed) is restored like the others
 * and stays withdrawn: it is retired at the user's request again in the same step, is not returned here, and comes back
 * with `POST /v2/forget-requests/{id}/undo`.
 * Lock order as for correct: the target entry is already locked, then the suppression exclusive lock, then other
 * entries (`NOWAIT`).
 */
async function restoreCorrectedFacts(
  tx: Transaction,
  inTx: Engine,
  replacement: EntryRow,
): Promise<readonly string[]> {
  const { tenant } = replacement
  const states = supersededStates(replacement.id)
  const closed = (await tx.query<ClosedFact>(
    `SELECT id, kind, statement, review_state, valid_from, sources FROM facts
      WHERE tenant = $1 AND review_state = ANY($2::text[]) ORDER BY id`,
    [tenant, [states.live, states.candidate]],
  )).rows
  if (closed.length === 0) return []
  await lockSuppressionScopeExclusive(inTx, suppressionScopes(replacement).shared)
  const sourceIds = [...new Set(closed.flatMap((fact) => entryIdOfDistilledFact(fact.id) ?? []))]
  const sources = await lockSourceEntries(tx, tenant, sourceIds, replacement.id)
  const kept = new Map<string, Awaited<ReturnType<typeof stillCorrected>>>()
  const restored: string[] = []
  const revived: MemoryFactInput[] = []
  const dropped: string[] = []
  for (const fact of closed) {
    const entryId = entryIdOfDistilledFact(fact.id)
    const source = entryId === undefined ? undefined : sources.get(entryId)
    if (source !== undefined) {
      const others = kept.get(source.id) ?? await stillCorrected(tx, source, [states.live, states.candidate])
      kept.set(source.id, others)
      await liftCorrectionSuppression(inTx, { entry: source, fact: factText(fact), stillCorrected: others })
    }
    if (source === undefined || entryId === undefined || !source.restorable) {
      dropped.push(fact.id)
      continue
    }
    const wasCandidate = fact.review_state === states.candidate
    revived.push(wasCandidate
      ? { ...revivedFact(fact, CANDIDATE_REVIEW_STATE), status: "deleted" }
      : revivedFact(fact, "confirmed"))
    restored.push(fact.id)
    await tx.query(
      "UPDATE entry_distillations SET fact_ids = array_append(fact_ids, $3) WHERE tenant = $1 AND entry_id = $2",
      [tenant, entryId, fact.id],
    )
  }
  const withdrawn = await withdrawnAtUserRequest(tx, tenant, restored)
  await eraseFacts(tx, tenant, dropped)
  await ingestFacts(inTx, revived)
  await restoreClosedValidity(tx, tenant, restored)
  await keepWithdrawnAtUserRequest(inTx, withdrawn)
  return restored.filter((id) => !withdrawn.has(id))
}

type SourceEntry = EntryRow & { readonly restorable: boolean }

/**
 * `restorable`: the source is alive and the ledger was not rewritten after the replacement was written (`distilled_at
 * <= created_at`, both database times).
 */
async function lockSourceEntries(
  tx: Transaction,
  tenant: string,
  entryIds: readonly string[],
  replacementId: string,
): Promise<ReadonlyMap<string, SourceEntry>> {
  try {
    const rows = await tx.query<SourceEntry>(
      `SELECT e.*, (e.deleted = FALSE AND EXISTS (
                SELECT 1 FROM entry_distillations d
                 WHERE d.tenant = e.tenant AND d.entry_id = e.id
                   AND d.distilled_at <= (SELECT r.created_at FROM entries r WHERE r.tenant = e.tenant AND r.id = $3)
              )) AS restorable
         FROM entries e
        WHERE e.tenant = $1 AND e.id = ANY($2::text[])
        ORDER BY e.id FOR UPDATE OF e NOWAIT`,
      [tenant, [...entryIds], replacementId],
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
 * Undo for a memory entry: withdraws the write within 30 minutes, the same window as account memories. The withdrawal
 * is a purge, and what the memory superseded comes back.
 * Facts return to their state before the correction and the suppression is lifted; superseded entries go through
 * `releaseSupersededBy` and their projection returns with them.
 */
async function undoEntryMemory(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  entryId: string,
): Promise<MemoryUndoReceipt> {
  const spaceId = await requireMemorySpace(engine, auth, entryId)
  const scoped = scopeEngine(engine, auth)
  return withSpaceWriteSlot(context.limiter, auth, spaceId, () => spaceWriteTransaction(scoped, async (tx) => {
    const write = await openEntryWrite(tx, scoped, auth, { access: "trash", spaceId })
    const { entry } = await lockOwnedEntry(write, entryId)
    assertMemoryEntry(entry)
    await assertMemoryManager(write, entry)
    if (entry.superseded_by !== null) throw new EngineError("memory_superseded", 409, "A later revision prevents undo", "memory_id")
    const fresh = await tx.query(`SELECT 1 FROM entries WHERE tenant = $1 AND id = $2 AND ${UNDO_WINDOW_SQL}`, [auth.tenant_id, entryId])
    if (fresh.rows.length === 0) throw new EngineError("undo_window_expired", 409, "The 30 minute undo window has expired", "memory_id")
    const inTx = engineInTransaction(scoped, tx)
    const facts = await restoreCorrectedFacts(tx, inTx, entry)
    // An older statement in the trash is released too, but it does not come back and is not listed in `restored`
    // (reading it is a 404 that would roll back the whole undo).
    const prior = (await tx.query<{ readonly id: string }>(
      "SELECT id FROM entries WHERE tenant = $1 AND superseded_by = $2 AND deleted = FALSE ORDER BY id", [auth.tenant_id, entryId],
    )).rows.map((row) => row.id)
    await releaseSupersededBy(tx, inTx, { tenant: auth.tenant_id, entryId })
    await purgeMemoryEntry(tx, inTx, auth, entry)
    await recordGovernanceEvent(tx, scoped, auth, { action: "memory.undo", resourceKind: "memory", resourceId: entryId, spaceId })
    const restored: DeveloperMemory[] = []
    for (const id of [...facts, ...prior]) restored.push(await readDeveloperMemory(engine, auth, id, tx))
    return { memory_id: entryId, status: "undone" as const, restored }
  }))
}

/**
 * Undo for an account memory follows `memory-store/deletion.ts`: the write is deleted and its predecessor, if any, is
 * restored.
 */
async function undoAccount(engine: Engine, auth: AuthContext, memoryId: string): Promise<MemoryUndoReceipt> {
  await readAccountMemory(engine, auth, memoryId)
  await undoAccountMemory(engine, auth, memoryId)
  const { supersedes_id: predecessor } = await memoryRow(scopeEngine(engine, auth).db, auth, memoryId)
  return {
    memory_id: memoryId, status: "undone",
    restored: predecessor === null ? [] : [await readDeveloperMemory(engine, auth, predecessor)],
  }
}

/**
 * A distilled fact was not written by the user, so there is no write to withdraw. To undo a correction, target the
 * memory the correction wrote.
 */
async function undoFact(engine: Engine, auth: AuthContext, factId: string): Promise<never> {
  await readDeveloperMemory(engine, auth, factId)
  throw new EngineError("undo_not_applicable", 409, "A distilled fact has no write to undo; undo the correction that replaced it", "memory_id")
}

export function undoMemory(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  memoryId: string,
): Promise<MemoryUndoReceipt> {
  const target = memoryTargetOf(memoryId)
  switch (target.kind) {
    case "account":
      return undoAccount(engine, auth, memoryId)
    case "fact":
      return undoFact(engine, auth, memoryId)
    case "entry":
      return undoEntryMemory(engine, auth, context, target.entryId)
  }
}
