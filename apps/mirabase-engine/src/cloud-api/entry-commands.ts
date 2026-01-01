import type { Transaction } from "@mirabase/database"
import { capturedSize, rewriteEdit } from "../entries/version-edit.js"
import { z } from "zod"

import type { DeveloperApiLimits } from "../developer-api/config.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { assertEmbedderReadyForEntry } from "../entries/embedding-gate.js"
import { deleteEntryInTransaction } from "../entries/entries.js"
import { findActiveJob, retryFailedStage } from "../entries/entry-retry.js"
import type { EntryRow } from "../entries/entry-state.js"
import { enqueuePreparedVersion, writePreparedVersion } from "../entries/entry-version.js"
import { beginEntryWriteAuthority, lockEntryWriteTarget, type EntryWriteAccess, type EntryWritePolicy } from "../entries/entry-write-authority.js"
import { versionAuthorship } from "../entries/version-metadata.js"
import { prepareVersionReplay, replayProvenance } from "../entries/version-replay.js"
import { newId } from "../ids.js"
import { parsePath } from "../paths/normalize.js"
import { createSubtreeBudget, openPathWriter, type PathWriter } from "../paths/store.js"
import { assertEntryInWriteRoot } from "../paths/write-root.js"
import { entryWriteActor } from "../entries/authorized-entry-writes.js"
import { recordGovernanceEvent } from "../access/access-events.js"
import type { AuthContext } from "../access/auth/index.js"
import { cloudInputString } from "../requests/cloud-input-string.js"
import { applyEntryAttributes, normalizedInstant, OccurredAtSchema } from "./entry-attributes.js"
import {
  MetadataPatchSchema, MetadataSchema, metadataLabels, patchedLabels, type EntryMetadata, type EntryMetadataPatch,
} from "../entries/entry-metadata.js"
import { assertPreconditions, type EntryPreconditions } from "./file-precondition.js"
import { withSpaceWriteSlot, type DeveloperLimiter } from "./developer-limits.js"
import {
  beginIdempotentCommand, beginOptionalIdempotentCommand, completeIdempotentCommand, completeOptionalIdempotentCommand,
  idempotentRecordExists,
} from "../requests/idempotency.js"
import type { FileDeletion } from "./file-write.js"
import { DeveloperEntrySchema, readDeveloperEntry, requireDeveloperEntry, type DeveloperEntry } from "./resources/developer-entry.js"
import { entryNotFound, readVisibleEntry, readVisibleVersion, type VisibleEntry } from "../entries/entry-store.js"
import { reprocessFromCapture } from "./entry-reprocess.js"
import { documentReview } from "./document-review.js"
import type { ConversationReview } from "../entries/entry-create.js"
import { retryWhileRowBusy, spaceWriteTransaction } from "./space-write-transaction.js"
import { engineInTransaction, scopeEngine } from "../access/tenant-scope.js"
import { applyDelete, assertOwned, proposalBoundary, restoreEntryWithPath, RESTORE_OPERATION } from "./tree-operations.js"
import {
  assertIngestCapacity, assertTenantUsageRoom, chargeSpaceUsage, releaseStoredBytes,
} from "./usage-counters.js"

/**
 * Writes on `/v2/entries/{id}`. The order matches the header comment of `usage-counters.ts`: quota and backpressure
 * before the transaction, write authority, Space lock, idempotency check, charge, write. The Space is known only after
 * reading the entry, so the entry is read once first and a write slot is taken only after the visibility check.
 * Authorization and ownership are checked again in the transaction; conclusions from the first read are not carried
 * into the commit.
 *
 * Files are addressed by path: content through `files`, names through `tree/operations`. The commands here act on the
 * version chain, processing and lifecycle.
 */
