import { createHash } from "node:crypto"
import { isForgottenThroughApi } from "../memory/provenance.js"
import { z } from "zod"
import { recordChange } from "../change-feed/feed.js"
import { createChangeProposal, ChangeProposalSchema, type ChangeProposal } from "./change-proposals.js"
import { beginIdempotentCommand, completeIdempotentCommand, forgetAnswerReplays } from "../requests/idempotency.js"
import type { EntryReceipt, UpdateEntryRequest } from "../contract.js"
import type { Transaction } from "@mirabase/database"
import type { Engine } from "../engine.js"
import { preserveNativeNoteImages } from "./native-note-edit.js"
import { EngineError } from "../engine-error.js"
import { assertEmbedderReadyForEntry, assertEmbedderReadyForWrite } from "./embedding-gate.js"
import {
  inputHash,
  versionMetadataProvenance,
  type DurableWriteLedger,
  type VersionWriteMetadata,
} from "./entry-create.js"
import { loadEntry, loadVersion, receiptFor, type EntryRow } from "./entry-state.js"
import { beginEntryWriteAuthority, lockEntryWriteTarget, type EntryWriteActor } from "./entry-write-authority.js"
import {
  discardPreparedVersion,
  enqueuePreparedVersion,
  prepareVersion,
  writePreparedVersion,
  type CaptureInput,
} from "./entry-version.js"
import { enqueueJob } from "../ingest.js"
import { requestJobCancellation } from "../jobs/fencing.js"
import { CANCELLABLE_JOB_STAGES } from "../processing/cancel-processing.js"
import { recordProjectionDelete } from "../search-projection/outbox.js"
import { scheduleProjectionRefresh, scheduleProjectionRestore } from "../search-projection/refresh.js"
import { requiredSpaceId } from "../db/space-truth.js"
import { moveEntryAcrossSpacesInTransaction } from "./entry-space-move.js"
import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"
import { eraseFreshTextOfEntry } from "../fresh-text/buffer.js"
import { eraseSnapshotFilesOfEntry } from "../snapshots/store.js"
import { invalidateSpaceExportsOfEntry } from "../tree-jobs/export-store.js"
import { developerApiEnabled } from "../developer-api/config.js"
import { eraseProposalsOfEntry } from "../dreaming/proposals.js"
import { eraseKnowledgeOfEntry } from "../lifecycle/knowledge-erase.js"
import { memoryIsConfirmed, readAuthorizedWrite, type ServerWriteAuthorization } from "../authority/tier-policy.js"
import { retireAccountMemoryForEntry } from "../memory-store/deletion.js"
import { publicSpacePredicate } from "../access/space-access.js"
import { versionAuthorship } from "./version-metadata.js"
import { isTaskCheckboxUpdate } from "./task-checkbox.js"

export { EngineError } from "../engine-error.js"
export { createEntry, inputHash, type VersionWriteMetadata } from "./entry-create.js"

const AgentUpdateOutcomeSchema = z.lazy(() => z.union([ChangeProposalSchema, z.object({
  checkbox_only: z.literal(true), entry_id: z.string(), version_id: z.string(),
})]))

/**
 * Placeholder `version_id` for deletion jobs of an entry without a version.
 *
 * `jobs_active_stage_uq` is `UNIQUE (version_id, stage) WHERE status IN ('queued','running','not_configured')`. A
 * shared literal would make the second such deletion conflict and be dropped by `ON CONFLICT DO NOTHING`, leaving the
 * entry in cleanup_pending forever. The placeholder is therefore per entry.
 */
export function deletionJobVersionId(entryId: string, latestVersionId: string | null): string {
  return latestVersionId ?? `none:${entryId}`
}

export { retryEntry } from "./entry-retry.js"

export async function readEntry(engine: Engine, entryId: string): Promise<EntryReceipt | undefined> {
  const entry = await loadEntry(engine, entryId)
  if (entry === undefined || entry.deleted) return undefined
  const latest = await loadVersion(engine, entry.latest_version_id)
  return receiptFor(entry, latest, entry.latest_version_id ?? "")
}

