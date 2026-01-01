import type { Transaction } from "@mirabase/database"
import { z } from "zod"

import {
  closeBranch, deleteNodes, heldBlob, locationHeld, nodesUnder, nodesByKeys, pathKeyOf, recordReleasedBlobs, type BranchNode, type BranchScope,
} from "../../branches/store.js"
import { overlayEtagValue } from "../../branches/resolve.js"
import type { DeveloperApiLimits } from "../../developer-api/config.js"
import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { captureOriginOf, readCaptureBytes, type CaptureOriginRow } from "../../entries/capture-origin.js"
import type { EntryRow } from "../../entries/entry-state.js"
import { discardPreparedVersion, prepareVersion, type BytesCaptureInput, type ObjectCaptureInput, type PreparedVersion } from "../../entries/entry-version.js"
import { lockEntryWriteTarget } from "../../entries/entry-write-authority.js"
import { ROOT_PATH, type ParsedPath } from "../../paths/normalize.js"
import { chainTarget, resolvePath, walkPath, type WalkedNode } from "../../paths/resolve.js"
import { ASYNC_NODE_LIMIT, makeDirectory, type SubtreeBudget } from "../../paths/store.js"
import { assertPathInWriteRoot } from "../../paths/write-root.js"
import { recordGovernanceEvent } from "../../access/access-events.js"
import type { AuthContext } from "../../access/auth/index.js"
import { applyPreparedFile, isSameFile } from "../file-write.js"
import { completeOptionalIdempotentCommand } from "../../requests/idempotency.js"
import { parseIdempotencyKey } from "../../requests/idempotency-key.js"
import { assertProposalRoom, proposalAuthor, submitProposal } from "../proposals.js"
import { scopeEngine } from "../../access/tenant-scope.js"
import { applyDelete, assertOwned, proposalBoundary, proposalRequired, targetPath, TreeJobReceiptSchema, type TreeJobReceipt, type TreeRun } from "../tree-operations.js"
import { assertNoMergeInProgress, insertTreeJob } from "../../tree-jobs/store.js"
import { wakeTreeJobRunner } from "../tree-jobs/wakeup.js"
import { assertIngestCapacity, assertTenantUsageRoom, chargeSpaceUsage, releaseStoredBytes } from "../usage-counters.js"
import { branchWriteTransaction, notifyBranchChange, openBranchWrite, type BranchSession } from "./session.js"
import { requestViaMcp } from "../document-review.js"

/**
 * Merge. Compares the latest version on main with `base_version_id` per path; any difference is a conflict. There is no
 * three-way content merge.
 *
 * All writes go through `writePreparedVersion` in one transaction and succeed or fail together. Bytes are prepared
 * without holding the Space lock, as for `PUT`: the first pass runs the checks without writing, the bytes are stored as
 * originals on main outside the transaction, and the second pass repeats every check, so a change to the branch or main
 * in between is judged as of then.
 *
 * Merged paths are removed from the branch: they are main now, and keeping them would make the next partial merge
 * conflict with itself.
 */
export const MERGE_SYNC_LIMIT = 1000

export const MergeRequestSchema = z.object({
  message: z.string().min(1).max(1000),
  paths: z.array(z.string().min(1)).min(1).max(MERGE_SYNC_LIMIT).optional(),
  on_conflict: z.enum(["abort", "keep_main", "keep_branch"]).default("abort"),
}).strict()

export type MergeRequest = z.infer<typeof MergeRequestSchema>

const MergedPathSchema = z.object({
  path: z.string(),
  op: z.enum(["create", "update", "delete", "mkdir"]),
  entry_id: z.string().optional(),
  version_id: z.string().optional(),
}).strict()

const SkippedPathSchema = z.object({
  path: z.string(),
  reason: z.enum(["symlink", "unchanged", "kept_main"]),
}).strict()

/** A `put` on another principal's file under `Prefer: handling=proposal`: a proposal is written instead of main. */
const ProposedPathSchema = z.object({
  path: z.string(),
  entry_id: z.string(),
  proposal_id: z.string(),
}).strict()

/**
 * `merged` and `skipped` are path strings, which the CLI reads. Version ids and skip reasons are in `*_items`.
 * `proposed_items` is present only when a path became a proposal; those paths are removed from the branch like merged
 * ones.
 */
