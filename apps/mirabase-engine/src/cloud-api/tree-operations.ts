import type { Queryable, Transaction } from "@mirabase/database"
import { z } from "zod"

import { recordChange } from "../change-feed/feed.js"
import { prepareRestoreEntry, deleteEntryInTransaction, requeueCancelledCleanup, restoreEntryInTransaction } from "../entries/entries.js"
import { beginEntryWriteAuthority, lockEntryWriteTarget, type EntryWritePolicy } from "../entries/entry-write-authority.js"
import type { EntryRow } from "../entries/entry-state.js"
import { memoryDreamingEnabled, type DeveloperApiLimits } from "../developer-api/config.js"
import { experienceEnabled } from "../developer-api/experience-config.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { newId } from "../ids.js"
import { isMemoryFile, isRecentFile, isReservedPath, isTaskPath, MEMORY_FILE_PATH, parsePath, RECENT_FILE_PATH, type ParsedPath } from "../paths/normalize.js"
import { chainTarget, resolvePath, walkPath } from "../paths/resolve.js"
import { assertEntryInWriteRoot, assertNodeInWriteRoot, assertNoWriteRootsUnder, assertPathInWriteRoot } from "../paths/write-root.js"
import { assertChainReadable, assertNoReadRootsUnder } from "../paths/read-root.js"
import {
  ASYNC_NODE_LIMIT, assertDestinationInScope, collectForDeletion, consumeTombstones, copySource, countSubtree, createSubtreeBudget, DELETE_NODE_LIMIT,
  findEntryTombstones, findTombstones, hasFilesNotOwnedBy, linkFile, makeDirectory, MOVE_NODE_LIMIT, moveNode, notADirectory,
  openPathWriter, pathConflict, pathNotFound, retireNodes, subtreeTooLarge, tombstonePath,
  type PathTombstone, type PathWriter, type RetiringNode, type SubtreeBudget, type TombstoneSelector,
} from "../paths/store.js"
import { entryWriteActor } from "../entries/authorized-entry-writes.js"
import { scheduleProjectionRefreshes } from "../search-projection/refresh.js"
import { recordGovernanceEvent } from "../access/access-events.js"
import { isForgottenThroughApi } from "../memory/provenance.js"
import type { AuthContext } from "../access/auth/index.js"
import { beginOptionalIdempotentCommand, completeOptionalIdempotentCommand } from "../requests/idempotency.js"
import { spaceWriteTransaction } from "./space-write-transaction.js"
import { scopeEngine } from "../access/tenant-scope.js"
import { insertTreeJob, type TreeJobRequest } from "../tree-jobs/store.js"
import { wakeTreeJobRunner } from "./tree-jobs/wakeup.js"
import { applyCopy, type CopiedFile, type CopyOperation, type CopyRun } from "./tree-copy.js"
import { DeveloperEntrySchema, requireDeveloperEntry, type DeveloperEntry } from "./resources/developer-entry.js"
import { outsideShrinking, runShrinkingRequest } from "../hosted-seam/ports.js"
import { assertIngestCapacity, assertTenantUsageRoom, chargeSpaceUsage } from "./usage-counters.js"
import { requestViaMcp } from "./document-review.js"

const PathSchema = z.string().min(1)

export const TreeOperationsRequestSchema = z.object({
  operations: z.array(z.discriminatedUnion("op", [
    z.object({ op: z.literal("mkdir"), path: PathSchema }).strict(),
    z.object({ op: z.literal("move"), from: PathSchema, to: PathSchema }).strict(),
    z.object({ op: z.literal("copy"), from: PathSchema, to: PathSchema }).strict(),
    z.object({ op: z.literal("delete"), path: PathSchema, recursive: z.boolean().default(false) }).strict(),
    z.object({
      op: z.literal("restore"),
      path: PathSchema.optional(),
      delete_batch_id: z.string().min(1).max(256).optional(),
    }).strict(),
  ])).min(1).max(200),
}).strict()

export type TreeOperationsRequest = z.infer<typeof TreeOperationsRequestSchema>

export const TreeCopySchema = z.object({ path: z.string(), entry_id: z.string(), source_entry_id: z.string() }).strict()

/** `copies` is present only when the request contains a `copy`: the caller needs the new entry ids. */
export const TreeOperationsResponseSchema = z.object({
  delete_batch_id: z.string().optional(),
  copies: z.array(TreeCopySchema).optional(),
}).strict()

export type TreeOperationsResponse = Readonly<z.infer<typeof TreeOperationsResponseSchema>>

/** The 202 receipt when `Prefer: respond-async` turns the request into a background job. */
export const TreeJobReceiptSchema = z.object({ job_id: z.string() }).strict()

export type TreeJobReceipt = Readonly<z.infer<typeof TreeJobReceiptSchema>>

/** The shape of the receipt tells which kind is in the ledger: `job_id` is present only for a job. */
const TreeOperationsLedgerSchema = z.union([TreeOperationsResponseSchema, TreeJobReceiptSchema])

export function isTreeJobReceipt(body: TreeOperationsResponse | TreeJobReceipt): body is TreeJobReceipt {
  return "job_id" in body
}

