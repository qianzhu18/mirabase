import { timePhase } from "../observability/request-phases.js"
import type { Queryable, Transaction } from "@mirabase/database"
import { z } from "zod"

import { classifyFile } from "../adapters/parsers.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import type { DeveloperApiLimits } from "../developer-api/config.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { log } from "../observability/logger.js"
import { captureOriginOf, readCaptureBytes, type CaptureOriginRow } from "../entries/capture-origin.js"
import { updateEntryWithAuthority } from "../entries/entries.js"
import { createEntryWithAuthority, type ConversationReview, type VersionLineage } from "../entries/entry-create.js"
import { createEdit, rewriteEdit, versionSizeBytes, type VersionEdit } from "../entries/version-edit.js"
import { documentReview } from "./document-review.js"
import type { EntryRow } from "../entries/entry-state.js"
import { discardPreparedVersion, prepareVersion, type BytesCaptureInput, type ObjectCaptureInput, type PreparedVersion } from "../entries/entry-version.js"
import { beginEntryWriteAuthority, lockEntryWriteTarget, type EntryWriteAccess, type EntryWritePolicy } from "../entries/entry-write-authority.js"
import { L0ReadError } from "../entries/l0.js"
import { replaceFreshText, type FreshText } from "../fresh-text/buffer.js"
import { NATIVE_NOTE_MEDIA_TYPE } from "../entries/native-note.js"
import { newId } from "../ids.js"
import { isTaskRecordLayout, type ParsedPath } from "../paths/normalize.js"
import { experienceEnabled } from "../developer-api/experience-config.js"
import { taskFileFrontMatter } from "../experience/task-file.js"
import { TENANT_ADMIN_ROLE } from "./api-key-service.js"
import { chainTarget, walkPath, type WalkedNode } from "../paths/resolve.js"
import { assertChainInWriteRoot } from "../paths/write-root.js"
import {
  assertDestinationInScope, collectForDeletion, createSubtreeBudget, linkFile, openPathWriter, pathConflict, pathNotFound, retireNodes, type PathWriter,
} from "../paths/store.js"
import { hashBytes } from "../processing/lineage-hash.js"
import { entryWriteActor } from "../entries/authorized-entry-writes.js"
import type { AuthContext } from "../access/auth/index.js"
import { applyEntryAttributes, firstAttributeField, stampNewEntry, type EntryAttributes } from "./entry-attributes.js"
import { applyEditsMeasured, decodeEditableText, PATCH_TEXT_MAX_BYTES, type FileEdit } from "./file-edits.js"
import { assertPreconditions, baselineMoved } from "./file-precondition.js"
import { freshTextOf } from "./fresh-text.js"
import {
  beginOptionalIdempotentCommand, completeOptionalIdempotentCommand, type IdempotencyDecision,
} from "../requests/idempotency.js"
import { normalizeMediaType } from "../object-store/validation.js"
import { DeveloperEntrySchema, requireDeveloperEntry } from "./resources/developer-entry.js"
import { retryWhileRowBusy, spaceWriteTransaction } from "./space-write-transaction.js"
import { engineInTransaction, scopeEngine } from "../access/tenant-scope.js"
import {
  assertProposalRoom, proposalAuthor, ProposalReceiptSchema, submitProposal, type ProposalReceipt,
} from "./proposals.js"
import { applyDelete, proposalBoundary, proposalRequired } from "./tree-operations.js"
import { assertIngestCapacity, assertTenantUsageRoom, chargeSpaceUsage } from "./usage-counters.js"

/**
 * File writes on `/v2`. The identity of a file is its path: writes to one path are versions of one entry, and the same
 * bytes at two paths are two entries.
 *
 * The order matches the header comment of `usage-counters.ts`: write authority, Space lock, idempotency check, quota
 * and backpressure, charge, write.
 * Preparing the bytes (inline or in the object store) does not hold the Space lock. The first transaction runs
 * authorization, idempotent replay, preconditions and the unchanged-content check, and stores nothing if no original is
 * needed. Only a real write passes quota and backpressure and prepares the original; the second transaction then
 * repeats every check, so no conclusion from before the preparation is carried into the commit.
 */
export const FILE_SOURCE_TYPE = "file"

/**
 * Above the multipart threshold (`MULTIPART_THRESHOLD_BYTES`) use uploads: on this path all bytes are held in process
 * memory.
 */
export const FILE_PUT_MAX_BYTES = 16 * 1024 * 1024

export const FileWriteSchema = z.object({
  entry: DeveloperEntrySchema,
  version_id: z.string(),
  previous_version_id: z.string().optional(),
  version_created: z.boolean(),
}).strict()

export type FileWrite = Readonly<z.infer<typeof FileWriteSchema>>

export const FileDeletionSchema = z.object({ entry_id: z.string(), deleted: z.literal(true) }).strict()

export type FileDeletion = Readonly<z.infer<typeof FileDeletionSchema>>

/**
 * The ledger stores the receipt, not the status code, so the status is derived from it: a new version without a
 * predecessor is a create.
 */
export function fileWriteStatus(write: FileWrite): 200 | 201 {
  return write.version_created && write.previous_version_id === undefined ? 201 : 200
}

/**
 * Result of a file write: a version was written (or the content was unchanged), or the write became a proposal. The
 * latter happens only when the caller sent `Prefer: handling=proposal` and the write would otherwise be a 403
 * `proposal_required`.
 */
export type FileCommit = FileWrite | ProposalReceipt

export const FileCommitSchema = z.union([FileWriteSchema, ProposalReceiptSchema])

export function isProposal(commit: FileCommit): commit is ProposalReceipt {
  return "applied" in commit
}

