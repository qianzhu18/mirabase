import type { Transaction } from "@mirabase/database"
import { z } from "zod"

import { discardBranchBlob, putBranchBlob } from "../../branches/blobs.js"
import { overlayEtagValue, resolveEffective, type Effective, type ResolvedPath } from "../../branches/resolve.js"
import { heldBlob } from "../../branches/store.js"
import { effectiveSubtree, rebase, samePath, type SubtreeItem } from "../../branches/tree.js"
import type { DeveloperApiLimits } from "../../developer-api/config.js"
import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import type { CaptureOriginRow } from "../../entries/capture-origin.js"
import { isSameOrInside, type ParsedPath } from "../../paths/normalize.js"
import { createSubtreeBudget, pathConflict, pathNotFound, type SubtreeBudget } from "../../paths/store.js"
import { hashBytes } from "../../processing/lineage-hash.js"
import type { AuthContext } from "../../access/auth/index.js"
import { applyEdits, type FileEdit } from "../file-edits.js"
import { assertPreconditions, baselineMoved } from "../file-precondition.js"
import {
  FILE_PUT_MAX_BYTES, readEditableText, baselineMediaType, type FileLedger, type FilePreconditions, type PatchBaseline,
} from "../file-write.js"
import { completeOptionalIdempotentCommand } from "../../requests/idempotency.js"
import { targetPath } from "../tree-operations.js"
import { assertTenantUsageRoom } from "../usage-counters.js"
import { scopeEngine } from "../../access/tenant-scope.js"
import {
  assertRoom, baseOf, chargeBlob, ensureParents, fileNodeWrite, mainBlobFacts, nodeBlob, notADirectory, readMainFile, releaseBlob, writeNode,
  type BlobFacts,
} from "./nodes.js"
import { branchWriteTransaction, openBranchWrite, type BranchSession } from "./session.js"

/**
 * The `branch` path of `files`, `files/batch`, `tree/operations` and `uploads`. Bytes do not enter versions or captures
 * and no job is queued: branch content is not parsed, indexed or distilled until it is merged.
 *
 * `writes` is not charged here, because an editor saves and renames many times per change; it is charged per path at
 * merge. The token bucket still limits the request rate, and bytes count toward `storage_bytes`.
 */
export const BranchFileWriteSchema = z.object({
  branch_id: z.string(),
  path: z.string(),
  sha256: z.string(),
  size: z.number().int().nonnegative(),
  media_type: z.string(),
  mode: z.string(),
  etag: z.string(),
  /**
   * Same as `version_id` in change events, which is the ETag without quotes. Callers use it to recognize their own
   * writes.
   */
  version_id: z.string(),
  created: z.boolean(),
  changed: z.boolean(),
}).strict()

export type BranchFileWrite = Readonly<z.infer<typeof BranchFileWriteSchema>>

export const BranchFileDeletionSchema = z.object({ branch_id: z.string(), path: z.string(), deleted: z.literal(true) }).strict()

export type BranchFileDeletion = Readonly<z.infer<typeof BranchFileDeletionSchema>>

/**
 * Runs when the node is written, inside the same transaction. The claim in the upload ledger must commit together with
 * the node.
 */
export type BranchCommitHook = (tx: Transaction, write: BranchFileWrite) => Promise<void>

export function branchWriteStatus(write: BranchFileWrite): 200 | 201 {
  return write.created ? 201 : 200
}

export type BranchFileTarget = {
  readonly spaceId: string
  readonly branchId: string
  readonly path: ParsedPath
  readonly field: string
  readonly preconditions: FilePreconditions
  readonly ledger: FileLedger
}

/** Returns the value inside the quotes, compared against `If-Match`, or undefined when there is no file. */
async function effectiveEtag(session: BranchSession, target: Effective, field: string): Promise<string | undefined> {
  if (target.source === "overlay") return target.node.sha256 === null ? undefined : overlayEtagValue(target.node.sha256)
  if (target.source === "main" && target.node.entry_id !== null) {
    return (await readMainFile(session.tx, session.scope.tenantId, target.node.entry_id, field)).version_id
  }
  return undefined
}

