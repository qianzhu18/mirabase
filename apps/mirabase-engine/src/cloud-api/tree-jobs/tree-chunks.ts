import type { DeveloperApiLimits } from "../../developer-api/config.js"
import { withEngineTenant } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { prepareRestoreEntry } from "../../entries/entries.js"
import {
  ASYNC_NODE_LIMIT, collectCopyChunk, collectDeletionChunk, consumeTombstones, copySource, createSubtreeBudget, DELETE_NODE_LIMIT,
  findTombstones, makeDirectory, pathNotFound, retireNodes, tombstonePath,
} from "../../paths/store.js"
import { assertPathInWriteRoot } from "../../paths/write-root.js"
import { copyItems, type CopyRun } from "../tree-copy.js"
import { assertIngestCapacity } from "../usage-counters.js"
import {
  applyMove, compensate, proposalBoundary, restoreOne, targetPath, trashNodeEntries, type TreeRun,
} from "../tree-operations.js"
import { chunkTransaction, cursorOf, type ChunkContext, type ChunkStep, type JobDriver } from "./runner.js"
import {
  advanceJob, CopyRequestSchema, DeleteRequestSchema, finishJob, mayCompensate, MoveRequestSchema, RestoreRequestSchema, TreeJobResultSchema,
  withLeaseHeartbeat, type TreeJobResult,
} from "../../tree-jobs/store.js"

/**
 * The four async `tree/operations`; each call runs one chunk. `field` is the same as for that operation in a sync
 * request: a request holds a single operation.
 */
const CHUNK = DELETE_NODE_LIMIT

function treeRun(context: ChunkContext, ownerBoundary: string | undefined, prepared: ReadonlySet<string> = new Set()): TreeRun {
  const { tx, scoped, auth, writer, policy } = context
  return {
    tx, scoped, auth, writer, policy, ownerBoundary, prepared,
    budget: createSubtreeBudget({ delete: ASYNC_NODE_LIMIT, move: ASYNC_NODE_LIMIT }),
    deleteBatchId: undefined,
  }
}

function resultOf(context: ChunkContext): TreeJobResult {
  return TreeJobResultSchema.parse(context.row.result ?? {})
}

/**
 * `move` runs in one transaction with the same `moveNode` as the sync path and a budget of 10,000. Atomic, at the cost
 * of holding the Space lock for a few seconds.
 */
const runMove: JobDriver = (engine, job) => chunkTransaction(engine, job, "write", async (context): Promise<ChunkStep> => {
  const request = MoveRequestSchema.parse(context.row.request)
  const fromField = "operations[0].from"
  const toField = "operations[0].to"
  const run = treeRun(context, await proposalBoundary(context.writer, context.policy))
  await applyMove(run, {
    op: "move", from: targetPath(request.from, fromField), to: targetPath(request.to, toField), fromField, toField,
  })
  await finishJob(context.tx, job, { status: "succeeded", done: context.row.total_count ?? 0 })
  return "done"
})

/**
 * Recursive delete: 200 nodes per chunk, files before directories and deeper first; the whole job shares the
 * `delete_batch_id` fixed at creation. Not atomic: the tree is half deleted midway, and restore by batch works as
 * usual. The subtree is found by the root node id pinned at creation (`root` in the cursor), not by path, so a
 * different directory that takes over the path between chunks is not deleted. The root is in the last chunk, after
 * which the job succeeds. A root that is gone (deleted by another request) also ends the job, with 404 if no chunk ran.
 * A renamed or moved root is 409 `conflict`: the rest is not deleted and what was deleted can be restored by batch.
 * Each chunk passes backpressure first, because delete queues a cleanup job per file.
 */