export const MergeResultSchema = z.object({
  branch_id: z.string(),
  state: z.enum(["active", "merged"]),
  merged: z.array(z.string()),
  skipped: z.array(z.string()),
  merged_items: z.array(MergedPathSchema),
  skipped_items: z.array(SkippedPathSchema),
  proposed_items: z.array(ProposedPathSchema).optional(),
}).strict()

export type MergeResult = Readonly<z.infer<typeof MergeResultSchema>>

export type MergeConflict = {
  readonly path: string
  readonly base_version_id: string | null
  readonly main_version_id: string | null
  /**
   * The version on a branch is the content hash, the same as the ETag without quotes. Null when there are no bytes
   * (delete, directory).
   */
  readonly branch_version_id: string | null
}

export type MergeOutcome =
  | { readonly kind: "merged"; readonly body: MergeResult }
  | { readonly kind: "conflict"; readonly conflicts: readonly MergeConflict[] }
  /** `Prefer: respond-async` above the synchronous limit: the merge becomes a background job. */
  | { readonly kind: "queued"; readonly receipt: TreeJobReceipt }

export type MergeCommand = {
  readonly spaceId: string
  readonly branchId: string
  readonly request: MergeRequest
  readonly idempotencyKey: string | undefined
  /**
   * `Prefer: handling=proposal`: for an agent in `proposal` mode, a change to another principal's file becomes a
   * proposal. Deleting another principal's file is still 403.
   */
  readonly proposal?: boolean
  /**
   * `Prefer: respond-async`: above the synchronous limit (1000 paths) the merge becomes a background job. Without it
   * the response is 409 `merge_too_large`.
   */
  readonly respondAsync?: boolean
}

type MainState = {
  readonly node: WalkedNode | undefined
  readonly entry: EntryRow | undefined
  readonly latest: string | null
  /** Depth of the file when the path cannot be walked to its end because it reaches a file; `undefined` otherwise. */
  readonly fileDepth: number | undefined
}

export type PlannedPath = {
  readonly node: BranchNode
  readonly path: ParsedPath
  readonly conflict: boolean
  readonly latest: string | null
  /** Main already has these bytes, so nothing is written. */
  readonly same: boolean
}

function nodePath(node: BranchNode): ParsedPath {
  return { display: node.path, names: node.path.slice(1).split("/"), keys: node.path_norm.slice(1).split("/") }
}

async function readMainState(tx: Transaction, session: BranchSession, path: ParsedPath): Promise<MainState> {
  const chain = await walkPath(tx, session.scope, path)
  const node = chainTarget(chain, path)
  const fileDepth = node === undefined && chain.at(-1)?.kind === "file" ? chain.length : undefined
  if (node?.kind !== "file" || node.entry_id === null || node.entry_deleted) return { node, entry: undefined, latest: null, fileDepth }
  const entry = (await tx.query<EntryRow>(
    "SELECT * FROM entries WHERE tenant = $1 AND id = $2", [session.scope.tenantId, node.entry_id],
  )).rows[0]
  return { node, entry, latest: entry?.latest_version_id ?? null, fileDepth }
}

/**
 * Selects every row of the branch, or, when narrowed by `paths`, each file itself and each directory with the rows
 * under it.
 */
export async function selectNodes(tx: Transaction, session: BranchSession, paths: readonly ParsedPath[] | undefined): Promise<readonly BranchNode[]> {
  const { tenantId } = session.scope
  const branchId = session.branch.id
  if (paths === undefined) return nodesUnder(tx, tenantId, branchId, ROOT_PATH)
  const selected = new Map<string, BranchNode>()
  const exact = await nodesByKeys(tx, tenantId, branchId, paths.map(pathKeyOf))
  for (const node of exact.values()) selected.set(node.path_key, node)
  for (const path of paths) {
    for (const node of await nodesUnder(tx, tenantId, branchId, path)) selected.set(node.path_key, node)
  }
  return [...selected.values()]
}

/**
 * The path cannot be walked to its end because a segment above it is a file on main. Replacing `/thing` with a
 * directory on the branch and adding to it is a normal swap, because the branch has seen that file. If main gains a
 * file `/a` after the branch ran `mkdir /a`, the branch has not seen it and the path conflicts like `/a` itself;
 * otherwise `keep_main` would keep the file and then write under it.
 */
