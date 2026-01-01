import { timePhase } from "../../observability/request-phases.js"
import type { Context, Hono } from "hono"

import { memoryDreamingEnabled, type DeveloperApiLimits } from "../../developer-api/config.js"
import type { Engine } from "../../engine.js"
import { readTenantQueueState } from "../../jobs/queue-estimate.js"
import { EngineError } from "../../engine-error.js"
import { isMemoryFile, isRecentFile, parsePath, type ParsedPath } from "../../paths/normalize.js"
import { resolvePath } from "../../paths/resolve.js"
import { pathNotFound } from "../../paths/store.js"
import { recordAccessEvent } from "../../access/access-events.js"
import { requireCapability, type AuthContext, type AuthServices } from "../../access/auth/index.js"
import { authContentNarrowed } from "../../access/space-access.js"
import { parseCloudResourceId } from "../../requests/cloud-resource-input.js"
import { developerSpaceId } from "../developer-default-space.js"
import { withHeldSpaceWriteSlot, withSpaceWriteSlot, type DeveloperLimiter } from "../developer-limits.js"
import { applyFileBatch, FileBatchRequestSchema } from "../file-batch.js"
import { FilePatchRequestSchema } from "../file-edits.js"
import { parsePreconditions } from "../file-precondition.js"
import type { ObjectStore } from "../../object-store/index.js"
import { contentUrlResponse, parseContentUrlQuery, refuseHead, signContentUrl } from "./developer-content-url.js"
import {
  deleteFile, FILE_PUT_MAX_BYTES, fileBytesDigest, fileWriteStatus, isProposal, parseMediaType, patchFile, putFile,
  type FileCommit, type FileLedger,
} from "../file-write.js"
import { authenticateCloudRequest, parseCloudInput, readCloudBytes, readCloudJson, type CloudHonoEnv } from "../http.js"
import { applyPreferWait, applyPreferWaitStatus, parseHandlingPreferences, parseLenientWait, parsePreferences, type RequestedWaitTarget } from "../prefer-wait.js"
import { withWriteStatus, writeStatusesOf } from "../write-status-response.js"
import { PROPOSAL_PREFERENCE_APPLIED, proposalReceiptHeaders } from "../proposals.js"
import { readPathOptions, targetPath, virtualFileOptions, type VirtualFileOptions } from "../tree-operations.js"
import { developerVersions, readDeveloperEntry, versionEtag, type DeveloperEntry } from "./developer-entry.js"
import { revertEntry, RevertEntryRequestSchema } from "../entry-commands.js"
import { attributesLedgerInput, entryAttributesOf, OccurredAtSchema, type EntryAttributes } from "../entry-attributes.js"
import { MetadataSchema, type EntryMetadata } from "../../entries/entry-metadata.js"
import { listVisibleVersions } from "../../entries/entry-store.js"
import { CONTENT_MAX_CHARS, errorBody } from "../../contract.js"
import { READ_DEFAULT_MAX_CHARS, READ_MAX_CHARS, windowContent } from "../../contracts/read-window.js"
import { resolveEffective } from "../../branches/resolve.js"
import { requireBranch } from "../../branches/store.js"
import { displayOf } from "../../paths/resolve.js"
import { deleteBranchFile, patchBranchFile, putBranchFile, branchWriteStatus } from "../branches/file-ops.js"
import { branchFileMeta, overlayCapture, overlayText } from "../branches/reads.js"
import { branchQuery } from "./developer-branch-param.js"
import { assertOnlyQuery, parseDeveloperPage, queryError as validationError, singleQuery as single, type RawQuery } from "./developer-page.js"
import { snapshotQuery } from "./developer-snapshot-param.js"
import { asOfQuery, resolveFileAt, type AsOf, type FileAt } from "../as-of.js"
import { readSnapshotFile, type SnapshotFileRow } from "../../snapshots/store.js"
import { readCallerReadRoot } from "../../paths/read-root.js"
import { requireVisibleSpace } from "./developer-space-routes.js"
import { ENTRY_VIEWS, readEntryView, type EntryView } from "./file-views.js"
import { readFileCard } from "./file-card.js"
import { conversationDirectives, maskConversationText, withholdConversationSummaries } from "../conversation-masking.js"
import type { Directive } from "../../recall/directive-masking.js"
import { scopeEngine } from "../../access/tenant-scope.js"
import { DIFF_QUERY, entryDiff, entryLineage, LINEAGE_QUERY, rejectBranch } from "./developer-history.js"
import { matchesEtag, memoryFileResponse, recentFileResponse } from "./memory-file.js"
import { isProfileFile } from "./profile-file.js"
import { isKnowledgeIndexFile } from "./knowledge-index-file.js"
import { knowledgeIndexFileResponse } from "./developer-knowledge-routes.js"
import { knowledgeMapEnabled } from "../../developer-api/knowledge-map-config.js"
import { memoryProfileEnabled } from "../../developer-api/memory-graph-config.js"
import { profileFileResponse } from "./developer-profile-routes.js"
import {
  byteRangeOf, classifyByteRange, encodedOriginalFileName, openOriginal, originalRangeBody, originalUnavailable, safeOriginalMediaType,
  type OriginalByteRange,
} from "./original-read.js"
import type { BranchNode } from "../../branches/store.js"
import { requireExternalObjects } from "../../entries/external-objects.js"

const FILES = "/v2/spaces/:space_id/files"

function isEntryView(value: string): value is EntryView {
  return (ENTRY_VIEWS as readonly string[]).includes(value)
}

/** A part of `view=text`, in Unicode code points: the unit of `anchor.char_start` on a File Card and of `mira.read`. */
export type TextWindow = { readonly offset: number; readonly maxChars: number }

export type EntryViewQuery = { readonly view: EntryView; readonly version?: string; readonly window?: TextWindow }

/** The query parameters that select a window of `view=text`. */
export const TEXT_WINDOW_QUERY = ["offset", "max_chars"] as const

function windowInteger(value: string | undefined, field: string, range: { readonly min: number; readonly max: number; readonly fallback: number }): number {
  if (value === undefined) return range.fallback
  const parsed = /^\d{1,7}$/u.test(value) ? Number(value) : Number.NaN
  if (!(parsed >= range.min && parsed <= range.max)) {
    throw validationError(`${field} must be an integer from ${String(range.min)} to ${String(range.max)}`, field)
  }
  return parsed
}

