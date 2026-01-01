import type { Transaction } from "@mirabase/database"
import { z } from "zod"

import {
  activeNameTaken, assertBranchActive, branchBlobs, branchNotActive, branchNotFound, checkpointNodeCount, closeBranch, copyBranchObjects, copyNodesInto,
  countActiveBranches, countCheckpoints, countNodes, currentChangeSeq, heldBytes, insertBranch, insertCheckpoint, locationHeld, lockBranch,
  patchBranch, readBranchWithDrift, readCheckpoint, recordReleasedBlobs, replaceNodesFromCheckpoint, type BranchCheckpointRow, type BranchListRow, type BranchRow, type BranchScope,
} from "../../branches/store.js"
import type { DeveloperApiLimits } from "../../developer-api/config.js"
import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import type { CaptureOriginRow } from "../../entries/capture-origin.js"
import { beginEntryWriteAuthority } from "../../entries/entry-write-authority.js"
import { newId } from "../../ids.js"
import { openPathWriter } from "../../paths/store.js"
import { entryWriteActor } from "../../entries/authorized-entry-writes.js"
import { recordGovernanceEvent } from "../../access/access-events.js"
import type { AuthContext } from "../../access/auth/index.js"
import { beginOptionalIdempotentCommand, completeOptionalIdempotentCommand } from "../../requests/idempotency.js"
import { scopeEngine } from "../../access/tenant-scope.js"
import { assertTenantUsageRoom, chargeSpaceUsage, releaseStoredBytes } from "../usage-counters.js"
import { branchTooLarge, branchWriteTransaction, notifyBranchChange, openBranchWrite } from "./session.js"

/**
 * Branch create, update and delete, checkpoints and rollback. Node writes are in `file-ops.ts` and merges in
 * `merge.ts`.
 */

const NameSchema = z.string().min(1).max(255).regex(/^[^\p{Cc}]+$/u, "name cannot contain control characters")

export const MAX_BRANCH_TTL_DAYS = 365

const TtlSchema = z.number().int().min(1).max(MAX_BRANCH_TTL_DAYS)

export const CreateBranchRequestSchema = z.object({
  name: NameSchema,
  from: z.string().min(1).max(256).optional(),
  checkpoint_id: z.string().min(1).max(256).optional(),
  ttl_days: TtlSchema.optional(),
}).strict()

export const UpdateBranchRequestSchema = z.object({
  name: NameSchema.optional(),
  ttl_days: TtlSchema.optional(),
}).strict().refine((body) => body.name !== undefined || body.ttl_days !== undefined, "name or ttl_days is required")

/** An overlay manifest has one record per file; a workspace with some ten thousand changes needs several MiB. */
const GIT_STATE_MAX_BYTES = 4 * 1024 * 1024

/**
 * The keys of `git` are interpreted by the CLI. The server stores and returns them unchanged and checks only the size
 * and that `remote_url` has no credentials.
 */
const GitStateSchema = z.record(z.string(), z.unknown())
  .refine((git) => Buffer.byteLength(JSON.stringify(git), "utf8") <= GIT_STATE_MAX_BYTES, "git is too large")

export const CreateCheckpointRequestSchema = z.object({
  name: NameSchema,
  git: GitStateSchema.optional(),
}).strict()

export const RollbackRequestSchema = z.object({ checkpoint_id: z.string().min(1).max(256) }).strict()

export const DeveloperBranchSchema = z.object({
  id: z.string(),
  space_id: z.string(),
  name: z.string(),
  state: z.enum(["active", "merged", "abandoned"]),
  parent_branch_id: z.string().optional(),
  base_change_seq: z.number().int(),
  main_changed_paths: z.number().int(),
  created_by: z.string(),
  ttl_days: z.number().int(),
  expires_at: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
}).strict()

export type DeveloperBranch = Readonly<z.infer<typeof DeveloperBranchSchema>>

export const DeveloperCheckpointSchema = z.object({
  id: z.string(),
  branch_id: z.string(),
  name: z.string(),
  git: GitStateSchema.optional(),
  node_count: z.number().int(),
  created_by: z.string(),
  created_at: z.string(),
}).strict()

export type DeveloperCheckpoint = Readonly<z.infer<typeof DeveloperCheckpointSchema>>