async function underUnseenFile(tx: Transaction, session: BranchSession, path: ParsedPath, depth: number): Promise<boolean> {
  const ancestor: ParsedPath = {
    display: `/${path.names.slice(0, depth).join("/")}`, names: path.names.slice(0, depth), keys: path.keys.slice(0, depth),
  }
  const main = await readMainState(tx, session, ancestor)
  const key = pathKeyOf(ancestor)
  const own = (await nodesByKeys(tx, session.scope.tenantId, session.branch.id, [key])).get(key)
  return main.latest !== null && main.latest !== (own?.base_version_id ?? null)
}

function blockedByFile(tx: Transaction, session: BranchSession, node: BranchNode, path: ParsedPath, main: MainState): Promise<boolean> | boolean {
  return node.op === "put" && main.fileDepth !== undefined && underUnseenFile(tx, session, path, main.fileDepth)
}

export async function planPaths(tx: Transaction, session: BranchSession, nodes: readonly BranchNode[]): Promise<readonly PlannedPath[]> {
  const planned: PlannedPath[] = []
  for (const node of nodes) {
    const path = nodePath(node)
    const main = await readMainState(tx, session, path)
    // Directories and symlinks have no version, so their baseline is empty. A file at this path on main is something
    // the branch has not seen: without a conflict, `mkdir` and `rmdir` would move it to the trash when applied to main.
    // Symlinks never reach main (`decide` skips them), so they do not conflict.
    if (node.kind !== "file" && node.base_version_id === null) {
      const conflict = node.kind !== "symlink" && (main.latest !== null || await blockedByFile(tx, session, node, path, main))
      planned.push({ node, path, conflict, latest: main.latest, same: false })
      continue
    }
    const same = node.op === "put" && node.kind === "file" && main.entry !== undefined && await isSameFile(tx, main.entry, {
      sha256: node.sha256 ?? "", mediaType: node.media_type ?? "", mode: node.mode,
    })
    const conflict = main.latest !== node.base_version_id || await blockedByFile(tx, session, node, path, main)
    // Main already matches the branch, or both sides deleted the path: nothing conflicts.
    const settled = same || (node.op === "delete" && main.latest === null)
    planned.push({ node, path, conflict: conflict && !settled, latest: main.latest, same: settled })
  }
  return planned
}

export function conflictsOf(planned: readonly PlannedPath[]): readonly MergeConflict[] {
  return planned.filter((item) => item.conflict).map((item) => ({
    path: item.node.path, base_version_id: item.node.base_version_id, main_version_id: item.latest,
    branch_version_id: item.node.sha256 === null ? null : overlayEtagValue(item.node.sha256),
  }))
}

export function parsedTargets(request: MergeRequest): readonly ParsedPath[] | undefined {
  return request.paths?.map((path, index) => targetPath(path, `paths[${String(index)}]`))
}

function needsBytes(item: PlannedPath, onConflict: MergeRequest["on_conflict"]): boolean {
  if (item.node.op !== "put" || item.node.kind !== "file" || item.same) return false
  return !item.conflict || onConflict === "keep_branch"
}

function merged(item: PlannedPath, entryId: string, versionId: string, created: boolean): z.infer<typeof MergedPathSchema> {
  return { path: item.node.path, op: created ? "create" : "update", entry_id: entryId, version_id: versionId }
}

/**
 * A merge is judged on the state of the whole tree, not per request: the limit comes from the write transaction, so the
 * node budget does not apply.
 */
const MERGE_BUDGET: SubtreeBudget = { remaining: () => MERGE_SYNC_LIMIT + 1, spend: () => undefined }

export type Preparation = {
  readonly versions: ReadonlyMap<string, PreparedVersion>
  readonly bytes: number
}

async function prepareOne(scoped: Engine, tenantId: string, node: BranchNode, fileName: string): Promise<PreparedVersion> {
  const size = Number(node.size_bytes ?? 0)
  const mediaType = node.media_type ?? "application/octet-stream"
  const sha256 = node.sha256 ?? ""
  // The stored object is not copied: the capture points at it, so multipart uploads of several GiB never pass through
  // process memory. Reclaim must ask `blobStillReferenced`. `prepareVersion` verifies the size while it re-hashes the
  // stream.
  const prepared = node.object_ref !== null
    ? await prepareVersion(scoped, {
      kind: "object", objectRef: node.object_ref, fileName, mediaType, contentLength: size,
      checksumSha256: Buffer.from(sha256, "hex").toString("base64"),
    } satisfies ObjectCaptureInput)
    : await prepareVersion(scoped, {
      kind: "bytes", fileName, mediaType, sha256,
      body: await readCaptureBytes(scoped, tenantId, captureOriginOf(node)),
    } satisfies BytesCaptureInput)
  if (node.mode !== "755") return prepared
  // The mode is stored on this version's capture, where `DeveloperEntry.metadata` reads it.
  return { ...prepared, capture: { ...prepared.capture, meta: { ...prepared.capture.meta, "mirabase.mode": node.mode } } }
}

