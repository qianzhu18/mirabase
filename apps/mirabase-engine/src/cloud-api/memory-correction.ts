import type { Transaction } from "@mirabase/database"

import { createAccountMemory, readAccountMemory } from "../memory-store/service.js"
import type { AccountMemory } from "../memory-store/contract.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { isPrivateMemoryScope } from "../consolidation/fact-suppressions.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import type { AgentMemoryKind } from "../entries/agent-memory-policy.js"
import { createEntryWithAuthority } from "../entries/entry-create.js"
import { discardPreparedVersion, prepareVersion, type PreparedVersion } from "../entries/entry-version.js"
import { replaceFreshText } from "../fresh-text/buffer.js"
import { utcTimestampText } from "../lifecycle/llm-usage-events.js"
import { hashParts } from "../processing/lineage-hash.js"
import { scheduleProjectionRemoval } from "../search-projection/refresh.js"
import { recordGovernanceEvent } from "../access/access-events.js"
import type { AuthContext } from "../access/auth/index.js"
import { withSpaceWriteSlot } from "./developer-limits.js"
import { lockOwnedEntry, openEntryWrite, replayRecordedCommand, type EntryCommandContext, type EntryWrite } from "./entry-commands.js"
import { textPlan, type IngestPlan } from "./entry-ingest.js"
import { assertWriteRoom } from "./file-write.js"
import { beginOptionalIdempotentCommand, completeOptionalIdempotentCommand } from "../requests/idempotency.js"
import {
  assertMayWriteScope, assertMemoryEntry, closeFacts, DeveloperMemorySchema, dropFromLedger, lockFactCopies, lockFactEntry, memoryNotFound,
  memoryTargetOf, readLiveFact, suppress, supersededStates, type DeveloperMemory,
} from "./memory-governance.js"
import { readVisibleEntry } from "../entries/entry-store.js"
import { memoryEntryFactKindSql } from "./memory-view.js"
import { spaceWriteTransaction } from "./space-write-transaction.js"
import { engineInTransaction, scopeEngine } from "../access/tenant-scope.js"
import { chargeSpaceUsage } from "./usage-counters.js"
import { normalizeApplicabilityCues } from "../memory-model/applicability-cues.js"
import { readEntryCues } from "../memory/applicability-cue-embeddings.js"

/**
 * Correction: writes a replacement memory entry and closes the original statement. The primitives for forget and
 * suppression are in `memory-governance.ts`; this module covers replacing a statement and the two-pass write it needs
 * (new memories also use `withPreparedMemory` / `writeMemoryEntry`).
 */

/**
 * `memory_kind` of a memory entry is a closed set; the kind of a fact is not. Unknown kinds are stored as `decision`, since
 * this is a statement confirmed by the user, and the original kind is kept in the version's provenance (`readKind`), so
 * the correction is read with the kind of what it replaced (review 1129: a corrected `profile` came back as `decision`).
 */
export function memoryKindOf(factKind: string): AgentMemoryKind {
  return factKind === "preference" || factKind === "progress" ? factKind : "decision"
}

/** The kind a memory entry is read with: the recorded original kind (`memoryFactKind`), or undefined. */
async function memoryEntryReadKind(tx: Transaction, tenant: string, entryId: string): Promise<string | undefined> {
  const row = (await tx.query<{ readonly kind: string | null }>(
    `SELECT ${memoryEntryFactKindSql("e")} AS kind FROM entries e WHERE e.tenant = $1 AND e.id = $2`, [tenant, entryId],
  )).rows[0]
  return row?.kind ?? undefined
}

type EntryTimes = { readonly created_at: string; readonly updated_at: string }

export type MemoryEntryContent = {
  readonly spaceId: string
  /** `entries.memory_scope`: `project` or `agent:<ref>`. */
  readonly memoryScope: string
  readonly kind: AgentMemoryKind
  /**
   * The kind the memory is read with when it differs from `kind`: a correction keeps the kind of what it replaces
   * (`profile` stays `profile`) although `entries.memory_kind` holds only three. Recorded in the version's provenance and
   * read back by `memory-view.ts` (`memoryEntryKindSql`).
   */
  readonly readKind?: string
  readonly text: string
  readonly pinned: boolean
  readonly supersedes?: string
  /** The writer's "applies when" cues (`memory-model/applicability-cues.ts`). */
  readonly appliesWhen?: readonly string[]
}