export function fileCommitStatus(commit: FileCommit): 200 | 201 | 202 {
  return isProposal(commit) ? 202 : fileWriteStatus(commit)
}

/**
 * The version this commit refers to: the new version, the held version of a proposal, or the latest version when the
 * content is unchanged.
 */
function committedVersionId(commit: FileCommit): string {
  return isProposal(commit) ? commit.proposed_version_id : commit.version_id
}

export type FilePreconditions = {
  /** A version id, or `*`: the file must exist. */
  readonly ifMatch?: string
  readonly ifNoneMatch?: true
}

/** `Idempotency-Key` is optional. `/v2/files/batch` derives a key per item, so the header is not read here. */
export type FileLedger = { readonly key: string | undefined; readonly operation: string; readonly input: unknown }

export type FileTarget = {
  readonly spaceId: string
  readonly path: ParsedPath
  readonly field: string
  readonly preconditions: FilePreconditions
  readonly ledger: FileLedger
  /**
   * `Prefer: handling=proposal`. It applies only where the write would otherwise be a 403 `proposal_required`: the
   * caller is an agent, the member is in `proposal` mode, and the target file exists and is not its own. Otherwise the
   * write proceeds directly.
   */
  readonly proposal?: boolean
  /**
   * The caller's session that this change belongs to (`?session_id=`). Recorded in the version's provenance and visible
   * in the lineage; it affects no decision.
   */
  readonly sessionId?: string
  /**
   * Occurrence time, metadata and `memory_exclude` stored on the entry with this write (`entry-attributes.ts`). Only
   * what is given changes, and it applies even when the content is unchanged and no version is created. Not accepted on
   * a write that becomes a proposal: a proposal carries content only, and the entry belongs to someone else.
   */
  readonly attributes?: EntryAttributes
}

/**
 * Shared by `PUT`, `files/batch` and `uploads`. The internal note envelope of the App is rejected: parsing dispatches
 * on this type, the envelope triggers one recognition per image while a write is charged once, and `/v1` validates the
 * images before accepting it, a step this path does not have.
 */
export function parseMediaType(raw: string | undefined, field: string): string {
  if (raw === undefined || raw.trim() === "") return "application/octet-stream"
  let mediaType: string
  try {
    mediaType = normalizeMediaType(raw)
  } catch {
    throw new EngineError("validation_error", 422, "media type is not valid", field)
  }
  if (mediaType === NATIVE_NOTE_MEDIA_TYPE) throw new EngineError("validation_error", 422, "this media type cannot be written through files", field)
  return mediaType
}

type OpenTarget<T> = {
  readonly kind: "open"
  readonly policy: EntryWritePolicy
  readonly writer: PathWriter
  readonly decision: IdempotencyDecision<T> | undefined
  /** The `owner_actor` to compare against when an agent changes someone else's file; see `proposalBoundary`. */
  readonly ownerBoundary: string | undefined
  /** The live file at the path; its row lock is held. */
  readonly entry: EntryRow | undefined
  /**
   * The node still exists but its entry is a tombstone. The read path treats it as missing; a write must retire it
   * first.
   */
  readonly stale: WalkedNode | undefined
  /** Whether this write becomes a proposal: the caller sent the preference and the target is someone else's file. */
  readonly asProposal: boolean
}

type LockedTarget<T> = { readonly kind: "replay"; readonly body: T } | OpenTarget<T>

type LockInput<T> = {
  readonly access: EntryWriteAccess
  readonly responseSchema: z.ZodType<T>
  /** `create` is PUT: an empty path is created. `require` is everything else: the path must hold a live file. */
  readonly missing: "create" | "require"
}

/**
 * The Space lock is taken before the idempotency check, so an idempotent replay also passes the target authorization of
 * this request.
 */
async function lockFileTarget<T>(
  tx: Transaction,
  scoped: Engine,
  auth: AuthContext,
  target: FileTarget,
  input: LockInput<T>,
): Promise<LockedTarget<T>> {
  const policy = await beginEntryWriteAuthority(tx, scoped, entryWriteActor(auth), input.access)
  const writer = await openPathWriter(policy, target.spaceId)
  const decision = await beginOptionalIdempotentCommand(tx, {
    auth, key: target.ledger.key, operation: target.ledger.operation, input: target.ledger.input,
    responseSchema: input.responseSchema,
  })
  if (decision?.kind === "replay") return { kind: "replay", body: decision.body }
  const chain = await walkPath(tx, writer, target.path)
  // With a read root, anything outside it is a 403 first, whether or not it exists.
  assertDestinationInScope(writer, chain, target.path, target.field)
  const node = chainTarget(chain, target.path)
  if (node?.kind === "dir" && input.missing === "create") throw pathConflict(target.field)
  const live = node !== undefined && node.kind === "file" && !node.entry_deleted ? node : undefined
  if (live === undefined && input.missing === "require") throw pathNotFound(target.field)
  const ownerBoundary = await proposalBoundary(writer, policy)
  const entry = live?.entry_id == null ? undefined
    : await lockEntryWriteTarget(policy, { spaceId: target.spaceId, entryId: live.entry_id })
  // The write root is checked before `proposal` (lock order). The path is the file's identity, so create and overwrite
  // use the same check.
  assertChainInWriteRoot(writer, chain, target.path, target.field)
  const constrained = entry !== undefined && ownerBoundary !== undefined && entry.owner_actor !== ownerBoundary
  if (constrained && target.proposal !== true) throw proposalRequired()
  // On someone else's file only content can be proposed: occurrence time, metadata and `memory_exclude` are stored on
  // the entry and are not this caller's to change.
  // Checked here so the upload preflight (before the parts are assembled) also catches it.
  if (constrained && target.attributes !== undefined) {
    throw new EngineError(
      "validation_error", 422, "a proposal carries content only; occurred_at, metadata and memory_exclude belong to the file's owner",
      firstAttributeField(target.attributes),
    )
  }
  // `If-Match` is still checked: a failure is a 412 and no proposal is created.
  assertPreconditions(entry?.latest_version_id ?? undefined, target.preconditions)
  return {
    kind: "open", policy, writer, decision, ownerBoundary, entry,
    stale: node !== undefined && live === undefined ? node : undefined,
    asProposal: constrained,
  }
}

