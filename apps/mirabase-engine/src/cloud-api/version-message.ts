// Editing a version's message and checkpoint flag. Shared by the `/v1` entry routes and `/v2`.
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { beginEntryWriteAuthority, lockEntryWriteTarget } from "../entries/entry-write-authority.js"
import { entryWriteActor } from "../entries/authorized-entry-writes.js"
import type { AuthContext } from "../access/auth/index.js"
import { recordAccessEvent } from "../access/access-events.js"
import type { WriteTransaction } from "./space-write-transaction.js"
import { readVisibleVersion } from "../entries/entry-store.js"
import { assertEntryManageable, scopeEngine } from "../access/tenant-scope.js"
import type { Version } from "../contracts/entry-contract.js"

/**
 * Shared by `/v1` and `/v2`. A version is immutable and only its message can change, which requires the Space owner
 * because it changes the history others see.
 */
export async function updateVersionMetadata(
  engine: Engine,
  auth: AuthContext,
  entryId: string,
  versionId: string,
  input: { readonly message?: string | undefined; readonly checkpoint?: boolean | undefined },
  transaction: WriteTransaction = (work) => engine.db.transaction(work),
): Promise<Version> {
  return transaction(async tx => {
    const policy = await beginEntryWriteAuthority(tx, scopeEngine(engine, auth), entryWriteActor(auth), "write")
    await lockEntryWriteTarget(policy, { entryId })
    await assertEntryManageable(tx, auth, entryId)
    const existing = await readVisibleVersion(tx, auth, entryId, versionId)
    if (existing === undefined) throw new EngineError("not_found", 404, "Version not found")
    await tx.query(`UPDATE versions SET message = $2, message_by = $3, checkpoint = $4 WHERE id = $1`,
      [versionId, input.message === undefined ? existing.message : input.message,
        input.message === undefined ? existing.message_by : "user", input.checkpoint ?? existing.checkpoint])
    await recordAccessEvent(tx, auth, { action: "version.metadata", resourceKind: "version", resourceId: entryId, versionId })
    return (await readVisibleVersion(tx, auth, entryId, versionId))!
  })
}