const runDelete: JobDriver = (engine, job, limits) => chunkTransaction(engine, job, "trash", async (context): Promise<ChunkStep> => {
  const { tx, writer, row } = context
  const request = DeleteRequestSchema.parse(row.request)
  const field = "operations[0].path"
  const path = targetPath(request.path, field)
  const result = resultOf(context)
  const deleteBatchId = result.delete_batch_id
  if (deleteBatchId === undefined) throw new EngineError("internal_error", 500, "delete job has no batch")
  const state = cursorOf(row)
  const rootId = state["root"]
  if (typeof rootId !== "string") throw new EngineError("internal_error", 500, "delete job has no root")
  const chunk = await collectDeletionChunk(writer, { rootId, path, limit: CHUNK, field })
  if (chunk.kind === "gone") {
    if (row.done_count === 0) throw pathNotFound(field)
    await finishJob(tx, job, { status: "succeeded" })
    return "done"
  }
  if (chunk.kind === "moved") {
    throw new EngineError("conflict", 409, "the directory was renamed or moved while it was being deleted", field)
  }
  await assertIngestCapacity(tx, limits, job.tenant)
  const { nodes } = chunk
  const run = treeRun(context, await proposalBoundary(writer, context.policy))
  const restorable = await trashNodeEntries(run, nodes)
  const skipped = nodes.some(({ node }) => node.entry_id !== null && !restorable.has(node.entry_id))
  await retireNodes(writer, { nodes, restorable, deleteBatchId, earlierSkipped: state["skipped"] === true })
  const done = row.done_count + nodes.length
  if (nodes.some((item) => item.node.id === rootId)) {
    await finishJob(tx, job, { status: "succeeded", done })
    return "done"
  }
  await advanceJob(tx, job, {
    phase: "delete", cursor: JSON.stringify({ root: rootId, skipped: state["skipped"] === true || skipped }), done,
  })
  return "continue"
})

/**
 * Restore by batch: 200 tombstones per chunk. Each chunk first cancels cleanup jobs outside the transaction
 * (`prepareRestoreEntry`; see `prepareRestores` for the reason) with compensation on failure, then restores the chunk
 * in the main transaction, as the sync path does. A restored tombstone is removed, so the next chunk is whatever
 * remains; nothing remaining means success.
 *
 * The lease is renewed while cleanup jobs are cancelled (`withLeaseHeartbeat`). Before compensating, confirm no other
 * executor took over the chunk (`mayCompensate`): it would be restoring the same entries, and requeueing the cleanup
 * jobs would let them delete derived data of restored entries after it commits.
 */
const runRestore: JobDriver = async (engine, job, limits, hooks) => {
  const field = "operations[0].delete_batch_id"
  const planned = await chunkTransaction(engine, job, "trash", async (context) => {
    const { writer, tx, row } = context
    const request = RestoreRequestSchema.parse(row.request)
    const tombstones = (await findTombstones(tx, writer, { kind: "batch", deleteBatchId: request.delete_batch_id })).slice(0, CHUNK)
    if (tombstones.length === 0) {
      if (row.done_count === 0) throw pathNotFound(field)
      await finishJob(tx, job, { status: "succeeded", result: { ...resultOf(context), restored: row.done_count } })
      return undefined
    }
    for (const tombstone of tombstones) {
      if (tombstone.entry_id !== null) await assertPathInWriteRoot(writer, tombstonePath(tombstone, field), field)
    }
    // Restored entries are derived again: pass backpressure first, then cancel the cleanup jobs.
    await assertIngestCapacity(tx, limits, job.tenant)
    return {
      ids: new Set(tombstones.map((tombstone) => tombstone.id)),
      entryIds: tombstones.flatMap((tombstone) => (tombstone.entry_id === null ? [] : [tombstone.entry_id])).sort(),
    }
  })
  if (planned === undefined) return "done"
  const scoped = withEngineTenant(engine, job.tenant)
  const attempted: string[] = []
  let applied = false
  try {
    await withLeaseHeartbeat(scoped.db, job, async () => {
      for (const entryId of planned.entryIds) {
        attempted.push(entryId)
        await prepareRestoreEntry(scoped, entryId)
      }
    })
    await hooks?.afterPrepare?.({ jobId: job.id, kind: job.kind })
    await chunkTransaction(engine, job, "trash", async (context) => {
      const { tx, writer, row } = context
      const request = RestoreRequestSchema.parse(row.request)
      const tombstones = (await findTombstones(tx, writer, { kind: "batch", deleteBatchId: request.delete_batch_id }))
        .filter((tombstone) => planned.ids.has(tombstone.id))
      const run = treeRun(context, await proposalBoundary(writer, context.policy), new Set(planned.entryIds))
      for (const tombstone of tombstones) await restoreOne(run, tombstone, field)
      await consumeTombstones(writer, tombstones.map((tombstone) => tombstone.id))
      const done = row.done_count + tombstones.length
      await advanceJob(tx, job, { phase: "restore", cursor: null, done, result: { ...resultOf(context), restored: done } })
    })
    applied = true
  } finally {
    // When the lease is lost (`TreeJobLeaseLost`), compensation is conditional: another executor may have taken over
    // the chunk.
    if (!applied && attempted.length > 0 && await mayCompensate(scoped.db, job)) await compensate(scoped, attempted)
  }
  return "continue"
}