/**
 * Called when the version is written, inside the same transaction. The upload ledger claim must commit together with
 * the version.
 */
export type FileCommitHook = (tx: Transaction, written: {
  readonly entryId: string
  readonly versionId: string
  readonly versionCreated: boolean
}) => Promise<void>

type VersionPlan = FileTarget & {
  /** Bytes that arrive with the request, or are already in the object store (uploads). */
  readonly capture: BytesCaptureInput | ObjectCaptureInput
  readonly byteLength: number
  /** Hex; compared with `versions.original_sha256`. */
  readonly sha256: string
  readonly mediaType: string
  /** Baseline of a patch: the latest version read outside the transaction, which must still be the latest inside it. */
  readonly baselineVersionId?: string
  readonly onCommit?: FileCommitHook
  /** The merging principal, recorded by a branch merge. */
  readonly authorRef?: string
  /** The source branch, recorded by a branch merge. */
  readonly lineage?: VersionLineage
  /** `PATCH files`: what the edits changed (`version-edit.ts`). Absent for a whole-file write. */
  readonly patch?: { readonly edits: number; readonly bytesChanged: number }
}

/** Size of the original a plan writes: the request bytes, or the declared length of an upload. */
function planSize(capture: BytesCaptureInput | ObjectCaptureInput): number {
  return capture.kind === "bytes" ? capture.body.byteLength : capture.contentLength
}

/** How this plan writes over `previousVersionId` (`version-edit.ts`): the patch it carries, or a whole rewrite. */
async function planEdit(tx: Transaction, plan: VersionPlan, previousVersionId: string | null | undefined): Promise<VersionEdit> {
  const size = planSize(plan.capture)
  if (plan.patch === undefined) return rewriteEdit(tx, size, previousVersionId)
  const previous = await versionSizeBytes(tx, previousVersionId)
  return {
    kind: "patch", edits: plan.patch.edits, bytes_changed: plan.patch.bytesChanged, size_bytes: size,
    ...(previous === undefined ? {} : { previous_size_bytes: previous }),
  }
}

function bytesPlan(target: FileTarget, file: { readonly bytes: Uint8Array; readonly sha256: string; readonly mediaType: string }) {
  return {
    ...target,
    capture: {
      kind: "bytes", body: file.bytes, sha256: file.sha256, fileName: target.path.names.at(-1) ?? "", mediaType: file.mediaType,
    } satisfies BytesCaptureInput,
    byteLength: file.bytes.byteLength,
    sha256: file.sha256,
    mediaType: file.mediaType,
  }
}

/**
 * The same bytes with a different media type count as a change; otherwise a wrong type could never be corrected. With
 * `mode` a different executable bit counts too: the mode lives on the capture
 * (`mirabase.mode`, only `755` is stored).
 */
export async function isSameFile(
  tx: Transaction,
  entry: EntryRow,
  plan: { readonly sha256: string; readonly mediaType: string; readonly mode?: string | null },
): Promise<boolean> {
  // Only a merge reads the mode, so a plain write sends the statement it always sent.
  const withMode = plan.mode !== undefined
  const rows = await tx.query<{ readonly original_sha256: string | null; readonly mime: string | null; readonly mode?: string | null }>(
    `SELECT v.original_sha256, cap.meta ->> 'mime' AS mime${withMode ? ", cap.meta ->> 'mirabase.mode' AS mode" : ""}
       FROM versions AS v LEFT JOIN captures AS cap ON cap.version_id = v.id
      WHERE v.id = $1`,
    [entry.latest_version_id],
  )
  const row = rows.rows[0]
  if (row?.original_sha256 !== plan.sha256 || row.mime !== plan.mediaType) return false
  return !withMode || (row.mode === "755") === (plan.mode === "755")
}

/** An entry being purged cannot come back and leaves no tombstone. Others keep one so that `restore` can find them. */
async function retireStaleNode(writer: PathWriter, tx: Transaction, stale: WalkedNode, plan: VersionPlan): Promise<void> {
  const nodes = await collectForDeletion(writer, {
    path: plan.path, recursive: false, budget: createSubtreeBudget(), field: plan.field,
  })
  const purging = await tx.query("SELECT 1 FROM entries WHERE tenant = $1 AND id = $2 AND deletion_mode = 'purge'", [writer.tenantId, stale.entry_id])
  await retireNodes(writer, {
    nodes, deleteBatchId: newId("dlb"),
    restorable: new Set(stale.entry_id === null || purging.rows.length > 0 ? [] : [stale.entry_id]),
  })
}

type WriteContext = {
  readonly tx: Transaction
  readonly scoped: Engine
  readonly auth: AuthContext
  readonly policy: EntryWritePolicy
  readonly plan: VersionPlan
  readonly prepared: PreparedVersion
  /** Whether memories distilled from this version take effect (`cloud-api/document-review.ts`). */
  readonly review: ConversationReview
}