export const UpdateEntryRequestSchema = z.object({
  title: cloudInputString(512, "trim", "nonempty").optional(),
  memory_exclude: z.boolean().optional(),
  metadata: MetadataSchema.optional(),
  metadata_patch: MetadataPatchSchema.optional(),
  // When the source occurred. `null` clears it; time filters then use the write time.
  occurred_at: OccurredAtSchema.nullable().optional(),
}).strict().refine(
  (input) => input.title !== undefined || input.memory_exclude !== undefined || input.metadata !== undefined
    || input.metadata_patch !== undefined || input.occurred_at !== undefined,
  "nothing to update",
).refine(
  // One replaces everything and the other merges by key; given together, their order would be ambiguous.
  (input) => input.metadata === undefined || input.metadata_patch === undefined,
  { message: "send metadata or metadata_patch, not both", path: ["metadata_patch"] },
)

export const RevertEntryRequestSchema = z.object({ version_id: z.string().min(1).max(256) }).strict()

export const JobReceiptSchema = z.object({ job_id: z.string() }).strict()

export type JobReceipt = Readonly<z.infer<typeof JobReceiptSchema>>

export type EntryCommandContext = {
  readonly limiter: DeveloperLimiter
  readonly limits: DeveloperApiLimits
}

export type LockedEntry = { readonly policy: EntryWritePolicy; readonly entry: EntryRow; readonly latestVersionId: string }

function latestOf(entry: EntryRow): string {
  if (entry.latest_version_id === null) throw entryNotFound()
  return entry.latest_version_id
}

export type EntryWrite = { readonly policy: EntryWritePolicy; readonly writer: PathWriter }

/**
 * Takes write authority, then locks the Space. The idempotency check comes after this and before the entry row lock: a
 * replay must not become a 404 because the entry was deleted later.
 */
export async function openEntryWrite(
  tx: Transaction,
  scoped: Engine,
  auth: AuthContext,
  input: { readonly access: EntryWriteAccess; readonly spaceId: string },
): Promise<EntryWrite> {
  const policy = await beginEntryWriteAuthority(tx, scoped, entryWriteActor(auth), input.access)
  return { policy, writer: await openPathWriter(policy, input.spaceId) }
}

type RecordedCommand<T> = {
  readonly entryId: string
  readonly access: EntryWriteAccess
  readonly key: string | undefined
  readonly operation: string
  readonly input: unknown
  readonly responseSchema: z.ZodType<T>
}

/**
 * A command by id must read the entry to learn the Space, but after the command commits the entry may no longer be
 * visible: trashed after a revert, or purged with an empty `latest_version_id`. A retry with the same key after a lost
 * response must get the first receipt or a 410, never a 404, so the ledger is consulted before visibility.
 *
 * Only requests with a ledger row enter the write transaction; others take no extra lock. The Space is read from the
 * tombstone row regardless of visibility, and target authorization still runs in the transaction: a caller that can no
 * longer reach the Space falls back to the normal path and gets the same 404 as for a missing entry.
 */
export async function replayRecordedCommand<T>(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  command: RecordedCommand<T>,
): Promise<T | undefined> {
  const { access, entryId, key } = command
  if (key === undefined) return undefined
  const scoped = scopeEngine(engine, auth)
  if (!await idempotentRecordExists(scoped.db, auth, key)) return undefined
  const row = (await scoped.db.query<{ readonly collection_id: string }>(
    "SELECT collection_id FROM entries WHERE tenant = $1 AND id = $2", [auth.tenant_id, entryId],
  )).rows[0]
  if (row === undefined) return undefined
  const spaceId = row.collection_id
  try {
    return await withSpaceWriteSlot(context.limiter, auth, spaceId, () => spaceWriteTransaction(scoped, async (tx) => {
      await openEntryWrite(tx, scoped, auth, { access, spaceId })
      const decision = await beginIdempotentCommand(tx, { ...command, auth })
      return decision.kind === "replay" ? decision.body : undefined
    }))
  } catch (error) {
    if (error instanceof EngineError && error.status === 404) return undefined
    throw error
  }
}

/**
 * An agent changing someone else's entry is subject to `write_mode`, as for files. The write root is checked first
 * (lock order): a member with a write root may only change files inside it, and of the entries without a path only its
 * own private memories.
 */
