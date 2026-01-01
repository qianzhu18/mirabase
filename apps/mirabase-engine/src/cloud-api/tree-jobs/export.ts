import { createHash, randomUUID, type Hash } from "node:crypto"

import { withEngineTenant, type Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import type { ServerObjectWriter } from "../../entries/external-objects.js"
import { TAR_END, tarFileHeader, tarPadding } from "../../imports/tar-writer.js"
import { AuthBoundaryError, requireCapability, type AuthContext } from "../../access/auth/index.js"
import { assertSpaceVisible, recheckApiKey } from "../../access/tenant-scope.js"
import { jobAuth } from "./auth.js"
import { readExportManifest, EXPORT_MAX_FILES, manifestBytes, type ExportManifest, type ManifestFile } from "./export-manifest.js"
import {
  exportInvalidated, exportUploadOf, finishExport, recordExportUpload, reportExportProgress, type ExportUpload,
} from "../../tree-jobs/export-store.js"
import { onJobRelease, type ChunkStep, type JobDriver } from "./runner.js"
import { ExportRequestSchema, lockLeasedJob, TreeJobLeaseLost, withLeaseHeartbeat, type LeasedTreeJob } from "../../tree-jobs/store.js"

/**
 * Execution of export jobs. Read-only; takes no Space lock. One claim streams the whole export, in steps:
 *
 * 1. First step: abort the multipart upload a previous claim left in the cursor; rebuild the identity; fix the manifest
 *    in one REPEATABLE READ snapshot; check the limits; open a new multipart upload and record it in the cursor; write
 *    `manifest.json`.
 * 2. Then 200 files per step: rebuild the identity and re-check the key and Space visibility, then stream each original
 *    into the upload, verifying its size while writing.
 * 3. Last step: write the trailer, merge, and record the artifact under the job row lock. If a purge invalidated the
 *    job, delete the object and fail with `export_invalidated`.
 *
 * Wherever the process dies, the next claim starts over. The cursor records only the upload, not file progress: the
 * archive is written in order, and continuing a lost upload is pointless.
 */
export const EXPORT_CHUNK_FILES = 200
export const EXPORT_MEDIA_TYPE = "application/x-tar"
export const EXPORT_FORMAT = "mirabase-export/1"

type ExportSession = {
  readonly auth: AuthContext
  readonly writer: ServerObjectWriter
  readonly manifest: ExportManifest
  readonly hash: Hash
  written: number
  next: number
}

const sessions = new WeakMap<LeasedTreeJob, ExportSession>()

function objectStoreUnavailable(): EngineError {
  return new EngineError("object_store_unavailable", 503, "this deployment has no object storage for export archives")
}

/**
 * The identity is rebuilt for every chunk: a revoked key, a suspended account, a removed ACL or a Space outside the
 * narrowing fails the next chunk.
 */
async function authorize(engine: Engine, job: LeasedTreeJob): Promise<AuthContext> {
  const db = withEngineTenant(engine, job.tenant).db
  const auth = await jobAuth(db, job)
  await recheckApiKey(db, auth)
  requireCapability(auth, "knowledge:read")
  await assertSpaceVisible(db, auth, job.space_id, "space_id")
  return auth
}

async function emit(session: ExportSession, bytes: Uint8Array): Promise<void> {
  if (bytes.byteLength === 0) return
  session.hash.update(bytes)
  session.written += bytes.byteLength
  await session.writer.write(bytes)
}

function manifestJson(job: LeasedTreeJob, manifest: ExportManifest, snapshotId: string | undefined): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({
    format: EXPORT_FORMAT,
    space_id: job.space_id,
    ...(snapshotId === undefined ? {} : { snapshot_id: snapshotId }),
    created_at: manifest.createdAt,
    files: manifest.files.map((file) => ({
      path: file.path, entry_id: file.entryId, version_id: file.versionId, size_bytes: file.sizeBytes, media_type: file.mediaType,
      ...(file.sha256 === undefined ? {} : { sha256: file.sha256 }),
    })),
  }))
}

function invalidatedError(): EngineError {
  return new EngineError(
    "export_invalidated", 410,
    "a file in this Space was purged, or your read_root changed, while the export ran; start a new export",
  )
}

function exportTooLarge(): EngineError {
  return new EngineError("export_too_large", 409, `an export holds at most ${String(EXPORT_MAX_FILES)} files and the configured bytes; export a path at a time`)
}

/**
 * First step. The upload left by the previous claim is cleaned up first; if that fails, this claim fails and retries
 * rather than opening a second upload.
 */
async function begin(engine: Engine, job: LeasedTreeJob, exportMaxBytes: number): Promise<ChunkStep> {
  const scoped = withEngineTenant(engine, job.tenant)
  const objects = scoped.objects
  if (objects?.openServerWriter === undefined || objects.abortServerWriter === undefined) throw objectStoreUnavailable()
  const row = await scoped.db.transaction((tx) => lockLeasedJob(tx, job))
  const request = ExportRequestSchema.parse(row.request)
  const previous = exportUploadOf(row.cursor)
  if (previous !== undefined) {
    await objects.abortServerWriter({ tenantId: job.tenant, objectRef: previous.objectRef, uploadId: previous.uploadId })
    await recordExportUpload(scoped.db, job, undefined)
  }
  // Invalidated by a purge while queued: no need to read the manifest.
  if (await exportInvalidated(scoped.db, job)) throw invalidatedError()
  const auth = await authorize(engine, job)
  const manifest = await scoped.db.transaction(async (tx) => {
    await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
    return readExportManifest(tx, auth, { spaceId: job.space_id, snapshotId: request.snapshot_id, path: request.path })
  })
  if (manifest.truncated || manifestBytes(manifest) > exportMaxBytes) throw exportTooLarge()
  const writer = await objects.openServerWriter({
    tenantId: job.tenant, objectId: `${job.id}\0${randomUUID()}`, mediaType: EXPORT_MEDIA_TYPE,
  })
  try {
    await recordExportUpload(scoped.db, job, { objectRef: writer.objectRef, uploadId: writer.uploadId })
  } catch (error) {
    await writer.abort()
    throw error
  }
  const session: ExportSession = { auth, writer, manifest, hash: createHash("sha256"), written: 0, next: 0 }
  sessions.set(job, session)
  const body = manifestJson(job, manifest, request.snapshot_id)
  await emit(session, tarFileHeader({ path: "manifest.json", size: body.byteLength, mtime: manifest.mtime, ordinal: 0 }))
  await emit(session, body)
  await emit(session, tarPadding(body.byteLength))
  await reportExportProgress(scoped.db, job, 0, manifest.files.length)
  return "continue"
}