type PlannedOperation =
  | { readonly op: "mkdir"; readonly path: ParsedPath; readonly field: string }
  | {
    readonly op: "move"
    readonly from: ParsedPath
    readonly to: ParsedPath
    readonly fromField: string
    readonly toField: string
  }
  | ({ readonly op: "copy" } & CopyOperation)
  | { readonly op: "delete"; readonly path: ParsedPath; readonly recursive: boolean; readonly field: string }
  | { readonly op: "restore"; readonly selector: TombstoneSelector; readonly field: string }

/**
 * Virtual views that exist only when a deployment switch is on. Omitted means off, so existing call sites answer as
 * before.
 */
export type VirtualFileOptions = {
  /** With dreaming enabled, a write to `RECENT.md` is 405 `virtual_file`, not 403 `reserved_path`. */
  readonly recentFile?: boolean
  /** With the experience layer enabled, `/.mirabase/tasks/<…>/…` is an ordinary user-writable prefix. */
  readonly taskFiles?: boolean
}

/**
 * The virtual views of this deployment. Writes through `files`, `files/batch`, `uploads` and `tree/operations` are all
 * checked against it.
 */
export function virtualFileOptions(engine: Pick<Engine, "env">): VirtualFileOptions {
  return { recentFile: memoryDreamingEnabled(engine.env), ...(experienceEnabled(engine.env) ? { taskFiles: true } : {}) }
}

/**
 * For reads by path: only the task prefix differs from the default (the virtual views are answered before a read
 * reaches path validation).
 */
export function readPathOptions(engine: Pick<Engine, "env">): VirtualFileOptions {
  return experienceEnabled(engine.env) ? { taskFiles: true } : {}
}

export function targetPath(raw: string, field: string, options: VirtualFileOptions = {}): ParsedPath {
  const path = parsePath(raw, field)
  if (path.keys.length === 0) throw new EngineError("invalid_path", 422, "the root cannot be the target of an operation", field)
  // A caller writing a virtual view has the right path, but the path does not accept writes; this differs from a
  // reserved path.
  if (isMemoryFile(path)) throw new EngineError("virtual_file", 405, `${MEMORY_FILE_PATH} is generated; change memories through /v2/memories`, field)
  if (options.recentFile === true && isRecentFile(path)) {
    throw new EngineError("virtual_file", 405, `${RECENT_FILE_PATH} is generated; change memories through /v2/memories`, field)
  }
  // `/.mirabase/` belongs to the system. The comparison uses normalized segments, so `/.MIRABASE/` cannot bypass it.
  if (isReservedPath(path) && !(options.taskFiles === true && isTaskPath(path))) throw new EngineError("reserved_path", 403, "paths under /.mirabase/ are reserved", field)
  return path
}

function planRestore(operation: { readonly path?: string | undefined; readonly delete_batch_id?: string | undefined }, field: string, options: VirtualFileOptions): PlannedOperation {
  if ((operation.path === undefined) === (operation.delete_batch_id === undefined)) {
    throw new EngineError("validation_error", 422, "restore takes exactly one of path and delete_batch_id", field)
  }
  return {
    op: "restore",
    field: operation.path === undefined ? `${field}.delete_batch_id` : `${field}.path`,
    selector: operation.path === undefined
      ? { kind: "batch", deleteBatchId: operation.delete_batch_id ?? "" }
      : { kind: "path", path: targetPath(operation.path, `${field}.path`, options) },
  }
}

/** All paths are validated before any lock is taken: a malformed path is not worth queueing for the Space. */
function planOperations(operations: TreeOperationsRequest["operations"], options: VirtualFileOptions): readonly PlannedOperation[] {
  return operations.map((operation, index): PlannedOperation => {
    const field = `operations[${String(index)}]`
    switch (operation.op) {
      case "mkdir":
        return { op: "mkdir", path: targetPath(operation.path, `${field}.path`, options), field: `${field}.path` }
      case "move":
        return {
          op: "move",
          from: targetPath(operation.from, `${field}.from`, options),
          to: targetPath(operation.to, `${field}.to`, options),
          fromField: `${field}.from`,
          toField: `${field}.to`,
        }
      case "copy":
        return {
          op: "copy",
          from: targetPath(operation.from, `${field}.from`, options),
          to: targetPath(operation.to, `${field}.to`, options),
          fromField: `${field}.from`,
          toField: `${field}.to`,
        }
      case "delete":
        return {
          op: "delete", path: targetPath(operation.path, `${field}.path`, options),
          recursive: operation.recursive, field: `${field}.path`,
        }
      case "restore":
        return planRestore(operation, field, options)
    }
  })
}

export function proposalRequired(): EngineError {
  return new EngineError("proposal_required", 403, "this Agent can only change its own files directly")
}

/**
 * An agent touching a file of someone else is subject to the `write_mode` of the member. Move, delete and restore all
 * count: once the path changes, the file is gone for others. Returns the `owner_actor` to compare against, or undefined
 * when unconstrained.
 */