function effectiveFile(resolved: ResolvedPath, field: string): void {
  if (resolved.blockedAt !== undefined) throw notADirectory(field)
  if (resolved.target.kind === "dir") throw pathConflict(field)
}

type NodePlan = BranchFileTarget & {
  readonly sha256: string
  readonly size: number
  readonly mediaType: string
  readonly mode: string | undefined
  /** Baseline of a patch: the ETag read outside the transaction must still hold inside it. */
  readonly baselineEtag?: string
  readonly onCommit?: BranchCommitHook
}

/** Thrown by the first pass when bytes must be stored: roll back and store them outside the transaction. */
const BLOB_REQUIRED = Symbol("branch-blob-required")

async function commitNode(
  scoped: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  plan: NodePlan,
  stored?: CaptureOriginRow,
): Promise<BranchFileWrite> {
  const scope = { tenantId: auth.tenant_id, spaceId: plan.spaceId }
  return branchWriteTransaction(scoped, scope, async (tx): Promise<BranchFileWrite> => {
    const opened = await openBranchWrite(tx, {
      scoped, auth, spaceId: plan.spaceId, branchId: plan.branchId, access: "write", ledger: plan.ledger,
      responseSchema: BranchFileWriteSchema, limits,
    })
    if (opened.kind === "replay") return opened.body
    const { session, decision } = opened
    const resolved = await resolveEffective(tx, scope, plan.branchId, plan.path)
    effectiveFile(resolved, plan.field)
    const { target } = resolved
    const etag = await effectiveEtag(session, target, plan.field)
    assertPreconditions(etag, plan.preconditions)
    if (plan.baselineEtag !== undefined && etag !== plan.baselineEtag) throw baselineMoved(etag)
    const previous = target.source === "overlay" ? target.node : undefined
    const mode = plan.mode ?? previous?.mode ?? "644"
    const unchanged = previous?.sha256 === plan.sha256 && previous.media_type === plan.mediaType && previous.mode === mode
    const body: BranchFileWrite = {
      branch_id: plan.branchId, path: previous?.path ?? plan.path.display, sha256: plan.sha256, size: plan.size,
      media_type: plan.mediaType, mode, etag: `"${overlayEtagValue(plan.sha256)}"`, version_id: overlayEtagValue(plan.sha256),
      created: target.source === "absent", changed: !unchanged,
    }
    if (!unchanged) {
      // Bytes that are already stored take precedence: the ledger and rollback rely on them. `held` only saves the
      // write to storage.
      const origin: CaptureOriginRow | undefined = stored ?? await heldBlob(tx, scope.tenantId, plan.branchId, plan.sha256)
      if (origin === undefined) throw BLOB_REQUIRED
      await ensureParents(session, plan.path, resolved, plan.field)
      if (target.source === "absent" && target.whiteout === undefined || target.source === "main") await assertRoom(session, 1)
      await chargeBlob(session, limits, { sha256: plan.sha256, size: plan.size })
      await writeNode(session, fileNodeWrite({
        path: plan.path,
        blob: { l0_path: origin.l0_path, object_ref: origin.object_ref, sha256: plan.sha256, size: plan.size, mediaType: plan.mediaType, mode },
        base: await baseOf(session, resolved),
      }))
      if (previous !== undefined) await releaseBlob(session, { ...previous, size: previous.size_bytes })
    }
    await plan.onCommit?.(tx, body)
    await completeOptionalIdempotentCommand({ tx, decision, status: branchWriteStatus(body), body })
    return body
  })
}