/** Streams one file from the original store into the upload, verifying its size. */
async function streamFile(engine: Engine, job: LeasedTreeJob, session: ExportSession, file: ManifestFile, ordinal: number): Promise<void> {
  const scoped = withEngineTenant(engine, job.tenant)
  await emit(session, tarFileHeader({ path: `files${file.path}`, size: file.sizeBytes, mtime: session.manifest.mtime, ordinal }))
  let opened: { readonly body: ReadableStream<Uint8Array>; readonly contentLength: number }
  if (file.origin.location === "l0") {
    opened = await scoped.l0.streamBytes(file.origin.l0Path, Math.max(file.sizeBytes, 1))
  } else {
    const streamObject = scoped.objects?.streamObject
    if (streamObject === undefined) throw objectStoreUnavailable()
    opened = await streamObject({ tenantId: job.tenant, objectRef: file.origin.objectRef })
  }
  let seen = 0
  let drained = false
  const reader = opened.body.getReader()
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) { drained = true; break }
      seen += next.value.byteLength
      if (seen > file.sizeBytes) break
      await emit(session, next.value)
    }
  } finally {
    // Whenever reading stops early (oversize, archive write failure, read error), cancel the source stream; otherwise
    // the store connection is held until its idle timeout. An error from the cancel must not mask the original one.
    if (!drained) await reader.cancel("export stopped before the end of the original").catch(() => undefined)
    reader.releaseLock()
  }
  // The size comes from `meta.size` and is verified while streaming: on a mismatch the job fails rather than deliver a
  // wrong archive.
  if (seen !== file.sizeBytes) throw new EngineError("internal_error", 500, "an original's size does not match its record")
  await emit(session, tarPadding(file.sizeBytes))
}

async function streamChunk(engine: Engine, job: LeasedTreeJob, session: ExportSession): Promise<ChunkStep> {
  const scoped = withEngineTenant(engine, job.tenant)
  await authorize(engine, job)
  const { files } = session.manifest
  const end = Math.min(session.next + EXPORT_CHUNK_FILES, files.length)
  await withLeaseHeartbeat(scoped.db, job, async () => {
    for (let index = session.next; index < end; index += 1) {
      const file = files[index]
      if (file !== undefined) await streamFile(engine, job, session, file, index + 1)
    }
  })
  session.next = end
  await reportExportProgress(scoped.db, job, end, files.length)
  return end < files.length ? "continue" : finish(engine, job, session)
}

async function finish(engine: Engine, job: LeasedTreeJob, session: ExportSession): Promise<ChunkStep> {
  const scoped = withEngineTenant(engine, job.tenant)
  await emit(session, TAR_END)
  const { contentLength } = await session.writer.complete()
  if (contentLength !== session.written) throw new EngineError("internal_error", 500, "export archive length does not match what was written")
  const upload: ExportUpload = { objectRef: session.writer.objectRef, uploadId: session.writer.uploadId }
  const outcome = await scoped.db.transaction((tx) => finishExport(tx, job, {
    upload, sizeBytes: session.written, sha256: session.hash.digest("hex"),
    result: { files: session.manifest.files.length, bytes: manifestBytes(session.manifest), skipped: session.manifest.skipped },
  }))
  sessions.delete(job)
  if (outcome === "invalidated") {
    // A failed abort is fine: a failed export keeps its cursor and the retention sweep collects it.
    await scoped.objects?.abortServerWriter?.({ tenantId: job.tenant, objectRef: upload.objectRef, uploadId: upload.uploadId }).catch(() => undefined)
  }
  return "done"
}

/**
 * When reading an original fails, first check whether a purge invalidated the job: that is `export_invalidated`, not a
 * storage fault.
 */
async function explain(engine: Engine, job: LeasedTreeJob, error: unknown): Promise<unknown> {
  if (error instanceof EngineError || error instanceof AuthBoundaryError || error instanceof TreeJobLeaseLost) return error
  if (await exportInvalidated(withEngineTenant(engine, job.tenant).db, job)) {
    return invalidatedError()
  }
  return error
}

export const runExport: JobDriver = async (engine, job, limits) => {
  const session = sessions.get(job)
  try {
    if (session === undefined) {
      onJobRelease(job, async () => {
        sessions.delete(job)
      })
      return await begin(engine, job, limits.exportMaxBytes)
    }
    return await streamChunk(engine, job, session)
  } catch (error) {
    const explained = await explain(engine, job, error)
    const current = sessions.get(job)
    sessions.delete(job)
    // A definite failure aborts the upload now. An unclear error (a storage hiccup) is left for the retry to clean up
    // from the cursor, as if the process had died.
    if (explained instanceof EngineError || explained instanceof AuthBoundaryError) {
      await current?.writer.abort().catch(() => undefined)
    }
    throw explained
  }
}