export async function listEntries(
  engine: Engine,
  filters: { readonly collection_id?: string; readonly status?: string; readonly source_type?: string; readonly limit: number; readonly cursor?: string },
): Promise<{ readonly receipts: readonly EntryReceipt[]; readonly nextCursor: string | null }> {
  const clauses = [
    "e.tenant = $1", "e.deleted = FALSE", "e.source_type <> 'account_memory'",
    `EXISTS (SELECT 1 FROM collections AS space WHERE space.tenant = e.tenant
      AND space.id = e.collection_id AND ${publicSpacePredicate("space")})`,
  ]
  const params: unknown[] = [engine.tenant]
  if (filters.collection_id !== undefined) {
    params.push(filters.collection_id)
    clauses.push(`e.collection_id = $${params.length}`)
  }
  if (filters.source_type !== undefined) {
    params.push(filters.source_type)
    clauses.push(`e.source_type = $${params.length}`)
  }
  // The status filter must be applied in SQL like the others: filtering a fetched page in JS misses matches outside
  // that page and ends pagination early.
  //
  // `latest_status` comes from the LEFT JOIN below; an entry without a version counts as accepted, as in `receiptFor`.
  if (filters.status !== undefined) {
    params.push(filters.status)
    clauses.push(
      filters.status === "deleted"
        ? "e.deleted = TRUE"
        : `COALESCE(v.status, 'accepted') = $${params.length}`,
    )
  }
  if (filters.cursor !== undefined) {
    params.push(filters.cursor)
    clauses.push(`e.id < $${params.length}`)
  }
  params.push(filters.limit + 1)
  const result = await engine.db.query<EntryRow & { readonly latest_status: string | null }>(
    `SELECT e.*, v.status AS latest_status
     FROM entries e LEFT JOIN versions v ON v.id = e.latest_version_id
     WHERE ${clauses.join(" AND ")}
     ORDER BY e.id DESC
     LIMIT $${params.length}`,
    params,
  )
  const rows = result.rows
  const hasMore = rows.length > filters.limit
  const page = rows.slice(0, filters.limit)
  const receipts = page.map((row) =>
    receiptFor(
      row,
      row.latest_version_id === null
        ? undefined
        : { id: row.latest_version_id, entry_id: row.id, status: row.latest_status ?? "accepted", error: null },
      row.latest_version_id ?? "",
    ),
  )
  const last = page.at(-1)
  return { receipts, nextCursor: hasMore && last !== undefined ? last.id : null }
}

/**
 * Internal update request of the write path. Identical to the public `UpdateEntryRequest` except that `input` also
 * accepts the server-only external object (see `CaptureInput` in `entry-version.ts`). The conditional type distributes
 * over the union, so the branch without `input` is unchanged.
 */
type WithCaptureInput<T> = T extends { input: unknown }
  ? Omit<T, "input"> & { readonly input: CaptureInput }
  : T
export type DurableUpdateRequest = WithCaptureInput<UpdateEntryRequest>

export async function updateEntry(
  engine: Engine,
  entryId: string,
  request: DurableUpdateRequest,
  authorization: ServerWriteAuthorization,
  metadata?: VersionWriteMetadata,
  ledger?: DurableWriteLedger,
): Promise<EntryReceipt | undefined> {
  return writeEntryUpdate(engine, entryId, request, authorization, metadata, ledger)
}

export function updateEntryWithAuthority(engine: Engine, command: {
  readonly entryId: string
  readonly request: DurableUpdateRequest
  readonly authorization: ServerWriteAuthorization
  readonly metadata?: VersionWriteMetadata
  readonly actor: EntryWriteActor
  readonly declaredSpaceId?: string
  readonly idempotencyKey?: string
  readonly ledger?: DurableWriteLedger
  readonly preparedVersion?: import("./entry-version.js").PreparedVersion
  readonly assertLedgerPending?: (tx: Transaction) => Promise<void>
  /**
   * `/v2` has already allowed this by the member's `write_mode`: the agent writes the version directly instead of a
   * held proposal.
   */
  readonly agentDirectWrite?: true
}): Promise<EntryReceipt | undefined> {
  if (command.request.input === undefined || Object.hasOwn(command.request.source ?? {}, "collection_id")) {
    throw new EngineError("validation_error", 422, "Entry content authority cannot move an Entry", "source.collection_id")
  }
  return writeEntryUpdate(engine, command.entryId, command.request, command.authorization,
    command.metadata, command.ledger, command)
}

/**
 * Resolves the target Space of a legacy PATCH `source.collection_id` (`null` means the legacy default Space) to a real
 * Space id and checks that it exists in this tenant. A missing Space is a 422 on that field.
 *
 * Call it before taking the entry row lock: `requiredSpaceId` may take the advisory lock of the legacy default Space,
 * and the lock order is advisory lock, then entry row, as in `moveEntryAcrossSpaces`.
 */
async function legacyMoveTarget(tx: Transaction, engine: Engine, requested: string | null): Promise<string> {
  const target = await requiredSpaceId(tx, engine.tenant, requested)
  const found = await tx.query(
    "SELECT 1 FROM collections WHERE id = $1 AND tenant = $2 AND deleted = FALSE",
    [target, engine.tenant],
  )
  if (found.rows.length === 0) {
    throw new EngineError("validation_error", 422, "collection does not exist", "source.collection_id")
  }
  return target
}

