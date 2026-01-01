import { basename } from "node:path"

import { z } from "zod"

import type { DeveloperApiLimits } from "../../developer-api/config.js"
import { changeMark, rewindChanges } from "../../change-feed/feed.js"
import { withEngineTenant, type Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { discardPreparedVersion, type PreparedVersion } from "../../entries/entry-version.js"
import { mimeFor } from "../../imports/adapters/files.js"
import { maybeGunzip, readTar, TarStreamError, type TarMember } from "../../imports/tar-stream.js"
import { parsePath, type ParsedPath } from "../../paths/normalize.js"
import { makeDirectory } from "../../paths/store.js"
import { AuthBoundaryError, requireCapability } from "../../access/auth/index.js"
import {
  commitImportedFile, FILE_PUT_MAX_BYTES, fileBytesDigest, isPreparationRequired, isProposal, parseMediaType, prepareImportedFile,
  type FileCommit, type ImportedFile,
} from "../file-write.js"
import { readDeveloperEntry } from "../resources/developer-entry.js"
import { readVisibleOriginalCapture } from "../../entries/entry-store.js"
import { recheckApiKey } from "../../access/tenant-scope.js"
import { targetPath } from "../tree-operations.js"
import { assertIngestCapacity, assertTenantUsageRoom } from "../usage-counters.js"
import { jobAuth } from "./auth.js"
import { EXPORT_FORMAT } from "./export.js"
import { chunkTransaction, cursorOf, onJobRelease, type ChunkContext, type ChunkStep, type JobDriver, type TreeJobHooks } from "./runner.js"
import {
  advanceJob, finishJob, ImportRequestSchema, lockLeasedJob, MAX_REPORTED_FAILURES, TreeJobResultSchema, withLeaseHeartbeat,
  type LeasedTreeJob, type TreeJobResult,
} from "../../tree-jobs/store.js"

/**
 * Execution of import jobs. The source is the pinned version of the original of a visible entry (a tar or gzipped tar).
 * One claim streams it once, in chunks of at most 200 members or 64 MiB of content:
 *
 * 1. First pass (chunk transaction, check only): each file goes through `commitImportedFile` as for `PUT` to see
 *    whether an original must be prepared, then rolls back to a savepoint and leaves nothing.
 * 2. Originals are prepared outside the transaction (as in the two passes of `PUT`) while the lease is renewed.
 * 3. Second pass (chunk transaction: write authority, then Space, then job row): each file runs again with one
 *    savepoint per member. A member's own error (invalid path, conflict, write root, `proposal_required`, ...) rolls
 *    back to the savepoint and is recorded as that member's failure; other errors (quota, revocation, backpressure)
 *    roll back the whole chunk. The cursor (index of the last committed member) and the counts commit in the same
 *    transaction as the chunk's writes.
 *
 * A new executor streams from the start and skips members before the cursor, at the cost of one more download. Results
 * carry only member indexes and error codes, never paths: paths are user text from the archive that may never have
 * become entries, so a purge could not erase them.
 */
export const IMPORT_CHUNK_MEMBERS = 200
export const IMPORT_CHUNK_BYTES = 64 * 1024 * 1024
export const IMPORT_MAX_MEMBERS = 10_000
/**
 * Total decompressed bytes may be at most this many times the archive limit, as a guard against decompression bombs
 * (skipped members count too).
 */
const EXPANSION_FACTOR = 8

const ManifestSchema = z.object({
  format: z.literal(EXPORT_FORMAT),
  files: z.array(z.object({ path: z.string(), media_type: z.string() }).passthrough()),
}).passthrough()

type Item =
  | { readonly kind: "file"; readonly index: number; readonly file: ImportedFile }
  | { readonly kind: "dir"; readonly index: number; readonly path: ParsedPath }
  | { readonly kind: "failed"; readonly index: number; readonly code: string }
  | { readonly kind: "skipped"; readonly index: number }
  /** The `mirabase-export/1` manifest itself: not imported and not counted. */
  | { readonly kind: "manifest"; readonly index: number }

type ImportSession = {
  readonly members: AsyncIterator<TarMember>
  readonly close: () => Promise<void>
  /**
   * Manifest of a `mirabase-export/1` archive: only members under `files/` are imported, with media types taken from
   * the manifest (keyed by path starting with `/`).
   */
  mediaTypes: ReadonlyMap<string, string> | undefined
  /** A member held over for the next chunk because its path already appeared in the previous one. */
  pending: TarMember | undefined
  read: number
}

const sessions = new WeakMap<LeasedTreeJob, ImportSession>()

function unsupportedArchive(): EngineError {
  return new EngineError("unsupported_archive", 422, "the source is not a tar or gzip-compressed tar archive", "source_entry_id")
}

function archiveTooLarge(): EngineError {
  return new EngineError("archive_too_large", 413, "the archive is over the import limit; split it", "source_entry_id")
}

/**
 * Maps tar stream errors to job error codes: a bad archive is `unsupported_archive`, an oversized one is
 * `archive_too_large`.
 */
function tarFailure(error: unknown): unknown {
  if (!(error instanceof TarStreamError)) return error
  return error.code === "too_large" ? archiveTooLarge() : unsupportedArchive()
}

/**
 * Counts the source bytes actually read: a second guard besides the declared size that keeps the compressed archive
 * within the limit.
 */
async function* bounded(body: ReadableStream<Uint8Array>, maxBytes: number): AsyncGenerator<Uint8Array> {
  let seen = 0
  for await (const chunk of body) {
    seen += chunk.byteLength
    if (seen > maxBytes) throw new TarStreamError("too_large", "archive is over the import limit")
    yield chunk
  }
}

async function open(engine: Engine, job: LeasedTreeJob, limits: DeveloperApiLimits): Promise<ImportSession> {
  const scoped = withEngineTenant(engine, job.tenant)
  const row = await scoped.db.transaction((tx) => lockLeasedJob(tx, job))
  const request = ImportRequestSchema.parse(row.request)
  const auth = await jobAuth(scoped.db, job)
  await recheckApiKey(scoped.db, auth)
  requireCapability(auth, "knowledge:read")
  const entry = await readDeveloperEntry(scoped.db, auth, request.source_entry_id)
  const capture = entry === undefined ? undefined
    : await readVisibleOriginalCapture(scoped.db, auth, entry.space_id, entry.id, request.source_version_id)
  if (capture === undefined) throw new EngineError("not_found", 404, "the source Entry is not visible", "source_entry_id")
  if (capture.kind === "url") throw unsupportedArchive()
  if (capture.declaredLength !== undefined && capture.declaredLength > limits.importMaxBytes) throw archiveTooLarge()
  const controller = new AbortController()
  let body: ReadableStream<Uint8Array>
  if (capture.origin.location === "l0") {
    body = (await scoped.l0.streamBytes(capture.origin.l0Path, limits.importMaxBytes, controller.signal)).body
  } else {
    const streamObject = scoped.objects?.streamObject
    if (streamObject === undefined) throw new EngineError("object_store_unavailable", 503, "this deployment has no object storage")
    body = (await streamObject({ tenantId: job.tenant, objectRef: capture.origin.objectRef, signal: controller.signal })).body
  }
  const members = readTar(maybeGunzip(bounded(body, limits.importMaxBytes)), {
    maxBodyBytes: FILE_PUT_MAX_BYTES, maxTotalBytes: limits.importMaxBytes * EXPANSION_FACTOR, requireUstar: true,
  })
  return {
    members,
    close: async () => {
      controller.abort()
      await members.return(undefined).catch(() => undefined)
      await body.cancel().catch(() => undefined)
    },
    mediaTypes: undefined,
    pending: undefined,
    read: 0,
  }
}

async function nextMember(session: ImportSession): Promise<TarMember | undefined> {
  if (session.pending !== undefined) {
    const member = session.pending
    session.pending = undefined
    return member
  }
  let next: IteratorResult<TarMember>
  try {
    next = await session.members.next()
  } catch (error) {
    throw tarFailure(error)
  }
  if (next.done === true) return undefined
  session.read += 1
  if (session.read > IMPORT_MAX_MEMBERS) throw archiveTooLarge()
  return next.value
}

/** Strips a leading `./` and a trailing `/`. The empty string is the archive root and is not imported. */
function relativeName(raw: string): string {
  let name = raw
  while (name.startsWith("./")) name = name.slice(2)
  while (name.endsWith("/")) name = name.slice(0, -1)
  return name === "." ? "" : name
}

function readManifest(member: TarMember): ReadonlyMap<string, string> | undefined {
  if (member.index !== 0 || member.type !== "file" || member.body === undefined || member.path === undefined) return undefined
  if (relativeName(member.path) !== "manifest.json") return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(member.body))
  } catch {
    return undefined
  }
  const manifest = ManifestSchema.safeParse(parsed)
  if (!manifest.success) return undefined
  return new Map(manifest.data.files.map((file) => [file.path, file.media_type]))
}

