import { z } from "zod"

import type { DeveloperApiLimits } from "../developer-api/config.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { beginEntryWriteAuthority } from "../entries/entry-write-authority.js"
import { parsePath, ROOT_PATH, type ParsedPath } from "../paths/normalize.js"
import { assertChainReadable, readCallerReadRoot } from "../paths/read-root.js"
import { chainTarget, walkPath } from "../paths/resolve.js"
import { openPathWriter, pathConflict } from "../paths/store.js"
import { outsideWriteRoot } from "../paths/write-root.js"
import { entryWriteActor } from "../entries/authorized-entry-writes.js"
import { recordGovernanceEvent, recordRequiredAccessEvent } from "../access/access-events.js"
import type { AuthContext } from "../access/auth/index.js"
import { beginOptionalIdempotentCommand, completeOptionalIdempotentCommand } from "../requests/idempotency.js"
import { ObjectStoreError, type ObjectStore } from "../object-store/index.js"
import { readDeveloperEntry } from "./resources/developer-entry.js"
import { readVisibleOriginalCapture } from "../entries/entry-store.js"
import { originalUnavailable } from "./resources/original-read.js"
import { spaceWriteTransaction } from "./space-write-transaction.js"
import { assertSpaceVisible, recheckApiKey, scopeEngine } from "../access/tenant-scope.js"
import { EXPORT_MEDIA_TYPE } from "./tree-jobs/export.js"
import { manifestBytes, readExportManifest } from "./tree-jobs/export-manifest.js"
import { readExportArtifact } from "../tree-jobs/export-store.js"
import { insertTreeJob } from "../tree-jobs/store.js"
import { wakeTreeJobRunner } from "./tree-jobs/wakeup.js"
import { targetPath, TreeJobReceiptSchema, type TreeJobReceipt } from "./tree-operations.js"
import { assertIngestCapacity, assertTenantUsageRoom } from "./usage-counters.js"
import { snapshotIdByName, snapshotNotFound, isSnapshotId, readSnapshot } from "../snapshots/store.js"
import { requestViaMcp } from "./document-review.js"

/**
 * Space export and import: the requests that create jobs and the download of export artifacts. Execution is in
 * `tree-jobs/export.ts` and `tree-jobs/import.ts`. Both jobs are always asynchronous: 202 `DevJobReceipt`,
 * `Idempotency-Key` accepted, and a replay returns the same `job_id`.
 */

export const CreateExportRequestSchema = z.object({
  snapshot: z.string().min(1).max(256).optional(),
  path: z.string().min(1).max(4096).optional(),
  format: z.literal("tar").optional(),
}).strict()

export const CreateImportRequestSchema = z.object({
  source_entry_id: z.string().min(1).max(256),
  path: z.string().min(1).max(4096).optional(),
  on_conflict: z.enum(["skip", "overwrite"]).optional(),
}).strict()

export type CreateExportRequest = z.infer<typeof CreateExportRequestSchema>
export type CreateImportRequest = z.infer<typeof CreateImportRequestSchema>

function exportTooLarge(): EngineError {
  return new EngineError("export_too_large", 409, "this export is over the file or byte limit; export a path at a time")
}

/**
 * The snapshot is resolved to an id when the job is created; execution looks it up by id, so reassigning the name to
 * another snapshot cannot export the wrong one.
 */
async function resolveSnapshot(engine: Engine, auth: AuthContext, spaceId: string, raw: string): Promise<string> {
  const id = isSnapshotId(raw) ? raw : await snapshotIdByName(engine.db, { tenantId: auth.tenant_id, spaceId }, raw)
  const row = id === undefined ? undefined : await readSnapshot(engine.db, auth.tenant_id, id)
  if (row?.space_id !== spaceId) throw snapshotNotFound("snapshot")
  return row.id
}

/**
 * `POST /v2/spaces/{s}/exports`. Requires `knowledge:read` and a visible Space; content is filtered by the read root of
 * the caller at execution. In the request transaction: key `FOR SHARE`, Space `FOR UPDATE` (counting the limit of 4
 * unfinished jobs per Space), idempotency, one manifest count, insert the job row, audit. No write quota is charged: an
 * export does not change the Space.
 */
