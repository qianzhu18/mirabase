import { createHash } from "node:crypto"

import { z } from "zod"

import { errorBody } from "../contract.js"
import { guardTenantLifecycleWrite, isTenantLifecycleWriteRejected, tenantLifecycleWriteRejected } from "../db/tenant-lifecycle-fence.js"
import type { DeveloperApiLimits } from "../developer-api/config.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { beginEntryWriteAuthority } from "../entries/entry-write-authority.js"
import { log } from "../observability/logger.js"
import { openPathWriter } from "../paths/store.js"
import { entryWriteActor } from "../entries/authorized-entry-writes.js"
import { AuthBoundaryError } from "../access/auth/errors.js"
import type { AuthContext } from "../access/auth/index.js"
import { assertBranchActive, requireBranch } from "../branches/store.js"
import {
  BranchFileDeletionSchema, BranchFileWriteSchema, branchWriteStatus, deleteBranchFile, putBranchFile,
} from "./branches/file-ops.js"
import { developerBatchRemediation } from "./developer-remediation.js"
import { attributesLedgerInput, attributesNeedMain, EntryAttributeFields, entryAttributesOf } from "./entry-attributes.js"
import {
  deleteFile, fileCommitStatus, FileDeletionSchema, fileBytesDigest, FileWriteSchema, isProposal, parseMediaType, putFile,
  type FileLedger, type FilePreconditions,
} from "./file-write.js"
import { ProposalReceiptSchema } from "./proposals.js"
import { beginOptionalIdempotentCommand, completeOptionalIdempotentCommand } from "../requests/idempotency.js"
import { spaceWriteTransaction } from "./space-write-transaction.js"
import { scopeEngine } from "../access/tenant-scope.js"
import { targetPath, virtualFileOptions } from "./tree-operations.js"
import { parseEtag } from "./file-precondition.js"

export const BATCH_MAX_ITEMS = 50
export const BATCH_ITEM_MAX_BYTES = 64 * 1024
export const BATCH_TOTAL_MAX_BYTES = 1024 * 1024

const PathSchema = z.string().min(1)

export const FileBatchRequestSchema = z.object({
  items: z.array(z.discriminatedUnion("op", [
    z.object({
      op: z.literal("put"),
      path: PathSchema,
      content: z.string(),
      media_type: z.string().min(1).max(255).optional(),
      if_match: z.string().min(1).max(512).optional(),
      // Only `*` is accepted: write only if the path has no file, as with `If-None-Match: *` on `PUT`. This is how a
      // batch avoids overwriting.
      if_none_match: z.literal("*").optional(),
      // Occurrence time, metadata and `memory_exclude` stored on the entry with this file, per item; same meaning as
      // the `PUT` query parameters of the same names. Accepted on the main line only.
      ...EntryAttributeFields,
    }).strict(),
    z.object({ op: z.literal("delete"), path: PathSchema, if_match: z.string().min(1).max(512).optional() }).strict(),
  ])).min(1).max(BATCH_MAX_ITEMS),
  /**
   * The caller's session that this batch belongs to, as with `?session_id=` on a single `PUT`: recorded on the version
   * written by each `put` and visible in the lineage.
   * One per batch. Accepted on the main line only (a branch has no versions).
   */
  session_id: z.string().trim().min(1).max(256).optional(),
}).strict()

export type FileBatchRequest = z.infer<typeof FileBatchRequestSchema>

type BatchItem = FileBatchRequest["items"][number]

const FileBatchResultSchema = z.object({
  path: z.string(),
  status: z.number().int(),
  write: FileWriteSchema.optional(),
  /**
   * Present for an item handled under `Prefer: handling=proposal`: the same body as the 202 response of a single `PUT`.
   */
  proposal: ProposalReceiptSchema.optional(),
  deletion: FileDeletionSchema.optional(),
  branch_write: BranchFileWriteSchema.optional(),
  branch_deletion: BranchFileDeletionSchema.optional(),
  error: z.object({ code: z.string(), retryable: z.boolean().optional() }).loose().optional(),
}).strict()

export const FileBatchResponseSchema = z.object({ data: z.array(FileBatchResultSchema) }).strict()

export type FileBatchResponse = Readonly<z.infer<typeof FileBatchResponseSchema>>
type FileBatchResult = z.infer<typeof FileBatchResultSchema>

const IDEMPOTENT_OPERATION = "v2:files:batch"

/**
 * Each item has its own transaction, so the request's idempotency key is derived per item: when a request is cut off
 * and retried with the same key, committed items replay and the rest are written. Derived keys have a fixed length and
 * stay under the 512-character limit.
 */