export function developerBranch(row: BranchListRow): DeveloperBranch {
  return {
    id: row.id,
    space_id: row.space_id,
    name: row.name,
    // An expired branch that the sweeper has not reached yet already rejects writes, so it is reported as abandoned.
    state: row.state === "active" && row.expired ? "abandoned" : row.state,
    ...(row.parent_branch_id === null ? {} : { parent_branch_id: row.parent_branch_id }),
    base_change_seq: Number(row.base_change_seq),
    main_changed_paths: row.main_changed_paths,
    created_by: row.created_by,
    ttl_days: row.ttl_days,
    expires_at: row.expires_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

export function developerCheckpoint(row: BranchCheckpointRow): DeveloperCheckpoint {
  const git = row.git === null ? undefined : GitStateSchema.parse(row.git)
  return {
    id: row.id, branch_id: row.branch_id, name: row.name, ...(git === undefined ? {} : { git }),
    node_count: row.node_count, created_by: row.created_by, created_at: row.created_at,
  }
}

function nameTaken(field: string): EngineError {
  return new EngineError("branch_name_taken", 409, "another active branch in this Space has this name", field)
}

function checkpointNotFound(): EngineError {
  return new EngineError("checkpoint_not_found", 404, "Checkpoint not found", "checkpoint_id")
}

/**
 * Reads a checkpoint that belongs to a branch in this Space. An id from another Space returns the same 404 as a missing
 * one.
 */
async function requireCheckpointIn(tx: Transaction, scope: BranchScope, checkpointId: string): Promise<BranchCheckpointRow & { readonly branch: BranchRow }> {
  const checkpoint = await readCheckpoint(tx, scope.tenantId, checkpointId)
  if (checkpoint === undefined) throw checkpointNotFound()
  const rows = await tx.query("SELECT 1 FROM branches WHERE tenant = $1 AND space_id = $2 AND id = $3", [scope.tenantId, scope.spaceId, checkpoint.branch_id])
  if (rows.rows.length === 0) throw checkpointNotFound()
  return { ...checkpoint, branch: await lockBranch(tx, scope, checkpoint.branch_id) }
}

type CreateCommand = {
  readonly spaceId: string
  readonly name: string
  readonly from: string | undefined
  readonly checkpointId: string | undefined
  readonly ttlDays: number | undefined
  readonly idempotencyKey: string | undefined
}

type CopySource = { readonly parent: BranchRow; readonly copy: Parameters<typeof copyNodesInto>[1]["source"]; readonly nodes: number }

async function resolveCopySource(tx: Transaction, scope: BranchScope, command: CreateCommand): Promise<CopySource | undefined> {
  if (command.checkpointId !== undefined) {
    const checkpoint = await requireCheckpointIn(tx, scope, command.checkpointId)
    if (command.from !== undefined && checkpoint.branch_id !== command.from) throw checkpointNotFound()
    assertBranchActive(checkpoint.branch)
    return {
      parent: checkpoint.branch,
      copy: { kind: "checkpoint", checkpointId: checkpoint.id },
      nodes: await checkpointNodeCount(tx, scope.tenantId, checkpoint.id),
    }
  }
  if (command.from === undefined) return undefined
  const parent = await lockBranch(tx, scope, command.from)
  // A branch in a terminal state can be reclaimed at any time, so no new row may reference its bytes.
  assertBranchActive(parent)
  return {
    parent, copy: { kind: "branch", branchId: parent.id }, nodes: await countNodes(tx, scope.tenantId, parent.id),
  }
}

export async function createBranch(
  engine: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  command: CreateCommand,
): Promise<DeveloperBranch> {
  const scoped = scopeEngine(engine, auth)
  const scope = { tenantId: auth.tenant_id, spaceId: command.spaceId }
  const ttlDays = command.ttlDays ?? limits.branchTtlDays
  return branchWriteTransaction(scoped, scope, async (tx): Promise<DeveloperBranch> => {
    const policy = await beginEntryWriteAuthority(tx, scoped, entryWriteActor(auth), "write")
    await openPathWriter(policy, command.spaceId)
    const decision = await beginOptionalIdempotentCommand(tx, {
      auth, key: command.idempotencyKey, operation: "v2:branches:create",
      input: { space_id: command.spaceId, name: command.name, from: command.from ?? null, checkpoint_id: command.checkpointId ?? null, ttl_days: ttlDays },
      responseSchema: DeveloperBranchSchema,
    })
    if (decision?.kind === "replay") return decision.body
    if (await countActiveBranches(tx, scope) >= limits.spaceActiveBranches) {
      throw new EngineError("branch_limit_reached", 409, `a Space holds at most ${String(limits.spaceActiveBranches)} active branches`)
    }
    if (await activeNameTaken(tx, scope, command.name)) throw nameTaken("name")
    const source = await resolveCopySource(tx, scope, command)
    if (source !== undefined && source.nodes > limits.branchPaths) throw branchTooLarge(limits.branchPaths)
    const id = newId("brn")
    await insertBranch(tx, scope, {
      id, name: command.name, parentBranchId: source?.parent.id ?? null,
      // A child branch's nodes carry the parent's baseline, so drift is measured from the same point.
      baseChangeSeq: source?.parent.base_change_seq ?? await currentChangeSeq(tx, scope),
      createdBy: auth.principal_id, ttlDays,
    })
    if (source !== undefined) {
      await copyNodesInto(tx, { tenantId: scope.tenantId, source: source.copy, targetBranchId: id })
      await copyBranchObjects(tx, { tenantId: scope.tenantId, fromBranchId: source.parent.id, targetBranchId: id })
      const copiedBytes = await heldBytes(tx, scope.tenantId, id)
      await assertTenantUsageRoom(tx, limits, { tenantId: scope.tenantId, metric: "storage_bytes", amount: copiedBytes })
      await chargeSpaceUsage(tx, limits, { ...scope, metric: "storage_bytes", amount: copiedBytes })
    }
    await recordGovernanceEvent(tx, scoped, auth, {
      action: "branch.create", resourceKind: "branch", resourceId: id, spaceId: command.spaceId,
    })
    const row = await readBranchWithDrift(tx, scope, id)
    if (row === undefined) throw branchNotFound()
    const body = developerBranch(row)
    await completeOptionalIdempotentCommand({ tx, decision, status: 201, body })
    return body
  })
}

type BranchCommand = { readonly spaceId: string; readonly branchId: string; readonly idempotencyKey: string | undefined }

function ledgerOf(command: BranchCommand, operation: string, input: unknown) {
  return { key: command.idempotencyKey, operation, input: { space_id: command.spaceId, branch_id: command.branchId, ...input as object } }
}

async function currentBranch(tx: Transaction, scope: BranchScope, branchId: string): Promise<DeveloperBranch> {
  const row = await readBranchWithDrift(tx, scope, branchId)
  if (row === undefined) throw branchNotFound()
  return developerBranch(row)
}

/** Renames or extends a branch. The extension counts from now, and later extensions use the new `ttl_days`. */
export async function updateBranch(
  engine: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  command: BranchCommand & { readonly name: string | undefined; readonly ttlDays: number | undefined },
): Promise<DeveloperBranch> {
  const scoped = scopeEngine(engine, auth)
  const scope = { tenantId: auth.tenant_id, spaceId: command.spaceId }
  return branchWriteTransaction(scoped, scope, async (tx): Promise<DeveloperBranch> => {
    const opened = await openBranchWrite(tx, {
      scoped, auth, spaceId: command.spaceId, branchId: command.branchId, access: "write", limits, allowDuringMerge: true,
      ledger: ledgerOf(command, "v2:branches:update", { name: command.name ?? null, ttl_days: command.ttlDays ?? null }),
      responseSchema: DeveloperBranchSchema,
    })
    if (opened.kind === "replay") return opened.body
    if (command.name !== undefined && await activeNameTaken(tx, scope, command.name, command.branchId)) throw nameTaken("name")
    await patchBranch(tx, scope, command.branchId, { name: command.name, ttlDays: command.ttlDays })
    const body = await currentBranch(tx, scope, command.branchId)
    await completeOptionalIdempotentCommand({ tx, decision: opened.decision, status: 200, body })
    return body
  })
}

/**
 * Abandoning an abandoned branch succeeds without a new action. A merged branch cannot be abandoned: its bytes are in
 * main and it only awaits reclaim.
 */
export async function abandonBranch(
  engine: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  command: BranchCommand,
): Promise<DeveloperBranch> {
  const scoped = scopeEngine(engine, auth)
  const scope = { tenantId: auth.tenant_id, spaceId: command.spaceId }
  return branchWriteTransaction(scoped, scope, async (tx): Promise<DeveloperBranch> => {
    const opened = await openBranchWrite(tx, {
      scoped, auth, spaceId: command.spaceId, branchId: command.branchId, access: "trash", limits, allowClosed: true, allowDuringMerge: true,
      ledger: ledgerOf(command, "v2:branches:abandon", {}), responseSchema: DeveloperBranchSchema,
    })
    if (opened.kind === "replay") return opened.body
    const { session } = opened
    if (session.branch.state === "merged") throw branchNotActive("merged")
    if (session.branch.state === "active") {
      await closeBranch(tx, scope, command.branchId, "abandoned")
      await recordGovernanceEvent(tx, scoped, auth, {
        action: "branch.abandon", resourceKind: "branch", resourceId: command.branchId, spaceId: command.spaceId,
      })
      await notifyBranchChange(session)
    }
    return currentBranch(tx, scope, command.branchId)
  })
}

export async function createCheckpoint(
  engine: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  command: BranchCommand & { readonly name: string; readonly git: z.infer<typeof GitStateSchema> | undefined },
): Promise<DeveloperCheckpoint> {
  const remote = command.git?.["remote_url"]
  // The CLI strips credentials; this is a second check so that `user:token@` is never stored.
  if (typeof remote === "string" && /^[a-z][a-z0-9+.-]*:\/\/[^/@]*@/iu.test(remote)) {
    throw new EngineError("validation_error", 422, "remote_url must not contain credentials", "git.remote_url")
  }
  const scoped = scopeEngine(engine, auth)
  const scope = { tenantId: auth.tenant_id, spaceId: command.spaceId }
  return branchWriteTransaction(scoped, scope, async (tx): Promise<DeveloperCheckpoint> => {
    const opened = await openBranchWrite(tx, {
      scoped, auth, spaceId: command.spaceId, branchId: command.branchId, access: "write", limits, allowDuringMerge: true,
      ledger: ledgerOf(command, "v2:branches:checkpoint", { name: command.name, git: command.git ?? null }),
      responseSchema: DeveloperCheckpointSchema,
    })
    if (opened.kind === "replay") return opened.body
    if (await countCheckpoints(tx, scope.tenantId, command.branchId) >= limits.branchCheckpoints) {
      throw new EngineError("checkpoint_limit_reached", 409, `a branch holds at most ${String(limits.branchCheckpoints)} checkpoints`)
    }
    const row = await insertCheckpoint(tx, {
      tenantId: scope.tenantId, branchId: command.branchId, name: command.name, git: command.git, createdBy: auth.principal_id,
    })
    const body = developerCheckpoint(row)
    await completeOptionalIdempotentCommand({ tx, decision: opened.decision, status: 201, body })
    return body
  })
}

/**
 * Rolls back to a checkpoint: the current nodes are replaced by the checkpoint's, and reads are byte-identical to it.
 * Checkpoints created after it are kept, so a rollback can itself be rolled back. Only bytes that nothing holds after
 * the rollback are released.
 */
export async function rollbackBranch(
  engine: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  command: BranchCommand & { readonly checkpointId: string },
): Promise<DeveloperBranch> {
  const scoped = scopeEngine(engine, auth)
  const scope = { tenantId: auth.tenant_id, spaceId: command.spaceId }
  return branchWriteTransaction(scoped, scope, async (tx): Promise<DeveloperBranch> => {
    const opened = await openBranchWrite(tx, {
      scoped, auth, spaceId: command.spaceId, branchId: command.branchId, access: "trash", limits,
      ledger: ledgerOf(command, "v2:branches:rollback", { checkpoint_id: command.checkpointId }),
      responseSchema: DeveloperBranchSchema,
    })
    if (opened.kind === "replay") return opened.body
    const { session } = opened
    const checkpoint = await readCheckpoint(tx, scope.tenantId, command.checkpointId)
    if (checkpoint === undefined || checkpoint.branch_id !== command.branchId) throw checkpointNotFound()
    const before = await heldBytes(tx, scope.tenantId, command.branchId)
    const locations = await branchBlobs(tx, scope.tenantId, command.branchId)
    await replaceNodesFromCheckpoint(tx, scope.tenantId, command.branchId, checkpoint.id)
    const released = before - await heldBytes(tx, scope.tenantId, command.branchId)
    if (released > 0) await releaseStoredBytes(tx, { ...scope, amount: released })
    // `branchBlobs` also lists locations held by checkpoints, which the sweeper skips as still in use. They are
    // filtered here only to record fewer rows.
    const dropped: CaptureOriginRow[] = []
    for (const location of locations) {
      if (!await locationHeld(tx, scope.tenantId, command.branchId, location)) dropped.push(location)
    }
    await recordReleasedBlobs(tx, scope.tenantId, dropped)
    await recordGovernanceEvent(tx, scoped, auth, {
      action: "branch.rollback", resourceKind: "branch", resourceId: command.branchId, spaceId: command.spaceId,
    })
    await notifyBranchChange(session)
    const body = await currentBranch(tx, scope, command.branchId)
    await completeOptionalIdempotentCommand({ tx, decision: opened.decision, status: 200, body })
    return body
  })
}