/**
 * Copy: the first chunk creates the target root, then 200 nodes per chunk in ascending source node id. Neither atomic
 * nor a snapshot: files added to the source during the run may or may not be copied. A deleted source root is 404.
 * Copies are charged as `writes` and logical bytes per chunk, for the files copied in it.
 */
function copyRun(context: ChunkContext, limits: DeveloperApiLimits): CopyRun {
  const { tx, scoped, auth, writer, policy } = context
  return { tx, scoped, auth, writer, policy, limits, budget: createSubtreeBudget({ delete: ASYNC_NODE_LIMIT, move: ASYNC_NODE_LIMIT }), copies: [] }
}

const runCopy: JobDriver = (engine, job, limits) => chunkTransaction(engine, job, "write", async (context): Promise<ChunkStep> => {
  const { tx, writer, row } = context
  // Each copied file queues a chain of processing jobs, so every chunk passes backpressure, not only job creation.
  await assertIngestCapacity(tx, limits, job.tenant)
  const request = CopyRequestSchema.parse(row.request)
  const fromField = "operations[0].from"
  const toField = "operations[0].to"
  const from = targetPath(request.from, fromField)
  const to = targetPath(request.to, toField)
  const result = resultOf(context)
  const state = cursorOf(row)
  const root = typeof state["root"] === "string" ? state["root"] : undefined
  const run = copyRun(context, limits)
  if (root === undefined) {
    const node = await copySource(writer, { from, to, fromField, toField })
    if (node.kind === "file") {
      const copies = await copyItems(run, [{ node, path: to }], { fromField, toField, rootMustBeReadable: true })
      await finishJob(tx, job, { status: "succeeded", done: 1, result: { ...result, copies } })
      return "done"
    }
    await makeDirectory(writer, to, toField)
    await advanceJob(tx, job, { phase: "copy", cursor: JSON.stringify({ root: node.id, after: "" }), done: 1 })
    return "continue"
  }
  const after = typeof state["after"] === "string" ? state["after"] : ""
  const items = await collectCopyChunk(writer, { rootId: root, afterId: after, limit: CHUNK, to, field: toField })
  if (items === undefined) throw pathNotFound(fromField)
  if (items.length === 0) {
    await finishJob(tx, job, { status: "succeeded" })
    return "done"
  }
  const copied = await copyItems(run, items, { fromField, toField, rootMustBeReadable: false, chunk: true })
  await advanceJob(tx, job, {
    phase: "copy", cursor: JSON.stringify({ root, after: items.at(-1)?.node.id ?? after }), done: row.done_count + items.length,
    result: { ...result, copies: (result.copies ?? 0) + copied },
  })
  return "continue"
})

export const TREE_DRIVERS = { move: runMove, delete: runDelete, restore: runRestore, copy: runCopy } as const