export async function prepareAll(
  scoped: Engine,
  tenantId: string,
  planned: readonly PlannedPath[],
  onConflict: MergeRequest["on_conflict"],
): Promise<Preparation> {
  const versions = new Map<string, PreparedVersion>()
  let bytes = 0
  try {
    for (const item of planned) {
      if (!needsBytes(item, onConflict)) continue
      versions.set(item.node.path_key, await prepareOne(scoped, tenantId, item.node, item.path.names.at(-1) ?? ""))
      bytes += Number(item.node.size_bytes ?? 0)
    }
  } catch (error) {
    await discardAll(scoped, versions.values())
    throw error
  }
  return { versions, bytes }
}

export async function discardAll(scoped: Engine, versions: Iterable<PreparedVersion>): Promise<void> {
  for (const version of versions) await discardPreparedVersion(scoped, version)
}

type WriteResult = {
  readonly merged: z.infer<typeof MergedPathSchema>[]
  readonly skipped: z.infer<typeof SkippedPathSchema>[]
  readonly proposed: z.infer<typeof ProposedPathSchema>[]
  readonly done: string[]
}

function byDepthDescending(a: PlannedPath, b: PlannedPath): number {
  return b.path.keys.length - a.path.keys.length
}

async function applyDeletes(run: TreeRun, items: readonly PlannedPath[], result: WriteResult): Promise<void> {
  // Deepest first, so a directory is deleted after it is empty. Files that main gained in the meantime are kept: the
  // branch did not delete them.
  for (const item of [...items].sort(byDepthDescending)) {
    const node = await resolvePath(run.tx, run.writer, item.path)
    if (node === undefined) {
      result.done.push(item.node.path_key)
      continue
    }
    if (node.kind === "dir") {
      const children = await run.tx.query(
        "SELECT 1 FROM path_nodes WHERE tenant = $1 AND space_id = $2 AND parent_id = $3 LIMIT 1",
        [run.writer.tenantId, run.writer.spaceId, node.id],
      )
      if (children.rows.length > 0) {
        result.done.push(item.node.path_key)
        continue
      }
    }
    await applyDelete(run, { op: "delete", path: item.path, recursive: false, field: "paths" })
    result.merged.push({ path: item.node.path, op: "delete", ...(node.entry_id === null ? {} : { entry_id: node.entry_id }) })
    result.done.push(item.node.path_key)
  }
}

