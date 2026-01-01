import type { Transaction } from "@mirabase/database"
import { z } from "zod"

import { discardBranchBlob, putBranchBlob } from "../../branches/blobs.js"
import { heldBlob, insertBranchObject, readBranchObject } from "../../branches/store.js"
import type { DeveloperApiLimits } from "../../developer-api/config.js"
import type { Engine } from "../../engine.js"
import type { CaptureOriginRow } from "../../entries/capture-origin.js"
import type { AuthContext } from "../../access/auth/index.js"
import { scopeEngine } from "../../access/tenant-scope.js"
import { assertTenantUsageRoom } from "../usage-counters.js"
import { chargeBlob } from "./nodes.js"
import { branchWriteTransaction, openBranchWrite } from "./session.js"

/**
 * Opaque objects of a branch: the CLI's Git bundle and overlay. They are content-addressed, so repeated writes are
 * harmless and the identity is the sha256; the idempotency ledger is not used. They are not paths: not in `tree`, not
 * in the change feed, not merged, not indexed.
 */
export const BranchObjectSchema = z.object({
  branch_id: z.string(),
  sha256: z.string(),
  size: z.number().int().nonnegative(),
  created: z.boolean(),
}).strict()

export type BranchObjectWrite = Readonly<z.infer<typeof BranchObjectSchema>>

/** Thrown by the first pass when bytes must be stored: roll back and store them outside the transaction. */
const BLOB_REQUIRED = Symbol("branch-object-blob-required")

export type PutBranchObjectCommand = {
  readonly spaceId: string
  readonly branchId: string
  readonly sha256: string
  readonly bytes: Uint8Array
}

export async function putBranchObject(
  engine: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  command: PutBranchObjectCommand,
): Promise<BranchObjectWrite> {
  const { spaceId, branchId, sha256, bytes } = command
  const scoped = scopeEngine(engine, auth)
  const scope = { tenantId: auth.tenant_id, spaceId }
  const size = bytes.byteLength
  const commit = (stored?: CaptureOriginRow): Promise<BranchObjectWrite> => branchWriteTransaction(scoped, scope, async (tx: Transaction) => {
    const opened = await openBranchWrite(tx, {
      scoped, auth, spaceId, branchId, access: "write", limits, allowDuringMerge: true,
      ledger: { key: undefined, operation: "v2:branches:object", input: null }, responseSchema: BranchObjectSchema,
    })
    if (opened.kind === "replay") return opened.body
    if (await readBranchObject(tx, scope.tenantId, branchId, sha256) !== undefined) return { branch_id: branchId, sha256, size, created: false }
    const origin = stored ?? await heldBlob(tx, scope.tenantId, branchId, sha256)
    if (origin === undefined) throw BLOB_REQUIRED
    await chargeBlob(opened.session, limits, { sha256, size })
    await insertBranchObject(tx, { tenantId: scope.tenantId, branchId, sha256, origin, size, createdBy: auth.principal_id })
    return { branch_id: branchId, sha256, size, created: true }
  })
  await assertTenantUsageRoom(scoped.db, limits, { tenantId: auth.tenant_id, metric: "storage_bytes", amount: size })
  try {
    return await commit()
  } catch (error) {
    if (error !== BLOB_REQUIRED) throw error
  }
  const stored = await putBranchBlob(scoped, { branchId, sha256, body: bytes, mediaType: "application/octet-stream" })
  try {
    return await commit(stored)
  } finally {
    await discardBranchBlob(scoped, stored)
  }
}