/** Absent without `offset` and `max_chars`: the whole text is returned, as before there were windows. */
function parseTextWindow(raw: Readonly<Record<string, readonly string[]>>, view: EntryView): TextWindow | undefined {
  const offset = single(raw, "offset")
  const maxChars = single(raw, "max_chars")
  if (offset === undefined && maxChars === undefined) return undefined
  if (view !== "text") throw validationError("offset and max_chars are for view=text", offset === undefined ? "max_chars" : "offset")
  return {
    offset: windowInteger(offset, "offset", { min: 0, max: CONTENT_MAX_CHARS, fallback: 0 }),
    maxChars: windowInteger(maxChars, "max_chars", { min: 1, max: READ_MAX_CHARS, fallback: READ_DEFAULT_MAX_CHARS }),
  }
}

/** `files` and `entries/{id}/content` take the same read parameters. */
export function parseViewQuery(raw: Readonly<Record<string, readonly string[]>>): EntryViewQuery {
  const view = single(raw, "view") ?? "raw"
  if (!isEntryView(view)) throw validationError(`view must be one of ${ENTRY_VIEWS.join(", ")}`, "view")
  const version = single(raw, "version")
  // `meta` is the entry as it is now; there is no entry at a version.
  if (version !== undefined && view === "meta") throw validationError("view=meta does not take version", "version")
  const window = parseTextWindow(raw, view)
  return { view, ...(version === undefined ? {} : { version: parseCloudResourceId(version, "version") }), ...(window === undefined ? {} : { window }) }
}

/**
 * Cuts a text view to the requested window and says where it sits in the whole (`content_window`, as `mira.read`
 * returns it). Without a window, and for a body with no text, the body is returned as it is.
 */
export function windowedTextView(body: object, window: TextWindow | undefined): object {
  const text = "text" in body ? body.text : undefined
  if (window === undefined || typeof text !== "string") return body
  const read = windowContent(text, window.offset, window.maxChars)
  return { ...body, text: read.text, content_window: read.window }
}

function requiredPath(raw: Readonly<Record<string, readonly string[]>>, options: VirtualFileOptions = {}): ParsedPath {
  const value = single(raw, "path")
  if (value === undefined || value === "") throw validationError("path is required", "path")
  return targetPath(value, "path", options)
}

/**
 * Validation is left to `requiredPath`: this only decides whether the path is that virtual path, and a malformed path
 * takes the normal error. Comparison is on the normalized form, so full-width spellings match.
 */
function isVirtualFileQuery(raw: Readonly<Record<string, readonly string[]>>, matches: (path: ParsedPath) => boolean): boolean {
  const values = raw["path"]
  if (values?.length !== 1 || values[0] === undefined || values[0] === "") return false
  try {
    return matches(parsePath(values[0]))
  } catch (error) {
    if (error instanceof EngineError) return false
    throw error
  }
}

/**
 * The path must be a live file. A directory, a tombstoned file and an invisible one all give the same 404 as a missing
 * path.
 */
export async function locateFile(
  engine: Engine, auth: AuthContext, spaceId: string, path: ParsedPath,
  /** Adds `summary`: reads only (`view=meta` and the file card), never write receipts. */
  options: { readonly summary?: true } = {},
): Promise<DeveloperEntry> {
  await requireVisibleSpace(engine, auth, spaceId)
  const node = await resolvePath(engine.db, { tenantId: auth.tenant_id, spaceId }, path)
  if (node?.entry_id == null || node.entry_deleted) throw pathNotFound("path")
  const entry = await readDeveloperEntry(engine.db, auth, node.entry_id, options)
  if (entry === undefined) throw pathNotFound("path")
  return entry
}

function fileHeaders(entry: DeveloperEntry, versionId: string): Readonly<Record<string, string>> {
  // `Last-Modified` is sent only for the latest version: an older version's write time is not on this row.
  const modified = versionId === entry.latest_version_id ? entry.file?.modified_at : undefined
  return {
    etag: versionEtag(versionId),
    "mirabase-entry-id": entry.id,
    "mirabase-version-id": versionId,
    "mirabase-knowledge-state": entry.knowledge.state,
    ...(modified === undefined ? {} : { "last-modified": new Date(modified).toUTCString() }),
  }
}

/**
 * Returns the requested range, if any. Without `Range` nothing changes. `If-Range` compares the ETag: if the file
 * changed, the full new content is returned so bytes of two versions are never mixed. Same function as for the `/v1`
 * original.
 */
export function requestedRange(context: Context<CloudHonoEnv>, etag: string): string | undefined {
  const header = context.req.header("range")
  if (header === undefined) return undefined
  const condition = context.req.header("if-range")
  return condition === undefined || condition === etag ? header : undefined
}

type StreamedFile = {
  readonly body: ReadableStream<Uint8Array>
  readonly contentLength: number
  readonly mediaType: string
  readonly fileName: string
  /** `body` is already only this range (fetched by range from the object store). */
  readonly range?: OriginalByteRange
}

function rangeNotSatisfiable(context: Context<CloudHonoEnv>, total: number, headers: Readonly<Record<string, string>>): Response {
  return context.json(
    errorBody("range_not_satisfiable", 416, "the requested range is outside this file", context.get("requestId")),
    416,
    { ...headers, "accept-ranges": "bytes", "content-range": `bytes */${String(total)}` },
  )
}

export async function streamResponse(
  context: Context<CloudHonoEnv>,
  file: StreamedFile,
  headers: Readonly<Record<string, string>>,
  rangeHeader: string | undefined,
): Promise<Response> {
  const requested = rangeHeader === undefined ? undefined : classifyByteRange(rangeHeader, file.contentLength)
  if (requested?.kind === "unsatisfiable") {
    await file.body.cancel("unsatisfiable byte range")
    return rangeNotSatisfiable(context, file.contentLength, headers)
  }
  const range = requested?.kind === "range" ? requested.range : undefined
  return new Response(range === undefined ? file.body : originalRangeBody(file, range), {
    status: range === undefined ? 200 : 206,
    headers: {
      ...headers,
      "cache-control": "private, no-cache",
      "content-disposition": encodedOriginalFileName(file.fileName),
      "content-length": String(range === undefined ? file.contentLength : range.end - range.start + 1),
      "content-type": file.mediaType,
      "x-content-type-options": "nosniff",
      ...(range === undefined ? {} : {
        "accept-ranges": "bytes",
        "content-range": `bytes ${String(range.start)}-${String(range.end)}/${String(file.contentLength)}`,
      }),
    },
  })
}

/**
 * Builds the response for a view. `versionId` defaults to latest so callers can read what they just wrote. `GET
 * entries/{id}/content` does not accept `Range`.
 */