/**
 * Writes a memory entry: `tier=knowledge` with `memory_kind` and `memory_scope`, the rows that the fused read uses. It
 * is excluded from distillation: it is already a confirmed statement, and distilling it would only add a derived fact.
 * The fresh buffer makes it readable right after the write; `/v2/memories` reads the text from there until processing
 * finishes.
 */
export async function writeMemoryEntry(
  tx: Transaction,
  inTx: Engine,
  input: MemoryEntryContent & {
    readonly plan: IngestPlan
    readonly prepared: PreparedVersion
    readonly actor: EntryWrite["policy"]["actor"]
  },
): Promise<DeveloperMemory> {
  const { plan, spaceId, memoryScope, kind, text, pinned } = input
  const receipt = await createEntryWithAuthority(inTx, {
    request: {
      input: plan.capture,
      source: { source_type: plan.sourceType, collection_id: spaceId, tier: "knowledge" },
      options: { dedupe: false },
    },
    metadata: {
      title: plan.title, operation: "create", memoryKind: kind, memoryScope,
      ...(input.readKind === undefined || input.readKind === kind ? {} : { memoryFactKind: input.readKind }),
      ...(input.appliesWhen === undefined ? {} : { appliesWhen: normalizeApplicabilityCues(input.appliesWhen) }),
    },
    actor: input.actor, authorization: KNOWLEDGE_APPEND_AUTHORIZATION, preparedVersion: input.prepared, pathIdentity: true,
  })
  const entryId = receipt.entry_id
  await tx.query(
    "UPDATE entries SET memory_exclude = TRUE, memory_pinned = $3 WHERE tenant = $1 AND id = $2",
    [inTx.tenant, entryId, pinned],
  )
  await replaceFreshText(tx, { tenant: inTx.tenant, spaceId, entryId, versionId: receipt.version_id, fresh: plan.fresh })
  const times = (await tx.query<EntryTimes>(
    `SELECT ${utcTimestampText("created_at")} AS created_at, ${utcTimestampText("updated_at")} AS updated_at
       FROM entries WHERE tenant = $1 AND id = $2`,
    [inTx.tenant, entryId],
  )).rows[0]
  if (times === undefined) throw new EngineError("internal_error", 500, "memory Entry vanished")
  return {
    id: entryId, entry_id: entryId, space_id: spaceId,
    scope: isPrivateMemoryScope(memoryScope) ? "agent" : "project",
    kind: input.readKind ?? kind, status: "confirmed", text, pinned,
    ...(input.supersedes === undefined ? {} : { supersedes: input.supersedes }),
    valid_from: times.created_at, created_at: times.created_at, updated_at: times.updated_at,
  }
}

/**
 * Thrown when the first pass reaches the point of writing: the transaction rolls back and the original is prepared
 * outside it.
 */
const PREPARATION_REQUIRED = Symbol("memory-write-preparation")

export type MemoryPreparation = { readonly take: () => PreparedVersion }

/**
 * Runs the two-pass write explained in the header comment of `usage-counters.ts`: the first pass stores no original,
 * the original is prepared outside the transaction only if a write is needed, and the second pass repeats the checks.
 */
export async function withPreparedMemory<T>(
  scoped: Engine,
  auth: AuthContext,
  limits: EntryCommandContext["limits"],
  plan: IngestPlan,
  commit: (preparation: MemoryPreparation) => Promise<T>,
): Promise<T> {
  try {
    return await commit({ take: () => { throw PREPARATION_REQUIRED } })
  } catch (error) {
    if (error !== PREPARATION_REQUIRED) throw error
  }
  await assertWriteRoom(scoped.db, auth, limits, plan.storedBytes)
  const prepared = await prepareVersion(scoped, plan.capture)
  let taken = false
  try {
    const body = await commit({ take: () => { taken = true; return prepared } })
    // The second pass met a concurrent request with the same key and replayed, so this prepared original is unused.
    if (!taken) await discardPreparedVersion(scoped, prepared)
    return body
  } catch (error) {
    await discardPreparedVersion(scoped, prepared)
    throw error
  }
}