async function writeBytes(
  scoped: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  plan: NodePlan,
  bytes: Uint8Array,
): Promise<BranchFileWrite> {
  await assertTenantUsageRoom(scoped.db, limits, { tenantId: auth.tenant_id, metric: "storage_bytes", amount: plan.size })
  try {
    return await commitNode(scoped, auth, limits, plan)
  } catch (error) {
    if (error !== BLOB_REQUIRED) throw error
  }
  const stored = await putBranchBlob(scoped, { branchId: plan.branchId, sha256: plan.sha256, body: bytes, mediaType: plan.mediaType })
  try {
    return await commitNode(scoped, auth, limits, plan, stored)
  } finally {
    // On success the node points at these bytes, and the check below asks the database before deleting. They are unused
    // when the transaction fails, the second pass finds the content unchanged, or the request is replayed.
    await discardBranchBlob(scoped, stored)
  }
}

export type PutBranchFileCommand = BranchFileTarget & {
  readonly bytes: Uint8Array
  readonly mediaType: string
  readonly sha256: string
  readonly mode: string | undefined
}

export function putBranchFile(
  engine: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  command: PutBranchFileCommand,
): Promise<BranchFileWrite> {
  return writeBytes(scopeEngine(engine, auth), auth, limits, {
    ...command, size: command.bytes.byteLength,
  }, command.bytes)
}

export type UploadedBranchFileCommand = BranchFileTarget & {
  readonly objectRef: string
  readonly sha256: string
  readonly size: number
  readonly mediaType: string
  readonly mode: string | undefined
  readonly onCommit: BranchCommitHook
}

/**
 * Commits a multipart upload. The object is already in the object store and the node points at it, so there is no
 * `BLOB_REQUIRED` pass.
 */
export async function commitUploadedBranchFile(
  engine: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  command: UploadedBranchFileCommand,
): Promise<BranchFileWrite> {
  const scoped = scopeEngine(engine, auth)
  await assertTenantUsageRoom(scoped.db, limits, { tenantId: auth.tenant_id, metric: "storage_bytes", amount: command.size })
  return commitNode(scoped, auth, limits, command, { l0_path: null, object_ref: command.objectRef })
}

/**
 * Runs the checks without writing, for the same reason as `preflightFileWrite`: a write that will be rejected should
 * fail before the parts are assembled.
 */
export async function preflightBranchWrite(engine: Engine, auth: AuthContext, limits: DeveloperApiLimits, target: BranchFileTarget): Promise<void> {
  const scoped = scopeEngine(engine, auth)
  const scope = { tenantId: auth.tenant_id, spaceId: target.spaceId }
  await branchWriteTransaction(scoped, scope, async (tx) => {
    const opened = await openBranchWrite(tx, {
      scoped, auth, spaceId: target.spaceId, branchId: target.branchId, access: "write", ledger: target.ledger,
      responseSchema: BranchFileWriteSchema, limits,
    })
    if (opened.kind === "replay") return
    const resolved = await resolveEffective(tx, scope, target.branchId, target.path)
    effectiveFile(resolved, target.field)
    assertPreconditions(await effectiveEtag(opened.session, resolved.target, target.field), target.preconditions)
  })
}

type PatchRead =
  | { readonly kind: "replay"; readonly body: BranchFileWrite }
  | { readonly kind: "ready"; readonly etag: string; readonly baseline: PatchBaseline; readonly mode: string | undefined }