export async function proposalBoundary(writer: PathWriter, policy: EntryWritePolicy): Promise<string | undefined> {
  const agent = policy.actor.agentPrincipalId
  if (agent === undefined) return undefined
  const rows = await writer.tx.query<{ readonly write_mode: string | null; readonly owner_principal_id: string | null }>(
    `SELECT acl.write_mode, space.owner_principal_id
       FROM collections AS space
       LEFT JOIN space_acl AS acl
         ON acl.tenant = space.tenant AND acl.space_id = space.id AND acl.principal_id = $3
      WHERE space.tenant = $1 AND space.id = $2`,
    [writer.tenantId, writer.spaceId, agent],
  )
  const row = rows.rows[0]
  return row?.owner_principal_id === agent || row?.write_mode === "direct" ? undefined : `agent:${agent}`
}

export type TreeRun = {
  readonly tx: Transaction
  readonly scoped: Engine
  readonly auth: AuthContext
  readonly writer: PathWriter
  readonly policy: EntryWritePolicy
  readonly budget: SubtreeBudget
  readonly ownerBoundary: string | undefined
  /** Entries whose cleanup jobs were cancelled before the transaction; see `prepareRestores`. */
  readonly prepared: ReadonlySet<string>
  deleteBatchId: string | undefined
}

export function assertOwned(run: Pick<TreeRun, "ownerBoundary">, entry: EntryRow): void {
  if (run.ownerBoundary !== undefined && entry.owner_actor !== run.ownerBoundary) throw proposalRequired()
}

export async function applyMove(run: TreeRun, operation: Extract<PlannedOperation, { op: "move" }>): Promise<void> {
  if (run.ownerBoundary !== undefined) {
    const node = await resolvePath(run.tx, run.writer, operation.from)
    if (node !== undefined && await hasFilesNotOwnedBy(run.writer, node, run.ownerBoundary)) throw proposalRequired()
  }
  const moved = await moveNode(run.writer, { ...operation, budget: run.budget })
  await scheduleProjectionRefreshes(run.tx, run.scoped, { tenant: run.writer.tenantId, entryIds: moved })
}

/**
 * Recursive delete: lock the Space (`openPathWriter`), collect the subtree, delete each file through the existing path,
 * write tombstones, remove nodes.
 */
export async function applyDelete(run: TreeRun, operation: Extract<PlannedOperation, { op: "delete" }>): Promise<void> {
  const nodes = await collectForDeletion(run.writer, { ...operation, budget: run.budget })
  const restorable = await trashNodeEntries(run, nodes)
  run.deleteBatchId ??= newId("dlb")
  await retireNodes(run.writer, { nodes, restorable, deleteBatchId: run.deleteBatchId })
}

/**
 * The middle step of a delete: each file among these nodes goes through the existing delete. Shared by synchronous
 * deletes and each chunk of an asynchronous job. Returns the restorable entries; nodes already being purged are removed
 * without a tombstone.
 */
export async function trashNodeEntries(run: TreeRun, nodes: readonly RetiringNode[]): Promise<ReadonlySet<string>> {
  const { tx, scoped, auth, writer, policy } = run
  const entryIds = nodes.flatMap(({ node }) => (node.entry_id === null ? [] : [node.entry_id])).sort()
  const restorable = new Set<string>()
  for (const entryId of entryIds) {
    const entry = await lockEntryWriteTarget(policy, { spaceId: writer.spaceId, entryId, includeDeleted: true })
    if (entry === undefined) throw new EngineError("not_found", 404, "Entry not found")
    assertOwned(run, entry)
    // undefined means only one thing: the entry is already being purged. The node is removed without a tombstone.
    if (await deleteEntryInTransaction(tx, scoped, { entryId, mode: "delete" }) === undefined) continue
    restorable.add(entryId)
    if (entry.deleted) continue
    await recordGovernanceEvent(tx, scoped, auth, {
      action: "entry.trash", resourceKind: "entry", resourceId: entryId, spaceId: writer.spaceId,
    })
  }
  return restorable
}

export async function restoreOne(run: TreeRun, tombstone: PathTombstone, field: string): Promise<void> {
  const { tx, scoped, auth, writer, policy } = run
  const path = tombstonePath(tombstone, field)
  if (tombstone.entry_id === null) {
    await makeDirectory(writer, path, field)
    return
  }
  const entryId = tombstone.entry_id
  const entry = await lockEntryWriteTarget(policy, { spaceId: writer.spaceId, entryId, includeDeleted: true })
  if (entry === undefined) throw new EngineError("not_found", 404, "Entry not found")
  assertOwned(run, entry)
  if (entry.deleted) {
    // Cleanup jobs must be cancelled outside the transaction (`prepareRestoreEntry`). A tombstone not seen before the
    // transaction was written by this request or concurrently; restoring it here would let the queued cleanup job
    // delete the derived data of a live entry.
    if (!run.prepared.has(entryId)) {
      throw new EngineError("conflict", 409, "this file was deleted while the request was running; send the restore again", field)
    }
    await restoreEntryInTransaction(tx, scoped, entryId)
    await recordGovernanceEvent(tx, scoped, auth, {
      action: "entry.restore", resourceKind: "entry", resourceId: entryId, spaceId: writer.spaceId,
    })
  }
  await linkFile(writer, path, entry, field)
  // The entry was already restored by id and only the path is reattached here: `restoreEntryInTransaction` did not run,
  // so the event and projection are added here. Had it run, the restore projection job would materialize after commit
  // and read this new path.
  if (!entry.deleted) {
    recordChange(tx, { entryId, op: "restore" })
    await scheduleProjectionRefreshes(tx, scoped, { tenant: writer.tenantId, entryIds: [entryId] })
  }
}