export async function chargeMemoryWrite(
  tx: Transaction,
  limits: EntryCommandContext["limits"],
  input: { readonly tenantId: string; readonly spaceId: string; readonly storedBytes: number },
): Promise<void> {
  const usage = { tenantId: input.tenantId, spaceId: input.spaceId }
  await chargeSpaceUsage(tx, limits, { ...usage, metric: "writes", amount: 1 })
  await chargeSpaceUsage(tx, limits, { ...usage, metric: "storage_bytes", amount: input.storedBytes })
}

async function correctFact(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  command: { readonly factId: string; readonly entryId: string; readonly text: string; readonly idempotencyKey: string | undefined },
): Promise<DeveloperMemory> {
  const { factId, entryId, text } = command
  const ledger = {
    key: command.idempotencyKey, operation: "v2:memories:correct", input: { memory_id: factId, text },
    responseSchema: DeveloperMemorySchema,
  }
  const replayed = await replayRecordedCommand(engine, auth, context, { ...ledger, entryId, access: "trash" })
  if (replayed !== undefined) return replayed
  const visible = await readVisibleEntry(engine.db, auth, entryId)
  if (visible === undefined) throw memoryNotFound()
  const { spaceId } = visible
  const scoped = scopeEngine(engine, auth)
  const plan = textPlan({ kind: "text", text }, scoped.env)

  return withSpaceWriteSlot(context.limiter, auth, spaceId, () => withPreparedMemory(scoped, auth, context.limits, plan, (preparation) =>
    spaceWriteTransaction(scoped, async (tx) => {
      const write = await openEntryWrite(tx, scoped, auth, { access: "trash", spaceId })
      const decision = await beginOptionalIdempotentCommand(tx, { ...ledger, auth })
      if (decision?.kind === "replay") return decision.body
      const entry = await lockFactEntry(write, entryId)
      const fact = await readLiveFact(tx, auth.tenant_id, entryId, factId)
      const prepared = preparation.take()
      await chargeMemoryWrite(tx, context.limits, { tenantId: auth.tenant_id, spaceId, storedBytes: plan.storedBytes })
      const inTx = engineInTransaction(scoped, tx)
      await suppress(inTx, auth, entry, fact, "correct")
      const copies = await lockFactCopies(tx, entry, fact)
      await dropFromLedger(tx, auth.tenant_id, copies)
      const body = await writeMemoryEntry(tx, inTx, {
        spaceId, memoryScope: entry.memory_scope ?? "project", kind: memoryKindOf(fact.kind), readKind: fact.kind, text, pinned: false, supersedes: factId,
        plan, prepared, actor: write.policy.actor,
      })
      await closeFacts(inTx, tx, copies.map((copy) => copy.id), supersededStates(body.id))
      await recordGovernanceEvent(tx, scoped, auth, { action: "memory.correct", resourceKind: "memory", resourceId: factId, spaceId })
      await completeOptionalIdempotentCommand({ tx, decision, status: 200, body })
      return body
    })))
}

/**
 * Corrects a memory entry: writes a new one and closes the old one with `superseded_by`. The recall invariant clause
 * filters on that column, the projection removes its points, and the old entry is released when the replacement is
 * deleted.
 */