function itemLedger(
  key: string | undefined, index: number, item: BatchItem, spaceId: string, branchId?: string, proposal?: boolean, sessionId?: string,
): FileLedger {
  const derived = key === undefined ? undefined
    : `batch:${createHash("sha256").update(JSON.stringify([key, index]), "utf8").digest("hex")}`
  return {
    key: derived,
    operation: `${IDEMPOTENT_OPERATION}:${item.op}`,
    input: {
      space_id: spaceId, ...(branchId === undefined ? {} : { branch_id: branchId }), path: item.path, if_match: item.if_match ?? null,
      // Added only when the preference is set, so existing ledger keys of requests without it still replay.
      ...(proposal === true && item.op === "put" ? { handling: "proposal" } : {}),
      // Added only when given: a resend under another session is a different request, and requests without it still
      // replay.
      ...(sessionId !== undefined && item.op === "put" ? { session_id: sessionId } : {}),
      ...(item.op === "put" && item.if_none_match !== undefined ? { if_none_match: item.if_none_match } : {}),
      ...(item.op === "put" ? { sha256: fileBytesDigest(Buffer.from(item.content, "utf8")), media_type: item.media_type ?? null } : {}),
      ...(item.op === "put" ? attributesLedgerInput(entryAttributesOf(item)) : {}),
    },
  }
}

type ItemFailure = { readonly status: number; readonly error: NonNullable<FileBatchResult["error"]> }

function describeFailure(cause: unknown, requestId: string): ItemFailure {
  const error = isTenantLifecycleWriteRejected(cause) ? tenantLifecycleWriteRejected() : cause
  if (error instanceof EngineError) {
    const { error: body } = errorBody(error.code, error.status, error.message, requestId, error.field, error.retryable, error.jobId, error.currentVersionId)
    return { status: error.status, error: { ...body, ...developerBatchRemediation(error.code, error.field) } }
  }
  if (error instanceof AuthBoundaryError) {
    const { error: body } = errorBody(error.code, error.status, error.message, requestId, error.field)
    return { status: error.status, error: { ...body, ...developerBatchRemediation(error.code, error.field) } }
  }
  log.error("file_batch.item_failed", { request_id: requestId }, error instanceof Error ? error : new TypeError("non-Error batch failure"))
  const { error: body } = errorBody("internal_error", 500, "internal error", requestId)
  return { status: 500, error: { ...body, ...developerBatchRemediation("internal_error") } }
}

type BatchRun = {
  readonly engine: Engine
  readonly auth: AuthContext
  readonly limits: DeveloperApiLimits
  readonly spaceId: string
  readonly branchId: string | undefined
  readonly idempotencyKey: string | undefined
  /**
   * `Prefer: handling=proposal`, applied to every `put` of the batch. Writes on a branch are not subject to `proposal`
   * and ignore it.
   */
  readonly proposal: boolean
  /** `session_id` of the request body, applied to every `put` of the batch. */
  readonly sessionId: string | undefined
}

async function applyItem(run: BatchRun, item: BatchItem, index: number): Promise<FileBatchResult> {
  const field = `items[${String(index)}].path`
  const path = targetPath(item.path, field, virtualFileOptions(run.engine))
  const expected = item.if_match === undefined ? undefined : parseEtag(item.if_match, `items[${String(index)}].if_match`)
  const createOnly = item.op === "put" && item.if_none_match !== undefined
  if (createOnly && expected !== undefined) {
    throw new EngineError("validation_error", 422, "send if_match or if_none_match, not both", `items[${String(index)}].if_none_match`)
  }
  const preconditions: FilePreconditions = createOnly ? { ifNoneMatch: true } : expected === undefined ? {} : { ifMatch: expected }
  const target = {
    spaceId: run.spaceId, path, field, preconditions,
    ledger: itemLedger(run.idempotencyKey, index, item, run.spaceId, run.branchId, run.proposal, run.sessionId),
  }
  if (item.op === "delete") {
    if (run.branchId !== undefined) {
      return { path: item.path, status: 200, branch_deletion: await deleteBranchFile(run.engine, run.auth, run.limits, { ...target, branchId: run.branchId }) }
    }
    return { path: item.path, status: 200, deletion: await deleteFile(run.engine, run.auth, run.limits, target) }
  }
  const bytes = Buffer.from(item.content, "utf8")
  if (bytes.byteLength > BATCH_ITEM_MAX_BYTES) {
    throw new EngineError("payload_too_large", 413, `a batch item is limited to ${String(BATCH_ITEM_MAX_BYTES)} bytes; use PUT`, `items[${String(index)}].content`)
  }
  const mediaType = item.media_type === undefined ? "text/plain" : parseMediaType(item.media_type, `items[${String(index)}].media_type`)
  const attributes = entryAttributesOf(item)
  if (run.branchId !== undefined) {
    if (attributes !== undefined) throw attributesNeedMain(attributes, `items[${String(index)}].`)
    const write = await putBranchFile(run.engine, run.auth, run.limits, {
      ...target, branchId: run.branchId, bytes, mediaType, sha256: fileBytesDigest(bytes), mode: undefined,
    })
    return { path: item.path, status: branchWriteStatus(write), branch_write: write }
  }
  const write = await putFile(run.engine, run.auth, run.limits, {
    ...target, bytes, mediaType, sha256: fileBytesDigest(bytes), ...(run.proposal ? { proposal: true } : {}),
    ...(run.sessionId === undefined ? {} : { sessionId: run.sessionId }),
    ...(attributes === undefined ? {} : { attributes }),
  })
  return isProposal(write)
    ? { path: item.path, status: fileCommitStatus(write), proposal: write }
    : { path: item.path, status: fileCommitStatus(write), write }
}

