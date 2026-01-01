import { classifyFile } from "../../adapters/parsers.js"
import { CONTENT_MAX_CHARS } from "../../contract.js"
import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { requireExternalObjects } from "../../entries/external-objects.js"
import { recordAccessEvent } from "../../access/access-events.js"
import type { AuthContext } from "../../access/auth/index.js"
import { decodeEditableText } from "../file-edits.js"
import type { DeveloperEntry } from "./developer-entry.js"
import { readVisibleOriginalCapture, readVisibleVersionContent, readVisibleVersionRecognizedText, type VisibleOriginalCapture } from "../../entries/entry-store.js"
import {
  byteRangeOf, openOriginal, originalUnavailable, safeOriginalMediaType, type OriginalByteRange, type OriginalObjectStream,
} from "./original-read.js"
import { readTableWindow } from "../../tables/read.js"
import { readVisibleTableData } from "../../recall/table-read.js"

export const ENTRY_VIEWS = ["raw", "meta", "text", "table", "recognized"] as const

export type EntryView = (typeof ENTRY_VIEWS)[number]

/**
 * `GET files?view=` and `GET /v2/entries/{id}/content` share this handler; routes only resolve the path or id to an
 * entry.
 */
export type EntryViewResult =
  | {
    readonly kind: "bytes"
    readonly body: ReadableStream<Uint8Array>
    readonly contentLength: number
    readonly mediaType: string
    readonly fileName: string
    /** `body` is already only this range (fetched by range from the object store). */
    readonly range?: OriginalByteRange
  }
  | { readonly kind: "json"; readonly body: object }

export type EntryViewRequest = {
  readonly entry: DeveloperEntry
  readonly view: EntryView
  readonly versionId: string
  readonly signal: AbortSignal
  /** For snapshot reads: a pinned version is still read after its entry is in the trash. */
  readonly trashed?: true
  /** `Range` header for `view=raw` (already past `If-Range`): the object store fetches only that range. */
  readonly rangeHeader?: string
}

function accessOf(request: EntryViewRequest): { readonly includeTrashed?: true } {
  return request.trashed === true ? { includeTrashed: true } : {}
}

function viewNotFound(): EngineError {
  return new EngineError("not_found", 404, "Version not found", "version")
}

const SETTLED_VERSION_STATUSES: ReadonlySet<string> = new Set(["published", "no_recallable_content", "failed", "discarded"])

/**
 * While the version is still processing the view does not exist yet: 404 `content_not_ready` with action
 * `wait_and_retry`. Once processing is final and the view is still missing, it never will exist: 422
 * `view_not_available` tells the caller to use another view, so an agent following the action does not wait forever on
 * `view=text` of a zip. Visibility of the version was already checked when the original or text was read.
 */
async function missingView(engine: Engine, request: EntryViewRequest, view: "text" | "recognized" | "table"): Promise<EngineError> {
  const result = await engine.db.query<{ readonly status: string }>(
    "SELECT status FROM versions WHERE id = $1 AND entry_id = $2",
    [request.versionId, request.entry.id],
  )
  const status = result.rows[0]?.status
  if (status === undefined) return viewNotFound()
  if (SETTLED_VERSION_STATUSES.has(status)) {
    return new EngineError("view_not_available", 422, `this version has no ${view} view; read view=raw`, "view")
  }
  return new EngineError("content_not_ready", 404, "Version content is not ready", "view")
}

async function readCapture(engine: Engine, auth: AuthContext, request: EntryViewRequest): Promise<VisibleOriginalCapture> {
  const capture = await readVisibleOriginalCapture(engine.db, auth, request.entry.space_id, request.entry.id, request.versionId, accessOf(request))
  if (capture === undefined) throw viewNotFound()
  return capture
}

function objectStream(engine: Engine, auth: AuthContext): OriginalObjectStream {
  return async ({ objectRef, signal, range }) => {
    const objects = requireExternalObjects(engine)
    if (objects.streamObject === undefined) throw originalUnavailable()
    return objects.streamObject({ tenantId: auth.tenant_id, objectRef, signal, ...(range === undefined ? {} : { range }) })
  }
}