function authorMetadata(
  plan: VersionPlan,
  review: ConversationReview,
): { readonly authorRef?: string; readonly lineage?: VersionLineage; readonly sessionId?: string; readonly documentReview: ConversationReview } {
  return {
    documentReview: review,
    ...(plan.authorRef === undefined ? {} : { authorRef: plan.authorRef }),
    ...(plan.lineage === undefined ? {} : { lineage: plan.lineage }),
    ...(plan.sessionId === undefined ? {} : { sessionId: plan.sessionId }),
  }
}

async function createFile(context: WriteContext, writer: PathWriter): Promise<string> {
  const { tx, scoped, plan, policy, prepared, review } = context
  const receipt = await createEntryWithAuthority(engineInTransaction(scoped, tx), {
    request: {
      input: plan.capture,
      source: {
        source_type: FILE_SOURCE_TYPE, collection_id: plan.spaceId, tier: "knowledge",
        ...(typeof plan.attributes?.occurredAt === "string" ? { occurred_at: plan.attributes.occurredAt } : {}),
      },
      options: { dedupe: false },
    },
    metadata: {
      title: plan.path.names.at(-1) ?? "", operation: "create", edit: createEdit(planSize(plan.capture)), ...authorMetadata(plan, review),
    },
    actor: policy.actor, authorization: KNOWLEDGE_APPEND_AUTHORIZATION, preparedVersion: prepared, pathIdentity: true,
  })
  // With the experience layer on, a new file is a task record when it has the record's layout
  // (`.mirabase/tasks/<yyyy-mm>/task_<id>.md`) and its bytes declare one (`mirabase: task/1`), whoever wrote it, by hand
  // or through the task route: it is not distilled unless the writer says `memory_exclude=false`. (A file moved or
  // copied there keeps the setting it had, so moving ordinary files below a task directory hides nothing.)
  const taskRecord = isTaskRecordWrite(scoped, plan)
  await stampNewEntry(tx, {
    tenant: writer.tenantId, entryId: receipt.entry_id, labels: plan.attributes?.labels,
    memoryExclude: plan.attributes?.memoryExclude ?? (taskRecord ? true : undefined),
  })
  const entry = (await tx.query<EntryRow>("SELECT * FROM entries WHERE tenant = $1 AND id = $2", [writer.tenantId, receipt.entry_id])).rows[0]
  if (entry === undefined) throw new EngineError("internal_error", 500, "created entry is not readable")
  await linkFile(writer, plan.path, entry, plan.field)
  return entry.id
}

/**
 * The baseline is the latest version read after the row lock, which is last-write-wins: `updated_from` is the real
 * predecessor and the version chain stays unbroken. The Space lock and the row lock are both held here, so the latest
 * version cannot change and is passed as the baseline directly.
 */
async function appendVersion(context: WriteContext, entry: EntryRow): Promise<void> {
  const { tx, scoped, plan, policy, prepared, review } = context
  const updated = await updateEntryWithAuthority(engineInTransaction(scoped, tx), {
    actor: policy.actor, entryId: entry.id, declaredSpaceId: plan.spaceId,
    authorization: KNOWLEDGE_APPEND_AUTHORIZATION, preparedVersion: prepared, agentDirectWrite: true,
    metadata: {
      title: plan.path.names.at(-1) ?? "", operation: "replace", edit: await planEdit(tx, plan, entry.latest_version_id),
      ...authorMetadata(plan, review),
    },
    request: {
      operation: "replace", base_version_id: entry.latest_version_id ?? "", input: plan.capture,
      source: { source_type: entry.source_type, tier: "knowledge" },
    },
  })
  if (updated === undefined) throw pathNotFound(plan.field)
}

export type PreparedFileWrite = {
  readonly tx: Transaction
  readonly scoped: Engine
  readonly auth: AuthContext
  readonly policy: EntryWritePolicy
  readonly writer: PathWriter
  readonly prepared: PreparedVersion
  readonly entry: EntryRow | undefined
  readonly stale: WalkedNode | undefined
  readonly spaceId: string
  readonly path: ParsedPath
  readonly field: string
  readonly capture: BytesCaptureInput | ObjectCaptureInput
  readonly authorRef: string
  readonly lineage?: VersionLineage
}

/**
 * A branch merge writes many files in one transaction. The caller holds the Space lock, idempotency and quota; this
 * only puts one version at one path, using the same two functions as `PUT`.
 */
export async function applyPreparedFile(input: PreparedFileWrite): Promise<string> {
  const { tx, scoped, auth, policy, writer, prepared, entry, stale, spaceId, path, field, capture, authorRef, lineage } = input
  const plan: VersionPlan = {
    spaceId, path, field, capture, authorRef, ...(lineage === undefined ? {} : { lineage }),
    preconditions: {}, ledger: { key: undefined, operation: "", input: null },
    byteLength: 0, sha256: "", mediaType: "",
  }
  if (stale !== undefined) await retireStaleNode(writer, tx, stale, plan)
  const context = { tx, scoped, auth, policy, plan, prepared, review: await documentReview(auth, writer, policy) }
  if (entry === undefined) return createFile(context, writer)
  await appendVersion(context, entry)
  return entry.id
}

/**
 * Thrown when the first pass reaches the point of writing: the transaction rolls back and the original is prepared
 * outside it.
 */
const PREPARATION_REQUIRED = Symbol("file-write-preparation")

async function commitVersion(
  scoped: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  plan: VersionPlan,
  prepared?: PreparedVersion,
  fresh?: FreshText,
): Promise<FileCommit> {
  return spaceWriteTransaction(scoped, (tx) => commitLocked(tx, scoped, auth, limits, plan, prepared, fresh))
}