/**
 * A writer with a read root restoring by path: outside the root is 403, ahead of the 404 for a missing tombstone. A
 * batch id for restore-by-batch is opaque, and each tombstone is still checked by path.
 */
async function assertRestoreSelectorInScope(writer: PathWriter, operation: Extract<PlannedOperation, { op: "restore" }>): Promise<void> {
  if (writer.readRoot !== undefined && operation.selector.kind === "path") {
    await assertPathInWriteRoot(writer, operation.selector.path, operation.field)
  }
}

async function applyRestore(run: TreeRun, operation: Extract<PlannedOperation, { op: "restore" }>): Promise<void> {
  await assertRestoreSelectorInScope(run.writer, operation)
  const tombstones = await findTombstones(run.tx, run.writer, operation.selector)
  if (tombstones.length === 0) throw pathNotFound(operation.field)
  run.budget.spend("delete", tombstones.length, operation.field)
  for (const tombstone of tombstones) await restoreOne(run, tombstone, operation.field)
  await consumeTombstones(run.writer, tombstones.map((row) => row.id))
}

function applyOperation(run: TreeRun, operation: PlannedOperation, copy: Pick<CopyRun, "limits" | "copies">): Promise<void> {
  switch (operation.op) {
    case "mkdir": return makeDirectory(run.writer, operation.path, operation.field)
    case "move": return applyMove(run, operation)
    case "copy": return applyCopy({ ...run, ...copy }, operation)
    case "delete": return applyDelete(run, operation)
    case "restore": return applyRestore(run, operation)
  }
}

export type TreeOperationsCommand = {
  readonly spaceId: string
  readonly request: TreeOperationsRequest
  readonly idempotencyKey: string | undefined
  /** `Prefer: respond-async`: a single operation that would exceed the synchronous limit becomes a background job. */
  readonly respondAsync?: boolean
}

const IDEMPOTENT_OPERATION = "v2:tree:operations"

/**
 * Compensation for cancelled cleanup jobs. `requeueCancelledCleanup` decides whether a requeue is needed, so extra
 * calls are harmless.
 */
export async function compensate(scoped: Engine, entryIds: readonly string[]): Promise<void> {
  for (const entryId of entryIds) await requeueCancelledCleanup(scoped, entryId)
}

type Preparation =
  | { readonly kind: "replay"; readonly body: TreeOperationsResponse | TreeJobReceipt }
  | { readonly kind: "prepared"; readonly entryIds: readonly string[] }

/**
 * A restore must cancel cleanup jobs first, and that step must commit independently: a running job sees only a
 * committed cancel mark (see `prepareRestoreEntry`). So compared with the `/v1` restore this only adds batching: a
 * read-only transaction first passes authorization and idempotent replay and finds the entries to touch, then each is
 * cancelled. The caller compensates when the main transaction fails.
 *
 * Quota and backpressure are checked once in this transaction, after replay: checking only in the main transaction
 * would be after a round of cleanup jobs was already cancelled.
 */
/**
 * The ledger input gains `respond_async` only when the preference is sent, so requests without it replay existing
 * ledger keys as before.
 */
function treeLedger(auth: AuthContext, command: TreeOperationsCommand) {
  return {
    auth, key: command.idempotencyKey, operation: IDEMPOTENT_OPERATION,
    input: {
      space_id: command.spaceId, operations: command.request.operations,
      ...(command.respondAsync === true ? { respond_async: true } : {}),
    },
    responseSchema: TreeOperationsLedgerSchema,
  }
}