export async function lockOwnedEntry(
  write: EntryWrite,
  entryId: string,
  /** Also an entry in the trash (a forgotten memory being restored or erased). The checks are the same. */
  options: { readonly includeDeleted?: true } = {},
): Promise<LockedEntry> {
  const { policy, writer } = write
  const entry = await lockEntryWriteTarget(policy, { entryId, spaceId: writer.spaceId, ...options })
  if (entry === undefined) throw entryNotFound()
  await assertEntryInWriteRoot(writer, entry, "entry_id")
  assertOwned({ ownerBoundary: await proposalBoundary(writer, policy) }, entry)
  return { policy, entry, latestVersionId: latestOf(entry) }
}

/**
 * A version is immutable, so a change appends a new version that shares the bytes (`prepareVersionReplay`) and runs the
 * full processing chain. Revert and retitle both work this way. `updated_from` is the real predecessor, so the version
 * chain stays unbroken.
 */
async function appendReplay(
  tx: Transaction,
  scoped: Engine,
  locked: LockedEntry,
  input: {
    readonly sourceVersionId: string
    readonly operation: "revert" | "replace"
    readonly title?: string
    /**
     * Whether memories distilled from the new version take effect, decided for the caller as for a direct write
     *. The replayed provenance carries the decision recorded for
     * whoever wrote the source version; without this a key lacking `memory:confirm` could revert to a version an owner
     * wrote and have it distilled as confirmed memory again.
     */
    readonly review: ConversationReview
  },
): Promise<void> {
  const { entry, latestVersionId, policy } = locked
  const replay = await prepareVersionReplay(tx, entry.id, input.sourceVersionId)
  const { actor: _originalActor, checkbox_only: _originalCheckbox, ...provenance } = replayProvenance(replay.provenance)
  // A revert puts back the whole original of an earlier version (`version-edit.ts`). A retitle keeps the bytes and
  // records nothing.
  const edit = input.operation === "revert"
    ? await rewriteEdit(tx, capturedSize(replay.prepared.capture.meta), latestVersionId)
    : undefined
  await writePreparedVersion(tx, scoped, {
    entryId: entry.id, version: replay.prepared, sourceReplayVersionId: input.sourceVersionId,
    provenance: {
      ...provenance, ...(input.title === undefined ? {} : { title: input.title }), ...(edit === undefined ? {} : { edit }),
      updated_from: latestVersionId, operation: input.operation, written_at: new Date().toISOString(),
      documentReview: input.review,
    },
    authorship: versionAuthorship(policy.actor),
    ...(input.operation === "revert" ? { restoredFrom: input.sourceVersionId } : {}),
  })
  await enqueuePreparedVersion(tx, { tenant: policy.actor.tenantId, entryId: entry.id, prepared: replay.prepared })
}

async function assertReplayRoom(scoped: Engine, auth: AuthContext, limits: DeveloperApiLimits, entryId: string): Promise<void> {
  await assertTenantUsageRoom(scoped.db, limits, { tenantId: auth.tenant_id, metric: "writes", amount: 1 })
  await assertIngestCapacity(scoped.db, limits, auth.tenant_id)
  await assertEmbedderReadyForEntry(scoped, entryId)
}

/**
 * Revert and retitle produce no new bytes: `storage_bytes` measures what is in the object store, and bytes shared
 * between versions count once.
 */
function chargeWrite(tx: Transaction, limits: DeveloperApiLimits, auth: AuthContext, spaceId: string): Promise<void> {
  return chargeSpaceUsage(tx, limits, { tenantId: auth.tenant_id, spaceId, metric: "writes", amount: 1 })
}

/**
 * Updates an entry. The title lives in `captures.provenance`, a fact of the version, and `documents.title` is indexed,
 * so changing only that column would leave the new title unsearchable. A retitle is therefore a new version and runs
 * the processing chain. An unchanged title does nothing.
 *
 * A file's title is the name in its path and is changed through `tree/operations`; a title set here would read back as
 * the old name.
 *
 * `memory_exclude`, `metadata` and `occurred_at` are columns on the entry (`entry-attributes.ts`) and change in the
 * same transaction as the title, so a request takes effect entirely or not at all. `memory_exclude` stops distillation
 * of the entry; it does not affect knowledge retrieval, creates no version and is not a content change, so no change
 * event is written.
 */