/** A write of a task record: experience layer on, the record's path layout, and bytes that declare one. */
function isTaskRecordWrite(scoped: Engine, plan: VersionPlan): boolean {
  return experienceEnabled(scoped.env) && isTaskRecordLayout(plan.path.keys)
    && plan.capture.kind === "bytes" && taskFileFrontMatter(plan.capture.body) !== undefined
}

/** The Space's owner, or a tenant admin: may write a task record naming another author (restore, import, repair). */
async function mayWriteAnyTaskAuthor(tx: Transaction, auth: AuthContext, spaceId: string): Promise<boolean> {
  if (auth.roles.includes(TENANT_ADMIN_ROLE)) return true
  const owner = await tx.query<{ readonly owner_principal_id: string | null }>(
    "SELECT owner_principal_id FROM collections WHERE tenant = $1 AND id = $2", [auth.tenant_id, spaceId])
  return owner.rows[0]?.owner_principal_id === auth.principal_id
}

/**
 * A task record names its author in its front matter, and readers take it from there. The task route writes the
 * authenticated principal; any other write at a record's path (`PUT`, `PATCH`, `files/batch`, an import) whose bytes
 * declare a record must name the caller too, or come from the Space's owner or a tenant admin (review 1201 m4). Uploads
 * keep their bytes in the object store, unread here, so they cannot write a record's path unless the caller may name
 * anyone. Overwriting another member's record with one's own name is not refused: files carry no per-member owner
 * (`entries.owner_actor` is `user` for every person), so who wrote each version is in the version history, not here.
 */
async function assertTaskRecordAuthor(tx: Transaction, scoped: Engine, auth: AuthContext, plan: VersionPlan): Promise<void> {
  if (!experienceEnabled(scoped.env) || !isTaskRecordLayout(plan.path.keys)) return
  if (plan.capture.kind !== "bytes") {
    if (await mayWriteAnyTaskAuthor(tx, auth, plan.spaceId)) return
    throw new EngineError("validation_error", 422, "a task record's path is written with PUT or POST /tasks, not with an upload", plan.field)
  }
  const front = taskFileFrontMatter(plan.capture.body)
  if (front === undefined || front.author === auth.principal_id) return
  if (await mayWriteAnyTaskAuthor(tx, auth, plan.spaceId)) return
  throw new EngineError("forbidden", 403, "a task record's author must be the caller's principal; the author is set from the credential", plan.field)
}

/**
 * The in-transaction part of `commitVersion`. Import calls it per file inside its own chunk transaction: checks, quota
 * and change events are the same as for `PUT`, only the transaction belongs to the caller. Throws
 * `PREPARATION_REQUIRED` (recognized by `isPreparationRequired`) when a write is needed and no original is prepared.
 */
async function commitLocked(
  tx: Transaction,
  scoped: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  plan: VersionPlan,
  prepared?: PreparedVersion,
  fresh?: FreshText,
): Promise<FileCommit> {
  const locked = await lockFileTarget(tx, scoped, auth, plan, {
    access: "write", responseSchema: FileCommitSchema, missing: plan.baselineVersionId === undefined ? "create" : "require",
  })
  if (locked.kind === "replay") return locked.body
  await assertTaskRecordAuthor(tx, scoped, auth, plan)
  const { policy, writer, decision, entry, stale } = locked
  const latest = entry?.latest_version_id ?? undefined
  if (plan.baselineVersionId !== undefined && latest !== plan.baselineVersionId) throw baselineMoved(latest)
  const { attributes } = plan
  let body: FileCommit
  if (entry !== undefined && latest !== undefined && await isSameFile(tx, entry, plan)) {
    // Content equal to the latest version: still 200 with `version_created: false` and no proposal. Given attributes
    // are applied anyway, for example to add an occurrence time to the same bytes.
    if (attributes !== undefined) await applyEntryAttributes(tx, scoped, auth, entry, attributes)
    body = { entry: await requireDeveloperEntry(tx, auth, entry.id), version_id: latest, version_created: false }
  } else if (locked.asProposal && entry !== undefined && latest !== undefined) {
    // The limit is also checked before the bytes are prepared: when full, no original should be stored first.
    await assertProposalRoom(tx, { tenantId: auth.tenant_id, spaceId: plan.spaceId, author: proposalAuthor(policy), adding: 1 })
    if (prepared === undefined) throw PREPARATION_REQUIRED
    // The bytes are in the object store, so this counts one `writes` and the bytes of the version, like a direct write.
    const usage = { tenantId: auth.tenant_id, spaceId: plan.spaceId }
    await chargeSpaceUsage(tx, limits, { ...usage, metric: "writes", amount: 1 })
    await chargeSpaceUsage(tx, limits, { ...usage, metric: "storage_bytes", amount: plan.byteLength })
    body = await submitProposal(tx, scoped, auth, {
      policy, spaceId: plan.spaceId, entry, baseVersionId: latest, title: plan.path.names.at(-1) ?? "", prepared,
      edit: await planEdit(tx, plan, latest),
    })
  } else {
    if (prepared === undefined) throw PREPARATION_REQUIRED
    const usage = { tenantId: auth.tenant_id, spaceId: plan.spaceId }
    await chargeSpaceUsage(tx, limits, { ...usage, metric: "writes", amount: 1 })
    await chargeSpaceUsage(tx, limits, { ...usage, metric: "storage_bytes", amount: plan.byteLength })
    if (stale !== undefined) await retireStaleNode(writer, tx, stale, plan)
    const context = { tx, scoped, auth, policy, plan, prepared, review: await documentReview(auth, writer, policy) }
    let entryId: string
    if (entry === undefined) entryId = await createFile(context, writer)
    else {
      // Runs before the new version is written: `memory_exclude` must be readable before distillation of this version
      // is queued.
      if (attributes !== undefined) await applyEntryAttributes(tx, scoped, auth, entry, attributes)
      await appendVersion(context, entry)
      entryId = entry.id
    }
    // Runs before the receipt is read: `knowledge.state` is already `searchable`, so the content is searchable on
    // commit.
    await replaceFreshText(tx, { tenant: auth.tenant_id, spaceId: plan.spaceId, entryId, versionId: prepared.id, fresh })
    body = {
      entry: await requireDeveloperEntry(tx, auth, entryId), version_id: prepared.id,
      ...(latest === undefined ? {} : { previous_version_id: latest }), version_created: true,
    }
  }
  await plan.onCommit?.(tx, isProposal(body)
    ? { entryId: body.entry_id, versionId: body.proposed_version_id, versionCreated: false }
    : { entryId: body.entry.id, versionId: body.version_id, versionCreated: body.version_created })
  await completeOptionalIdempotentCommand({ tx, decision, status: fileCommitStatus(body), body })
  return body
}