async function prepareRestores(
  scoped: Engine,
  context: {
    readonly auth: AuthContext
    readonly command: TreeOperationsCommand
    readonly plan: readonly PlannedOperation[]
    readonly assertRoom: (db: Queryable) => Promise<void>
    readonly asyncCandidate: AsyncCandidate | undefined
  },
): Promise<Preparation> {
  const { auth, command, plan, assertRoom } = context
  const restores = plan.filter((operation) => operation.op === "restore")
  if (restores.length === 0) return { kind: "prepared", entryIds: [] }
  const preflight = await spaceWriteTransaction(scoped, async (tx): Promise<Preparation> => {
    const policy = await beginEntryWriteAuthority(tx, scoped, entryWriteActor(auth), "trash")
    const writer = await openPathWriter(policy, command.spaceId)
    const decision = await beginOptionalIdempotentCommand(tx, treeLedger(auth, command))
    if (decision?.kind === "replay") return { kind: "replay", body: decision.body }
    // A restore that becomes a job does not cancel cleanup jobs here; each chunk of the job does. The checks are left
    // to the main transaction.
    if (context.asyncCandidate !== undefined && await exceedsSync(tx, writer, context.asyncCandidate)) return { kind: "prepared", entryIds: [] }
    await assertRoom(tx)
    const budget = createSubtreeBudget()
    const entryIds = new Set<string>()
    for (const operation of restores) {
      await assertRestoreSelectorInScope(writer, operation)
      const tombstones = await findTombstones(tx, writer, operation.selector)
      if (tombstones.length === 0) throw pathNotFound(operation.field)
      budget.spend("delete", tombstones.length, operation.field)
      for (const tombstone of tombstones) {
        if (tombstone.entry_id === null) continue
        // Cancelling cleanup jobs happens outside the transaction, so a restore outside the write root is rejected
        // before it. Directories are checked by `makeDirectory` in the main transaction.
        await assertPathInWriteRoot(writer, tombstonePath(tombstone, operation.field), operation.field)
        entryIds.add(tombstone.entry_id)
      }
    }
    return { kind: "prepared", entryIds: [...entryIds].sort() }
  })
  if (preflight.kind === "replay") return preflight
  const attempted: string[] = []
  try {
    for (const entryId of preflight.entryIds) {
      attempted.push(entryId)
      await prepareRestoreEntry(scoped, entryId)
    }
  } catch (error) {
    await compensate(scoped, attempted)
    throw error
  }
  return preflight
}

/**
 * `POST .../tree/operations`: all operations succeed or none take effect.
 *
 * Order as in the header of `usage-counters.ts`: write authority, Space lock, idempotency, quota and backpressure,
 * charge, write. A request counts one `writes` per operation, as `files/batch` does.
 */
export async function applyTreeOperations(
  engine: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  command: TreeOperationsCommand,
): Promise<TreeOperationsResponse | TreeJobReceipt> {
  const plan = planOperations(command.request.operations, virtualFileOptions(engine))
  try {
    // A request of only deletes is not charged prepaid tokens and is not rejected for balance or debt
    // Nothing reads this when the switch is off.
    const apply = () => applyPlannedOperations(engine, auth, limits, command, plan)
    const result = plan.length > 0 && plan.every((operation) => operation.op === "delete")
      ? await runShrinkingRequest(auth.tenant_id, apply)
      : await apply()
    if (isTreeJobReceipt(result)) outsideShrinking(() => wakeTreeJobRunner())
    return result
  } catch (error) {
    // Several operations cannot move to the background: a synchronous request is all-or-nothing, and splitting it would
    // lose that guarantee.
    if (command.respondAsync === true && plan.length > 1 && error instanceof EngineError && error.code === "subtree_too_large") {
      throw new EngineError("validation_error", 422, "Prefer: respond-async takes exactly one operation; split the request", "Prefer")
    }
    throw error
  }
}

async function applyPlannedOperations(
  engine: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  command: TreeOperationsCommand,
  plan: readonly PlannedOperation[],
): Promise<TreeOperationsResponse | TreeJobReceipt> {
  const scoped = scopeEngine(engine, auth)
  const candidate = asyncCandidateOf(plan, command.respondAsync === true && auth.delegation === undefined)
  const touchesEntries = plan.some((operation) => operation.op === "delete" || operation.op === "restore")
  const copies = plan.some((operation) => operation.op === "copy")
  // Copies count `writes` per file (`applyCopy`), so only the other operations are counted here. Copies queue
  // processing jobs, so backpressure is checked first, as for delete and restore.
  const writes = plan.filter((operation) => operation.op !== "copy").length
  const assertRoom = async (db: Queryable): Promise<void> => {
    await assertTenantUsageRoom(db, limits, { tenantId: auth.tenant_id, metric: "writes", amount: Math.max(writes, 1) })
    if (touchesEntries || copies) await assertIngestCapacity(db, limits, auth.tenant_id)
  }

  const preparation = await prepareRestores(scoped, { auth, command, plan, assertRoom, asyncCandidate: candidate })
  if (preparation.kind === "replay") return preparation.body

  let applied = false
  try {
    return await spaceWriteTransaction(scoped, async (tx) => {
      const policy = await beginEntryWriteAuthority(tx, scoped, entryWriteActor(auth), touchesEntries ? "trash" : "write")
      const writer = await openPathWriter(policy, command.spaceId)
      const decision = await beginOptionalIdempotentCommand(tx, treeLedger(auth, command))
      if (decision?.kind === "replay") return decision.body
      if (candidate !== undefined && await exceedsSync(tx, writer, candidate)) {
        const receipt = { job_id: await enqueueTreeOperation({ tx, auth, writer, policy, limits, spaceId: command.spaceId }, candidate) }
        await completeOptionalIdempotentCommand({ tx, decision, status: 202, body: receipt })
        // `applied` is not set: entries whose cleanup jobs were cancelled in the preflight (possible only when
        // tombstones appeared between the two passes) are still compensated, and each chunk of the job cancels again.
        return receipt
      }
      await assertRoom(tx)
      await chargeSpaceUsage(tx, limits, {
        tenantId: auth.tenant_id, spaceId: command.spaceId, metric: "writes", amount: writes,
      })
      const run: TreeRun = {
        tx, scoped, auth, writer, policy,
        budget: createSubtreeBudget(),
        ownerBoundary: await proposalBoundary(writer, policy),
        prepared: new Set(preparation.entryIds),
        deleteBatchId: undefined,
      }
      const copied: CopiedFile[] = []
      for (const operation of plan) await applyOperation(run, operation, { limits, copies: copied })
      const body: TreeOperationsResponse = {
        ...(run.deleteBatchId === undefined ? {} : { delete_batch_id: run.deleteBatchId }),
        ...(copies ? { copies: copied } : {}),
      }
      await completeOptionalIdempotentCommand({ tx, decision, status: 200, body })
      applied = true
      return body
    })
  } finally {
    if (!applied) await compensate(scoped, preparation.entryIds)
  }
}