export async function entryViewResponse(
  context: Context<CloudHonoEnv>,
  engine: Engine,
  auth: AuthContext,
  entry: DeveloperEntry,
  query: EntryViewQuery,
  options: { readonly ranges?: true; readonly headers?: Readonly<Record<string, string>>; readonly trashed?: true } = {},
): Promise<Response> {
  const versionId = query.version ?? entry.latest_version_id
  const headers = { ...fileHeaders(entry, versionId), ...options.headers }
  // A conversation's text with forget requests in effect is masked (`conversation-masking.ts`): whole, not by range,
  // and never answered from the client's cache, which may hold the text from before the request.
  const directives = query.view === "raw" || query.view === "text" ? await conversationDirectives(scopeEngine(engine, auth), entry) : []
  if (directives.length > 0) return maskedConversationView(context, engine, auth, { entry, query, versionId, headers, directives, ...(options.trashed === true ? { trashed: true } : {}) })
  // Conditional read: the ETag is the immutable version id. Applies to raw bytes only: `meta` carries processing state
  // and metadata that change within a version, and `text` and other views differ before and after processing.
  if (query.view === "raw" && matchesEtag(context.req.header("if-none-match"), versionEtag(versionId))) {
    return new Response(null, { status: 304, headers: { ...headers, "cache-control": "private, no-cache" } })
  }
  const rangeHeader = options.ranges === true ? requestedRange(context, versionEtag(versionId)) : undefined
  const result = await readEntryView(engine, auth, {
    entry, view: query.view, versionId, signal: context.req.raw.signal, ...(options.trashed === true ? { trashed: true } : {}),
    ...(rangeHeader === undefined ? {} : { rangeHeader }),
  })
  if (result.kind === "json") return context.json(windowedTextView(result.body, query.window), 200, headers)
  return streamResponse(context, result, headers, rangeHeader)
}

async function maskedConversationView(
  context: Context<CloudHonoEnv>,
  engine: Engine,
  auth: AuthContext,
  input: {
    readonly entry: DeveloperEntry; readonly query: EntryViewQuery; readonly versionId: string
    readonly headers: Readonly<Record<string, string>>; readonly directives: readonly Directive[]; readonly trashed?: true
  },
): Promise<Response> {
  const { entry, query, versionId, headers, directives } = input
  const result = await readEntryView(engine, auth, {
    entry, view: query.view, versionId, signal: context.req.raw.signal, ...(input.trashed === true ? { trashed: true } : {}),
  })
  if (result.kind === "json") {
    const body = result.body as { readonly text?: unknown }
    const masked = typeof body.text === "string" ? { ...result.body, text: maskConversationText(body.text, directives, entry) } : result.body
    // Masked first, then cut: offsets count the text the caller can see.
    return context.json(windowedTextView(masked, query.window), 200, headers)
  }
  const text = new TextDecoder().decode(await new Response(result.body).arrayBuffer())
  const bytes = new TextEncoder().encode(maskConversationText(text, directives, entry))
  return streamResponse(context, {
    body: new Response(bytes).body ?? new ReadableStream(), contentLength: bytes.byteLength, mediaType: result.mediaType, fileName: result.fileName,
  }, headers, undefined)
}

function nodeHeaders(branchId: string, node: BranchNode): Readonly<Record<string, string>> {
  return {
    "mirabase-branch-id": branchId,
    ...(node.sha256 === null ? {} : { etag: `"sha256:${node.sha256}"`, "mirabase-sha256": node.sha256 }),
    ...(node.mode === null ? {} : { "mirabase-mode": node.mode }),
  }
}

export function overlayObjects(engine: Engine, auth: AuthContext): OverlayObjects {
  return async ({ objectRef, signal, range }) => {
    const objects = requireExternalObjects(engine)
    if (objects.streamObject === undefined) throw originalUnavailable()
    return objects.streamObject({ tenantId: auth.tenant_id, objectRef, signal, ...(range === undefined ? {} : { range }) })
  }
}

type OverlayObjects = Parameters<typeof openOriginal>[3]

async function readOverlayNode(
  context: Context<CloudHonoEnv>,
  engine: Engine,
  auth: AuthContext,
  input: { readonly branchId: string; readonly spaceId: string; readonly node: BranchNode; readonly query: EntryViewQuery },
): Promise<Response> {
  const { branchId, spaceId, node, query } = input
  // Branch content is not parsed and has no versions to choose from.
  if (query.version !== undefined) throw validationError("a file changed on this branch has no versions yet", "version")
  const audit = { resourceKind: "branch", resourceId: branchId, spaceId } as const
  const headers = nodeHeaders(branchId, node)
  const fileName = node.path.slice(node.path.lastIndexOf("/") + 1)
  if (query.view === "meta") {
    await recordAccessEvent(engine.db, auth, { ...audit, action: "branch.read" })
    return context.json(branchFileMeta(branchId, node), 200, headers)
  }
  if (query.view === "text") {
    if (node.kind !== "file") throw new EngineError("view_not_available", 422, "a symlink has no content; read view=meta", "view")
    const text = await overlayText(engine, auth.tenant_id, node, fileName)
    await recordAccessEvent(engine.db, auth, { ...audit, action: "branch.read" })
    return context.json(windowedTextView({ branch_id: branchId, path: node.path, view: "text", text }, query.window), 200, headers)
  }
  if (query.view !== "raw" || node.kind !== "file") {
    throw new EngineError("view_not_available", 422, "branch content is not processed; read view=raw, text or meta", "view")
  }
  await recordAccessEvent(engine.db, auth, { ...audit, action: "branch.read" })
  const capture = overlayCapture(node, fileName)
  const rangeHeader = requestedRange(context, `"sha256:${node.sha256 ?? ""}"`)
  const opened = await openOriginal(engine, capture, context.req.raw.signal, overlayObjects(engine, auth), byteRangeOf(rangeHeader))
  return streamResponse(context, { ...opened, mediaType: safeOriginalMediaType(capture.mediaType), fileName }, headers, rangeHeader)
}