export function isPreparationRequired(error: unknown): boolean {
  return error === PREPARATION_REQUIRED
}

export type ImportedFile = {
  readonly spaceId: string
  readonly path: ParsedPath
  readonly field: string
  readonly bytes: Uint8Array
  readonly sha256: string
  readonly mediaType: string
  /** `on_conflict=skip`: an existing file at the path is a 412, which the caller records as skipped. */
  readonly createOnly: boolean
}

/** Builds the version plan of an imported file. */
function importedFilePlan(file: ImportedFile): VersionPlan {
  return bytesPlan({
    spaceId: file.spaceId, path: file.path, field: file.field,
    preconditions: file.createOnly ? { ifNoneMatch: true } : {},
    ledger: { key: undefined, operation: "", input: null },
  }, file)
}

/**
 * Stores one imported file. The caller holds the chunk transaction (write authority, then Space, then job row); this
 * uses the same `commitLocked` as `PUT`.
 * Without `prepared` it only checks and throws `PREPARATION_REQUIRED` if a write is needed. The fresh buffer is
 * computed from the bytes as for `PUT`.
 */
export function commitImportedFile(
  tx: Transaction,
  scoped: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  file: ImportedFile,
  prepared: PreparedVersion | undefined,
): Promise<FileCommit> {
  const plan = importedFilePlan(file)
  const fresh = prepared === undefined ? undefined : freshTextOf({
    bytes: file.bytes, fileName: plan.capture.fileName, mediaType: file.mediaType, title: plan.capture.fileName, env: scoped.env,
  })
  return commitLocked(tx, scoped, auth, limits, plan, prepared, fresh)
}

/**
 * Prepares the original of an imported file outside the transaction, with the same input as `commitPrepared` for `PUT`.
 */
export function prepareImportedFile(scoped: Engine, file: ImportedFile): Promise<PreparedVersion> {
  return prepareVersion(scoped, importedFilePlan(file).capture)
}

async function commitPrepared(
  scoped: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  plan: VersionPlan,
): Promise<FileCommit> {
  const fresh = freshTextOfPlan(scoped, plan)
  const prepared = await timePhase("write.original", () => prepareVersion(scoped, plan.capture))
  let body: FileCommit
  try {
    body = await timePhase("write.commit", () => commitVersion(scoped, auth, limits, plan, prepared, fresh))
  } catch (error) {
    await discardPreparedVersion(scoped, prepared)
    throw error
  }
  if (committedVersionId(body) !== prepared.id) await discardPreparedVersion(scoped, prepared)
  return body
}

function freshTextOfPlan(scoped: Engine, plan: VersionPlan): FreshText | undefined {
  const { capture } = plan
  return capture.kind !== "bytes" ? undefined : freshTextOf({
    bytes: capture.body, fileName: capture.fileName, mediaType: capture.mediaType, title: capture.fileName, env: scoped.env,
  })
}

/**
 * `MIRABASE_DEVELOPER_WRITE_SINGLE_PASS` (`off` by default; only `on` turns it on). See `speculativeWrite`. Off by
 * default because it gives up a tested guarantee: a refused, replayed or unchanged `PUT` stores no original. The owner
 * decides.
 */
export const WRITE_SINGLE_PASS_ENV = "MIRABASE_DEVELOPER_WRITE_SINGLE_PASS"

export function singlePassWrites(env: Readonly<Record<string, string | undefined>>): boolean {
  return env[WRITE_SINGLE_PASS_ENV]?.trim().toLowerCase() === "on"
}

/**
 * One transaction instead of two for a `PUT`. The two-pass write ran the whole authority path once without an
 * original (to learn whether a write is needed), then stored the original and ran it again. Here the original is
 * stored and the quota checked in parallel, then the one transaction decides, with every check of the second pass
 * unchanged (it already handled replay, unchanged content, proposals and preconditions with a prepared original). An
 * original that the transaction did not use is discarded, after the response for a no-op and before it on an error.
 *
 * What differs, by design: an unchanged or replayed `PUT`, or one the transaction refuses, stores and then deletes an
 * original it did not need (bounded by the request body limit and the write rate limit; the caller already holds
 * `knowledge:write`). When the quota check or the store fails, the original two passes run instead, so a replay is never
 * answered with 429 and an authorization error still comes before a quota or storage error.
 */
