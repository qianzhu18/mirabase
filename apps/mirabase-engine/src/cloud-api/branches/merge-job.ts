import { assertBranchActive, lockBranch, type BranchNode } from "../../branches/store.js"
import type { DeveloperApiLimits } from "../../developer-api/config.js"
import { withEngineTenant, type Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { beginEntryWriteAuthority } from "../../entries/entry-write-authority.js"
import { ASYNC_NODE_LIMIT, openPathWriter } from "../../paths/store.js"
import { entryWriteActor } from "../../entries/authorized-entry-writes.js"
import { jobAuth } from "../tree-jobs/auth.js"
import { cursorOf, type ChunkStep, type JobDriver } from "../tree-jobs/runner.js"
import {
  advanceJob, finishJob, lockLeasedJob, MAX_REPORTED_CONFLICTS, MergeJobRequestSchema, TreeJobResultSchema, withLeaseHeartbeat,
  type LeasedTreeJob, type MergeJobRequest, type TreeJobResult, type TreeJobRow,
} from "../../tree-jobs/store.js"
import { proposalBoundary, type TreeRun } from "../tree-operations.js"
import { assertIngestCapacity, assertTenantUsageRoom } from "../usage-counters.js"
import {
  assertAgentCanMerge, assertMergeInWriteRoot, conflictsOf, decide, discardAll, finishMerge, parsedTargets, planPaths, prepareAll,
  samePlan, selectNodes, writeMergeItems, type MergeConflict, type PlannedPath,
} from "./merge.js"
import { branchWriteTransaction, type BranchSession } from "./session.js"

/**
 * Merges above the synchronous limit. The first phase plans every path read-only: a write root or `proposal` violation
 * fails the job, and with `on_conflict=abort` a conflict fails it with `merge_conflict` (`result.conflicts` lists the
 * first 100); nothing is written. Then each chunk of 200 paths prepares bytes outside a transaction and re-plans the
 * chunk inside one, using the same functions as the synchronous merge. The merge is not atomic: if a later chunk meets
 * a new conflict because main changed, the job stops as `failed`, the merged paths are already removed from the branch,
 * and a new merge request continues.
 *
 * Chunk order depends only on the branch nodes, not on the database: deletes (deepest first), then directories
 * (shallowest first), then files, then symlinks (which the synchronous merge skips), ordered by `path_key` within a
 * group. The resume point is the last key of the last chunk; merged paths are removed from the branch, skipped paths
 * stay and the resume point moves past them. The resume point only moves forward, so the branch must not be written
 * while the job is queued or running: `openBranchWrite` returns 409 `merge_in_progress` for writes that change branch
 * nodes. Otherwise a change behind the resume point would not be merged while the last chunk closes the branch as
 * `merged`.
 *
 * Each chunk passes the same gates as a synchronous merge: backpressure in the first pass, then the tenant's `writes`
 * and `storage_bytes` headroom for the chunk's file count and bytes in the second. The lease is renewed while bytes are
 * prepared outside the transaction, so another worker cannot take the same chunk.
 */
const CHUNK = 200

function orderKey(node: BranchNode): string {
  const depth = node.path_norm.split("/").length - 1
  const group = node.op === "delete" ? 0 : node.kind === "dir" ? 1 : node.kind === "file" ? 2 : 3
  return `${String(group)}:${String(group === 0 ? 9999 - depth : depth).padStart(4, "0")}:${node.path_key}`
}

function mergeRequestOf(row: Pick<TreeJobRow, "request">): MergeJobRequest {
  return MergeJobRequestSchema.parse(row.request)
}

/**
 * Transaction of one chunk. Lock order: write authority, Space, branch row lock, job row (lease check). This matches
 * the synchronous merge order of write authority, Space, idempotency, branch row lock.
 */
function mergeTransaction<T>(
  engine: Engine,
  job: LeasedTreeJob,
  limits: DeveloperApiLimits,
  work: (session: BranchSession, row: TreeJobRow) => Promise<T>,
): Promise<T> {
  const scoped = withEngineTenant(engine, job.tenant)
  const scope = { tenantId: job.tenant, spaceId: job.space_id }
  return branchWriteTransaction(scoped, scope, async (tx) => {
    const auth = await jobAuth(tx, job)
    const policy = await beginEntryWriteAuthority(tx, scoped, entryWriteActor(auth), "trash")
    const writer = await openPathWriter(policy, job.space_id)
    if (job.branch_id === null) throw new EngineError("internal_error", 500, "merge job has no branch")
    const branch = await lockBranch(tx, scope, job.branch_id)
    assertBranchActive(branch)
    const row = await lockLeasedJob(tx, job)
    return work({ tx, scoped, auth, policy, writer, scope, branch, limits: { branchPaths: limits.branchPaths }, touched: false }, row)
  })
}

async function treeRun(session: BranchSession): Promise<TreeRun> {
  const { tx, scoped, auth, writer, policy } = session
  return {
    tx, scoped, auth, writer, policy, budget: { remaining: () => ASYNC_NODE_LIMIT + 1, spend: () => undefined },
    ownerBoundary: await proposalBoundary(writer, policy), prepared: new Set(), deleteBatchId: undefined,
  }
}

function conflictResult(result: TreeJobResult, conflicts: readonly MergeConflict[]): TreeJobResult {
  return { ...result, conflicts: conflicts.slice(0, MAX_REPORTED_CONFLICTS).map((conflict) => ({ ...conflict })) }
}

async function selectChunk(session: BranchSession, request: MergeJobRequest, after: string): Promise<{ readonly nodes: readonly BranchNode[]; readonly last: string }> {
  const nodes = await selectNodes(session.tx, session, parsedTargets({ ...request }))
  const keyed = nodes.map((node) => ({ node, key: orderKey(node) })).filter((item) => item.key > after)
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).slice(0, CHUNK)
  return { nodes: keyed.map((item) => item.node), last: keyed.at(-1)?.key ?? after }
}