async function readBranchPath(
  context: Context<CloudHonoEnv>,
  engine: Engine,
  auth: AuthContext,
  input: { readonly spaceId: string; readonly branchId: string; readonly path: ParsedPath; readonly query: EntryViewQuery | undefined },
): Promise<Response> {
  const { spaceId, branchId, path, query } = input
  await requireVisibleSpace(engine, auth, spaceId)
  const scope = { tenantId: auth.tenant_id, spaceId }
  await requireBranch(engine.db, scope, branchId)
  const { target } = await resolveEffective(engine.db, scope, branchId, path)
  if (target.source === "overlay" && target.kind !== "dir") {
    if (query !== undefined) return readOverlayNode(context, engine, auth, { branchId, spaceId, node: target.node, query })
    await recordAccessEvent(engine.db, auth, { action: "branch.read", resourceKind: "branch", resourceId: branchId, spaceId })
    return new Response(null, {
      headers: {
        ...nodeHeaders(branchId, target.node),
        "content-type": target.node.media_type ?? "application/octet-stream",
        "content-length": String(target.node.size_bytes ?? 0),
      },
    })
  }
  if (target.source !== "main" || target.node.entry_id === null) throw pathNotFound("path")
  const found = await readDeveloperEntry(engine.db, auth, target.node.entry_id, { summary: true })
  if (found === undefined) throw pathNotFound("path")
  const [entry] = await withholdConversationSummaries(engine, auth, [found])
  if (entry === undefined) throw pathNotFound("path")
  const headers = { "mirabase-branch-id": branchId, "mirabase-path": encodeURI(displayOf(target.chain)) }
  if (query !== undefined) return entryViewResponse(context, engine, auth, entry, query, { ranges: true, headers })
  await recordAccessEvent(engine.db, auth, {
    action: "entry.read", resourceKind: "entry", resourceId: entry.id, versionId: entry.latest_version_id, spaceId,
  })
  return new Response(null, {
    headers: {
      ...fileHeaders(entry, entry.latest_version_id),
      ...headers,
      "content-type": entry.file?.media_type ?? "application/octet-stream",
      "content-length": String(entry.file?.size ?? 0),
    },
  })
}

/**
 * Locates the file at this path in a snapshot: the snapshot row records the version and ancestors at that time. The
 * read root is checked against the snapshot row's ancestors and again by `readDeveloperEntry` against the current node
 * (`entryVisibility`); both must pass. Entries in the trash are still read; purged ones are no longer in the snapshot.
 * A missing row is the same 404 as a missing file.
 */
async function locateSnapshotFile(
  engine: Engine,
  auth: AuthContext,
  input: { readonly spaceId: string; readonly snapshotId: string; readonly path: ParsedPath },
): Promise<{ readonly entry: DeveloperEntry; readonly file: SnapshotFileRow }> {
  const file = await readSnapshotFile(engine.db, auth.tenant_id, input.snapshotId, input.path)
  const readRoot = await readCallerReadRoot(engine.db, auth, input.spaceId)
  if (file === undefined || (readRoot !== undefined && !file.ancestor_ids.includes(readRoot))) throw pathNotFound("path")
  const entry = await readDeveloperEntry(engine.db, auth, file.entry_id, { includeTrashed: true })
  if (entry === undefined) throw pathNotFound("path")
  return { entry, file }
}

async function readSnapshotPath(
  context: Context<CloudHonoEnv>,
  engine: Engine,
  auth: AuthContext,
  input: { readonly spaceId: string; readonly snapshotId: string; readonly raw: RawQuery },
): Promise<Response> {
  const { spaceId, snapshotId, raw } = input
  const head = context.req.method === "HEAD"
  assertOnlyQuery(raw, head ? ["path", "snapshot"] : ["path", "view", "snapshot", ...TEXT_WINDOW_QUERY])
  const query = head ? undefined : parseViewQuery(raw)
  // Entry metadata is current state and is not part of a snapshot.
  if (query?.view === "meta") throw new EngineError("view_not_available", 422, "a snapshot pins content, not metadata; read view=raw or text", "view")
  const { entry, file } = await locateSnapshotFile(engine, auth, { spaceId, snapshotId, path: requiredPath(raw, readPathOptions(engine)) })
  const headers = { "mirabase-snapshot-id": snapshotId, "mirabase-path": encodeURI(file.path) }
  if (query !== undefined) {
    return entryViewResponse(context, engine, auth, entry, { ...query, version: file.version_id }, { ranges: true, headers, trashed: true })
  }
  await recordAccessEvent(engine.db, auth, {
    action: "entry.read", resourceKind: "entry", resourceId: entry.id, versionId: file.version_id, spaceId,
  })
  return new Response(null, {
    headers: {
      ...fileHeaders(entry, file.version_id),
      ...headers,
      "content-type": file.media_type,
      "content-length": String(file.size_bytes),
    },
  })
}

/**
 * `?as_of=` on reads: the file as it was at that moment. It pins a version itself, so it excludes `version`, `branch`
 * (an overlay on live main) and `snapshot` (already a fixed moment); checked before anything is resolved.
 */
export function asOfReadQuery(raw: RawQuery): AsOf | undefined {
  const asOf = asOfQuery(raw)
  if (asOf === undefined) return undefined
  for (const other of ["version", "branch", "snapshot"] as const) {
    if (raw[other] !== undefined) throw validationError(`as_of and ${other} cannot be combined`, "as_of")
  }
  return asOf
}

/** Headers of a read at a moment: the moment itself (UTC) and, for a read by path, the path as written then. */
export function asOfHeaders(asOf: AsOf, path?: string): Readonly<Record<string, string>> {
  return { "mirabase-as-of": asOf.iso, ...(path === undefined ? {} : { "mirabase-path": encodeURI(path) }) }
}

function metaNotAtMoment(): EngineError {
  // Same answer as for a snapshot: entry metadata is current state.
  return new EngineError("view_not_available", 422, "as_of pins content, not metadata; read view=raw or text", "view")
}

/**
 * Reads the file that was at this path at the moment (`cloud-api/as-of.ts`), then answers exactly as a read of that
 * version by `?version=` would: the same visibility, masking, ranges and audit. Entries in the trash are not read.
 */
async function readPathAsOf(
  context: Context<CloudHonoEnv>,
  engine: Engine,
  auth: AuthContext,
  input: { readonly spaceId: string; readonly asOf: AsOf; readonly raw: RawQuery },
): Promise<Response> {
  const { spaceId, asOf, raw } = input
  const head = context.req.method === "HEAD"
  assertOnlyQuery(raw, head ? ["path", "as_of"] : ["path", "view", "as_of", ...TEXT_WINDOW_QUERY])
  const query = head ? undefined : parseViewQuery(raw)
  if (query?.view === "meta") throw metaNotAtMoment()
  const path = requiredPath(raw, readPathOptions(engine))
  await requireVisibleSpace(engine, auth, spaceId)
  const file: FileAt = await resolveFileAt(engine, auth, spaceId, path, asOf)
  const headers = asOfHeaders(asOf, file.path)
  if (query !== undefined) {
    return entryViewResponse(context, engine, auth, file.entry, { ...query, version: file.version.versionId }, { ranges: true, headers })
  }
  await recordAccessEvent(engine.db, auth, {
    action: "entry.read", resourceKind: "entry", resourceId: file.entry.id, versionId: file.version.versionId, spaceId,
  })
  return new Response(null, {
    headers: {
      ...fileHeaders(file.entry, file.version.versionId),
      ...headers,
      "content-type": file.version.mediaType,
      "content-length": String(file.version.sizeBytes),
    },
  })
}