async function speculativeWrite(scoped: Engine, auth: AuthContext, limits: DeveloperApiLimits, plan: VersionPlan): Promise<FileCommit> {
  const [room, preparing] = await Promise.allSettled([
    timePhase("write.room", () => assertWriteRoom(scoped.db, auth, limits, plan.byteLength)),
    timePhase("write.original", () => prepareVersion(scoped, plan.capture)),
  ])
  if (room.status === "rejected" || preparing.status === "rejected") {
    if (preparing.status === "fulfilled") await discardPreparedVersion(scoped, preparing.value)
    return retryWhileRowBusy(() => writePlan(scoped, auth, limits, plan))
  }
  const prepared = preparing.value
  const fresh = freshTextOfPlan(scoped, plan)
  let body: FileCommit
  try {
    body = await retryWhileRowBusy(() => timePhase("write.commit", () => commitVersion(scoped, auth, limits, plan, prepared, fresh)))
  } catch (error) {
    await discardPreparedVersion(scoped, prepared)
    throw error
  }
  if (committedVersionId(body) !== prepared.id) {
    // Nothing references it; deleting it is not part of the answer. A failure is logged inside, and an orphan only costs
    // storage.
    void discardPreparedVersion(scoped, prepared).catch((error: unknown) => log.warn("file_write.discard_failed", undefined, error))
  }
  return body
}

export async function assertWriteRoom(db: Queryable, auth: AuthContext, limits: DeveloperApiLimits, bytes: number): Promise<void> {
  const tenantId = auth.tenant_id
  await assertTenantUsageRoom(db, limits, { tenantId, metric: "writes", amount: 1 })
  await assertTenantUsageRoom(db, limits, { tenantId, metric: "storage_bytes", amount: bytes })
  await assertIngestCapacity(db, limits, tenantId)
}

export type PutFileCommand = FileTarget & { readonly bytes: Uint8Array; readonly mediaType: string; readonly sha256: string }

export function fileBytesDigest(bytes: Uint8Array): string {
  return hashBytes(bytes)
}

/**
 * `PUT files`. Unchanged content is not charged: no write happened, and the token bucket already limits a caller that
 * repeats itself.
 */
export async function putFile(
  engine: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  command: PutFileCommand,
): Promise<FileCommit> {
  const scoped = scopeEngine(engine, auth)
  const plan = bytesPlan(command, command)
  if (singlePassWrites(scoped.env)) return speculativeWrite(scoped, auth, limits, plan)
  // Both passes can be retried: the first writes nothing and the second discards its prepared original on failure
  // (`commitPrepared`).
  return retryWhileRowBusy(() => writePlan(scoped, auth, limits, plan))
}

async function writePlan(scoped: Engine, auth: AuthContext, limits: DeveloperApiLimits, plan: VersionPlan): Promise<FileCommit> {
  try {
    return await timePhase("write.check", () => commitVersion(scoped, auth, limits, plan))
  } catch (error) {
    if (error !== PREPARATION_REQUIRED) throw error
  }
  await timePhase("write.room", () => assertWriteRoom(scoped.db, auth, limits, plan.byteLength))
  return commitPrepared(scoped, auth, limits, plan)
}

export type UploadedFileCommand = FileTarget & {
  readonly capture: ObjectCaptureInput
  readonly sha256: string
  readonly onCommit: FileCommitHook
}

/**
 * Stores the file of `POST /v2/uploads/{id}/complete`: the path is resolved in this transaction, on the same route as
 * `PUT`. `onCommit` also runs when the content is unchanged: the ledger must reach its final state, where it marks the
 * original as unused for the cleanup job.
 */
export function commitUploadedFile(
  engine: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  command: UploadedFileCommand,
): Promise<FileCommit> {
  return writePlan(scopeEngine(engine, auth), auth, limits, {
    ...command, byteLength: command.capture.contentLength, mediaType: command.capture.mediaType,
  })
}

/**
 * Runs the checks without writing. Assembling the parts is a billed provider call and can happen once per session, so a
 * directory in the way, a failed precondition or an agent without write access must be known before it. The real
 * decision is repeated in the write transaction.
 */
export async function preflightFileWrite(engine: Engine, auth: AuthContext, target: FileTarget): Promise<void> {
  const scoped = scopeEngine(engine, auth)
  await spaceWriteTransaction(scoped, async (tx) => {
    await lockFileTarget(tx, scoped, auth, target, { access: "write", responseSchema: FileCommitSchema, missing: "create" })
  })
}

export type PatchBaseline = {
  readonly versionId: string
  readonly origin: CaptureOriginRow
  readonly kind: string
  readonly meta: Readonly<Record<string, unknown>>
}

function notEditable(): EngineError {
  return new EngineError("unsupported_media_type", 415, "only UTF-8 text files can be patched")
}

/**
 * Not a 415: the file is still text, and the media type would mislead the caller. Not `payload_too_large` either: the
 * request body is within limits, and that code's action is to shrink the request. A file can be edited beyond the patch
 * baseline limit (the result limit is 16 MiB); after that this code is returned and the whole file must be replaced
 * with `PUT`.
 */
function patchBaseTooLarge(): EngineError {
  return new EngineError("patch_base_too_large", 413, `files over ${String(PATCH_TEXT_MAX_BYTES)} bytes cannot be patched; replace them with PUT`)
}

/** Old versions may have no `mime` (small text stored as `content`). Same fallback as `originalMetadata`. */
export function baselineMediaType(baseline: PatchBaseline): string {
  const mime = baseline.meta["mime"]
  if (typeof mime === "string" && mime.trim() !== "") return mime
  return baseline.kind === "content" ? "text/plain" : "application/octet-stream"
}