export async function createExport(
  engine: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  command: { readonly spaceId: string; readonly request: CreateExportRequest; readonly idempotencyKey: string | undefined },
): Promise<TreeJobReceipt> {
  const scoped = scopeEngine(engine, auth)
  const { spaceId, request } = command
  const path = request.path === undefined ? undefined : parsePath(request.path, "path")
  // The snapshot is resolved outside the transaction: it only maps a name to an id, and the manifest checks existence
  // by id again inside. Space visibility is checked first; otherwise the 404 would reveal whether another Space has
  // this name.
  await assertSpaceVisible(engine.db, auth, spaceId, "space_id")
  const snapshotId = request.snapshot === undefined ? undefined : await resolveSnapshot(engine, auth, spaceId, request.snapshot)
  // The manifest is counted outside the Space lock: it runs an ancestor subquery per row and sorts, and inside the lock
  // every write to the Space would wait on it and get 409 after 2 seconds. The count is used only for early rejection
  // and `total_count`; execution fetches it again with the same function, so a slight offset from later writes does not
  // matter. The result, including failure, is used only inside the lock after the idempotency and path checks, so
  // replay and 404 keep their order.
  const sizing = await scoped.db.transaction(async (tx) => {
    await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
    return readExportManifest(tx, auth, { spaceId, snapshotId, path: request.path })
  }).then(
    (manifest) => ({ fileCount: manifest.files.length, tooLarge: manifest.truncated || manifestBytes(manifest) > limits.exportMaxBytes }),
    (error: unknown) => {
      if (error instanceof EngineError) return error
      throw error
    },
  )
  const receipt = await spaceWriteTransaction(scoped, async (tx): Promise<TreeJobReceipt> => {
    await recheckApiKey(tx, auth)
    await assertSpaceVisible(tx, auth, spaceId, "space_id")
    await tx.query("SELECT 1 FROM collections WHERE tenant = $1 AND id = $2 FOR UPDATE", [auth.tenant_id, spaceId])
    const decision = await beginOptionalIdempotentCommand(tx, {
      auth, key: command.idempotencyKey, operation: "v2:exports:create",
      input: { space_id: spaceId, snapshot_id: snapshotId ?? null, path: request.path ?? null }, responseSchema: TreeJobReceiptSchema,
    })
    if (decision?.kind === "replay") return decision.body
    if (path !== undefined && snapshotId === undefined) {
      const chain = await walkPath(tx, { tenantId: auth.tenant_id, spaceId }, path)
      // With a read root, outside the root is the same 404 as missing.
      assertChainReadable({ readRoot: await readCallerReadRoot(tx, auth, spaceId) }, chain, path, "path")
      if (path.keys.length > 0 && chainTarget(chain, path) === undefined) throw new EngineError("not_found", 404, "Path not found", "path")
    }
    if (sizing instanceof EngineError) throw sizing
    if (sizing.tooLarge) throw exportTooLarge()
    const jobId = await insertTreeJob(tx, {
      tenantId: auth.tenant_id, spaceId, kind: "export", principalId: auth.principal_id, keyId: auth.api_key?.key_id, viaMcp: requestViaMcp(auth),
      request: { op: "export", ...(snapshotId === undefined ? {} : { snapshot_id: snapshotId }), ...(request.path === undefined ? {} : { path: request.path }) },
      totalCount: sizing.fileCount,
    })
    await recordGovernanceEvent(tx, scoped, auth, { action: "export.create", resourceKind: "job", resourceId: jobId, spaceId })
    const body = { job_id: jobId }
    await completeOptionalIdempotentCommand({ tx, decision, status: 202, body })
    return body
  })
  wakeTreeJobRunner()
  return receipt
}

/** tar or gzipped tar, judged by media type or file name; execution also checks the magic number. */
const TAR_MEDIA_TYPES: ReadonlySet<string> = new Set([
  "application/x-tar", "application/tar", "application/x-gtar", "application/gzip", "application/x-gzip",
  "application/x-compressed-tar", "application/tar+gzip",
])

function looksLikeTarArchive(mediaType: string, fileName: string): boolean {
  const name = fileName.toLowerCase()
  return TAR_MEDIA_TYPES.has(mediaType.toLowerCase()) || name.endsWith(".tar") || name.endsWith(".tar.gz") || name.endsWith(".tgz")
}

/**
 * `POST /v2/spaces/{s}/imports`. Requires `knowledge:write` and editor (`lockWriteSpaces`), with the target directory
 * inside the write root. The source entry must be visible to the caller (including the read root) and its latest
 * version at this moment is pinned. Each file is checked at execution with the same rules as `PUT`.
 */