async function readFile(context: Context<CloudHonoEnv>, engine: Engine, authServices: AuthServices): Promise<Response> {
  const auth = await authenticateCloudRequest(context, authServices)
  requireCapability(auth, "knowledge:read")
  const spaceId = developerSpaceId(context)
  const raw = context.req.queries()
  // MEMORY.md is a virtual view of account memory and is not on a branch: with `branch`, the query validation in
  // `memoryFileResponse` returns 422.
  if (isVirtualFileQuery(raw, isMemoryFile)) return memoryFileResponse(context, engine, auth, spaceId)
  // RECENT.md exists only when dreaming is enabled; otherwise it stays a reserved path and takes the normal response
  // below.
  if (memoryDreamingEnabled(engine.env) && isVirtualFileQuery(raw, isRecentFile)) return recentFileResponse(context, engine, auth, spaceId)
  // PROFILE.md exists only with the profile switch on; otherwise it is an ordinary reserved path.
  if (memoryProfileEnabled(engine.env) && isVirtualFileQuery(raw, isProfileFile)) return profileFileResponse(context, engine, auth, spaceId)
  // INDEX.md exists only with the knowledge switch on; otherwise it is an ordinary reserved path.
  if (knowledgeMapEnabled(engine.env) && isVirtualFileQuery(raw, isKnowledgeIndexFile)) return knowledgeIndexFileResponse(context, engine, auth, spaceId)
  const asOf = asOfReadQuery(raw)
  if (asOf !== undefined) return readPathAsOf(context, engine, auth, { spaceId, asOf, raw })
  const snapshot = await snapshotQuery(engine, auth, spaceId, raw)
  if (snapshot !== undefined) return readSnapshotPath(context, engine, auth, { spaceId, snapshotId: snapshot.id, raw })
  const branchId = await branchQuery(engine, auth, spaceId, raw)
  if (branchId !== undefined) {
    const head = context.req.method === "HEAD"
    assertOnlyQuery(raw, head ? ["path", "branch"] : ["path", "view", "version", "branch", ...TEXT_WINDOW_QUERY])
    return readBranchPath(context, engine, auth, {
      spaceId, branchId, path: requiredPath(raw, readPathOptions(engine)), query: head ? undefined : parseViewQuery(raw),
    })
  }
  // Here `branch`, `snapshot` and `as_of` are absent (each took its own branch above), but the route accepts them, so a
  // 422 lists them too.
  if (context.req.method === "HEAD") {
    assertOnlyQuery(raw, ["path", "branch", "snapshot", "as_of"])
    const entry = await locateFile(engine, auth, spaceId, requiredPath(raw, readPathOptions(engine)))
    await recordAccessEvent(engine.db, auth, {
      action: "entry.read", resourceKind: "entry", resourceId: entry.id, versionId: entry.latest_version_id, spaceId,
    })
    return new Response(null, {
      headers: {
        ...fileHeaders(entry, entry.latest_version_id),
        "content-type": entry.file?.media_type ?? "application/octet-stream",
        "content-length": String(entry.file?.size ?? 0),
      },
    })
  }
  assertOnlyQuery(raw, ["path", "view", "version", "branch", "snapshot", "as_of", ...TEXT_WINDOW_QUERY])
  const query = parseViewQuery(raw)
  // `view=meta` carries `summary`, as `GET /v2/entries/{id}` does (withheld the same way); the statement is the same for
  // every view.
  const [entry] = await withholdConversationSummaries(engine, auth, [await locateFile(engine, auth, spaceId, requiredPath(raw, readPathOptions(engine)), { summary: true })])
  if (entry === undefined) throw pathNotFound("path")
  return entryViewResponse(context, engine, auth, entry, query, { ranges: true })
}

/** `files/diff` and `files/lineage`: the path resolves to an entry, then the by-id handler runs. */
async function fileHistory(
  context: Context<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  read: typeof entryDiff | typeof entryLineage,
  accepts: readonly string[],
): Promise<Response> {
  const auth = await authenticateCloudRequest(context, authServices)
  requireCapability(auth, "knowledge:read")
  const spaceId = developerSpaceId(context)
  const raw = context.req.queries()
  rejectBranch(raw)
  // Checked before `path` is taken out, so a 422 names it among the accepted keys.
  assertOnlyQuery(raw, ["path", ...accepts])
  const { path: _path, ...rest } = raw
  const entry = await locateFile(engine, auth, spaceId, requiredPath(raw, readPathOptions(engine)))
  return context.json(await read(engine, auth, entry, rest))
}

/**
 * `files/content-url`: the path resolves to an entry, then the handler of `entries/{id}/content-url` runs. Branch bytes
 * have their own reclaim (`branch_released_blobs`) that a signed URL would have to respect, so `branch` returns 422.
 */
async function fileContentUrl(context: Context<CloudHonoEnv>, engine: Engine, authServices: AuthServices, objectStore: ObjectStore): Promise<Response> {
  const auth = await authenticateCloudRequest(context, authServices)
  requireCapability(auth, "knowledge:read")
  const head = refuseHead(context)
  if (head !== undefined) return head
  const spaceId = developerSpaceId(context)
  const raw = context.req.queries()
  if (raw["branch"] !== undefined) throw validationError("a branch has no direct download yet; read GET .../files?branch=", "branch")
  assertOnlyQuery(raw, ["path", "version", "expires_in", "snapshot", "as_of"])
  const asOf = asOfReadQuery(raw)
  const snapshot = await snapshotQuery(engine, auth, spaceId, raw)
  const query = parseContentUrlQuery(raw)
  if (asOf !== undefined) {
    const path = requiredPath(raw, readPathOptions(engine))
    await requireVisibleSpace(engine, auth, spaceId)
    const file = await resolveFileAt(engine, auth, spaceId, path, asOf)
    const signed = await signContentUrl(engine, auth, objectStore, file.entry, { ...query, version: file.version.versionId })
    for (const [name, value] of Object.entries(asOfHeaders(asOf, file.path))) context.header(name, value)
    return contentUrlResponse(context, signed)
  }
  if (snapshot !== undefined) {
    const { entry, file } = await locateSnapshotFile(engine, auth, { spaceId, snapshotId: snapshot.id, path: requiredPath(raw, readPathOptions(engine)) })
    return contentUrlResponse(context, await signContentUrl(engine, auth, objectStore, entry, { ...query, version: file.version_id }, { includeTrashed: true }))
  }
  const entry = await locateFile(engine, auth, spaceId, requiredPath(raw, readPathOptions(engine)))
  return contentUrlResponse(context, await signContentUrl(engine, auth, objectStore, entry, query))
}