export async function updateEntryCommand(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  command: {
    readonly entryId: string; readonly title?: string; readonly memoryExclude?: boolean; readonly metadata?: EntryMetadata
    /**
     * Merge by key: the current value is read under the entry's row lock, so two callers changing different keys do not
     * overwrite each other.
     */
    readonly metadataPatch?: EntryMetadataPatch
    /** When the source occurred; `null` clears it. */
    readonly occurredAt?: string | null
  },
): Promise<DeveloperEntry> {
  const { entryId, title, memoryExclude, metadataPatch } = command
  const labels = command.metadata === undefined ? undefined : metadataLabels(command.metadata)
  const occurredAt = command.occurredAt === undefined || command.occurredAt === null ? command.occurredAt : normalizedInstant(command.occurredAt)
  const scoped = scopeEngine(engine, auth)
  const current = await readDeveloperEntry(engine.db, auth, entryId)
  if (current === undefined) throw entryNotFound()
  if (title !== undefined && current.file !== null) {
    throw new EngineError("validation_error", 422, "a file is named by its path; rename it with tree/operations", "title")
  }
  const retitle = title !== undefined && current.title !== title
  const retimed = occurredAt !== undefined && occurredAt !== (current.occurred_at ?? null)
  // Whether the metadata changed is decided after the lock: `current.metadata` read here includes `mirabase.mode` and
  // is unlocked.
  if (!retitle && !retimed && labels === undefined && metadataPatch === undefined && (memoryExclude === undefined || memoryExclude === current.memory_exclude)) return current
  if (retitle) await assertReplayRoom(scoped, auth, context.limits, entryId)
  return withSpaceWriteSlot(context.limiter, auth, current.space_id, () => retryWhileRowBusy(() => spaceWriteTransaction(scoped, async (tx) => {
    const write = await openEntryWrite(tx, scoped, auth, { access: "write", spaceId: current.space_id })
    const locked = await lockOwnedEntry(write, entryId)
    const stored = metadataPatch === undefined ? [] : (await tx.query<{ readonly labels: readonly string[] }>(
      "SELECT labels FROM entries WHERE tenant = $1 AND id = $2", [auth.tenant_id, entryId],
    )).rows[0]?.labels ?? []
    const replaced = metadataPatch === undefined ? labels : patchedLabels(stored, metadataPatch)
    await applyEntryAttributes(tx, scoped, auth, locked.entry, {
      ...(memoryExclude === undefined ? {} : { memoryExclude }),
      ...(replaced === undefined ? {} : { labels: replaced }),
      ...(occurredAt === undefined ? {} : { occurredAt }),
    })
    if (retitle) {
      await chargeWrite(tx, context.limits, auth, current.space_id)
      await appendReplay(tx, scoped, locked, {
        sourceVersionId: locked.latestVersionId, operation: "replace", title, review: await documentReview(auth, write.writer, write.policy),
      })
    }
    return requireDeveloperEntry(tx, auth, entryId)
  })))
}

/**
 * Reverts to the content of an earlier version. The default is last-write-wins: like `PUT`, the predecessor is the
 * latest version after the lock. A revert easily overwrites a recent fix, and entries without a path cannot use
 * `files`, so `If-Match` is accepted here too. Reverting to the latest version is a no-op, but the precondition is
 * still checked.
 *
 * The editor role is enough, since an editor could `PUT` the old content back anyway. `/v1` requires owner and is
 * unchanged.
 */