async function writeEntryUpdate(
  engine: Engine,
  entryId: string,
  request: DurableUpdateRequest,
  authorization: ServerWriteAuthorization,
  metadata?: VersionWriteMetadata,
  ledger?: DurableWriteLedger,
  authority?: {
    readonly actor: EntryWriteActor
    readonly preparedVersion?: import("./entry-version.js").PreparedVersion
    readonly declaredSpaceId?: string
    readonly idempotencyKey?: string
    readonly assertLedgerPending?: (tx: Transaction) => Promise<void>
    readonly agentDirectWrite?: true
  },
): Promise<EntryReceipt | undefined> {
  const intent = readAuthorizedWrite(authorization)
  const entry = await loadEntry(engine, entryId)
  if (entry === undefined || entry.deleted) return undefined
  const confirmed = memoryIsConfirmed(intent)
  if (intent.tier !== entry.tier || (entry.tier === "memory" && confirmed !== entry.memory_confirmed)) {
    throw new EngineError("forbidden", 403, "write intent does not authorize this entry tier", "write_intent")
  }
  // The embedder check runs after the existence and tier checks so that 404 and 403 take precedence over a global
  // configuration state.
  // Moving an entry between Spaces changes only its retrieval scope. It neither parses nor embeds content, so a
  // temporarily unavailable embedder must not block that metadata-only operation.
  if (request.input !== undefined) {
    assertEmbedderReadyForWrite(engine, intent.tier, confirmed)
  }
  if (request.source?.tier !== undefined && request.source.tier !== intent.tier) {
    throw new EngineError("forbidden", 403, "client tier does not match the server-authorized write intent", "source.tier")
  }
  // A Space change goes through `moveEntryAcrossSpacesInTransaction`, which detaches cross-Space supersession links,
  // restores the projection of entries that become retrievable again, clears organizing bindings of the old Space, and
  // resets classification and reprojects this entry. The other source fields are updated below.
  //
  // The move runs in the same transaction as the rest of the update, so a missing target Space rolls back the new
  // version, parse job and `input_hash` together.
  const movesSpace = Object.hasOwn(request.source ?? {}, "collection_id")
  const requestedSpace = request.source?.collection_id ?? null
  const updateSource = request.source === undefined
    ? undefined
    : async (tx: Transaction): Promise<void> => {
      await tx.query(
        `UPDATE entries SET
           source_type = COALESCE($1, source_type),
           external_id = COALESCE($2, external_id),
           canonical_url = COALESCE($3, canonical_url),
           updated_at = now()
         WHERE id = $4`,
        [
          request.source?.source_type,
          request.source?.external_id ?? null,
          request.source?.canonical_url ?? null,
          entryId,
        ],
      )
    }
  const moveSpace = async (tx: Transaction, current: EntryRow, target: string | undefined): Promise<boolean> => {
    if (target === undefined) return false
    const outcome = await moveEntryAcrossSpacesInTransaction(tx, engine, {
      entryId,
      sourceCollectionId: current.collection_id,
      targetCollectionId: target,
      ...(request.source?.source_type === undefined ? {} : { sourceType: request.source.source_type }),
    })
    return outcome.kind === "moved"
  }
  if (request.input === undefined) {
    // Ownership-only change, no new version. `collection_id` and `source_type` are filter fields in the projection
    // payload (`SearchProjectionFilterPayload`), so without a reprojection the vector index would filter on stale
    // values and the entry would silently not be retrieved in its new Space. The update, the move and the reprojection
    // intent share one transaction.
    const found = await engine.db.transaction(async (tx) => {
      await guardTenantLifecycleWrite(tx, engine.tenant)
      const target = movesSpace ? await legacyMoveTarget(tx, engine, requestedSpace) : undefined
      const locked = await tx.query<EntryRow>(
        "SELECT * FROM entries WHERE id = $1 AND tenant = $2 FOR UPDATE",
        [entryId, engine.tenant],
      )
      const current = locked.rows[0]
      if (current === undefined || current.deleted) return false
      if (updateSource !== undefined) await updateSource(tx)
      const moved = await moveSpace(tx, current, target)
      // An entry never published (`current_version_id` is null) has no projection to refresh; publish computes the
      // payload from the updated row.
      if (!moved && updateSource !== undefined && current.current_version_id !== null) {
        await scheduleProjectionRefresh(tx, engine, {
          tenant: engine.tenant,
          entryId,
          versionId: current.current_version_id,
        })
      }
      return true
    })
    if (!found) return undefined
    const unchanged = await loadEntry(engine, entryId)
    if (unchanged === undefined) return undefined
    const latest = await loadVersion(engine, unchanged.latest_version_id)
    return { ...receiptFor(unchanged, latest, unchanged.latest_version_id ?? ""), version_created: false }
  }
  // The source update, the new version with its job, and the `input_hash` refresh must share one transaction. Otherwise
  // a crash leaves a stale `input_hash` (dedupe misses and a duplicate entry appears) or an updated source without its
  // new version.
  //
  // The L0 write (`prepareVersion`) stays outside the transaction because it cannot be rolled back; it is discarded
  // explicitly on failure.
  const baseVersionId = request.base_version_id
  const input = await preserveNativeNoteImages(engine,entryId,baseVersionId,request.input,async()=>{
    if(authority===undefined) return
    await engine.db.transaction(async tx=>{
      const policy=await beginEntryWriteAuthority(tx,engine,authority.actor,"write")
      await lockEntryWriteTarget(policy,{entryId,allowProfileProposal:true,...(authority.declaredSpaceId===undefined?{}:{spaceId:authority.declaredSpaceId})})
    })
  })
  const prepared = authority?.preparedVersion ?? await prepareVersion(engine, input)
  let proposed: ChangeProposal | undefined
  let checkboxOnly = false
  let checkboxVersionId: string | undefined
  let written: boolean
  try {
    written = await engine.db.transaction(async (tx) => {
      await guardTenantLifecycleWrite(tx, engine.tenant)
      // The target Space is resolved before the entry row lock (lock order: see `legacyMoveTarget`). The content
      // authority path rejects Space changes, so the two never combine.
      const target = movesSpace ? await legacyMoveTarget(tx, engine, requestedSpace) : undefined
      if (authority !== undefined) {
        const policy = await beginEntryWriteAuthority(tx, engine, authority.actor, "write")
        await authority.assertLedgerPending?.(tx)
        await lockEntryWriteTarget(policy, {
          entryId,
          allowProfileProposal: true,
          ...(authority.declaredSpaceId === undefined ? {} : { spaceId: authority.declaredSpaceId }),
        })
        // The same upload may have committed while waiting for the Space or entry lock. Replay from the ledger first so
        // it is not reported as a base version conflict.
        await authority.assertLedgerPending?.(tx)
      }
      // The read above only fails fast; the binding check is repeated under the row lock.
      //
      // `UPDATE entries SET latest_version_id` in `writePreparedVersion` has no predicate. Without the lock two
      // concurrent PATCH requests would both build on the same base version and the later would overwrite the earlier:
      // a lost update with broken lineage and two published versions. The lock also prevents a PATCH from adding a
      // version to an entry that a concurrent DELETE has turned into a tombstone.
      const locked = await tx.query<EntryRow>(
        "SELECT * FROM entries WHERE id = $1 AND tenant = $2 FOR UPDATE",
        [entryId, engine.tenant],
      )
      const current = locked.rows[0]
      if (current === undefined || current.deleted) return false
      if (intent.tier !== current.tier || (current.tier === "memory" && confirmed !== current.memory_confirmed)) {
        throw new EngineError("forbidden", 403, "write intent does not authorize this entry tier", "write_intent")
      }
      const author = versionAuthorship(authority?.actor)
      if (author.kind === "agent" && request.source?.source_type === "agent_profile" && current.source_type !== "agent_profile") {
        throw new EngineError("forbidden", 403, "Only the owner can write an Agent profile")
      }
      const requiresProposal = author.kind === "agent" && authority?.agentDirectWrite !== true
        && (current.owner_actor !== `agent:${author.ref}` || current.source_type === "agent_profile")
      const decision = !requiresProposal || authority?.idempotencyKey === undefined ? undefined : await beginIdempotentCommand(tx, {
          auth: { tenant_id: engine.tenant, principal_id: authority.actor.principalId },
          key: `grant-update:${createHash("sha256").update(JSON.stringify([author.ref, authority.idempotencyKey])).digest("hex")}`,
          operation: "entry:update-proposal",
          input: { entry_id: entryId, space_id: authority.declaredSpaceId, request, metadata },
          responseSchema: AgentUpdateOutcomeSchema,
        })
      if (decision?.kind === "replay") {
        if ("checkbox_only" in decision.body) {
          checkboxOnly = true
          checkboxVersionId = decision.body.version_id
        } else {
          proposed = decision.body
        }
        return true
      }
      // A replay returns the first result. Do not re-evaluate authorization for a request that already succeeded, even
      // if the owner changed the type afterwards.
      const requestedSourceType = request.source?.source_type
      if (author.kind === "agent" && requestedSourceType !== undefined
        && (current.source_type === "user_note" || requestedSourceType.trim().toLowerCase() === "user_note")
        && requestedSourceType !== current.source_type) {
        throw new EngineError("forbidden", 403, "An Agent may only preserve an existing user_note source type", "source_type")
      }
      const expectedBaseVersionId = current.latest_version_id ?? current.current_version_id
      // A direct checkbox update is accepted only against the current base version. An older valid version can still
      // submit a held proposal, which is checked for conflicts on acceptance.
      checkboxOnly = baseVersionId === expectedBaseVersionId && authority?.actor.delegation !== undefined
        && await isTaskCheckboxUpdate(tx, engine, current, request, metadata)
      if (requiresProposal && !checkboxOnly) {
        const base = await tx.query("SELECT id FROM versions WHERE entry_id = $1 AND id = $2 AND index_state = 'indexed'", [entryId, baseVersionId])
        if (base.rows.length === 0) throw new EngineError("not_found", 404, "Version not found")
        proposed = await createChangeProposal(tx, engine, { entryId, baseVersionId,
          title: metadata?.title ?? "修改建议", prepared, ...(metadata?.sources === undefined ? {} : { sources: metadata.sources }), ...(authority === undefined ? {} : { actor: authority.actor }) })
        if (decision !== undefined) await completeIdempotentCommand({ tx, decision, status: 202, body: proposed })
        await ledger?.(tx, { entryId, versionId: prepared.id, versionCreated: false })
        return true
      }
      if (baseVersionId !== expectedBaseVersionId) {
        throw new EngineError("conflict", 409, "base version does not match the latest entry version", "base_version_id")
      }
      if (updateSource !== undefined) await updateSource(tx)
      await writePreparedVersion(tx, engine, {
        entryId,
        version: prepared,
        ...(checkboxOnly ? { sourceReplayVersionId: baseVersionId } : {}),
        authorship: versionAuthorship(authority?.actor, metadata?.authorRef),
        ...(metadata?.sources === undefined ? {} : { sources: metadata.sources }),
        ...(authority === undefined ? {} : { sourceActor: authority.actor }),
        provenance: {
          source_type: request.source?.source_type ?? current.source_type,
          tier: intent.tier,
          write_intent: intent.intent,
          updated_from: baseVersionId,
          ...versionMetadataProvenance(metadata),
          ...(checkboxOnly ? { checkbox_only: true } : {}),
          written_at: new Date().toISOString(),
        },
      })
      if (checkboxOnly) await tx.query("UPDATE versions SET message = '勾选待办' WHERE id = $1", [prepared.id])
      await enqueuePreparedVersion(tx, { tenant: engine.tenant, entryId, prepared })
      // The ledger write-back runs after enqueueing: it looks up the parse job by version.
      await ledger?.(tx, { entryId, versionId: prepared.id, versionCreated: true })
      await tx.query("UPDATE entries SET input_hash = $1, updated_at = now() WHERE id = $2", [
        inputHash(input),
        entryId,
      ])
      // The Space move follows the version write in the same transaction, so a version conflict, a deleted entry or a
      // failed move rolls everything back together.
      await moveSpace(tx, current, target)
      if (checkboxOnly) {
        checkboxVersionId = prepared.id
        if (decision !== undefined) await completeIdempotentCommand({ tx, decision, status: 202,
          body: { checkbox_only: true, entry_id: entryId, version_id: prepared.id } })
      }
      return true
    })
  } catch (error) {
    await discardPreparedVersion(engine, prepared)
    throw error
  }
  // The entry turned out to be missing or deleted under the row lock. The capture in L0 is outside the transaction and
  // must be discarded here.
  if (!written) {
    await discardPreparedVersion(engine, prepared)
    return undefined
  }
  const writtenVersionId = proposed?.proposed_version_id ?? checkboxVersionId ?? prepared.id
  if (writtenVersionId !== prepared.id) await discardPreparedVersion(engine, prepared)
  const updated = await loadEntry(engine, entryId)
  if (updated === undefined) return undefined
  const latest = await loadVersion(engine, writtenVersionId)
  return { ...receiptFor(updated, latest, writtenVersionId), ...(proposed === undefined ? {} : { proposal: proposed }),
    version_created: proposed === undefined,
    ...(checkboxOnly ? { checkbox_only: true, latest_version_id: writtenVersionId } : {}) }
}