function registerFileReads(app: Hono<CloudHonoEnv>, engine: Engine, authServices: AuthServices, objectStore: ObjectStore): void {
  app.get(`${FILES}/diff`, (context) => fileHistory(context, engine, authServices, entryDiff, DIFF_QUERY))
  app.get(`${FILES}/content-url`, (context) => fileContentUrl(context, engine, authServices, objectStore))
  app.get(`${FILES}/lineage`, (context) => fileHistory(context, engine, authServices, entryLineage, LINEAGE_QUERY))
  // Versions by path: the path resolves to an entry, then the read of `GET /v2/entries/{id}/versions` runs. Only main
  // is listed; branches have no versions.
  app.get(`${FILES}/versions`, async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const spaceId = developerSpaceId(context)
    const raw = context.req.queries()
    rejectBranch(raw)
    assertOnlyQuery(raw, ["path", "limit", "cursor"])
    const { path: _path, ...pageQuery } = raw
    const entry = await locateFile(engine, auth, spaceId, requiredPath(raw, readPathOptions(engine)))
    const { limit, cursor } = parseDeveloperPage(pageQuery)
    const page = await listVisibleVersions(engine.db, auth, entry.id, { limit, ...(cursor === undefined ? {} : { cursor }) })
    return context.json({
      data: await developerVersions(engine.db, page.data),
      ...(page.next_cursor === undefined ? {} : { next_cursor: page.next_cursor }),
    })
  })
  // The File Card by path (`file-card.ts`): the path resolves to an entry exactly as `GET files` does, then the card of
  // `GET /v2/entries/{id}/card` is built. Branches have no processed content, so `branch` returns 422.
  app.get(`${FILES}/card`, async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const spaceId = developerSpaceId(context)
    const raw = context.req.queries()
    if (raw["branch"] !== undefined) throw validationError("a branch has no processed content; the card describes main", "branch")
    assertOnlyQuery(raw, ["path"])
    const entry = await locateFile(engine, auth, spaceId, requiredPath(raw, readPathOptions(engine)), { summary: true })
    return context.json(await readFileCard(engine, auth, entry))
  })
  app.get(FILES, (context) => readFile(context, engine, authServices))
  // Hono dispatches HEAD as GET through the route above (so `readFile` checks the method and opens no stream). This
  // route is never hit; it exists so the route table matches the spec's `HEAD` in reconciliation.
  app.on("HEAD", FILES, (context) => readFile(context, engine, authServices))
}

function pathKey(path: ParsedPath): string {
  return path.keys.join("/")
}

function ledger(context: Context<CloudHonoEnv>, operation: string, input: unknown): FileLedger {
  return { key: context.req.header("idempotency-key"), operation, input }
}

/**
 * The key is added only when the preference is present, so requests without it still replay against existing ledger
 * keys.
 */
function handlingInput(proposal: boolean): { readonly handling?: "proposal" } {
  return proposal ? { handling: "proposal" } : {}
}

/**
 * The write is committed and the slot released. The receipt decides the status code; waiting does not change it. A
 * write turned into a proposal is 202 with `Preference-Applied`: a held version does not enter the main chain, so there
 * is nothing to wait for.
 */
async function fileWriteResponse(
  context: Context<CloudHonoEnv>,
  engine: Engine,
  auth: AuthContext,
  input: { readonly spaceId: string; readonly write: FileCommit; readonly seconds: number | undefined; readonly waitFor: RequestedWaitTarget },
): Promise<Response> {
  const { spaceId, write, seconds, waitFor } = input
  if (isProposal(write)) return context.json(write, 202, proposalReceiptHeaders(write))
  const waited = await applyPreferWait({
    engine, auth, spaceId, entryId: write.entry.id, versionId: write.version_id, seconds, waitFor, signal: context.req.raw.signal,
  })
  // `status`: the current processing state of the version this write produced or matched, read on each response and not
  // stored in the idempotency ledger.
  const body = await timePhase("write.status", () => withWriteStatus(engine, auth, { ...write, entry: waited.entry ?? write.entry }))
  // Returns the new version's ETag so the next `If-Match` needs no extra read.
  return context.json(body, fileWriteStatus(write), {
    etag: versionEtag(write.version_id), ...waited.headers,
  })
}

/**
 * `?session_id=`: the caller's session this write came from. Same name and length limit as `session_id` of `ingest`
 * conversation batches, so a version can be matched to the conversation that changed it. Accepted on main only: a
 * branch write has no version to record it on.
 */
function sessionOf(raw: RawQuery): string | undefined {
  const value = single(raw, "session_id")?.trim()
  if (value === undefined) return undefined
  if (value === "" || value.length > 256) throw validationError("session_id is 1 to 256 characters", "session_id")
  return value
}

function sessionInput(sessionId: string | undefined): { readonly sessionId?: string } {
  return sessionId === undefined ? {} : { sessionId }
}

/**
 * Query parameters `PUT` accepts on main. A branch write has no entry or version and accepts only `path`, `branch` and
 * `mode`.
 */
const PUT_MAIN_QUERY = ["path", "session_id", "occurred_at", "metadata", "memory_exclude"]

/**
 * The `PUT` body is the file bytes, so the three attributes stored with the file are query parameters: `?occurred_at=`
 * (RFC 3339 with offset), `?metadata=` (a JSON object, same shape as `metadata` in a request body) and
 * `?memory_exclude=true|false`. Batch writes and upload completion use body fields of the same names.
 */
function attributesOf(raw: RawQuery): EntryAttributes | undefined {
  const occurredAt = single(raw, "occurred_at")
  if (occurredAt !== undefined && !OccurredAtSchema.safeParse(occurredAt).success) {
    throw validationError("occurred_at is an RFC 3339 time with an offset, such as 2026-11-12T08:30:00Z", "occurred_at")
  }
  const exclude = single(raw, "memory_exclude")
  if (exclude !== undefined && exclude !== "true" && exclude !== "false") throw validationError("memory_exclude is true or false", "memory_exclude")
  const metadata = single(raw, "metadata")
  return entryAttributesOf({
    ...(occurredAt === undefined ? {} : { occurred_at: occurredAt }),
    ...(metadata === undefined ? {} : { metadata: queryMetadata(metadata) }),
    ...(exclude === undefined ? {} : { memory_exclude: exclude === "true" }),
  })
}