async function applyPuts(
  session: BranchSession,
  run: TreeRun,
  context: {
    readonly limits: DeveloperApiLimits
    readonly message: string
    readonly preparation: Preparation
    /** Paths (`path_key`) that became proposals. */
    readonly proposed: ReadonlySet<string>
  },
  items: readonly PlannedPath[],
  result: WriteResult,
): Promise<void> {
  const { tx, scoped, auth, writer, policy } = run
  for (const item of items) {
    const prepared = context.preparation.versions.get(item.node.path_key)
    if (prepared === undefined) throw new EngineError("space_busy", 409, "the branch changed during the merge; retry shortly", undefined, true)
    // The branch replaced a directory on main with a file. `applyDeletes` has already applied the whiteouts of the
    // subtree, so the directory should be empty. If main added something to it since, the result is 409: files the
    // caller has not seen are not deleted.
    const occupied = await resolvePath(tx, writer, item.path)
    if (occupied?.kind === "dir") await applyDelete(run, { op: "delete", path: item.path, recursive: false, field: "paths" })
    const main = await readMainState(tx, session, item.path)
    const entry = main.entry === undefined ? undefined
      : await lockEntryWriteTarget(policy, { spaceId: writer.spaceId, entryId: main.entry.id })
    const size = Number(item.node.size_bytes ?? 0)
    if (entry !== undefined && entry.latest_version_id !== null && context.proposed.has(item.node.path_key)) {
      // The baseline is the latest version read after the row lock, as when a `PUT` becomes a proposal. The bytes are
      // stored, so they are charged.
      await chargeSpaceUsage(tx, context.limits, { ...usageScope(run), metric: "storage_bytes", amount: size })
      const receipt = await submitProposal(tx, scoped, auth, {
        policy, spaceId: writer.spaceId, entry, baseVersionId: entry.latest_version_id, title: item.path.names.at(-1) ?? "", prepared,
      })
      result.proposed.push({ path: item.node.path, entry_id: entry.id, proposal_id: receipt.proposal_id })
      result.done.push(item.node.path_key)
      continue
    }
    if (entry !== undefined) assertOwned(run, entry)
    await chargeSpaceUsage(tx, context.limits, { ...usageScope(run), metric: "storage_bytes", amount: size })
    const entryId = await applyPreparedFile({
      tx, scoped, auth, policy, writer, prepared, entry,
      stale: main.node !== undefined && main.entry === undefined ? main.node : undefined,
      path: item.path, field: "paths", spaceId: writer.spaceId,
      capture: captureInputOf(item.node, item.path.names.at(-1) ?? ""),
      authorRef: auth.principal_id,
      // Merged versions report `branch_merge`. Only the branch id is recorded: the name is user text, and the row
      // disappears when the branch is reclaimed.
      lineage: { kind: "branch_merge", branch_id: session.branch.id },
    })
    await tx.query("UPDATE versions SET message = $1 WHERE id = $2", [context.message, prepared.id])
    result.merged.push(merged(item, entryId, prepared.id, main.entry === undefined))
    result.done.push(item.node.path_key)
  }
}

function usageScope(run: TreeRun): BranchScope {
  return { tenantId: run.auth.tenant_id, spaceId: run.writer.spaceId }
}

/**
 * The version is already prepared; this input only feeds the hash of the write identity. The bytes are identified by
 * their digest, so the content is not passed again.
 */
function captureInputOf(node: BranchNode, fileName: string): BytesCaptureInput | ObjectCaptureInput {
  const mediaType = node.media_type ?? "application/octet-stream"
  const sha256 = node.sha256 ?? ""
  return node.object_ref !== null
    ? {
      kind: "object", objectRef: node.object_ref, fileName, mediaType, contentLength: Number(node.size_bytes ?? 0),
      checksumSha256: Buffer.from(sha256, "hex").toString("base64"),
    }
    : { kind: "bytes", body: new Uint8Array(0), fileName, mediaType, sha256 }
}

type Decided = {
  readonly applied: readonly PlannedPath[]
  readonly skipped: z.infer<typeof SkippedPathSchema>[]
  /** Paths removed from the branch without a write to main, because main already matches. */
  readonly settled: string[]
}

export function decide(planned: readonly PlannedPath[], onConflict: MergeRequest["on_conflict"]): Decided {
  const applied: PlannedPath[] = []
  const skipped: z.infer<typeof SkippedPathSchema>[] = []
  const settled: string[] = []
  for (const item of planned) {
    if (item.node.kind === "symlink") skipped.push({ path: item.node.path, reason: "symlink" })
    else if (item.same) {
      skipped.push({ path: item.node.path, reason: "unchanged" })
      settled.push(item.node.path_key)
    } else if (item.conflict && onConflict === "keep_main") skipped.push({ path: item.node.path, reason: "kept_main" })
    else applied.push(item)
  }
  return { applied, skipped, settled }
}

/**
 * A merge writes main, so every path to be written is checked against the write root: one path outside it fails the
 * whole merge with 403 and nothing is written. The check runs in the first pass, before bytes are prepared, and again
 * in the second pass on the re-planned result. Creating a branch and writing in it are not limited by the write root.
 */
export async function assertMergeInWriteRoot(session: BranchSession, items: readonly PlannedPath[]): Promise<void> {
  if (session.writer.writeRoot === undefined) return
  for (const item of items) await assertPathInWriteRoot(session.writer, item.path, "paths")
}

/**
 * An agent in `proposal` mode touching another principal's files: with `handling=proposal` a `put` becomes a proposal
 * and these paths are returned. A `delete`, or a `put` without the preference, is still 403 and the whole merge writes
 * nothing.
 */