async function readPatchBaseline(scoped: Engine, auth: AuthContext, limits: DeveloperApiLimits, target: BranchFileTarget): Promise<PatchRead> {
  const scope = { tenantId: auth.tenant_id, spaceId: target.spaceId }
  return branchWriteTransaction(scoped, scope, async (tx): Promise<PatchRead> => {
    const opened = await openBranchWrite(tx, {
      scoped, auth, spaceId: target.spaceId, branchId: target.branchId, access: "write", ledger: target.ledger,
      responseSchema: BranchFileWriteSchema, limits,
    })
    if (opened.kind === "replay") return opened
    const resolved = await resolveEffective(tx, scope, target.branchId, target.path)
    const { target: effective } = resolved
    if (effective.source === "overlay" && effective.kind === "file") {
      const blob = nodeBlob(effective.node)
      assertPreconditions(overlayEtagValue(blob.sha256), target.preconditions)
      return {
        kind: "ready", etag: overlayEtagValue(blob.sha256), mode: blob.mode,
        baseline: {
          versionId: overlayEtagValue(blob.sha256), kind: "file",
          origin: { l0_path: blob.l0_path, object_ref: blob.object_ref },
          meta: { mime: blob.mediaType, size: blob.size, filename: target.path.names.at(-1) ?? "" },
        },
      }
    }
    if (effective.source !== "main" || effective.node.entry_id === null) throw pathNotFound(target.field)
    const file = await readMainFile(tx, scope.tenantId, effective.node.entry_id, target.field)
    assertPreconditions(file.version_id, target.preconditions)
    return {
      kind: "ready", etag: file.version_id, mode: undefined,
      baseline: {
        versionId: file.version_id, kind: file.kind, origin: { l0_path: file.l0_path, object_ref: file.object_ref }, meta: file.meta,
      },
    }
  })
}

export type PatchBranchFileCommand = BranchFileTarget & { readonly edits: readonly FileEdit[] }

/**
 * Follows the same sequence as `patchFile` on main: read, modify and store bytes outside the transaction, verify the
 * baseline inside it, and retry once if it changed.
 */
export async function patchBranchFile(
  engine: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  command: PatchBranchFileCommand,
): Promise<BranchFileWrite> {
  const scoped = scopeEngine(engine, auth)
  for (let attempt = 1; ; attempt += 1) {
    const read = await readPatchBaseline(scoped, auth, limits, command)
    if (read.kind === "replay") return read.body
    const text = await readEditableText(scoped, auth.tenant_id, read.baseline, command.path.names.at(-1) ?? "")
    const edited = Buffer.from(applyEdits(text, command.edits, FILE_PUT_MAX_BYTES), "utf8")
    if (edited.byteLength > FILE_PUT_MAX_BYTES) throw new EngineError("payload_too_large", 413, "the edited file would be too large", "edits")
    try {
      return await writeBytes(scoped, auth, limits, {
        ...command, sha256: hashBytes(edited), size: edited.byteLength, mediaType: baselineMediaType(read.baseline),
        mode: read.mode, baselineEtag: read.etag,
      }, edited)
    } catch (error) {
      const moved = error instanceof EngineError && error.code === "precondition_failed"
      if (attempt >= 2 || command.preconditions.ifMatch !== undefined || !moved) throw error
    }
  }
}

/** `DELETE files?branch=`: writes a whiteout row. Main is untouched; the path is hidden on read. */
export async function deleteBranchFile(
  engine: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  command: BranchFileTarget,
): Promise<BranchFileDeletion> {
  const scoped = scopeEngine(engine, auth)
  const scope = { tenantId: auth.tenant_id, spaceId: command.spaceId }
  return branchWriteTransaction(scoped, scope, async (tx): Promise<BranchFileDeletion> => {
    const opened = await openBranchWrite(tx, {
      scoped, auth, spaceId: command.spaceId, branchId: command.branchId, access: "trash", ledger: command.ledger,
      responseSchema: BranchFileDeletionSchema, limits,
    })
    if (opened.kind === "replay") return opened.body
    const { session, decision } = opened
    const resolved = await resolveEffective(tx, scope, command.branchId, command.path)
    const { target } = resolved
    if (target.kind === undefined || target.kind === "dir") throw pathNotFound(command.field)
    assertPreconditions(await effectiveEtag(session, target, command.field), command.preconditions)
    await hideNode(session, { path: command.path, target })
    const body: BranchFileDeletion = { branch_id: command.branchId, path: command.path.display, deleted: true }
    await completeOptionalIdempotentCommand({ tx, decision, status: 200, body })
    return body
  })
}