function codeOf(error: unknown): string | undefined {
  return error instanceof EngineError || error instanceof AuthBoundaryError ? error.code : undefined
}

/** Decides what a member becomes: a file to write, a directory to create, a skip, or a failure for that member. */
function planMember(member: TarMember, session: ImportSession, base: ParsedPath, createOnly: boolean, spaceId: string): Item {
  const { index } = member
  if (member.path === undefined) return { kind: "failed", index, code: "invalid_path" }
  let name = relativeName(member.path)
  if (session.mediaTypes !== undefined) {
    if (index === 0 && name === "manifest.json") return { kind: "manifest", index }
    if (!name.startsWith("files/")) return { kind: "skipped", index }
    name = name.slice("files/".length)
  }
  if (name === "") return { kind: "skipped", index }
  if (name.startsWith("/")) return { kind: "failed", index, code: "invalid_path" }
  const field = `members[${String(index)}]`
  let path: ParsedPath
  try {
    path = targetPath(base.keys.length === 0 ? `/${name}` : `${base.display}/${name}`, field)
  } catch (error) {
    return { kind: "failed", index, code: codeOf(error) ?? "invalid_path" }
  }
  if (member.type === "directory") return { kind: "dir", index, path }
  if (member.type !== "file") return { kind: "failed", index, code: "unsupported_member" }
  if (member.body === undefined) return { kind: "failed", index, code: "payload_too_large" }
  let mediaType: string
  try {
    mediaType = parseMediaType(session.mediaTypes?.get(`/${name}`) ?? mimeFor(basename(name)), field)
  } catch (error) {
    return { kind: "failed", index, code: codeOf(error) ?? "validation_error" }
  }
  return {
    kind: "file", index,
    file: { spaceId, path, field, bytes: member.body, sha256: fileBytesDigest(member.body), mediaType, createOnly },
  }
}