type AsyncCandidate =
  | Extract<PlannedOperation, { op: "move" | "copy" }>
  | Extract<PlannedOperation, { op: "delete" }>
  | Extract<PlannedOperation, { op: "restore" }>

/**
 * Only a single operation of a kind that can exceed the limit may become asynchronous. Delegated identities are
 * excluded: they cannot be rebuilt at execution.
 */
function asyncCandidateOf(plan: readonly PlannedOperation[], respondAsync: boolean): AsyncCandidate | undefined {
  const [operation] = plan
  if (!respondAsync || plan.length !== 1 || operation === undefined) return undefined
  if (operation.op === "move" || operation.op === "copy") return operation
  if (operation.op === "delete" && operation.recursive) return operation
  if (operation.op === "restore" && operation.selector.kind === "batch") return operation
  return undefined
}

function candidatePath(operation: AsyncCandidate): ParsedPath | undefined {
  switch (operation.op) {
    case "move":
    case "copy": return operation.from
    case "delete": return operation.path
    case "restore": return undefined
  }
}

/**
 * Measures whether the operation would exceed the synchronous limit. A missing target is not converted: the synchronous
 * path returns its 404.
 */
async function measure(tx: Transaction, writer: PathWriter, operation: AsyncCandidate): Promise<number> {
  const path = candidatePath(operation)
  if (path === undefined) {
    return operation.op === "restore" ? (await findTombstones(tx, writer, operation.selector)).length : 0
  }
  const node = chainTarget(await walkPath(tx, writer, path), path)
  return node === undefined ? 0 : countSubtree(writer, node)
}

async function exceedsSync(tx: Transaction, writer: PathWriter, operation: AsyncCandidate): Promise<boolean> {
  return await measure(tx, writer, operation) > (operation.op === "move" ? MOVE_NODE_LIMIT : DELETE_NODE_LIMIT)
}

function jobRequestOf(operation: AsyncCandidate): TreeJobRequest {
  switch (operation.op) {
    case "move": return { op: "move", from: operation.from.display, to: operation.to.display }
    case "copy": return { op: "copy", from: operation.from.display, to: operation.to.display }
    case "delete": return { op: "delete", path: operation.path.display }
    case "restore": return { op: "restore", delete_batch_id: operation.selector.kind === "batch" ? operation.selector.deleteBatchId : "" }
  }
}

type EnqueueContext = {
  readonly tx: Transaction
  readonly auth: AuthContext
  readonly writer: PathWriter
  readonly policy: EntryWritePolicy
  readonly limits: DeveloperApiLimits
  readonly spaceId: string
}

async function requireNode(writer: PathWriter, path: ParsedPath, field: string) {
  const chain = await walkPath(writer.tx, writer, path)
  // A source outside the read root gets the same answer as a missing one.
  assertChainReadable(writer, chain, path, field)
  const node = chainTarget(chain, path)
  if (node === undefined || node.entry_deleted) throw pathNotFound(field)
  return node
}

/**
 * Runs every check that can be made synchronously before creating the job. The caller holds write authority and the
 * Space lock; this covers the write root, the `proposal` constraint, `directory_is_write_root`, path conflicts, the
 * asynchronous limit, and total quota and backpressure. A failure is a synchronous error and no job is created. Each
 * chunk repeats these checks at execution.
 */