async function correctMemoryEntry(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  command: { readonly entryId: string; readonly text: string; readonly idempotencyKey: string | undefined },
): Promise<DeveloperMemory> {
  const { entryId, text } = command
  const ledger = {
    key: command.idempotencyKey, operation: "v2:memories:correct", input: { memory_id: entryId, text },
    responseSchema: DeveloperMemorySchema,
  }
  const replayed = await replayRecordedCommand(engine, auth, context, { ...ledger, entryId, access: "trash" })
  if (replayed !== undefined) return replayed
  const visible = await readVisibleEntry(engine.db, auth, entryId)
  if (visible === undefined) throw memoryNotFound()
  const { spaceId } = visible
  const scoped = scopeEngine(engine, auth)
  const plan = textPlan({ kind: "text", text }, scoped.env)

  return withSpaceWriteSlot(context.limiter, auth, spaceId, () => withPreparedMemory(scoped, auth, context.limits, plan, (preparation) =>
    spaceWriteTransaction(scoped, async (tx) => {
      const write = await openEntryWrite(tx, scoped, auth, { access: "trash", spaceId })
      const decision = await beginOptionalIdempotentCommand(tx, { ...ledger, auth })
      if (decision?.kind === "replay") return decision.body
      const { entry } = await lockOwnedEntry(write, entryId)
      assertMemoryEntry(entry)
      await assertMayWriteScope(write, entry.memory_scope ?? "project")
      if (entry.superseded_by !== null) throw new EngineError("memory_superseded", 409, "This memory was already replaced", "memory_id")
      const prepared = preparation.take()
      await chargeMemoryWrite(tx, context.limits, { tenantId: auth.tenant_id, spaceId, storedBytes: plan.storedBytes })
      const inTx = engineInTransaction(scoped, tx)
      const cues = await readEntryCues(tx, entryId)
      const body = await writeMemoryEntry(tx, inTx, {
        spaceId, memoryScope: entry.memory_scope ?? "project", kind: memoryKindOf(entry.memory_kind ?? ""),
        readKind: await memoryEntryReadKind(tx, auth.tenant_id, entryId) ?? memoryKindOf(entry.memory_kind ?? ""), text,
        pinned: entry.memory_pinned, supersedes: entryId, plan, prepared, actor: write.policy.actor,
        ...(cues.length === 0 ? {} : { appliesWhen: cues }),
      })
      await tx.query(
        "UPDATE entries SET superseded_by = $3, updated_at = now() WHERE tenant = $1 AND id = $2",
        [auth.tenant_id, entryId, body.id],
      )
      await scheduleProjectionRemoval(tx, inTx, { tenant: auth.tenant_id, entryIds: [entryId] })
      await recordGovernanceEvent(tx, scoped, auth, { action: "memory.correct", resourceKind: "memory", resourceId: entryId, spaceId })
      await completeOptionalIdempotentCommand({ tx, decision, status: 200, body })
      return body
    })))
}

export function accountMemoryView(memory: AccountMemory, supersedes?: string): DeveloperMemory {
  return {
    id: memory.memory_id,
    ...(memory.entry_id === null ? {} : { entry_id: memory.entry_id }),
    scope: "account", kind: memory.kind, status: memory.status === "active" ? "confirmed" : memory.status,
    text: memory.text, pinned: false, ...(supersedes === undefined ? {} : { supersedes }), valid_from: memory.valid_from,
    ...(memory.valid_to === null ? {} : { valid_to: memory.valid_to }),
    created_at: memory.recorded_at, updated_at: memory.recorded_at,
  }
}

/**
 * Account memories reuse supersede: the replacement is an account memory whose source is the user's current statement.
 * Without an idempotency key, the same correction text counts as the same request.
 */
async function correctAccountMemory(
  engine: Engine,
  auth: AuthContext,
  command: { readonly memoryId: string; readonly text: string; readonly idempotencyKey: string | undefined },
): Promise<DeveloperMemory> {
  const { memoryId, text } = command
  const current = await readAccountMemory(engine, auth, memoryId)
  // The replacement keeps the cues of the memory it corrects (`readEntryCues`).
  const cues = current.entry_id === null ? [] : await readEntryCues(scopeEngine(engine, auth).db, current.entry_id)
  const created = await createAccountMemory(engine, auth, {
    kind: current.kind, text, mode: "explicit",
    source: { kind: "turn", turn_id: `v2-correct:${memoryId}`, quote: text },
    supersedes: memoryId,
    idempotency_key: command.idempotencyKey ?? hashParts(["v2-correct", memoryId, text]),
  }, cues.length === 0 ? {} : { appliesWhen: cues })
  return accountMemoryView(created, memoryId)
}

export function correctMemory(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  command: { readonly memoryId: string; readonly text: string; readonly idempotencyKey: string | undefined },
): Promise<DeveloperMemory> {
  const { memoryId, text, idempotencyKey } = command
  const target = memoryTargetOf(memoryId)
  switch (target.kind) {
    case "account":
      return correctAccountMemory(engine, auth, command)
    case "fact":
      return correctFact(engine, auth, context, { factId: memoryId, entryId: target.entryId, text, idempotencyKey })
    case "entry":
      return correctMemoryEntry(engine, auth, context, { entryId: target.entryId, text, idempotencyKey })
  }
}