/**
 * Collects one chunk: at most 200 members or 64 MiB of content. A path never appears twice in one chunk; the later
 * member waits for the next chunk and overwrites in order.
 */
async function collectChunk(session: ImportSession, base: ParsedPath, createOnly: boolean, spaceId: string): Promise<readonly Item[]> {
  const items: Item[] = []
  const keys = new Set<string>()
  let bytes = 0
  while (items.length < IMPORT_CHUNK_MEMBERS && bytes < IMPORT_CHUNK_BYTES) {
    const member = await nextMember(session)
    if (member === undefined) break
    if (member.index === 0) session.mediaTypes = readManifest(member)
    const item = planMember(member, session, base, createOnly, spaceId)
    if (item.kind === "file" || item.kind === "dir") {
      const key = (item.kind === "file" ? item.file.path : item.path).keys.join("/")
      if (keys.has(key)) {
        session.pending = member
        break
      }
      keys.add(key)
    }
    if (item.kind === "file") bytes += item.file.bytes.byteLength
    items.push(item)
  }
  return items
}

/**
 * A member's own errors: recorded as that member's failure without stopping the job. Anything else (quota, revocation,
 * backpressure, lock contention) rolls back the whole chunk.
 */
const MEMBER_ERRORS: ReadonlySet<string> = new Set([
  "invalid_path", "path_too_long", "reserved_path", "virtual_file", "path_conflict", "not_a_directory",
  "outside_write_root", "outside_read_root", "proposal_required", "validation_error",
])

/**
 * One savepoint per member. Rolling back to it also rolls back the change feed buffer: a rolled-back write must not
 * emit an event at commit.
 */