async function hideNode(
  session: BranchSession,
  input: { readonly path: ParsedPath; readonly target: Effective },
): Promise<void> {
  const { path, target } = input
  const display = target.source === "overlay" ? target.node.path : path.display
  const kind = target.kind ?? "file"
  if (target.source === "main") await assertRoom(session, 1)
  await writeNode(session, {
    path, display, op: "delete", kind, mode: null,
    ...await baseOf(session, await resolveEffective(session.tx, session.scope, session.branch.id, path)),
  })
  if (target.source === "overlay") await releaseBlob(session, { ...target.node, size: target.node.size_bytes })
}

const PathSchema = z.string().min(1)

export const BranchTreeOperationsRequestSchema = z.object({
  operations: z.array(z.discriminatedUnion("op", [
    z.object({ op: z.literal("mkdir"), path: PathSchema }).strict(),
    z.object({ op: z.literal("move"), from: PathSchema, to: PathSchema }).strict(),
    z.object({ op: z.literal("delete"), path: PathSchema, recursive: z.boolean().default(false) }).strict(),
    z.object({ op: z.literal("symlink"), path: PathSchema, target: z.string().min(1).max(4096) }).strict(),
    z.object({ op: z.literal("chmod"), path: PathSchema, mode: z.enum(["644", "755"]) }).strict(),
  ])).min(1).max(200),
}).strict()

export type BranchTreeOperationsRequest = z.infer<typeof BranchTreeOperationsRequestSchema>

export const BranchTreeResponseSchema = z.object({}).strict()

async function moveItem(
  session: BranchSession,
  limits: DeveloperApiLimits,
  item: { readonly from: ParsedPath; readonly to: ParsedPath; readonly source: Effective | SubtreeItem },
): Promise<void> {
  const { from, to, source } = item
  const scope = session.scope
  const resolvedTo = await resolveEffective(session.tx, scope, session.branch.id, to)
  const base = await baseOf(session, resolvedTo)
  const overlay = "overlay" in source ? source.overlay : "source" in source && source.source === "overlay" ? source.node : undefined
  const mainEntry = "main" in source ? source.main?.entry_id ?? null
    : "source" in source && source.source === "main" ? source.node.entry_id : null
  if (resolvedTo.target.source === "absent" && resolvedTo.target.whiteout === undefined) await assertRoom(session, 1)
  if (overlay !== undefined && overlay.kind === "symlink") {
    await writeNode(session, { path: to, display: to.display, op: "put", kind: "symlink", mode: overlay.mode, linkTarget: overlay.link_target, ...base })
  } else if (overlay !== undefined && overlay.kind === "file") {
    await writeNode(session, fileNodeWrite({ path: to, blob: nodeBlob(overlay), base }))
  } else if (mainEntry !== null) {
    const file = await readMainFile(session.tx, scope.tenantId, mainEntry, "from")
    const blob = await mainBlobFacts(session.scoped, scope.tenantId, file)
    await chargeBlob(session, limits, { sha256: blob.sha256, size: blob.size })
    await writeNode(session, fileNodeWrite({ path: to, blob, base }))
  } else {
    await writeNode(session, { path: to, display: to.display, op: "put", kind: "dir", mode: null, ...base })
  }
  const resolvedFrom = await resolveEffective(session.tx, scope, session.branch.id, from)
  if (resolvedFrom.target.source === "main") await assertRoom(session, 1)
  // The kind comes from the source: once the parent of a subtree is hidden, the path resolves as absent, and a
  // subdirectory recorded as a file would not be removed by the merge.
  await writeNode(session, {
    path: from, display: from.display, op: "delete", kind: source.kind ?? "file", mode: null, ...await baseOf(session, resolvedFrom),
  })
}