async function assertCanQueue(context: EnqueueContext, operation: AsyncCandidate, owner: string | undefined): Promise<number> {
  const { tx, writer, auth, limits } = context
  switch (operation.op) {
    case "move": {
      const node = await requireNode(writer, operation.from, operation.fromField)
      assertNodeInWriteRoot(writer, node, operation.fromField)
      const { from, to } = operation
      if (to.keys.length > from.keys.length && from.keys.every((key, index) => to.keys[index] === key)) {
        throw new EngineError("move_into_descendant", 409, "a directory cannot move inside itself", operation.toField)
      }
      const target = await walkPath(tx, writer, to)
      assertDestinationInScope(writer, target, to, operation.toField)
      const occupant = chainTarget(target, to)
      if (occupant !== undefined && occupant.id !== node.id) throw pathConflict(operation.toField)
      if (target.slice(0, to.keys.length - 1).some((row) => row.kind === "file")) throw notADirectory(operation.toField)
      await assertPathInWriteRoot(writer, to, operation.toField)
      if (owner !== undefined && await hasFilesNotOwnedBy(writer, node, owner)) throw proposalRequired()
      return countSubtree(writer, node)
    }
    case "delete": {
      const node = await requireNode(writer, operation.path, operation.field)
      assertNodeInWriteRoot(writer, node, operation.field)
      await assertNoWriteRootsUnder(writer, node.id, operation.field)
      await assertNoReadRootsUnder(writer, node.id, operation.field)
      if (owner !== undefined && await hasFilesNotOwnedBy(writer, node, owner)) throw proposalRequired()
      return countSubtree(writer, node)
    }
    case "copy": {
      const node = await copySource(writer, operation)
      await assertPathInWriteRoot(writer, operation.to, operation.toField)
      const totals = (await tx.query<{ readonly files: number; readonly bytes: string }>(
        `SELECT count(*)::int AS files,
                COALESCE(sum(CASE WHEN cap.meta ->> 'size' ~ '^[0-9]+$' THEN (cap.meta ->> 'size')::bigint ELSE 0 END), 0)::text AS bytes
           FROM path_nodes AS n
           JOIN entries AS e ON e.id = n.entry_id AND e.deleted = FALSE AND e.deletion_mode IS NULL
           JOIN captures AS cap ON cap.version_id = e.latest_version_id
          WHERE n.tenant = $1 AND n.space_id = $2 AND n.ancestor_ids @> ARRAY[$3]::text[]`,
        [writer.tenantId, writer.spaceId, node.id],
      )).rows[0]
      await assertTenantUsageRoom(tx, limits, { tenantId: auth.tenant_id, metric: "writes", amount: Math.max(1, totals?.files ?? 0) })
      await assertTenantUsageRoom(tx, limits, { tenantId: auth.tenant_id, metric: "storage_bytes", amount: Number(totals?.bytes ?? 0) })
      return countSubtree(writer, node)
    }
    case "restore": {
      const tombstones = await findTombstones(tx, writer, operation.selector)
      if (tombstones.length === 0) throw pathNotFound(operation.field)
      if (writer.writeRoot !== undefined) {
        for (const tombstone of tombstones) {
          if (tombstone.entry_id !== null) await assertPathInWriteRoot(writer, tombstonePath(tombstone, operation.field), operation.field)
        }
      }
      if (owner !== undefined) {
        const foreign = await tx.query(
          "SELECT 1 FROM entries WHERE tenant = $1 AND id = ANY($2::text[]) AND owner_actor <> $3 LIMIT 1",
          [writer.tenantId, tombstones.flatMap((row) => (row.entry_id === null ? [] : [row.entry_id])), owner],
        )
        if (foreign.rows.length > 0) throw proposalRequired()
      }
      return tombstones.length
    }
  }
}

function candidateField(operation: AsyncCandidate): string {
  return operation.op === "move" || operation.op === "copy" ? operation.fromField : operation.field
}

/**
 * Converts the operation to a background job. The row is inserted in the request transaction after the Space lock, so
 * the limit of 4 unfinished jobs per Space is serialized with the insert. `move`, `delete` and `restore` count 1
 * `writes` as when synchronous; copies count per file copied in each chunk. The delete batch id is fixed here and
 * shared by the whole job.
 */
async function enqueueTreeOperation(context: EnqueueContext, operation: AsyncCandidate): Promise<string> {
  const { tx, auth, writer, policy, limits, spaceId } = context
  const owner = operation.op === "copy" ? undefined : await proposalBoundary(writer, policy)
  const total = await assertCanQueue(context, operation, owner)
  if (total > ASYNC_NODE_LIMIT) throw subtreeTooLarge(ASYNC_NODE_LIMIT, candidateField(operation))
  if (operation.op !== "move") await assertIngestCapacity(tx, limits, auth.tenant_id)
  if (operation.op !== "copy") {
    await assertTenantUsageRoom(tx, limits, { tenantId: auth.tenant_id, metric: "writes", amount: 1 })
    await chargeSpaceUsage(tx, limits, { tenantId: auth.tenant_id, spaceId, metric: "writes", amount: 1 })
  }
  // A delete pins the root node id: each chunk fetches the subtree by id, not by path, since another directory may take
  // the path between chunks.
  const deleteRoot = operation.op === "delete" ? (await requireNode(writer, operation.path, operation.field)).id : undefined
  return insertTreeJob(tx, {
    tenantId: auth.tenant_id, spaceId, kind: operation.op, principalId: auth.principal_id, keyId: auth.api_key?.key_id,
    request: jobRequestOf(operation), totalCount: total, viaMcp: requestViaMcp(auth),
    ...(deleteRoot === undefined ? {} : { result: { delete_batch_id: newId("dlb") }, cursor: JSON.stringify({ root: deleteRoot }) }),
    ...(operation.op === "copy" ? { result: { copies: 0 } } : {}),
  })
}

export type RestoreEntryCommand = {
  readonly entryId: string
  readonly spaceId: string
  readonly idempotencyKey: string | undefined
}

export const RESTORE_OPERATION = "v2:entries:restore"

/**
 * Where a restore by id lands: the path of the path tombstone if there is one, otherwise the current node of the entry
 * (or no path). The write root is checked against the landing place, once in the pass that cancels cleanup jobs and
 * once in the main transaction.
 */
