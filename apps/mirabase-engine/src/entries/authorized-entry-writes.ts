import type { AuthContext } from "../access/auth/index.js"
import { createHash } from "node:crypto"
import { engineInTransaction, scopeEngine } from "../access/tenant-scope.js"
import type { Engine } from "../engine.js"
import type { CreateEntryRequest } from "../contract.js"
import { deleteEntryInTransaction, updateEntryWithAuthority, type DurableUpdateRequest } from "./entries.js"
import { EngineError } from "../engine-error.js"
import { authWriteIdentity } from "../authority/write-authority.js"
import { captureInputIdentity, createEntryWithAuthority, type DurableWriteLedger, type VersionWriteMetadata } from "./entry-create.js"
import {
  beginEntryWriteAuthority,
  lockEntryWriteTarget,
  sealEntryWriteActor,
  type EntryWriteActor,
} from "./entry-write-authority.js"
import { recordGovernanceEvent } from "../access/access-events.js"
import { beginIdempotentCommand, completeIdempotentCommand } from "../requests/idempotency.js"
import { parseIdempotencyKey } from "../requests/idempotency-key.js"
import { EntryWriteReceiptSchema, DeleteEntryReceiptSchema } from "../contracts/entry-contract.js"
import { cloudEntryWriteReceipt, entryNotFound } from "./entry-store.js"
import { resolveUpsertTarget } from "./entry-upsert.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { discardPreparedVersion, prepareVersion, type PreparedVersion } from "./entry-version.js"

export function entryWriteActor(auth: AuthContext, entryDelegation?: { readonly grantId: string; readonly spaceId: string }): EntryWriteActor {
  return sealEntryWriteActor({
    ...authWriteIdentity(auth),
    ...(entryDelegation === undefined ? {} : { entryDelegation }),
  })
}

type EntryTombstoneCommand = { readonly entryId: string; readonly idempotencyKey: string | undefined }

