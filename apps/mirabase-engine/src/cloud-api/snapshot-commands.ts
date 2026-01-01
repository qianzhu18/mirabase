import { z } from "zod"

import type { DeveloperApiLimits } from "../developer-api/config.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { beginEntryWriteAuthority } from "../entries/entry-write-authority.js"
import { newId } from "../ids.js"
import { openPathWriter } from "../paths/store.js"
import { entryWriteActor } from "../entries/authorized-entry-writes.js"
import {
  countSnapshots, deleteSnapshot, lockSnapshot, materializeSnapshot, readSnapshot, snapshotNameTaken, snapshotNotFound, type SnapshotRow,
} from "../snapshots/store.js"
import { recordGovernanceEvent } from "../access/access-events.js"
import type { AuthContext } from "../access/auth/index.js"
import { beginOptionalIdempotentCommand, completeOptionalIdempotentCommand } from "../requests/idempotency.js"
import { spaceWriteTransaction } from "./space-write-transaction.js"
import { scopeEngine } from "../access/tenant-scope.js"
import { assertTenantUsageRoom, chargeSpaceUsage } from "./usage-counters.js"
import { changeCursor } from "../change-feed/read.js"

/**
 * Creating and deleting Space snapshots. Create: write authority, Space `FOR UPDATE` (`openPathWriter`), idempotency,
 * one `INSERT … SELECT`. Every `/v2` write that changes the tree or an entry takes this lock first, so tree, versions
 * and change sequence are captured at one instant. The `write_mode` of an agent does not apply to snapshots: they
 * change no file, as with creating a branch (no `proposalBoundary`).
 *
 * Delete: write authority, Space `FOR UPDATE`, snapshot row `FOR UPDATE`. The Space lock is taken so key narrowing and
 * the editor check go through the same `lockWriteSpaces` as snapshot creation and file writes. Purge also locks Space
 * then snapshot row, so there is no reverse order.
 */

/**
 * The name identifies a snapshot within a Space. The `snp_` prefix is reserved for ids: the `snapshot` parameter
 * dispatches on the prefix, so a name shaped like an id could never be found by name.
 */
const NameSchema = z.string().min(1).max(255)
  .regex(/^[^\p{Cc}]+$/u, "name cannot contain control characters")
  .refine((name) => Buffer.byteLength(name, "utf8") <= 255, "name is limited to 255 bytes")
  .refine((name) => !name.startsWith("snp_"), "name cannot start with snp_")

export const CreateSnapshotRequestSchema = z.object({ name: NameSchema }).strict()

export const DeveloperSnapshotSchema = z.object({
  id: z.string(),
  space_id: z.string(),
  name: z.string(),
  file_count: z.number().int(),
  changes_cursor: z.string(),
  created_by_principal_id: z.string(),
  created_at: z.string(),
}).strict()

export type DeveloperSnapshot = Readonly<z.infer<typeof DeveloperSnapshotSchema>>

export function developerSnapshot(tenantId: string, row: SnapshotRow): DeveloperSnapshot {
  return {
    id: row.id,
    space_id: row.space_id,
    name: row.name,
    file_count: row.file_count,
    changes_cursor: changeCursor({ tenantId, spaceId: row.space_id }, BigInt(row.change_seq)),
    created_by_principal_id: row.created_by,
    created_at: row.created_at,
  }
}

function snapshotTooLarge(limit: number): EngineError {
  return new EngineError("snapshot_too_large", 409, `a snapshot holds at most ${String(limit)} files`)
}

export async function createSnapshot(
  engine: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  command: { readonly spaceId: string; readonly name: string; readonly idempotencyKey: string | undefined },
): Promise<DeveloperSnapshot> {
  const scoped = scopeEngine(engine, auth)
  const scope = { tenantId: auth.tenant_id, spaceId: command.spaceId }
  return spaceWriteTransaction(scoped, async (tx): Promise<DeveloperSnapshot> => {
    const policy = await beginEntryWriteAuthority(tx, scoped, entryWriteActor(auth), "write")
    const writer = await openPathWriter(policy, command.spaceId)
    const decision = await beginOptionalIdempotentCommand(tx, {
      auth, key: command.idempotencyKey, operation: "v2:snapshots:create",
      input: { space_id: command.spaceId, name: command.name }, responseSchema: DeveloperSnapshotSchema,
    })
    if (decision?.kind === "replay") return decision.body
    if (await countSnapshots(tx, scope) >= limits.spaceSnapshots) {
      throw new EngineError("too_many_snapshots", 409, `a Space holds at most ${String(limits.spaceSnapshots)} snapshots`)
    }
    if (await snapshotNameTaken(tx, scope, command.name)) {
      throw new EngineError("snapshot_name_taken", 409, "another snapshot in this Space has this name", "name")
    }
    // Charges one `writes` unit and no bytes: a snapshot copies no bytes. Both checks come after the idempotency check
    // because a replay is not a new write.
    await assertTenantUsageRoom(tx, limits, { tenantId: auth.tenant_id, metric: "writes", amount: 1 })
    await chargeSpaceUsage(tx, limits, { ...scope, metric: "writes", amount: 1 })
    const id = newId("snp")
    const files = await materializeSnapshot(tx, scope, {
      id, name: command.name, createdBy: auth.principal_id, maxFiles: limits.snapshotFiles,
    })
    if (files > limits.snapshotFiles) throw snapshotTooLarge(limits.snapshotFiles)
    await recordGovernanceEvent(tx, scoped, auth, {
      action: "snapshot.create", resourceKind: "snapshot", resourceId: id, spaceId: command.spaceId,
    })
    const row = await readSnapshot(tx, auth.tenant_id, id, writer.readRoot)
    if (row === undefined) throw new EngineError("internal_error", 500, "written snapshot is not readable")
    const body = developerSnapshot(auth.tenant_id, row)
    await completeOptionalIdempotentCommand({ tx, decision, status: 201, body })
    return body
  })
}

/**
 * Only the creator or the Space owner may delete. The path has no Space: the caller first reads the Space of the
 * snapshot (invisible is the same 404 as missing).
 */
export async function deleteSnapshotCommand(
  engine: Engine,
  auth: AuthContext,
  command: { readonly spaceId: string; readonly snapshotId: string },
): Promise<void> {
  const scoped = scopeEngine(engine, auth)
  await spaceWriteTransaction(scoped, async (tx) => {
    const policy = await beginEntryWriteAuthority(tx, scoped, entryWriteActor(auth), "write")
    await openPathWriter(policy, command.spaceId)
    const row = await lockSnapshot(tx, auth.tenant_id, command.snapshotId)
    if (row === undefined || row.space_id !== command.spaceId) throw snapshotNotFound("snapshot_id")
    if (row.created_by !== auth.principal_id) {
      const owner = await tx.query(
        "SELECT 1 FROM collections WHERE tenant = $1 AND id = $2 AND owner_principal_id = $3",
        [auth.tenant_id, command.spaceId, auth.principal_id],
      )
      if (owner.rows.length === 0) {
        throw new EngineError("forbidden", 403, "only the snapshot's creator or the Space owner can delete it", "snapshot_id")
      }
    }
    await deleteSnapshot(tx, auth.tenant_id, command.snapshotId)
    await recordGovernanceEvent(tx, scoped, auth, {
      action: "snapshot.delete", resourceKind: "snapshot", resourceId: command.snapshotId, spaceId: command.spaceId,
    })
  })
}