async function withSavepoint<T>(context: ChunkContext, work: () => Promise<T>): Promise<T> {
  const mark = changeMark(context.tx)
  await context.tx.query("SAVEPOINT import_member")
  try {
    const result = await work()
    await context.tx.query("RELEASE SAVEPOINT import_member")
    return result
  } catch (error) {
    await context.tx.query("ROLLBACK TO SAVEPOINT import_member")
    await context.tx.query("RELEASE SAVEPOINT import_member")
    rewindChanges(context.tx, mark)
    throw error
  }
}

/** The check-only pass uses it to carry a member's verdict out of the savepoint. */
const PROBE_DONE = Symbol("import-probe")

/**
 * First pass: which files need an original prepared. Files that fail the check or are unchanged are not prepared; the
 * second pass reports them.
 */
async function probe(engine: Engine, job: LeasedTreeJob, limits: DeveloperApiLimits, files: readonly Extract<Item, { kind: "file" }>[]): Promise<ReadonlySet<number>> {
  return chunkTransaction(engine, job, "write", async (context) => {
    const needed = new Set<number>()
    for (const item of files) {
      try {
        await withSavepoint(context, async () => {
          await commitImportedFile(context.tx, context.scoped, context.auth, limits, item.file, undefined)
          throw PROBE_DONE
        })
      } catch (error) {
        if (error === PROBE_DONE) continue
        if (isPreparationRequired(error)) {
          needed.add(item.index)
          continue
        }
        const code = codeOf(error)
        if (code === "precondition_failed" || (code !== undefined && MEMBER_ERRORS.has(code))) continue
        throw error
      }
    }
    // Check tenant headroom and backpressure before preparing, the same gates as `assertWriteRoom` for `PUT`. The Space
    // quota is charged per file in the second pass.
    const bytes = files.filter((item) => needed.has(item.index)).reduce((total, item) => total + item.file.bytes.byteLength, 0)
    if (needed.size > 0) {
      await assertTenantUsageRoom(context.tx, limits, { tenantId: job.tenant, metric: "writes", amount: needed.size })
      await assertTenantUsageRoom(context.tx, limits, { tenantId: job.tenant, metric: "storage_bytes", amount: bytes })
    }
    await assertIngestCapacity(context.tx, limits, job.tenant)
    return needed
  })
}

type Tally = { created: number; updated: number; skipped: number; failed: number; failures: { index: number; code: string }[] }

function tallyOf(result: TreeJobResult): Tally {
  return {
    created: result.created ?? 0, updated: result.updated ?? 0, skipped: result.skipped ?? 0, failed: result.failed ?? 0,
    failures: [...(result.failures ?? [])],
  }
}

function fail(tally: Tally, index: number, code: string): void {
  tally.failed += 1
  if (tally.failures.length < MAX_REPORTED_FAILURES) tally.failures.push({ index, code })
}

function resultOf(tally: Tally): TreeJobResult {
  return { created: tally.created, updated: tally.updated, skipped: tally.skipped, failed: tally.failed, failures: tally.failures }
}

/** Discards prepared originals that were not used (unchanged content, a failed member, or a rolled-back chunk). */
async function discardUnused(engine: Engine, job: LeasedTreeJob, prepared: ReadonlyMap<number, PreparedVersion>, used: ReadonlySet<string>): Promise<void> {
  const scoped = withEngineTenant(engine, job.tenant)
  for (const version of prepared.values()) {
    if (!used.has(version.id)) await discardPreparedVersion(scoped, version)
  }
}

function committedVersion(commit: FileCommit): string {
  return isProposal(commit) ? commit.proposed_version_id : commit.version_id
}