export async function deleteEntryInTransaction(
  tx: Transaction,
  engine: Engine,
  command: {
    readonly entryId: string
    readonly mode: "delete" | "purge"
    /** tenant.delete already cleared both stores and owns the exclusive lifecycle write fence. */
    readonly tenantProjectionAlreadyCleared?: boolean
    /**
     * `delete` mode only, for a memory forgotten through the API (`cloud-api/memory-forgetting.ts`): the tombstone is
     * written and the entry leaves the index, but no cleanup job is queued, so its text and derived rows stay and
     * `POST /v2/memories/{id}/restore` brings it back at once, unchanged. The caller records the `forgotten` relation in
     * the same transaction; `requeueStuckDeletions` leaves such a tombstone alone. A purge cleans it like any other.
     */
    readonly deferCleanup?: boolean
  },
): Promise<{
  readonly cleanupJobVersionId: string
} | undefined> {
  await guardTenantLifecycleWrite(tx, engine.tenant)
  // Trash is reversible: live source checks hide dependent memories while the
  // source is tombstoned, and restoration makes them usable again. Only physical
  // purge retires their claims and queues their private evidence for erasure.
  const memoryEntries = command.mode === "purge"
    ? await retireAccountMemoryForEntry(tx, engine, command.entryId)
    : []
  for (const entryId of memoryEntries) {
    if (entryId !== command.entryId) await deleteEntryInTransaction(tx, engine, {
      entryId, mode: "purge",
      ...(command.tenantProjectionAlreadyCleared === undefined
        ? {} : { tenantProjectionAlreadyCleared: command.tenantProjectionAlreadyCleared }),
    })
  }
  // A purge stops this entry's in-flight processing the same way as `cancelVersionProcessing`: queued jobs become
  // cancelled, claimed jobs get `cancel_requested_at` and are stopped by the lease fence at commit. Only
  // `CANCELLABLE_JOB_STAGES` are stopped, not the projection and purge jobs enqueued below. Correctness comes from the
  // deletion check in each stage commit (`entryRetiredForProcessing`); this only saves OCR, transcription and embedding
  // cost.
  //
  // Purge mode only: a soft delete can be undone, and a restore before cleanup relies on in-flight jobs finishing.
  //
  // `SKIP LOCKED`: do not wait for a worker that holds its job row while committing. The caller may hold the entry row,
  // and a worker locks job then entry, so waiting would deadlock.
  if (command.mode === "purge") {
    await tx.query(
      `UPDATE jobs
          SET status = CASE WHEN status = 'running' THEN status ELSE 'cancelled' END,
              cancel_requested_at = now(),
              updated_at = now()
        WHERE id IN (
          SELECT id FROM jobs
           WHERE tenant = $1 AND entry_id = $2 AND stage = ANY($3::text[])
             AND status IN ('queued', 'running', 'not_configured')
           ORDER BY id
           FOR UPDATE SKIP LOCKED
        )`,
      [engine.tenant, command.entryId, [...CANCELLABLE_JOB_STAGES]],
    )
  }
  // The tombstone and the job must be written in one transaction. Otherwise a crash leaves the entry in cleanup_pending
  // with no job: derived data and projection points remain, and in purge mode the L0 original is never deleted.
  // `requeueStuckDeletions` recovers entries already stuck.
  //
  // `deletion_mode` is written in the same statement. `deletion_status` is identical for both modes, so without the
  // stored mode reconciliation could only guess and would downgrade a purge to a soft delete.
  //
  // A soft delete of an existing tombstone changes nothing: it does not reset `cleanup_completed` to `cleanup_pending`
  // or enqueue another cleanup, because a restore would then assume derived data still exists. A purge may upgrade a
  // soft-delete tombstone or repeat on a purge tombstone; a soft delete never downgrades a purge.
  const updated = await tx.query<EntryRow>(
    `UPDATE entries
        SET deleted = TRUE, deletion_status = 'cleanup_pending', deletion_mode = $2, updated_at = now()
      WHERE id = $1 AND tenant = $3 AND (deleted = FALSE OR $2 = 'purge')
        AND NOT EXISTS (
          SELECT 1 FROM lifecycle_purges p WHERE p.entry_id = entries.id AND p.phase = 'completed'
        )
      RETURNING *`,
    [command.entryId, command.mode, engine.tenant],
  )
  const tombstoned = updated.rows[0]
  if (tombstoned === undefined) {
    const existing = await tx.query<EntryRow>(
      "SELECT * FROM entries WHERE id = $1 AND tenant = $2 FOR UPDATE",
      [command.entryId, engine.tenant],
    )
    const row = existing.rows[0]
    if (row === undefined || !row.deleted) return undefined
    // A purge of a tombstone whose purge already completed changes nothing. Resetting it to cleanup_pending would make
    // reconciliation enqueue purge jobs forever, because the purge job returns early on completed entries.
    if (command.mode === "purge") {
      return { cleanupJobVersionId: deletionJobVersionId(command.entryId, row.latest_version_id) }
    }
    // A purge is already under way: this soft delete does nothing and reports not found.
    if (row.deletion_mode === "purge") return undefined
    return { cleanupJobVersionId: deletionJobVersionId(command.entryId, row.latest_version_id) }
  }
  // Runs after the `entries` update, which already holds the Space lock. A memory forgotten through the API
  // (`deferCleanup`) keeps its text like its other rows: before its first processing the buffer is the only copy, and
  // erasing it would leave nothing to restore. Reads skip deleted entries; erasing (a purge) still clears it.
  if (command.deferCleanup !== true) await eraseFreshTextOfEntry(tx, engine.tenant, command.entryId)
  if (command.mode === "purge") {
    // A purged entry leaves snapshots and existing export archives at request time, without waiting for the
    // asynchronous purge job. Lock order: Space, then snapshot and job rows. The repeat at job completion is a no-op.
    await eraseSnapshotFilesOfEntry(tx, engine.tenant, command.entryId)
    await invalidateSpaceExportsOfEntry(tx, engine.tenant, command.entryId)
    // Dreaming proposals hold statements and verbatim quotes of this entry, so they are erased now as well. Developer
    // API only.
    if (developerApiEnabled(engine.env)) {
      await eraseProposalsOfEntry(tx, engine.tenant, command.entryId)
      // Topic members and generated topic text made from this entry (migration 0144).
      await eraseKnowledgeOfEntry(tx, engine.tenant, command.entryId)
      // Answer replays may contain its text, so all replays of this tenant are invalidated.
      await forgetAnswerReplays(tx, engine.tenant)
    }
  }
  // Skipped during tenant deletion: the tenant's change table is about to be cleared and the write would not pass the
  // lifecycle fence. A purge on a soft-delete tombstone records a second `delete`; consumers treat it as idempotent.
  if (!command.tenantProjectionAlreadyCleared) recordChange(tx, { entryId: command.entryId, op: "delete" })
  const projection = command.tenantProjectionAlreadyCleared
    ? undefined
    : await recordProjectionDelete(tx, { tenant: engine.tenant, entryId: command.entryId })
  // The projection delete is enqueued before cleanup or purge: `fair_rank` follows insertion order within the
  // transaction, so the vector index receives the delete before purge clears the delete intent from the ledger (see
  // lifecycle/purge-relational.ts). If the order is lost the point becomes an orphan that `reconcileSearchProjection`
  // removes.
  if (engine.searchIndex !== undefined && projection !== undefined) {
    await enqueueJob(tx, {
      tenant: engine.tenant,
      entryId: command.entryId,
      versionId: projection.workId,
      stage: "projection",
    })
  }
  const cleanupJobVersionId = deletionJobVersionId(command.entryId, tombstoned.latest_version_id)
  if (command.mode === "delete" && command.deferCleanup === true) return { cleanupJobVersionId }
  await enqueueJob(tx, {
    tenant: engine.tenant,
    entryId: command.entryId,
    versionId: cleanupJobVersionId,
    stage: command.mode === "purge" ? "purge" : "cleanup",
  })
  return { cleanupJobVersionId }
}