function queryMetadata(raw: string): EntryMetadata {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw validationError("metadata must be a JSON object such as {\"device\":\"cam-01\"}", "metadata")
  }
  const metadata = MetadataSchema.safeParse(parsed)
  if (!metadata.success) {
    throw validationError(`metadata: ${metadata.error.issues[0]?.message ?? "must be a JSON object of keys and values"}`, "metadata")
  }
  return metadata.data
}

function attributesInput(attributes: EntryAttributes | undefined): { readonly attributes?: EntryAttributes } {
  return attributes === undefined ? {} : { attributes }
}

/** Media types whose processed text is the body itself, so the processing limit is known before anything is stored. */
const PLAIN_TEXT_MEDIA_TYPES: ReadonlySet<string> = new Set(["text/plain", "text/markdown", "text/x-markdown"])

/**
 * A plain-text file over `CONTENT_MAX_CHARS` used to be stored (201 `readable`) and then fail processing with
 * `document_too_large`; it is now refused at write time. Only types whose text is
 * the body: other files learn the limit while they are parsed and report it in their processing status. UTF-8 never
 * has fewer bytes than characters, so a body within the limit in bytes is not decoded.
 */
function assertPlainTextWithinProcessingLimit(mediaType: string | undefined, bytes: Uint8Array): void {
  if (bytes.byteLength <= CONTENT_MAX_CHARS) return
  const base = mediaType?.split(";")[0]?.trim().toLowerCase()
  if (base === undefined || !PLAIN_TEXT_MEDIA_TYPES.has(base)) return
  const characters = new TextDecoder("utf-8").decode(bytes).length
  if (characters <= CONTENT_MAX_CHARS) return
  throw new EngineError(
    "payload_too_large", 413,
    `the text has ${characters} characters; a document is processed up to ${CONTENT_MAX_CHARS} characters, so split it into smaller files`,
    "body",
  )
}