export async function revertEntry(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  command: {
    readonly entryId: string
    readonly versionId: string
    readonly preconditions: EntryPreconditions
    readonly idempotencyKey: string | undefined
  },
): Promise<DeveloperEntry> {
  const { entryId, versionId, preconditions } = command
  const ledger = {
    key: command.idempotencyKey, operation: "v2:entries:revert", input: { entry_id: entryId, version_id: versionId, ...preconditions },
    responseSchema: DeveloperEntrySchema,
  }
  const replayed = await replayRecordedCommand(engine, auth, context, { ...ledger, entryId, access: "write" })
  if (replayed !== undefined) return replayed
  const scoped = scopeEngine(engine, auth)
  const current = await readDeveloperEntry(engine.db, auth, entryId)
  if (current === undefined) throw entryNotFound()
  await assertReplayRoom(scoped, auth, context.limits, entryId)
  return withSpaceWriteSlot(context.limiter, auth, current.space_id, () => retryWhileRowBusy(() => spaceWriteTransaction(scoped, async (tx) => {
    const write = await openEntryWrite(tx, scoped, auth, { access: "write", spaceId: current.space_id })
    const decision = await beginOptionalIdempotentCommand(tx, { ...ledger, auth })
    if (decision?.kind === "replay") return decision.body
    const locked = await lockOwnedEntry(write, entryId)
    assertPreconditions(locked.latestVersionId, preconditions)
    const target = await readVisibleVersion(tx, auth, entryId, versionId)
    if (target === undefined) throw new EngineError("not_found", 404, "Version not found", "version_id")
    if (target.index_state === "held") throw new EngineError("conflict", 409, "Accept the proposal before reverting to it", "version_id")
    if (versionId !== locked.latestVersionId) {
      await chargeWrite(tx, context.limits, auth, current.space_id)
      await appendReplay(tx, scoped, locked, {
        sourceVersionId: versionId, operation: "revert", review: await documentReview(auth, write.writer, write.policy),
      })
    }
    const body = await requireDeveloperEntry(tx, auth, entryId)
    await completeOptionalIdempotentCommand({ tx, decision, status: 200, body })
    return body
  })))
}

async function requireVisibleEntry(
  engine: Engine,
  auth: AuthContext,
  entryId: string,
  options: { readonly includeDeleted?: true } = {},
): Promise<VisibleEntry> {
  const visible = await readVisibleEntry(engine.db, auth, entryId, options)
  if (visible === undefined) throw entryNotFound()
  return visible
}

const REPROCESS_OPERATION = "v2:entries:reprocess"

function jobInFlight(jobId: string): EngineError {
  return new EngineError("job_in_flight", 409, "this Entry is still being processed", undefined, true, jobId)
}

/**
 * Reprocesses an entry. Without parameters, a failed latest version resumes from the failed stage and creates no
 * version. Otherwise this calls the `/v1` `reprocess`, which creates a target version and hits the fingerprint cache
 * when the parameters are unchanged.
 *
 * The `/v1` `conflict` carries `field: entry_id`, which a write transaction would translate to `space_busy`. Here the
 * wait is for processing to finish, not for a lock, so it has its own error code.
 */
export async function reprocessEntryCommand(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  command: { readonly entryId: string; readonly idempotencyKey: string | undefined },
): Promise<JobReceipt> {
  const { entryId } = command
  const replayed = await replayRecordedCommand(engine, auth, context, {
    entryId, access: "write", key: command.idempotencyKey, operation: REPROCESS_OPERATION, input: { entry_id: entryId },
    responseSchema: JobReceiptSchema,
  })
  if (replayed !== undefined) return replayed
  const scoped = scopeEngine(engine, auth)
  const visible = await requireVisibleEntry(engine, auth, entryId)
  await assertTenantUsageRoom(scoped.db, context.limits, { tenantId: auth.tenant_id, metric: "writes", amount: 1 })
  await assertIngestCapacity(scoped.db, context.limits, auth.tenant_id)
  return withSpaceWriteSlot(context.limiter, auth, visible.spaceId, () => spaceWriteTransaction(scoped, async (tx) => {
    const write = await openEntryWrite(tx, scoped, auth, { access: "write", spaceId: visible.spaceId })
    // A reprocess request is identified by its idempotency key (`reprocess_requests`); without one it is a new request.
    const decision = await beginIdempotentCommand(tx, {
      auth, key: command.idempotencyKey ?? newId("req"), operation: REPROCESS_OPERATION, input: { entry_id: entryId },
      responseSchema: JobReceiptSchema,
    })
    if (decision.kind === "replay") return decision.body
    const locked = await lockOwnedEntry(write, entryId)
    const active = await findActiveJob(tx, auth.tenant_id, entryId)
    if (active !== undefined) throw jobInFlight(active.id)
    await chargeWrite(tx, context.limits, auth, visible.spaceId)
    const latest = await tx.query<{ readonly status: string }>("SELECT status FROM versions WHERE id = $1", [locked.latestVersionId])
    const receipt = latest.rows[0]?.status === "failed"
      ? await retryFailedStage(tx, auth.tenant_id, entryId, locked.latestVersionId)
      : await reprocessFromCapture(engineInTransaction(scoped, tx), tx, auth, entryId, decision.key)
    const body: JobReceipt = { job_id: receipt.job_id }
    await completeIdempotentCommand({ tx, decision, status: 202, body })
    return body
  }))
}