async function rawView(engine: Engine, auth: AuthContext, request: EntryViewRequest): Promise<EntryViewResult> {
  const capture = await readCapture(engine, auth, request)
  // The original of a URL entry is an envelope written by the engine with no caller bytes; the page content is in
  // `view=text`. Not a 404: the entry exists, and the `not_found` action would send the caller to check an id that is
  // correct.
  if (capture.kind === "url") throw new EngineError("view_not_available", 422, "this Entry has no raw bytes; read view=text", "view")
  // As for the `/v1` original: the access is recorded once authorization passes, before the stream opens.
  await recordAccessEvent(engine.db, auth, {
    action: "version.original", resourceKind: "version", resourceId: request.entry.id,
    versionId: request.versionId, spaceId: request.entry.space_id,
  })
  const opened = await openOriginal(engine, capture, request.signal, objectStream(engine, auth), byteRangeOf(request.rangeHeader))
  return {
    kind: "bytes", ...opened,
    mediaType: safeOriginalMediaType(capture.mediaType), fileName: capture.fileName,
  }
}

/**
 * After processing, text is read from `documents`. Before that, a text file is read from the original, which is
 * readable on commit; other formats have no parse result yet and return 404 `content_not_ready` instead of putting
 * binary into `text`.
 */
async function textOf(engine: Engine, auth: AuthContext, request: EntryViewRequest): Promise<string> {
  const { entry, versionId } = request
  const parsed = await readVisibleVersionContent(engine.db, auth, entry.id, versionId, undefined, accessOf(request))
  if (parsed !== undefined) return parsed.content
  const capture = await readCapture(engine, auth, request)
  if (capture.kind === "url" || classifyFile(capture.fileName, capture.mediaType, engine.env) !== "text") {
    throw await missingView(engine, request, "text")
  }
  const opened = await openOriginal(engine, capture, request.signal, objectStream(engine, auth))
  const maxBytes = CONTENT_MAX_CHARS * 4
  if (opened.contentLength > maxBytes) {
    await opened.body.cancel("text view is over budget")
    throw await missingView(engine, request, "text")
  }
  const text = decodeEditableText(new Uint8Array(await new Response(opened.body).arrayBuffer()))
  if (text === undefined) throw await missingView(engine, request, "text")
  return text
}

async function tableOf(engine: Engine, auth: AuthContext, request: EntryViewRequest) {
  // Tables are parsed during processing: a version still processing means retry later, and a finished version without
  // one means the content has no table. Visibility of the version was already checked.
  const data = await readVisibleTableData(engine, auth, request.entry.id, request.versionId, undefined, accessOf(request))
  if (data === undefined) throw await missingView(engine, request, "table")
  const table = readTableWindow(data.sheet, data.grid, {}, data.sheets)
  const header = table.header_row
  return {
    columns: table.columns.map((column) => column.name),
    rows: table.rows.filter((row) => row.row !== header).map((row) => {
      const cells = new Map(row.cells.map((cell) => [cell.column, cell.display]))
      return table.columns.map((column) => cells.get(column.index) ?? "")
    }),
    row_count: table.row_count,
  }
}

async function jsonView(engine: Engine, auth: AuthContext, request: EntryViewRequest): Promise<EntryViewResult> {
  const { entry, versionId, view } = request
  const base = { entry_id: entry.id, version_id: versionId, view }
  const audit = { resourceKind: "version", resourceId: entry.id, versionId, spaceId: entry.space_id } as const
  if (view === "table") {
    const table = await tableOf(engine, auth, request)
    await recordAccessEvent(engine.db, auth, { ...audit, action: "version.content" })
    return { kind: "json", body: { ...base, table } }
  }
  if (view === "recognized") {
    const recognized = await readVisibleVersionRecognizedText(engine.db, auth, entry.id, versionId, accessOf(request))
    if (recognized === undefined) throw await missingView(engine, request, "recognized")
    await recordAccessEvent(engine.db, auth, { ...audit, action: "version.recognized-text" })
    return { kind: "json", body: { ...base, text: recognized.text } }
  }
  const text = await textOf(engine, auth, request)
  await recordAccessEvent(engine.db, auth, { ...audit, action: "version.content" })
  return { kind: "json", body: { ...base, text } }
}

export async function readEntryView(engine: Engine, auth: AuthContext, request: EntryViewRequest): Promise<EntryViewResult> {
  switch (request.view) {
    case "raw":
      return rawView(engine, auth, request)
    case "meta":
      await recordAccessEvent(engine.db, auth, {
        action: "entry.read", resourceKind: "entry", resourceId: request.entry.id,
        versionId: request.versionId, spaceId: request.entry.space_id,
      })
      return { kind: "json", body: request.entry }
    case "text":
    case "table":
    case "recognized":
      return jsonView(engine, auth, request)
  }
}