export async function createImport(
  engine: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  command: { readonly spaceId: string; readonly request: CreateImportRequest; readonly idempotencyKey: string | undefined },
): Promise<TreeJobReceipt> {
  const scoped = scopeEngine(engine, auth)
  const { spaceId, request } = command
  const base: ParsedPath = request.path === undefined || request.path === "/" ? ROOT_PATH : targetPath(request.path, "path")
  const receipt = await spaceWriteTransaction(scoped, async (tx): Promise<TreeJobReceipt> => {
    const policy = await beginEntryWriteAuthority(tx, scoped, entryWriteActor(auth), "write")
    const writer = await openPathWriter(policy, spaceId)
    const onConflict = request.on_conflict ?? "skip"
    const decision = await beginOptionalIdempotentCommand(tx, {
      auth, key: command.idempotencyKey, operation: "v2:imports:create",
      input: { space_id: spaceId, source_entry_id: request.source_entry_id, path: base.display, on_conflict: onConflict },
      responseSchema: TreeJobReceiptSchema,
    })
    if (decision?.kind === "replay") return decision.body
    // Members land under the target directory, which may be the write root itself or below it (the root cannot be
    // modified but can be written into).
    const chain = await walkPath(tx, writer, base)
    if (writer.writeRoot !== undefined && !chain.some((node) => node.id === writer.writeRoot)) throw outsideWriteRoot("path")
    if (base.keys.length > 0 && chainTarget(chain, base)?.kind === "file") throw pathConflict("path")
    const entry = await readDeveloperEntry(tx, auth, request.source_entry_id)
    const capture = entry === undefined ? undefined
      : await readVisibleOriginalCapture(tx, auth, entry.space_id, entry.id, entry.latest_version_id)
    if (entry === undefined || capture === undefined) throw new EngineError("not_found", 404, "Entry not found", "source_entry_id")
    if (capture.kind === "url" || !looksLikeTarArchive(capture.mediaType, capture.fileName)) {
      throw new EngineError("unsupported_archive", 422, "the source must be a tar or gzip-compressed tar archive", "source_entry_id")
    }
    if (capture.declaredLength !== undefined && capture.declaredLength > limits.importMaxBytes) {
      throw new EngineError("archive_too_large", 413, `an import archive is limited to ${String(limits.importMaxBytes)} bytes; split it`, "source_entry_id")
    }
    // Each imported file queues a chain of processing jobs: backpressure is checked when the job is created and again
    // per chunk. Write quota is charged per file at execution.
    await assertIngestCapacity(tx, limits, auth.tenant_id)
    // Prepaid tokens: an import cannot be sized before its archive is read, so admission asks for room for one write; the
    // job charges each chunk and stops with 402 when the key, the budget or the balance runs out, keeping what it imported
    //. Off, or another plan: not a statement more.
    if (limits.prepaidBilling === true) await assertTenantUsageRoom(tx, limits, { tenantId: auth.tenant_id, metric: "writes", amount: 1 })
    const jobId = await insertTreeJob(tx, {
      tenantId: auth.tenant_id, spaceId, kind: "import", principalId: auth.principal_id, keyId: auth.api_key?.key_id, viaMcp: requestViaMcp(auth),
      request: {
        op: "import", source_entry_id: entry.id, source_version_id: entry.latest_version_id, path: base.display, on_conflict: onConflict,
      },
      totalCount: undefined,
      result: { created: 0, updated: 0, skipped: 0, failed: 0 },
    })
    await recordGovernanceEvent(tx, scoped, auth, { action: "import.create", resourceKind: "job", resourceId: jobId, spaceId })
    const body = { job_id: jobId }
    await completeOptionalIdempotentCommand({ tx, decision, status: 202, body })
    return body
  })
  wakeTreeJobRunner()
  return receipt
}

export type DeveloperArchiveUrl = {
  readonly url: string
  readonly method: "GET"
  readonly expires_at: string
  readonly job_id: string
  readonly size_bytes: number
  readonly media_type: string
  readonly sha256: string
}

function jobNotFound(): EngineError {
  return new EngineError("not_found", 404, "job not found", "job_id")
}

/**
 * `GET /v2/jobs/{id}/content-url`: a signed direct download of the export artifact. Visibility is the same as reading
 * the job (initiator or owner). A job that is not an export is 404; unfinished is 409 `artifact_not_ready`; failed,
 * expired or invalidated is 410 `artifact_expired`. The `export.download` audit event is stored before signing.
 */
export async function signArchiveUrl(
  engine: Engine,
  auth: AuthContext,
  objectStore: ObjectStore,
  input: { readonly jobId: string; readonly expiresIn: number },
): Promise<DeveloperArchiveUrl> {
  const artifact = await readExportArtifact(engine.db, auth, input.jobId)
  if (artifact === undefined || artifact.kind !== "export") throw jobNotFound()
  if (artifact.status === "queued" || artifact.status === "running") {
    throw new EngineError("artifact_not_ready", 409, "the export has not finished; poll GET /v2/jobs/{id}")
  }
  const objectRef = artifact.objectRef
  if (artifact.status === "failed" || objectRef === null || artifact.expired || artifact.sizeBytes === null || artifact.sha256 === null || artifact.expiresAt === null) {
    throw new EngineError("artifact_expired", 410, "this export's archive is gone (failed, expired or invalidated by a purge); start a new export")
  }
  await recheckApiKey(engine.db, auth)
  await recordRequiredAccessEvent(engine.db, auth, {
    action: "export.download", resourceKind: "job", resourceId: input.jobId, spaceId: artifact.spaceId,
  })
  let signed: Awaited<ReturnType<ObjectStore["presignDownload"]>>
  try {
    signed = await objectStore.presignDownload({
      tenantId: auth.tenant_id, objectRef, expiresInSeconds: input.expiresIn, mediaType: EXPORT_MEDIA_TYPE,
    })
  } catch (error) {
    if (error instanceof ObjectStoreError) throw originalUnavailable()
    throw error
  }
  return {
    url: signed.url, method: "GET", expires_at: signed.expiresAt.toISOString(), job_id: input.jobId,
    size_bytes: artifact.sizeBytes, media_type: EXPORT_MEDIA_TYPE, sha256: artifact.sha256,
  }
}