export async function assertAgentCanMerge(
  run: TreeRun,
  items: readonly PlannedPath[],
  session: BranchSession,
  proposal: boolean,
): Promise<ReadonlySet<string>> {
  const proposed = new Set<string>()
  if (run.ownerBoundary === undefined) return proposed
  for (const item of items) {
    if (item.node.kind !== "file") continue
    const main = await readMainState(run.tx, session, item.path)
    if (main.entry === undefined || main.entry.owner_actor === run.ownerBoundary) continue
    if (!proposal || item.node.op !== "put") throw proposalRequired()
    proposed.add(item.node.path_key)
  }
  return proposed
}

export type MergeWriteContext = {
  readonly limits: DeveloperApiLimits
  readonly request: Pick<MergeRequest, "message" | "on_conflict">
  readonly preparation: Preparation
  readonly proposal: boolean
}

export type MergeWrites = {
  readonly merged: readonly z.infer<typeof MergedPathSchema>[]
  readonly skipped: readonly z.infer<typeof SkippedPathSchema>[]
  readonly proposed: readonly z.infer<typeof ProposedPathSchema>[]
}

/**
 * Writes main, removes the written paths from the branch and releases their bytes. A synchronous merge calls it once
 * for the whole plan; an async job calls it once per chunk. The caller closes the branch and writes the audit record at
 * the end.
 */
export async function writeMergeItems(session: BranchSession, context: MergeWriteContext, planned: readonly PlannedPath[]): Promise<MergeWrites> {
  const { tx, scoped, auth, writer, policy, scope, branch } = session
  const { limits, request, preparation } = context
  const decided = decide(planned, request.on_conflict)
  const run: TreeRun = {
    tx, scoped, auth, writer, policy, budget: MERGE_BUDGET,
    ownerBoundary: await proposalBoundary(writer, policy),
    prepared: new Set(), deleteBatchId: undefined,
  }
  await assertMergeInWriteRoot(session, decided.applied)
  const proposed = await assertAgentCanMerge(run, decided.applied, session, context.proposal)
  if (proposed.size > 0) {
    await assertProposalRoom(tx, { tenantId: scope.tenantId, spaceId: scope.spaceId, author: proposalAuthor(policy), adding: proposed.size })
  }
  const writes = decided.applied.filter((item) => item.node.kind === "file").length
  await chargeSpaceUsage(tx, limits, { ...scope, metric: "writes", amount: writes })
  const result: WriteResult = { merged: [], skipped: decided.skipped, proposed: [], done: [...decided.settled] }
  await applyDeletes(run, decided.applied.filter((item) => item.node.op === "delete"), result)
  for (const item of decided.applied.filter((candidate) => candidate.node.op === "put" && candidate.node.kind === "dir")) {
    // The branch replaced a file on main with a directory: the file's row is taken by the directory and does not go
    // through `applyDeletes`.
    if ((await resolvePath(tx, writer, item.path))?.kind === "file") {
      await applyDelete(run, { op: "delete", path: item.path, recursive: false, field: "paths" })
    }
    await makeDirectory(writer, item.path, "paths")
    result.merged.push({ path: item.node.path, op: "mkdir" })
    result.done.push(item.node.path_key)
  }
  await applyPuts(session, run, { limits, message: request.message, preparation, proposed }, decided.applied.filter((item) => item.node.op === "put" && item.node.kind === "file"), result)
  const removedBlobs = planned.filter((item) => result.done.includes(item.node.path_key) && item.node.sha256 !== null)
  await deleteNodes(tx, scope.tenantId, branch.id, result.done)
  const unheld: CaptureOriginRow[] = []
  for (const item of removedBlobs) {
    if (!await locationHeld(tx, scope.tenantId, branch.id, item.node)) unheld.push(item.node)
    if (await heldBlob(tx, scope.tenantId, branch.id, item.node.sha256 ?? "") !== undefined) continue
    // The same bytes can be on several paths. They are released once per sha256, not once per removed path.
    if (removedBlobs.find((other) => other.node.sha256 === item.node.sha256) !== item) continue
    await releaseStoredBytes(tx, { ...scope, amount: Number(item.node.size_bytes ?? 0) })
  }
  // A stored object may have become the original of a capture; the sweeper keeps it while the capture uses it.
  await recordReleasedBlobs(tx, scope.tenantId, unheld.filter((blob, index) =>
    unheld.findIndex((other) => other.object_ref === blob.object_ref && other.l0_path === blob.l0_path) === index))
  await notifyBranchChange(session)
  return { merged: result.merged, skipped: result.skipped, proposed: result.proposed }
}