async function commitChunk(
  engine: Engine,
  job: LeasedTreeJob,
  limits: DeveloperApiLimits,
  items: readonly Item[],
  prepared: ReadonlyMap<number, PreparedVersion>,
): Promise<ReadonlySet<string>> {
  return chunkTransaction(engine, job, "write", async (context) => {
    await assertIngestCapacity(context.tx, limits, job.tenant)
    const tally = tallyOf(TreeJobResultSchema.parse(context.row.result ?? {}))
    const used = new Set<string>()
    for (const item of items) {
      if (item.kind === "manifest") continue
      if (item.kind === "skipped") {
        tally.skipped += 1
        continue
      }
      if (item.kind === "failed") {
        fail(tally, item.index, item.code)
        continue
      }
      try {
        if (item.kind === "dir") {
          await withSavepoint(context, () => makeDirectory(context.writer, item.path, `members[${String(item.index)}]`))
          continue
        }
        const commit = await withSavepoint(context, () =>
          commitImportedFile(context.tx, context.scoped, context.auth, limits, item.file, prepared.get(item.index)))
        if (isProposal(commit)) throw new EngineError("internal_error", 500, "an import never becomes a proposal")
        used.add(committedVersion(commit))
        if (!commit.version_created) tally.skipped += 1
        else if (commit.previous_version_id === undefined) tally.created += 1
        else tally.updated += 1
      } catch (error) {
        // The first pass decided no preparation was needed but this pass must write: the path changed between the two.
        // Back off and retry the whole chunk, as the merge job does.
        if (isPreparationRequired(error)) throw new EngineError("space_busy", 409, "the target changed while the chunk was prepared")
        const code = codeOf(error)
        if (code === "precondition_failed") tally.skipped += 1
        else if (code !== undefined && MEMBER_ERRORS.has(code)) fail(tally, item.index, code)
        else throw error
      }
    }
    const last = items.at(-1)
    const next = last === undefined ? 0 : last.index + 1
    await advanceJob(context.tx, job, { phase: "import", cursor: JSON.stringify({ next }), done: next, result: resultOf(tally) })
    return used
  })
}

async function step(engine: Engine, job: LeasedTreeJob, limits: DeveloperApiLimits, hooks: TreeJobHooks | undefined, session: ImportSession): Promise<ChunkStep> {
  const scoped = withEngineTenant(engine, job.tenant)
  const row = await scoped.db.transaction((tx) => lockLeasedJob(tx, job))
  const request = ImportRequestSchema.parse(row.request)
  const base = parsePath(request.path, "path")
  // Download and decompression can outlast the lease (a slow source, a large archive). Run them under the lease
  // heartbeat, or another executor would take over the same chunk.
  const items = await withLeaseHeartbeat(scoped.db, job, () => collectChunk(session, base, request.on_conflict === "skip", job.space_id))
  if (items.length === 0) {
    await finishJob(scoped.db, job, { status: "succeeded", result: TreeJobResultSchema.parse(row.result ?? {}), done: session.read })
    return "done"
  }
  const files = items.filter((item): item is Extract<Item, { kind: "file" }> => item.kind === "file")
  const needed = files.length === 0 ? new Set<number>() : await probe(engine, job, limits, files)
  const prepared = new Map<number, PreparedVersion>()
  let used: ReadonlySet<string> = new Set()
  try {
    await withLeaseHeartbeat(scoped.db, job, async () => {
      for (const item of files) {
        if (needed.has(item.index)) prepared.set(item.index, await prepareImportedFile(scoped, item.file))
      }
    })
    await hooks?.afterPrepare?.({ jobId: job.id, kind: job.kind })
    used = await commitChunk(engine, job, limits, items, prepared)
  } finally {
    await discardUnused(engine, job, prepared, used)
  }
  return "continue"
}

/**
 * A new executor streams from the start and skips members before the cursor. The manifest member is still read because
 * it decides media types.
 */
async function skipCommitted(session: ImportSession, next: number): Promise<void> {
  while (session.read < next) {
    const member = await nextMember(session)
    if (member === undefined) return
    if (member.index === 0) session.mediaTypes = readManifest(member)
  }
}

export const runImport: JobDriver = async (engine, job, limits, hooks) => {
  let session = sessions.get(job)
  try {
    if (session === undefined) {
      const opened = await open(engine, job, limits)
      session = opened
      sessions.set(job, opened)
      onJobRelease(job, async () => {
        sessions.delete(job)
        await opened.close()
      })
      const row = await withEngineTenant(engine, job.tenant).db.transaction((tx) => lockLeasedJob(tx, job))
      const next = cursorOf(row)["next"]
      await withLeaseHeartbeat(withEngineTenant(engine, job.tenant).db, job, () => skipCommitted(opened, typeof next === "number" ? next : 0))
    }
    return await step(engine, job, limits, hooks, session)
  } catch (error) {
    throw tarFailure(error)
  }
}