export async function deleteEntry(
  engine: Engine,
  entryId: string,
  mode: "delete" | "purge",
): Promise<EntryReceipt | undefined> {
  const outcome = await engine.db.transaction((tx) => deleteEntryInTransaction(tx, engine, { entryId, mode }))
  if (outcome === undefined) return undefined
  const tombstoned = await loadEntry(engine, entryId)
  if (tombstoned === undefined) return undefined
  const latest = await loadVersion(engine, tombstoned.latest_version_id)
  // `mode` appears only on the direct receipt of a delete or purge; list and read receipts of a tombstone do not carry
  // it.
  return { ...receiptFor(tombstoned, latest, tombstoned.latest_version_id ?? ""), mode }
}

export type RestoreEntryOutcome = {
  readonly entryId: string
  // False only when the entry was not a tombstone at call time, so a repeated call is a safe no-op.
  readonly restored: boolean
  // Whether the cleanup job already removed the derived data, so the entry must run through the pipeline again to be
  // retrievable.
  readonly reprocessQueued: boolean
}

/**
 * Preparation for `restoreEntry` that runs outside any transaction: requests cancellation of the cleanup or purge job
 * and checks the embedder.
 *
 * Returns `undefined` when the entry is not a tombstone (an idempotent no-op; the caller need not open a transaction).
 * Not found and non-restorable purge still throw.
 *
 * The cancellation must commit on its own before the restore transaction. `requestJobCancellation` cancels a queued job
 * at once and sets `cancel_requested_at` on a running one; `commitFencedJob` rechecks that flag before committing, so a
 * half-run cleanup rolls back completely, but only if the flag is already committed and visible to it.
 *
 * The embedder check stays outside the transaction so no row lock is held across a network call. Both steps are
 * unlocked estimates; the binding decision is made under `FOR UPDATE` in `restoreEntryInTransaction`.
 */