export async function readEditableText(scoped: Engine, tenant: string, baseline: PatchBaseline, fileName: string): Promise<string> {
  const declared = typeof baseline.meta["filename"] === "string" ? baseline.meta["filename"] : fileName
  if (classifyFile(declared, baselineMediaType(baseline), scoped.env) !== "text") throw notEditable()
  const size = baseline.meta["size"]
  if (typeof size === "number" && size > PATCH_TEXT_MAX_BYTES) throw patchBaseTooLarge()
  let bytes: Uint8Array
  try {
    bytes = await readCaptureBytes(scoped, tenant, captureOriginOf(baseline.origin), PATCH_TEXT_MAX_BYTES)
  } catch (error) {
    if (error instanceof L0ReadError && error.code === "too_large") throw patchBaseTooLarge()
    throw error
  }
  const text = decodeEditableText(bytes)
  if (text === undefined) throw notEditable()
  return text
}

type BaselineRead = { readonly kind: "replay"; readonly body: FileCommit } | { readonly kind: "ready"; readonly baseline: PatchBaseline }

async function readBaseline(scoped: Engine, auth: AuthContext, target: FileTarget): Promise<BaselineRead> {
  return spaceWriteTransaction(scoped, async (tx): Promise<BaselineRead> => {
    const locked = await lockFileTarget(tx, scoped, auth, target, { access: "write", responseSchema: FileCommitSchema, missing: "require" })
    if (locked.kind === "replay") return locked
    const versionId = locked.entry?.latest_version_id
    if (versionId == null) throw pathNotFound(target.field)
    const row = (await tx.query<CaptureOriginRow & { readonly kind: string; readonly meta: Readonly<Record<string, unknown>> }>(
      "SELECT l0_path, object_ref, kind, meta FROM captures WHERE version_id = $1", [versionId],
    )).rows[0]
    if (row === undefined) throw new EngineError("internal_error", 500, "version has no capture")
    return { kind: "ready", baseline: { versionId, origin: row, kind: row.kind, meta: row.meta } }
  })
}

export type PatchFileCommand = FileTarget & { readonly edits: readonly FileEdit[] }

function isBaselineMoved(error: unknown): boolean {
  return error instanceof EngineError && error.code === "precondition_failed"
}

/**
 * `PATCH files`: reads the latest version, applies the edits and prepares the original outside the transaction, then
 * verifies the baseline inside it. If the baseline moved, it retries once and then returns 412. With `If-Match` there
 * is no retry: the caller named a version, and editing another baseline is not what it asked for. When the write
 * becomes a proposal the edits are still computed on the baseline and the proposal stores the full resulting bytes.
 */
export function patchFile(
  engine: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  command: PatchFileCommand,
): Promise<FileCommit> {
  // When a worker holds the entry row, restart from reading the baseline; this does not count as the baseline-moved
  // retry.
  return retryWhileRowBusy(() => patchFileOnce(engine, auth, limits, command))
}

async function patchFileOnce(
  engine: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  command: PatchFileCommand,
): Promise<FileCommit> {
  const scoped = scopeEngine(engine, auth)
  for (let attempt = 1; ; attempt += 1) {
    const read = await readBaseline(scoped, auth, command)
    if (read.kind === "replay") return read.body
    const { baseline } = read
    const text = await readEditableText(scoped, auth.tenant_id, baseline, command.path.names.at(-1) ?? "")
    // The byte limit is in UTF-8, while this measures UTF-16 units, which is the lenient side; the byte check below
    // catches a real excess.
    const applied = applyEditsMeasured(text, command.edits, FILE_PUT_MAX_BYTES)
    const edited = Buffer.from(applied.text, "utf8")
    if (edited.byteLength > FILE_PUT_MAX_BYTES) throw new EngineError("payload_too_large", 413, "the edited file would be too large", "edits")
    const plan: VersionPlan = {
      ...bytesPlan(command, { bytes: edited, sha256: hashBytes(edited), mediaType: baselineMediaType(baseline) }),
      baselineVersionId: baseline.versionId,
      patch: { edits: applied.replacements, bytesChanged: applied.bytesChanged },
    }
    await assertWriteRoom(scoped.db, auth, limits, plan.byteLength)
    try {
      return await commitPrepared(scoped, auth, limits, plan)
    } catch (error) {
      if (attempt >= 2 || command.preconditions.ifMatch !== undefined || !isBaselineMoved(error)) throw error
    }
  }
}

export type DeleteFileCommand = FileTarget

/**
 * `DELETE files`: moves the file to the trash and leaves a path tombstone, which `restore` of `tree/operations` can
 * find. The authorization level is `file:trash`.
 */
export async function deleteFile(
  engine: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  command: DeleteFileCommand,
): Promise<FileDeletion> {
  const scoped = scopeEngine(engine, auth)
  return retryWhileRowBusy(() => spaceWriteTransaction(scoped, async (tx): Promise<FileDeletion> => {
    const locked = await lockFileTarget(tx, scoped, auth, command, { access: "trash", responseSchema: FileDeletionSchema, missing: "require" })
    if (locked.kind === "replay") return locked.body
    const { policy, writer, decision, entry, ownerBoundary } = locked
    if (entry === undefined) throw pathNotFound(command.field)
    await assertTenantUsageRoom(tx, limits, { tenantId: auth.tenant_id, metric: "writes", amount: 1 })
    await assertIngestCapacity(tx, limits, auth.tenant_id)
    await chargeSpaceUsage(tx, limits, { tenantId: auth.tenant_id, spaceId: command.spaceId, metric: "writes", amount: 1 })
    await applyDelete({
      tx, scoped, auth, writer, policy, budget: createSubtreeBudget(), ownerBoundary, prepared: new Set(), deleteBatchId: undefined,
    }, { op: "delete", path: command.path, recursive: false, field: command.field })
    const body: FileDeletion = { entry_id: entry.id, deleted: true }
    await completeOptionalIdempotentCommand({ tx, decision, status: 200, body })
    return body
  }))
}