/**
 * Returns the bytes the entry actually holds in the object store. Revert and reprocess share bytes (`captures` point to
 * the same original), so originals are deduplicated, matching the single charge at write time. Only file captures have
 * `size`; a URL counts the reservation recorded on the original at write time (`meta.reserved_bytes`). A URL original
 * without it was never charged and is not refunded.
 */
export async function storedBytesOf(tx: Transaction, entryId: string): Promise<number> {
  const row = (await tx.query<{ readonly bytes: string | number }>(
    `SELECT COALESCE(sum(size), 0)::bigint AS bytes FROM (
       SELECT DISTINCT ON (COALESCE(c.object_ref, c.l0_path))
              CASE WHEN c.kind = 'url' AND c.meta ->> 'reserved_bytes' ~ '^[0-9]+$' THEN (c.meta ->> 'reserved_bytes')::bigint
                   WHEN c.kind = 'url' THEN 0
                   WHEN c.meta ->> 'size' ~ '^[0-9]+$' THEN (c.meta ->> 'size')::bigint ELSE 0 END AS size
         FROM captures AS c
         JOIN versions AS v ON v.id = c.version_id
        WHERE v.entry_id = $1
        ORDER BY COALESCE(c.object_ref, c.l0_path), c.id
     ) AS origins`,
    [entryId],
  )).rows[0]
  return Number(row?.bytes ?? 0)
}

/**
 * Purges an entry: the `entry:delete` level, which requires `knowledge:manage` and owner, from either the live state or
 * the trash. It is irreversible, so the quota is refunded here; moving to the trash refunds nothing because the content
 * still takes space.
 *
 * No `writes` charge and no backpressure check: deleting is the only way out when the quota is exhausted, and
 * compliance deletions must not queue behind writes. A repeated request returns the same job and refunds once.
 */
export async function purgeEntryCommand(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  command: { readonly entryId: string; readonly idempotencyKey: string | undefined },
): Promise<JobReceipt> {
  const { entryId } = command
  const ledger = {
    key: command.idempotencyKey, operation: "v2:entries:purge", input: { entry_id: entryId }, responseSchema: JobReceiptSchema,
  }
  const replayed = await replayRecordedCommand(engine, auth, context, { ...ledger, entryId, access: "manage" })
  if (replayed !== undefined) return replayed
  const scoped = scopeEngine(engine, auth)
  const visible = await requireVisibleEntry(engine, auth, entryId, { includeDeleted: true })
  const { spaceId } = visible
  return withSpaceWriteSlot(context.limiter, auth, spaceId, () => spaceWriteTransaction(scoped, async (tx) => {
    const { policy } = await openEntryWrite(tx, scoped, auth, { access: "manage", spaceId })
    const decision = await beginOptionalIdempotentCommand(tx, { ...ledger, auth })
    if (decision?.kind === "replay") return decision.body
    const entry = await lockEntryWriteTarget(policy, { entryId, spaceId, includeDeleted: true })
    if (entry === undefined) throw entryNotFound()
    const firstRequest = entry.deletion_mode !== "purge"
    const stored = firstRequest ? await storedBytesOf(tx, entryId) : 0
    const outcome = await deleteEntryInTransaction(tx, scoped, { entryId, mode: "purge" })
    if (outcome === undefined) throw entryNotFound()
    const job = await tx.query<{ readonly id: string }>(
      `SELECT id FROM jobs WHERE version_id = $1 AND tenant = $2 AND stage = 'purge'
        ORDER BY created_at DESC, id DESC LIMIT 1`,
      [outcome.cleanupJobVersionId, auth.tenant_id],
    )
    const jobId = job.rows[0]?.id
    if (jobId === undefined) throw new EngineError("internal_error", 500, "purge has no job")
    if (firstRequest) {
      await releaseStoredBytes(tx, { tenantId: auth.tenant_id, spaceId, amount: stored })
      await recordGovernanceEvent(tx, scoped, auth, { action: "entry.purge", resourceKind: "entry", resourceId: entryId, spaceId })
    }
    const body: JobReceipt = { job_id: jobId }
    await completeOptionalIdempotentCommand({ tx, decision, status: 202, body })
    return body
  }))
}