/** First phase: plans every path read-only in one transaction. A violation fails the job with nothing written. */
async function planAll(session: BranchSession, job: LeasedTreeJob, row: TreeJobRow): Promise<ChunkStep> {
  const request = mergeRequestOf(row)
  const nodes = await selectNodes(session.tx, session, parsedTargets({ ...request }))
  if (nodes.length > ASYNC_NODE_LIMIT) {
    throw new EngineError("merge_too_large", 409, `a merge is limited to ${String(ASYNC_NODE_LIMIT)} paths`, "paths")
  }
  const planned = await planPaths(session.tx, session, nodes)
  const applied = decide(planned, request.on_conflict).applied
  await assertMergeInWriteRoot(session, applied)
  await assertAgentCanMerge(await treeRun(session), applied, session, request.proposal)
  const conflicts = conflictsOf(planned)
  const result: TreeJobResult = { merged: 0, proposed: 0, skipped: 0 }
  if (conflicts.length > 0 && request.on_conflict === "abort") {
    await finishJob(session.tx, job, { status: "failed", code: "merge_conflict", result: conflictResult(result, conflicts) })
    return "done"
  }
  await advanceJob(session.tx, job, { phase: "apply", cursor: JSON.stringify({ after: "" }), done: 0, total: nodes.length, result })
  return "continue"
}

function afterOf(row: TreeJobRow): string {
  const after = cursorOf(row)["after"]
  return typeof after === "string" ? after : ""
}

type FirstStep =
  | { readonly kind: "step"; readonly step: ChunkStep }
  | { readonly kind: "chunk"; readonly planned: readonly PlannedPath[]; readonly last: string }

export const runMergeJob: JobDriver = async (engine, job, limits, hooks) => {
  const first = await mergeTransaction(engine, job, limits, async (session, row): Promise<FirstStep> => {
    if (row.phase === null) return { kind: "step", step: await planAll(session, job, row) }
    const request = mergeRequestOf(row)
    const selected = await selectChunk(session, request, afterOf(row))
    if (selected.nodes.length > 0) {
      await assertIngestCapacity(session.tx, limits, job.tenant)
      return { kind: "chunk", planned: await planPaths(session.tx, session, selected.nodes), last: selected.last }
    }
    await finishMerge(session, request.paths === undefined)
    await finishJob(session.tx, job, { status: "succeeded" })
    return { kind: "step", step: "done" }
  })
  if (first.kind === "step") return first.step
  const scoped = withEngineTenant(engine, job.tenant)
  const request = mergeRequestOf(job)
  const preparation = await withLeaseHeartbeat(
    scoped.db, job,
    () => prepareAll(scoped, job.tenant, first.planned, request.on_conflict),
    (prepared) => discardAll(scoped, prepared.versions.values()),
  )
  try {
    await hooks?.afterPrepare?.({ jobId: job.id, kind: job.kind })
    return await mergeTransaction(engine, job, limits, async (session, row): Promise<ChunkStep> => {
      const selected = await selectChunk(session, request, afterOf(row))
      const planned = await planPaths(session.tx, session, selected.nodes)
      if (!samePlan(first.planned, planned)) {
        throw new EngineError("space_busy", 409, "the branch changed during the merge; retry shortly", undefined, true)
      }
      const result = TreeJobResultSchema.parse(row.result ?? {})
      const conflicts = conflictsOf(planned)
      if (conflicts.length > 0 && request.on_conflict === "abort") {
        await finishJob(session.tx, job, { status: "failed", code: "merge_conflict", result: conflictResult(result, conflicts) })
        return "done"
      }
      const files = decide(planned, request.on_conflict).applied.filter((item) => item.node.kind === "file").length
      await assertTenantUsageRoom(session.tx, limits, { tenantId: job.tenant, metric: "writes", amount: files })
      await assertTenantUsageRoom(session.tx, limits, { tenantId: job.tenant, metric: "storage_bytes", amount: preparation.bytes })
      const writes = await writeMergeItems(session, { limits, request, preparation, proposal: request.proposal }, planned)
      await advanceJob(session.tx, job, {
        phase: "apply", cursor: JSON.stringify({ after: first.last }), done: row.done_count + planned.length,
        result: {
          ...result,
          merged: (result.merged ?? 0) + writes.merged.length,
          proposed: (result.proposed ?? 0) + writes.proposed.length,
          skipped: (result.skipped ?? 0) + writes.skipped.length,
        },
      })
      return "continue"
    })
  } finally {
    // Discards unused prepared versions (the chunk failed, or main already matches). `discardPreparedVersion` checks
    // whether a version was stored.
    await discardAll(scoped, preparation.versions.values())
  }
}