export async function prepareRestoreEntry(engine: Engine, entryId: string): Promise<EntryRow | undefined> {
  const before = await loadEntry(engine, entryId)
  if (before === undefined) throw new EngineError("not_found", 404, "entry not found")
  if (!before.deleted) return undefined
  if (before.deletion_mode === "purge") {
    throw new EngineError("conflict", 409, "the entry was purged and its original is erased; it cannot be restored", "deletion_mode")
  }

  const cleanupVersionId = deletionJobVersionId(entryId, before.latest_version_id)
  const cleanupJob = await engine.db.query<{ readonly id: string }>(
    `SELECT id FROM jobs
      WHERE tenant = $1 AND version_id = $2 AND stage IN ('cleanup', 'purge')
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [engine.tenant, cleanupVersionId],
  )
  const cleanupJobId = cleanupJob.rows[0]?.id
  if (cleanupJobId !== undefined) await requestJobCancellation(engine.db, cleanupJobId)

  if (before.deletion_status !== "cleanup_pending" && before.latest_version_id !== null) {
    await assertEmbedderReadyForEntry(engine, entryId)
  }
  return before
}

/**
 * Removes a delete-mode tombstone. The `FOR UPDATE` lock on the `entries` row serializes the final decision.
 *
 * The cleanup job's `commitFencedJob` first sets `deletion_status` to 'cleanup_running' and holds the row lock until it
 * commits or rolls back. This lock therefore sees either an untouched 'cleanup_pending' (derived data intact) or the
 * final state, never an in-flight value. Any status other than 'cleanup_pending' means cleanup ran at least partly: the
 * latest version is set back to 'accepted' and a parse job is enqueued, without a new version, so lineage is kept.
 *
 * Callers must run `prepareRestoreEntry` first, or a cleanup job may still be in flight without a cancellation request.
 */
export async function restoreEntryInTransaction(
  tx: Transaction,
  engine: Engine,
  entryId: string,
  /**
   * Set only by `restoreMemory` (`cloud-api/memory-forgetting.ts`), which ends the record of the forget in the same
   * transaction. Every other restore (`/v2` by id or path, `/v1`, the host runtime, a tree restore) refuses a memory
   * forgotten through `DELETE /v2/memories/{id}`: bringing back only the Entry would strand what was hidden with it.
   */
  options: { readonly forgottenMemory?: true } = {},
): Promise<RestoreEntryOutcome> {
  await guardTenantLifecycleWrite(tx, engine.tenant)
  const locked = await tx.query<EntryRow>(
    "SELECT * FROM entries WHERE id = $1 AND tenant = $2 FOR UPDATE",
    [entryId, engine.tenant],
  )
  const current = locked.rows[0]
  if (current === undefined) throw new EngineError("not_found", 404, "entry not found")
  if (!current.deleted) return { entryId, restored: false, reprocessQueued: false }
  if (current.deletion_mode === "purge") {
    throw new EngineError("conflict", 409, "the entry was purged and its original is erased; it cannot be restored", "deletion_mode")
  }
  if (options.forgottenMemory !== true && current.memory_kind !== null && await isForgottenThroughApi(tx, engine.tenant, entryId)) {
    throw new EngineError("memory_forgotten", 409, "This memory was forgotten; restore it with POST /v2/memories/{memory_id}/restore", "entry_id")
  }
  await tx.query(
    `UPDATE entries
        SET deleted = FALSE, deletion_status = NULL, deletion_mode = NULL, updated_at = now()
      WHERE id = $1`,
    [entryId],
  )
  await scheduleProjectionRestore(tx, engine, { tenant: engine.tenant, entryIds: [entryId] })
  recordChange(tx, { entryId, op: "restore" })

  const needsReprocess = current.deletion_status !== "cleanup_pending" && current.latest_version_id !== null
  if (needsReprocess && current.latest_version_id !== null) {
    await tx.query(
      "UPDATE versions SET status = 'accepted', error = NULL, updated_at = now() WHERE id = $1",
      [current.latest_version_id],
    )
    // As in `retryEntry`, old jobs in 'failed' or 'not_configured' are marked dead. A 'not_configured' job still
    // occupies `jobs_active_stage_uq`, so the parse job enqueued below would be dropped by ON CONFLICT DO NOTHING and
    // the version would stay in accepted with no runnable job.
    await tx.query(
      "UPDATE jobs SET status = 'dead', updated_at = now() WHERE version_id = $1 AND status IN ('failed', 'not_configured')",
      [current.latest_version_id],
    )
    await enqueueJob(tx, {
      tenant: engine.tenant,
      entryId,
      versionId: current.latest_version_id,
      stage: "parse",
    })
  }
  return { entryId, restored: true, reprocessQueued: needsReprocess }
}

/**
 * Compensation after a failed restore: enqueues a cleanup when the tombstone is still pending cleanup and has no live
 * deletion job.
 */
export async function requeueCancelledCleanup(engine: Engine, entryId: string): Promise<void> {
  await engine.db.transaction(async (tx) => {
    const locked = await tx.query<{
      readonly latest_version_id: string | null
      readonly active_deletion_jobs: number
    }>(
      `SELECT e.latest_version_id,
              (SELECT count(*)::int FROM jobs AS j
                WHERE j.tenant = e.tenant AND j.entry_id = e.id
                  AND j.stage IN ('cleanup', 'purge')
                  AND j.status IN ('queued', 'running', 'not_configured')) AS active_deletion_jobs
         FROM entries AS e
        WHERE e.id = $1 AND e.tenant = $2
          AND e.deleted = TRUE
          AND e.deletion_status = 'cleanup_pending'
          AND e.deletion_mode IS DISTINCT FROM 'purge'
        FOR UPDATE OF e`,
      [entryId, engine.tenant],
    )
    const row = locked.rows[0]
    if (row === undefined || row.active_deletion_jobs > 0) return
    await enqueueJob(tx, {
      tenant: engine.tenant,
      entryId,
      versionId: deletionJobVersionId(entryId, row.latest_version_id),
      stage: "cleanup",
    })
  })
}

/**
 * Removes a delete-mode tombstone, coordinating with a cleanup job that may already have run so the caller does not
 * need to know how far it got.
 *
 * Only `delete` mode can be restored; `purge` has erased the L0 original and is rejected. A NULL mode is a row from
 * before migration 0013 and must not be treated as purge: only an explicit 'purge' is rejected.
 *
 * Callers that need the restore inside their own transaction use `prepareRestoreEntry` and `restoreEntryInTransaction`
 * instead.
 */
export async function restoreEntry(engine: Engine, entryId: string): Promise<RestoreEntryOutcome> {
  const before = await prepareRestoreEntry(engine, entryId)
  if (before === undefined) return { entryId, restored: false, reprocessQueued: false }
  return engine.db.transaction((tx) => restoreEntryInTransaction(tx, engine, entryId))
}