type MoveOperation = {
  readonly from: ParsedPath
  readonly to: ParsedPath
  readonly fromField: string
  readonly toField: string
}

async function applyMove(session: BranchSession, limits: DeveloperApiLimits, budget: SubtreeBudget, operation: MoveOperation): Promise<void> {
  const { from, to, fromField, toField } = operation
  const { tx, scope, branch } = session
  const source = await resolveEffective(tx, scope, branch.id, from)
  if (source.target.source === "absent") throw pathNotFound(fromField)
  // A case-only rename has the same branch key, so the node is unchanged. A merge does not change display names; rename
  // through `tree/operations` on main.
  if (samePath(from, to)) return
  if (to.keys.length > from.keys.length && isSameOrInside(to, from)) {
    throw new EngineError("move_into_descendant", 409, "a directory cannot move inside itself", toField)
  }
  const destination = await resolveEffective(tx, scope, branch.id, to)
  if (destination.target.source !== "absent") throw pathConflict(toField)
  await ensureParents(session, to, destination, toField)
  const subtree = source.target.kind === "dir"
    ? await effectiveSubtree(tx, scope, branch.id, { base: from, resolved: source, limit: budget.remaining("move") })
    : []
  budget.spend("move", subtree.length + 1, fromField)
  await moveItem(session, limits, { from, to, source: source.target })
  for (const item of subtree) {
    await moveItem(session, limits, { from: item.path, to: rebase(item.path, from, to), source: item })
  }
}

async function applyDelete(session: BranchSession, budget: SubtreeBudget, operation: {
  readonly path: ParsedPath
  readonly recursive: boolean
  readonly field: string
}): Promise<void> {
  const { path, recursive, field } = operation
  const { tx, scope, branch } = session
  const resolved = await resolveEffective(tx, scope, branch.id, path)
  if (resolved.target.source === "absent") throw pathNotFound(field)
  const subtree = resolved.target.kind === "dir"
    ? await effectiveSubtree(tx, scope, branch.id, { base: path, resolved, limit: recursive ? budget.remaining("delete") : 1 })
    : []
  if (!recursive && subtree.length > 0) {
    throw new EngineError("directory_not_empty", 409, "set recursive to delete a directory that has contents", field)
  }
  budget.spend("delete", subtree.length + 1, field)
  // Deepest first: a directory's whiteout is written after those of the files under it. Otherwise the directory already
  // hides the lower paths and their base cannot be resolved.
  for (const item of [...subtree].reverse()) {
    const inner = await resolveEffective(tx, scope, branch.id, item.path)
    await hideNode(session, { path: item.path, target: inner.target })
  }
  await hideNode(session, { path, target: resolved.target })
}

function invalidBranchOperation(field: string): EngineError {
  return new EngineError("validation_error", 422, "this path is not a file", field)
}

async function applyChmod(session: BranchSession, limits: DeveloperApiLimits, operation: {
  readonly path: ParsedPath
  readonly mode: string
  readonly field: string
}): Promise<void> {
  const { path, mode, field } = operation
  const resolved = await resolveEffective(session.tx, session.scope, session.branch.id, path)
  const { target } = resolved
  if (target.source === "absent") throw pathNotFound(field)
  if (target.kind !== "file") throw invalidBranchOperation(field)
  const base = await baseOf(session, resolved)
  if (target.source === "overlay") {
    await writeNode(session, fileNodeWrite({ path, blob: { ...nodeBlob(target.node), mode }, base }))
    return
  }
  if (target.node.entry_id === null) throw invalidBranchOperation(field)
  const file = await readMainFile(session.tx, session.scope.tenantId, target.node.entry_id, field)
  const blob: BlobFacts = { ...await mainBlobFacts(session.scoped, session.scope.tenantId, file), mode }
  await assertRoom(session, 1)
  await chargeBlob(session, limits, { sha256: blob.sha256, size: blob.size })
  await writeNode(session, fileNodeWrite({ path, blob, base }))
}