async function assertRestoreInWriteRoot(writer: PathWriter, entry: EntryRow, newest: PathTombstone | undefined): Promise<void> {
  if (newest === undefined) await assertEntryInWriteRoot(writer, entry, "entry_id")
  else await assertPathInWriteRoot(writer, tombstonePath(newest, "entry_id"), "entry_id")
}

async function restoreLocked(run: TreeRun, entryId: string): Promise<void> {
  const { tx, scoped, auth, writer, policy } = run
  const tombstones = await findEntryTombstones(tx, writer, entryId)
  const newest = tombstones[0]
  const entry = await lockEntryWriteTarget(policy, { spaceId: writer.spaceId, entryId, includeDeleted: true })
  if (entry === undefined) throw new EngineError("not_found", 404, "Entry not found")
  await assertRestoreInWriteRoot(writer, entry, newest)
  assertOwned(run, entry)
  if (newest !== undefined) {
    await restoreOne(run, newest, "entry_id")
    await consumeTombstones(writer, tombstones.map((row) => row.id))
    return
  }
  if (!entry.deleted) return
  // An entry without a path, or whose tombstone was already collected by purge. Same check as in `restoreOne`.
  if (!run.prepared.has(entryId)) {
    throw new EngineError("conflict", 409, "this Entry was deleted while the request was running; send the restore again", "entry_id")
  }
  await restoreEntryInTransaction(tx, scoped, entryId)
  await recordGovernanceEvent(tx, scoped, auth, {
    action: "entry.restore", resourceKind: "entry", resourceId: entryId, spaceId: writer.spaceId,
  })
}

/**
 * `POST /v2/entries/{id}/restore`: the entry and its path come back together, sharing `restoreOne` with the `restore`
 * operation. Restoring only the entry would leave it alive with its path tombstone, invisible in the tree. If the
 * original path is taken the response is 409 `path_conflict`, nothing happens, and the entry is never renamed.
 *
 * Order as in `applyTreeOperations`: authorization and idempotency first, cancel cleanup jobs outside the transaction,
 * then the main transaction, with compensation on failure. Restoring a live entry is a no-op.
 */
export async function restoreEntryWithPath(
  engine: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  command: RestoreEntryCommand,
): Promise<DeveloperEntry> {
  const { entryId, spaceId } = command
  const scoped = scopeEngine(engine, auth)
  await assertTenantUsageRoom(scoped.db, limits, { tenantId: auth.tenant_id, metric: "writes", amount: 1 })
  await assertIngestCapacity(scoped.db, limits, auth.tenant_id)
  const ledger = {
    auth, key: command.idempotencyKey, operation: RESTORE_OPERATION, input: { entry_id: entryId }, responseSchema: DeveloperEntrySchema,
  }
  const replayed = await spaceWriteTransaction(scoped, async (tx) => {
    const policy = await beginEntryWriteAuthority(tx, scoped, entryWriteActor(auth), "trash")
    const writer = await openPathWriter(policy, spaceId)
    const decision = await beginOptionalIdempotentCommand(tx, ledger)
    if (decision?.kind === "replay") return decision.body
    const entry = await lockEntryWriteTarget(policy, { spaceId, entryId, includeDeleted: true })
    if (entry === undefined) throw new EngineError("not_found", 404, "Entry not found")
    await assertRestoreInWriteRoot(writer, entry, (await findEntryTombstones(tx, writer, entryId))[0])
    // A memory forgotten through `DELETE /v2/memories/{id}` comes back through its own restore, which also brings back
    // what was hidden with it and ends the record of the forget. Restoring only the Entry would strand both.
    if (entry.deleted && entry.memory_kind !== null && await isForgottenThroughApi(tx, auth.tenant_id, entryId)) {
      throw new EngineError("memory_forgotten", 409, "This memory was forgotten; restore it with POST /v2/memories/{memory_id}/restore", "entry_id")
    }
    return undefined
  })
  if (replayed !== undefined) return replayed
  const tombstoned = await prepareRestoreEntry(scoped, entryId)
  const prepared = tombstoned === undefined ? [] : [entryId]
  let applied = false
  try {
    return await spaceWriteTransaction(scoped, async (tx) => {
      const policy = await beginEntryWriteAuthority(tx, scoped, entryWriteActor(auth), "trash")
      const writer = await openPathWriter(policy, spaceId)
      const decision = await beginOptionalIdempotentCommand(tx, ledger)
      if (decision?.kind === "replay") return decision.body
      await chargeSpaceUsage(tx, limits, { tenantId: auth.tenant_id, spaceId, metric: "writes", amount: 1 })
      await restoreLocked({
        tx, scoped, auth, writer, policy, budget: createSubtreeBudget(),
        ownerBoundary: await proposalBoundary(writer, policy),
        prepared: new Set(prepared),
        deleteBatchId: undefined,
      }, entryId)
      const body = await requireDeveloperEntry(tx, auth, entryId)
      await completeOptionalIdempotentCommand({ tx, decision, status: 200, body })
      applied = true
      return body
    })
  } finally {
    if (!applied) await compensate(scoped, prepared)
  }
}