/** Internal Cloud Entry write port; verified identity cannot be supplied by a public request. */
export function createMirabaseAuthorizedEntryWritePort(engine: Engine, auth: AuthContext, entryDelegation?: { readonly grantId: string; readonly spaceId: string }) {
  const actor = entryWriteActor(auth, entryDelegation)
  const scoped = scopeEngine(engine, auth)
  const tombstone = (command: EntryTombstoneCommand, access: "manage" | "trash", operation: "entry:delete" | "file:trash") => {
    const key = parseIdempotencyKey(command.idempotencyKey)
    return scoped.db.transaction(async (tx) => {
      const policy = await beginEntryWriteAuthority(tx, scoped, actor, access)
      const decision = await beginIdempotentCommand(tx, {
        auth, key, operation, input: { entry_id: command.entryId },
        responseSchema: DeleteEntryReceiptSchema,
      })
      // Ordinary sessions retain historical receipts. A current restriction or delegation
      // must still authorize the target even if this key predates that restriction.
      if (decision.kind === "replay" && !policy.reauthorizeReplay) return decision.body
      const target = await lockEntryWriteTarget(policy, { entryId: command.entryId, includeDeleted: true })
      if (decision.kind === "replay") return decision.body
      const outcome = await deleteEntryInTransaction(tx, scoped, { entryId: command.entryId, mode: "delete" })
      if (outcome === undefined) throw new EngineError("not_found", 404, "Entry not found")
      await recordGovernanceEvent(tx, scoped, auth, {
        action: access === "trash" ? "entry.trash" : "entry.delete",
        resourceKind: "entry",
        resourceId: command.entryId,
        spaceId: target?.collection_id ?? undefined,
      })
      const job = await tx.query<{ readonly id: string }>(
        `SELECT id FROM jobs
          WHERE version_id = $1 AND tenant = $2 AND stage = 'cleanup'
          ORDER BY created_at DESC, id DESC LIMIT 1`,
        [outcome.cleanupJobVersionId, actor.tenantId],
      )
      const cleanupJobId = job.rows[0]?.id
      if (cleanupJobId === undefined) throw new EngineError("internal_error", 500, "tombstone has no cleanup job")
      const body = DeleteEntryReceiptSchema.parse({
        entry_id: command.entryId, deletion_status: "tombstoned", cleanup_job_id: cleanupJobId,
      })
      await completeIdempotentCommand({ tx, decision, status: 202, body })
      return body
    })
  }
  return {
    upsert: async (command: {
      readonly request: CreateEntryRequest
      readonly metadata: VersionWriteMetadata
      readonly identity: { readonly spaceId: string; readonly sourceType: string; readonly externalId: string }
      /** The caller's idempotency key as given, without a principal prefix. The whole write replays under it. */
      readonly idempotencyKey: string
      readonly ledger?: DurableWriteLedger
    }) => {
      const preparationRequired = Symbol("authorized-upsert-preparation")
      let prepared: PreparedVersion | undefined
      const write = () => scoped.db.transaction(async (tx) => {
        // The idempotency ledger, target selection and version share one transaction. Full authorization runs both
        // before and after the original is prepared.
        const policy = await beginEntryWriteAuthority(tx, scoped, actor, "write")
        // The idempotency check precedes target selection: a retry after a lost receipt must return the first receipt,
        // not overwrite again on top of the latest version and undo edits made in between. The same key with different
        // content is a 409. The ledger commits with the write.
        const decision = await beginIdempotentCommand(tx, {
          auth,
          key: actor.delegation === undefined ? command.idempotencyKey
            : `grant-upsert:${createHash("sha256").update(JSON.stringify([actor.delegation.grantId, command.idempotencyKey])).digest("hex")}`,
          operation: "entry:upsert",
          input: {
            identity: command.identity,
            grant_id: actor.delegation?.grantId ?? actor.entryDelegation?.grantId ?? null,
            input: captureInputIdentity(command.request.input),
            metadata: command.metadata,
            canonical_url: command.request.source?.canonical_url ?? null,
          },
          responseSchema: EntryWriteReceiptSchema,
        })
        if (decision.kind === "replay") {
          await lockEntryWriteTarget(policy, { entryId: decision.body.entry_id, spaceId: command.identity.spaceId })
          return decision.body
        }
        const target = await resolveUpsertTarget(tx, auth, command.identity)
        await lockEntryWriteTarget(policy, { spaceId: command.identity.spaceId,
          ...(target.kind === "create" ? {} : { entryId: target.entryId }) })
        if (prepared === undefined) throw preparationRequired
        const transactional = engineInTransaction(scoped, tx)
        if (target.kind === "create") {
          const receipt = await createEntryWithAuthority(transactional, {
            request: command.request, metadata: { ...command.metadata, operation: "create" },
            actor, authorization: KNOWLEDGE_APPEND_AUTHORIZATION,
            preparedVersion: prepared,
            ...(command.ledger === undefined ? {} : { ledger: command.ledger }),
          })
          const mapped = await cloudEntryWriteReceipt(tx, auth, receipt)
          if (mapped.status === "needs_confirmation") return mapped
          const body = EntryWriteReceiptSchema.parse({ ...mapped, upserted: false })
          await completeIdempotentCommand({ tx, decision, status: 202, body })
          return body
        }
        // The identity lock and legacy conflict policy still come from resolveUpsertTarget;
        // content/byte equality and version/proposal decisions use the common authorized write.
        const receipt = await createEntryWithAuthority(transactional, {
          request: command.request, metadata: { ...command.metadata, operation: "create" },
          actor, authorization: KNOWLEDGE_APPEND_AUTHORIZATION,
          preparedVersion: prepared,
          ...(command.ledger === undefined ? {} : { ledger: command.ledger }),
        })
        if (receipt === undefined) throw entryNotFound()
        const mapped = await cloudEntryWriteReceipt(tx, auth, receipt)
        if (mapped.status === "needs_confirmation") return mapped
        const body = EntryWriteReceiptSchema.parse({ ...mapped, upserted: true })
        await completeIdempotentCommand({ tx, decision, status: 202, body })
        return body
      })
      let body: Awaited<ReturnType<typeof write>>
      try {
        try { body = await write() } catch (error) {
          if (error !== preparationRequired) throw error
          prepared = await prepareVersion(scoped, command.request.input)
          body = await write()
        }
      } catch (error) {
        if (prepared !== undefined) await discardPreparedVersion(scoped, prepared)
        throw error
      }
      const retainedVersionId = body.status === "proposal_submitted" ? body.proposed_version_id : body.version_id
      if (prepared !== undefined && retainedVersionId !== prepared.id) await discardPreparedVersion(scoped, prepared)
      return body
    },
    delete: (command: EntryTombstoneCommand) => tombstone(command, "manage", "entry:delete"),
    /**
     * File deletion for `/v2`. Same tombstone path as delete, with a different authorization: editor plus
     * `knowledge:write`.
     */
    trash: (command: EntryTombstoneCommand) => tombstone(command, "trash", "file:trash"),
    create: (command: { readonly request: CreateEntryRequest; readonly metadata?: VersionWriteMetadata; readonly ledger?: DurableWriteLedger }) =>
      createEntryWithAuthority(scoped, { ...command, actor, authorization: KNOWLEDGE_APPEND_AUTHORIZATION }),
    update: (command: {
      readonly entryId: string
      readonly declaredSpaceId?: string
      readonly idempotencyKey?: string
      readonly request: DurableUpdateRequest
      readonly metadata?: VersionWriteMetadata
    }) => updateEntryWithAuthority(scoped, {
      ...command, actor, authorization: KNOWLEDGE_APPEND_AUTHORIZATION,
    }),
  }
}