async function applySymlink(session: BranchSession, operation: {
  readonly path: ParsedPath
  readonly target: string
  readonly field: string
}): Promise<void> {
  const { path, target: linkTarget, field } = operation
  const resolved = await resolveEffective(session.tx, session.scope, session.branch.id, path)
  if (resolved.target.source !== "absent") throw pathConflict(field)
  await ensureParents(session, path, resolved, field)
  if (resolved.target.whiteout === undefined) await assertRoom(session, 1)
  await writeNode(session, {
    path, display: path.display, op: "put", kind: "symlink", mode: null, linkTarget, ...await baseOf(session, resolved),
  })
}

async function applyMkdir(session: BranchSession, path: ParsedPath, field: string): Promise<void> {
  const resolved = await resolveEffective(session.tx, session.scope, session.branch.id, path)
  if (resolved.target.kind === "dir") return
  if (resolved.target.source !== "absent") throw pathConflict(field)
  await ensureParents(session, path, resolved, field)
  if (resolved.target.whiteout === undefined) await assertRoom(session, 1)
  await writeNode(session, { path, display: path.display, op: "put", kind: "dir", mode: null, baseEntryId: null, baseVersionId: null })
}

export type BranchTreeCommand = {
  readonly spaceId: string
  readonly branchId: string
  readonly request: BranchTreeOperationsRequest
  readonly idempotencyKey: string | undefined
}

function planOperation(operation: BranchTreeOperationsRequest["operations"][number], index: number) {
  const field = `operations[${String(index)}]`
  switch (operation.op) {
    case "mkdir": return { ...operation, path: targetPath(operation.path, `${field}.path`), field: `${field}.path` }
    case "delete": return { ...operation, path: targetPath(operation.path, `${field}.path`), field: `${field}.path` }
    case "symlink": return { ...operation, path: targetPath(operation.path, `${field}.path`), field: `${field}.path` }
    case "chmod": return { ...operation, path: targetPath(operation.path, `${field}.path`), field: `${field}.path` }
    case "move":
      return {
        op: "move" as const,
        from: targetPath(operation.from, `${field}.from`),
        to: targetPath(operation.to, `${field}.to`),
        fromField: `${field}.from`,
        toField: `${field}.to`,
      }
  }
}

/**
 * All operations succeed or none take effect, as with `tree/operations` on main. `restore` is not supported here: a
 * branch goes back in time through checkpoints.
 */
export async function applyBranchTreeOperations(
  engine: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  command: BranchTreeCommand,
): Promise<z.infer<typeof BranchTreeResponseSchema>> {
  const scoped = scopeEngine(engine, auth)
  const plan = command.request.operations.map(planOperation)
  const scope = { tenantId: auth.tenant_id, spaceId: command.spaceId }
  return branchWriteTransaction(scoped, scope, async (tx) => {
    const opened = await openBranchWrite(tx, {
      scoped, auth, spaceId: command.spaceId, branchId: command.branchId, access: "trash",
      ledger: {
        key: command.idempotencyKey, operation: "v2:branches:tree",
        input: { space_id: command.spaceId, branch_id: command.branchId, operations: command.request.operations },
      },
      responseSchema: BranchTreeResponseSchema, limits,
    })
    if (opened.kind === "replay") return opened.body
    const { session, decision } = opened
    const budget = createSubtreeBudget()
    for (const operation of plan) {
      switch (operation.op) {
        case "mkdir": await applyMkdir(session, operation.path, operation.field); break
        case "move": await applyMove(session, limits, budget, operation); break
        case "delete": await applyDelete(session, budget, operation); break
        case "symlink": await applySymlink(session, operation); break
        case "chmod": await applyChmod(session, limits, operation); break
      }
    }
    await completeOptionalIdempotentCommand({ tx, decision, status: 200, body: {} })
    return {}
  })
}