function assertBatchSize(items: readonly BatchItem[]): void {
  let total = 0
  for (const item of items) if (item.op === "put") total += Buffer.byteLength(item.content, "utf8")
  if (total > BATCH_TOTAL_MAX_BYTES) {
    throw new EngineError("payload_too_large", 413, `a batch is limited to ${String(BATCH_TOTAL_MAX_BYTES)} bytes in total`, "items")
  }
}

/**
 * Authorizes the Space and replays the whole batch if recorded. Runs before the first item, so an invisible Space is
 * one 404, not 50.
 */
async function openBatch(run: BatchRun, input: unknown): Promise<FileBatchResponse | undefined> {
  const { engine, auth, spaceId, idempotencyKey } = run
  const scoped = scopeEngine(engine, auth)
  return spaceWriteTransaction(scoped, async (tx) => {
    const policy = await beginEntryWriteAuthority(tx, scoped, entryWriteActor(auth), "write")
    await openPathWriter(policy, spaceId)
    const decision = await beginOptionalIdempotentCommand(tx, {
      auth, key: idempotencyKey, operation: IDEMPOTENT_OPERATION, input, responseSchema: FileBatchResponseSchema,
    })
    if (decision?.kind === "replay") return decision.body
    if (run.branchId !== undefined) assertBranchActive(await requireBranch(tx, { tenantId: auth.tenant_id, spaceId }, run.branchId))
    return undefined
  })
}

/**
 * When the same key runs twice concurrently, the later run returns the earlier receipt without a primary key conflict
 * in the ledger.
 */
async function closeBatch(run: BatchRun, input: unknown, body: FileBatchResponse): Promise<FileBatchResponse> {
  const { engine, auth, idempotencyKey } = run
  if (idempotencyKey === undefined) return body
  return scopeEngine(engine, auth).db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, auth.tenant_id)
    const decision = await beginOptionalIdempotentCommand(tx, {
      auth, key: idempotencyKey, operation: IDEMPOTENT_OPERATION, input, responseSchema: FileBatchResponseSchema,
    })
    if (decision?.kind === "replay") return decision.body
    await completeOptionalIdempotentCommand({ tx, decision, status: 200, body })
    return body
  })
}

export type FileBatchCommand = {
  readonly spaceId: string
  readonly branchId?: string | undefined
  readonly request: FileBatchRequest
  readonly idempotencyKey: string | undefined
  readonly requestId: string
  readonly proposal?: boolean
}

/**
 * `POST files/batch`: one transaction per item, a failure does not affect other items, and the response is 200 with the
 * failure in that item's `status` and `error`.
 * Quota is charged for the items actually committed, as in `tree/operations`. The same key replays the whole receipt
 * unless the previous run had a retryable failure.
 */
export async function applyFileBatch(
  engine: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  command: FileBatchCommand,
): Promise<FileBatchResponse> {
  const { spaceId, request, idempotencyKey, requestId } = command
  assertBatchSize(request.items)
  const { branchId } = command
  const proposal = branchId === undefined && command.proposal === true
  const sessionId = request.session_id
  if (sessionId !== undefined && branchId !== undefined) {
    throw new EngineError("validation_error", 422, "session_id is recorded on main only; a branch has no versions", "session_id")
  }
  const run: BatchRun = { engine, auth, limits, spaceId, branchId, idempotencyKey, proposal, sessionId }
  const input = {
    space_id: spaceId,
    items: request.items.map((item, index) => ({ op: item.op, ledger: itemLedger("", index, item, spaceId, branchId, proposal, sessionId).input })),
  }
  const replay = await openBatch(run, input)
  if (replay !== undefined) return replay
  const data: FileBatchResult[] = []
  for (const [index, item] of request.items.entries()) {
    try {
      data.push(await applyItem(run, item, index))
    } catch (error) {
      data.push({ path: item.path, ...describeFailure(error, requestId) })
    }
  }
  // A receipt with a retryable failure is not recorded: once recorded, the same key could only replay it. On a resend,
  // committed items replay through their derived keys and failed ones run again. Deterministic failures (404, 412,
  // quota) are recorded with the successes and are not rerun.
  if (data.some((item) => item.error?.retryable === true)) return { data }
  return closeBatch(run, input, { data })
}