function registerFileWrites(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  limiter: DeveloperLimiter,
  limits: DeveloperApiLimits,
): void {
  app.put(FILES, async (context) => {
    const auth = await timePhase("auth", () => authenticateCloudRequest(context, authServices))
    requireCapability(auth, "knowledge:write")
    const spaceId = developerSpaceId(context)
    const raw = context.req.queries()
    const branchId = await branchQuery(engine, auth, spaceId, raw)
    assertOnlyQuery(raw, branchId === undefined ? PUT_MAIN_QUERY : ["path", "branch", "mode"])
    const path = requiredPath(raw, virtualFileOptions(engine))
    const sessionId = sessionOf(raw)
    const attributes = attributesOf(raw)
    const mode = single(raw, "mode")
    if (mode !== undefined && mode !== "644" && mode !== "755") throw validationError("mode must be 644 or 755", "mode")
    const preconditions = parsePreconditions({
      ifMatch: context.req.header("if-match"), ifNoneMatch: context.req.header("if-none-match"),
    })
    const mediaType = parseMediaType(context.req.header("content-type"), "Content-Type")
    const { wait: seconds, waitFor, proposal } = parsePreferences(context.req.header("prefer"))
    const bytes = await readCloudBytes(context, FILE_PUT_MAX_BYTES)
    const sha256 = fileBytesDigest(bytes)
    if (branchId === undefined) assertPlainTextWithinProcessingLimit(mediaType, bytes)
    if (branchId !== undefined) {
      const write = await withSpaceWriteSlot(limiter, auth, spaceId, () => putBranchFile(engine, auth, limits, {
        spaceId, branchId, path, field: "path", preconditions, bytes, mediaType, sha256, mode,
        ledger: ledger(context, "v2:files:put", {
          space_id: spaceId, branch_id: branchId, path: pathKey(path), sha256, media_type: mediaType, mode: mode ?? null, ...preconditions,
        }),
      }))
      return context.json(write, branchWriteStatus(write), { etag: write.etag })
    }
    const write = await withSpaceWriteSlot(limiter, auth, spaceId, () => putFile(engine, auth, limits, {
      spaceId, path, field: "path", preconditions, bytes, mediaType, sha256, proposal, ...sessionInput(sessionId),
      ...attributesInput(attributes),
      ledger: ledger(context, "v2:files:put", {
        space_id: spaceId, path: pathKey(path), sha256, media_type: mediaType, ...preconditions, ...handlingInput(proposal),
        ...(sessionId === undefined ? {} : { session_id: sessionId }),
        ...attributesLedgerInput(attributes),
      }),
    }))
    return fileWriteResponse(context, engine, auth, { spaceId, write, seconds, waitFor })
  })

  // Revert by path: the path resolves to an entry, then `POST /v2/entries/{id}/revert` runs (write root, `proposal`
  // constraint, `If-Match` and idempotency are in that command). The response carries the new version's ETag.
  app.post(`${FILES}/revert`, async (context) => {
    const body = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, body)
    requireCapability(auth, "knowledge:write")
    const spaceId = developerSpaceId(context)
    const raw = context.req.queries()
    assertOnlyQuery(raw, ["path"])
    const { version_id: versionId } = parseCloudInput(RevertEntryRequestSchema, body)
    const path = requiredPath(raw, readPathOptions(engine))
    const preconditions = parsePreconditions({ ifMatch: context.req.header("if-match"), ifNoneMatch: undefined })
    // The slot is taken before resolving the path, so a busy Space returns 429 at once without a read. The inner
    // command reuses the held slot.
    const entry = await withHeldSpaceWriteSlot(limiter, auth, spaceId, async (held) => {
      const located = await locateFile(engine, auth, spaceId, path)
      return revertEntry(engine, auth, { limiter: held, limits }, {
        entryId: located.id, versionId, preconditions, idempotencyKey: context.req.header("idempotency-key"),
      })
    })
    // `Prefer: wait` is honored only when processing events are enabled; otherwise the header is not read.
    const wait = engine.changeFeed.processingEvents ? parseLenientWait(context.req.header("prefer")) : undefined
    const waited = await applyPreferWait({
      engine, auth, spaceId, entryId: entry.id, versionId: entry.latest_version_id, seconds: wait?.seconds,
      ...(wait === undefined ? {} : { waitFor: wait.waitFor }), signal: context.req.raw.signal,
    })
    return context.json(waited.entry ?? entry, 200, { etag: versionEtag(entry.latest_version_id), ...waited.headers })
  })

  app.patch(FILES, async (context) => {
    const body = await readCloudJson(context, { content: true })
    const auth = await authenticateCloudRequest(context, authServices, body)
    requireCapability(auth, "knowledge:write")
    const spaceId = developerSpaceId(context)
    const raw = context.req.queries()
    const branchId = await branchQuery(engine, auth, spaceId, raw)
    assertOnlyQuery(raw, branchId === undefined ? ["path", "session_id"] : ["path", "branch"])
    const path = requiredPath(raw, virtualFileOptions(engine))
    const sessionId = sessionOf(raw)
    const { edits } = parseCloudInput(FilePatchRequestSchema, body)
    const preconditions = parsePreconditions({ ifMatch: context.req.header("if-match"), ifNoneMatch: undefined })
    const { wait: seconds, waitFor, proposal } = parsePreferences(context.req.header("prefer"))
    if (branchId !== undefined) {
      const write = await withSpaceWriteSlot(limiter, auth, spaceId, () => patchBranchFile(engine, auth, limits, {
        spaceId, branchId, path, field: "path", preconditions, edits,
        ledger: ledger(context, "v2:files:patch", { space_id: spaceId, branch_id: branchId, path: pathKey(path), edits, ...preconditions }),
      }))
      return context.json(write, 200, { etag: write.etag })
    }
    const write = await withSpaceWriteSlot(limiter, auth, spaceId, () => patchFile(engine, auth, limits, {
      spaceId, path, field: "path", preconditions, edits, proposal, ...sessionInput(sessionId),
      ledger: ledger(context, "v2:files:patch", {
        space_id: spaceId, path: pathKey(path), edits, ...preconditions, ...handlingInput(proposal),
        ...(sessionId === undefined ? {} : { session_id: sessionId }),
      }),
    }))
    return fileWriteResponse(context, engine, auth, { spaceId, write, seconds, waitFor })
  })

  app.delete(FILES, async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:write")
    const spaceId = developerSpaceId(context)
    const raw = context.req.queries()
    const branchId = await branchQuery(engine, auth, spaceId, raw)
    assertOnlyQuery(raw, branchId === undefined ? ["path"] : ["path", "branch"])
    const preconditions = parsePreconditions({ ifMatch: context.req.header("if-match"), ifNoneMatch: undefined })
    const path = requiredPath(raw, virtualFileOptions(engine))
    if (branchId !== undefined) {
      return context.json(await withSpaceWriteSlot(limiter, auth, spaceId, () => deleteBranchFile(engine, auth, limits, {
        spaceId, branchId, path, field: "path", preconditions,
        ledger: { key: undefined, operation: "v2:files:delete", input: null },
      })))
    }
    return context.json(await withSpaceWriteSlot(limiter, auth, spaceId, () => deleteFile(engine, auth, limits, {
      spaceId, path, field: "path", preconditions,
      // DELETE takes no `Idempotency-Key`: a repeat returns 404, which tells the caller the outcome.
      ledger: { key: undefined, operation: "v2:files:delete", input: null },
    })))
  })

  app.post(`${FILES}/batch`, async (context) => {
    const body = await readCloudJson(context, { content: true })
    const auth = await authenticateCloudRequest(context, authServices, body)
    requireCapability(auth, "knowledge:write")
    const spaceId = developerSpaceId(context)
    const request = parseCloudInput(FileBatchRequestSchema, body)
    // A misspelled `branch` (`?brach=exp`) must not be treated as absent: the batch would be written to main.
    assertOnlyQuery(context.req.queries(), ["branch"])
    const branchId = await branchQuery(engine, auth, spaceId, context.req.queries())
    const { proposal } = parseHandlingPreferences(context.req.header("prefer"))
    // A batch runs serially and holds one slot per request.
    const result = await withSpaceWriteSlot(limiter, auth, spaceId, () => applyFileBatch(engine, auth, limits, {
      spaceId, branchId, request, idempotencyKey: context.req.header("idempotency-key"), requestId: context.get("requestId"), proposal,
    }))
    // The preference is reported as applied only if an item became a proposal; when every file is the caller's own it
    // changes nothing.
    const applied = result.data.some((item) => item.proposal !== undefined)
    // `Prefer: wait` is honored when processing events are enabled, with one deadline for the whole batch.
    const versionIds = result.data.flatMap((item) => (item.write === undefined ? [] : [item.write.version_id]))
    const wait = engine.changeFeed.processingEvents && branchId === undefined ? parseLenientWait(context.req.header("prefer")) : undefined
    const waited = await applyPreferWaitStatus({ engine, auth, spaceId, versionIds, wait, signal: context.req.raw.signal })
    // `status` of each item: read in one query on each response and not stored in the idempotency ledger.
    const statuses = await writeStatusesOf(engine, auth, versionIds)
    const data = result.data.map((item) => {
      const status = item.write === undefined ? undefined : statuses.get(item.write.version_id)
      return status === undefined || item.write === undefined ? item : { ...item, write: { ...item.write, status } }
    })
    const preference = [applied ? PROPOSAL_PREFERENCE_APPLIED : undefined, waited["preference-applied"]].filter((value) => value !== undefined)
    return context.json({ ...result, data, queue: await batchQueueSummary(engine, auth, result) }, 200,
      preference.length === 0 ? {} : { "preference-applied": preference.join(", ") })
  })
}

/**
 * Number of batch items queued for processing (those that created a version) and an estimate of when this account's due
 * jobs finish at the current rate (`jobs/queue-estimate.ts`). A failed estimate does not block the receipt: the write
 * is committed. Narrowed credentials (limited Spaces or a metadata scope) get only the count: the account-wide queue
 * time and pause state describe other Spaces.
 */
async function batchQueueSummary(
  engine: Engine, auth: AuthContext, result: { readonly data: readonly { readonly write?: { readonly version_created: boolean } | undefined }[] },
): Promise<{ readonly queued_items: number; readonly eta_seconds?: number; readonly paused?: true }> {
  const queued = result.data.filter((item) => item.write?.version_created === true).length
  if (queued === 0 || authContentNarrowed(auth)) return { queued_items: queued }
  const state = await readTenantQueueState(engine.db, auth.tenant_id).catch(() => undefined)
  return {
    queued_items: queued,
    ...(state?.eta_seconds === undefined ? {} : { eta_seconds: state.eta_seconds }),
    ...(state?.paused === true ? { paused: true as const } : {}),
  }
}

export function registerDeveloperFileRoutes(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  lanes: { readonly servesReads: boolean; readonly servesWrites: boolean },
  limiter: DeveloperLimiter,
  limits: DeveloperApiLimits,
  objectStore: ObjectStore,
): void {
  if (lanes.servesReads) registerFileReads(app, engine, authServices, objectStore)
  if (lanes.servesWrites) registerFileWrites(app, engine, authServices, limiter, limits)
}