/** Finishes a merge: a full merge closes the branch as `merged` and records `branch.merge`. */
export async function finishMerge(session: BranchSession, fullMerge: boolean): Promise<"active" | "merged"> {
  const { tx, scoped, auth, scope, branch } = session
  const state = fullMerge ? "merged" : "active"
  if (state === "merged") await closeBranch(tx, scope, branch.id, "merged")
  await recordGovernanceEvent(tx, scoped, auth, {
    action: "branch.merge", resourceKind: "branch", resourceId: branch.id, spaceId: scope.spaceId,
  })
  return state
}

async function applyMerge(
  session: BranchSession,
  context: MergeWriteContext & { readonly request: MergeRequest },
  planned: readonly PlannedPath[],
): Promise<MergeResult> {
  const result = await writeMergeItems(session, context, planned)
  const state = await finishMerge(session, context.request.paths === undefined)
  return {
    branch_id: session.branch.id, state,
    merged: result.merged.map((item) => item.path), skipped: result.skipped.map((item) => item.path),
    merged_items: [...result.merged], skipped_items: [...result.skipped],
    ...(result.proposed.length === 0 ? {} : { proposed_items: [...result.proposed] }),
  }
}

function tooLarge(limit = MERGE_SYNC_LIMIT): EngineError {
  return new EngineError("merge_too_large", 409, `a merge is limited to ${String(limit)} paths`, "paths")
}

/** The shape of the stored receipt tells which kind it is: `job_id` exists only when the merge became a job. */
const MergeLedgerSchema = z.union([MergeResultSchema, TreeJobReceiptSchema])

function replayOutcome(body: MergeResult | TreeJobReceipt): MergeOutcome {
  return "job_id" in body ? { kind: "queued", receipt: body } : { kind: "merged", body }
}

type Preflight =
  | { readonly kind: "replay"; readonly body: MergeResult | TreeJobReceipt }
  | { readonly kind: "queued"; readonly receipt: TreeJobReceipt }
  | { readonly kind: "conflict"; readonly conflicts: readonly MergeConflict[] }
  | { readonly kind: "ready"; readonly planned: readonly PlannedPath[] }

export function samePlan(a: readonly PlannedPath[], b: readonly PlannedPath[]): boolean {
  const before = new Map(a.map((item) => [item.node.path_key, item.node.sha256]))
  return a.length === b.length && b.every((item) => before.has(item.node.path_key) && before.get(item.node.path_key) === item.node.sha256)
}

/**
 * Merges a branch into main. `Idempotency-Key` is required: a merge writes main, and a lost response must be safe to
 * retry.
 */