/**
 * Moves an entry to the trash: the `file:trash` level, symmetric with `DELETE files`. An `ingest` entry has no path;
 * without this, only the owner-only purge would remain and an editor could not remove what it just added. Files work
 * too: the path is read after the Space lock is taken, when it can no longer change, and then follows the same route as
 * `DELETE files`, including the path tombstone. A second call is a 404; `Idempotency-Key` is not accepted.
 */
export async function trashEntryCommand(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  command: { readonly entryId: string; readonly preconditions: EntryPreconditions },
): Promise<FileDeletion> {
  const { entryId, preconditions } = command
  const scoped = scopeEngine(engine, auth)
  const visible = await readDeveloperEntry(engine.db, auth, entryId)
  if (visible === undefined) throw entryNotFound()
  const spaceId = visible.space_id
  await assertTenantUsageRoom(scoped.db, context.limits, { tenantId: auth.tenant_id, metric: "writes", amount: 1 })
  await assertIngestCapacity(scoped.db, context.limits, auth.tenant_id)
  return withSpaceWriteSlot(context.limiter, auth, spaceId, () => retryWhileRowBusy(() => spaceWriteTransaction(scoped, async (tx) => {
    const write = await openEntryWrite(tx, scoped, auth, { access: "trash", spaceId })
    const locked = await lockOwnedEntry(write, entryId)
    assertPreconditions(locked.latestVersionId, preconditions)
    await chargeWrite(tx, context.limits, auth, spaceId)
    const { file } = await requireDeveloperEntry(tx, auth, entryId)
    if (file !== null) {
      await applyDelete({
        tx, scoped, auth, writer: write.writer, policy: write.policy, budget: createSubtreeBudget(),
        ownerBoundary: await proposalBoundary(write.writer, write.policy), prepared: new Set(), deleteBatchId: undefined,
      }, { op: "delete", path: parsePath(file.path), recursive: false, field: "entry_id" })
    } else {
      if (await deleteEntryInTransaction(tx, scoped, { entryId, mode: "delete" }) === undefined) throw entryNotFound()
      await recordGovernanceEvent(tx, scoped, auth, { action: "entry.trash", resourceKind: "entry", resourceId: entryId, spaceId })
    }
    return { entry_id: entryId, deleted: true }
  })))
}

/**
 * Restores an entry together with its path. Transaction and order are in `restoreEntryWithPath`, which shares
 * `restoreOne` with `tree/operations`.
 */
export async function restoreEntryCommand(
  engine: Engine,
  auth: AuthContext,
  context: EntryCommandContext,
  command: { readonly entryId: string; readonly idempotencyKey: string | undefined },
): Promise<DeveloperEntry> {
  const { entryId, idempotencyKey } = command
  const replayed = await replayRecordedCommand(engine, auth, context, {
    entryId, access: "trash", key: idempotencyKey, operation: RESTORE_OPERATION, input: { entry_id: entryId },
    responseSchema: DeveloperEntrySchema,
  })
  if (replayed !== undefined) return replayed
  const { spaceId } = await requireVisibleEntry(engine, auth, entryId, { includeDeleted: true })
  return withSpaceWriteSlot(context.limiter, auth, spaceId, () => restoreEntryWithPath(engine, auth, context.limits, {
    entryId, spaceId, idempotencyKey,
  }))
}