export async function mergeBranch(
  engine: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  command: MergeCommand,
): Promise<MergeOutcome> {
  if (command.idempotencyKey === undefined) {
    throw new EngineError("validation_error", 422, "merge requires Idempotency-Key", "Idempotency-Key")
  }
  const key = parseIdempotencyKey(command.idempotencyKey)
  const scoped = scopeEngine(engine, auth)
  const scope = { tenantId: auth.tenant_id, spaceId: command.spaceId }
  const targets = parsedTargets(command.request)
  const ledger = {
    key, operation: "v2:branches:merge",
    input: {
      space_id: command.spaceId, branch_id: command.branchId, message: command.request.message,
      paths: targets?.map((path) => path.keys.join("/")) ?? null, on_conflict: command.request.on_conflict,
      // The field is added only when the preference is sent, so requests without it still replay against existing
      // ledger keys.
      ...(command.proposal === true ? { handling: "proposal" } : {}),
      ...(command.respondAsync === true ? { respond_async: true } : {}),
    },
  }
  const openInput = { scoped, auth, spaceId: command.spaceId, branchId: command.branchId, access: "trash", ledger, responseSchema: MergeLedgerSchema, limits } as const
  const canQueue = command.respondAsync === true && auth.delegation === undefined

  const preflight = await branchWriteTransaction(scoped, scope, async (tx): Promise<Preflight> => {
    const opened = await openBranchWrite(tx, openInput)
    if (opened.kind === "replay") return opened
    await assertNoMergeInProgress(tx, scope.tenantId, opened.session.branch.id)
    const nodes = await selectNodes(tx, opened.session, targets)
    if (nodes.length > MERGE_SYNC_LIMIT) {
      if (!canQueue) throw tooLarge()
      const receipt = { job_id: await enqueueMerge(opened.session, { limits, command, nodes }) }
      await completeOptionalIdempotentCommand({ tx, decision: opened.decision, status: 202, body: receipt })
      return { kind: "queued", receipt }
    }
    const planned = await planPaths(tx, opened.session, nodes)
    await assertMergeInWriteRoot(opened.session, decide(planned, command.request.on_conflict).applied)
    const conflicts = conflictsOf(planned)
    if (conflicts.length > 0 && command.request.on_conflict === "abort") return { kind: "conflict", conflicts }
    return { kind: "ready", planned }
  })
  if (preflight.kind === "replay") return replayOutcome(preflight.body)
  if (preflight.kind === "queued") {
    wakeTreeJobRunner()
    return preflight
  }
  if (preflight.kind === "conflict") return preflight

  const decidedWrites = decide(preflight.planned, command.request.on_conflict).applied.filter((item) => item.node.kind === "file").length
  await assertTenantUsageRoom(scoped.db, limits, { tenantId: auth.tenant_id, metric: "writes", amount: decidedWrites })
  await assertIngestCapacity(scoped.db, limits, auth.tenant_id)
  const preparation = await prepareAll(scoped, auth.tenant_id, preflight.planned, command.request.on_conflict)
  await assertTenantUsageRoom(scoped.db, limits, { tenantId: auth.tenant_id, metric: "storage_bytes", amount: preparation.bytes })

  let outcome: MergeOutcome | undefined
  try {
    outcome = await branchWriteTransaction(scoped, scope, async (tx): Promise<MergeOutcome> => {
      const opened = await openBranchWrite(tx, openInput)
      if (opened.kind === "replay") return replayOutcome(opened.body)
      const { session, decision } = opened
      await assertNoMergeInProgress(tx, scope.tenantId, session.branch.id)
      const nodes = await selectNodes(tx, session, targets)
      const planned = await planPaths(tx, session, nodes)
      const conflicts = conflictsOf(planned)
      if (conflicts.length > 0 && command.request.on_conflict === "abort") return { kind: "conflict", conflicts }
      if (!samePlan(preflight.planned, planned)) {
        throw new EngineError("space_busy", 409, "the branch changed during the merge; retry shortly", undefined, true)
      }
      const body = await applyMerge(session, { limits, request: command.request, preparation, proposal: command.proposal === true }, planned)
      await completeOptionalIdempotentCommand({ tx, decision, status: 200, body })
      return { kind: "merged", body }
    })
    return outcome
  } finally {
    // Discards unused prepared versions (the second pass found main already matches, or this pass failed).
    // `discardPreparedVersion` checks whether a version was stored.
    await discardAll(scoped, preparation.versions.values())
  }
}

/**
 * Turns a merge above the synchronous limit into a background job. The request transaction runs the checks that can be
 * made synchronously: the branch is active, the path count is within the async limit, the total write quota, and
 * backpressure. The write root and `proposal` checks need per-path planning and run in the job's first phase, which is
 * read-only and fails the job with nothing written. A branch has at most one merge job at a time.
 */
async function enqueueMerge(
  session: BranchSession,
  input: { readonly limits: DeveloperApiLimits; readonly command: MergeCommand; readonly nodes: readonly { readonly op: string; readonly kind: string }[] },
): Promise<string> {
  const { tx, auth, scope, branch } = session
  const { limits, command, nodes } = input
  if (nodes.length > ASYNC_NODE_LIMIT) throw tooLarge(ASYNC_NODE_LIMIT)
  const files = nodes.filter((node) => node.op === "put" && node.kind === "file").length
  await assertTenantUsageRoom(tx, limits, { tenantId: auth.tenant_id, metric: "writes", amount: files })
  await assertIngestCapacity(tx, limits, auth.tenant_id)
  return insertTreeJob(tx, {
    tenantId: scope.tenantId, spaceId: scope.spaceId, kind: "merge", principalId: auth.principal_id, keyId: auth.api_key?.key_id,
    branchId: branch.id, totalCount: nodes.length, viaMcp: requestViaMcp(auth),
    request: {
      message: command.request.message, on_conflict: command.request.on_conflict, proposal: command.proposal === true,
      ...(command.request.paths === undefined ? {} : { paths: command.request.paths }),
    },
  })
}
