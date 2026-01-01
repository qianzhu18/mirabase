import { z } from "zod"

import { classifyFile } from "../adapters/parsers.js"
import { unifiedDiff } from "../branches/unified-diff.js"
import type { Version } from "../contracts/entry-contract.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { recordAccessEvent } from "../access/access-events.js"
import type { AuthContext } from "../access/auth/index.js"
import type { DeveloperEntry } from "./resources/developer-entry.js"
import {
  readVisibleOriginalCapture, readVisibleVersion, readVisibleVersionContent, type HeldVersionAccess,
} from "../entries/entry-store.js"
import { readTextOriginal, type TextOriginal } from "./text-original.js"

/**
 * Diff between two versions of one entry. Shared by `GET /v2/entries/{id}/diff` and `files/diff`.
 *
 * The two originals or texts are read on the request path, bounded by the 1 MiB here and the budget in
 * `unified-diff.ts`, as for branch diffs. `identical` is decided by `original_sha256` without reading bytes.
 */
export const VERSION_DIFF_MAX_BYTES = 1024 * 1024

export const VersionDiffSchema = z.object({
  entry_id: z.string(),
  from_version_id: z.string(),
  to_version_id: z.string(),
  identical: z.boolean(),
  basis: z.enum(["original", "text"]),
  unified_diff: z.string().optional(),
  diff_omitted: z.enum(["too_large", "not_text", "content_not_ready"]).optional(),
}).strict()

export type VersionDiff = z.infer<typeof VersionDiffSchema>

type Omitted = NonNullable<VersionDiff["diff_omitted"]>

function versionNotFound(field: string): EngineError {
  return new EngineError("not_found", 404, "Version not found", field)
}

async function requireVersion(
  engine: Engine, auth: AuthContext, entryId: string, versionId: string, field: string, held: HeldVersionAccess | undefined,
): Promise<Version> {
  const version = await readVisibleVersion(engine.db, auth, entryId, versionId, held)
  if (version === undefined) throw versionNotFound(field)
  return version
}

/**
 * Reads the original of this version as text. The original of a URL is an envelope written by the engine, not caller
 * bytes, and does not count as text. The declared size is checked first, so an oversized text file is not read.
 */
async function originalText(
  engine: Engine, auth: AuthContext, entry: DeveloperEntry, versionId: string, field: string, held: HeldVersionAccess | undefined,
): Promise<TextOriginal> {
  const capture = await readVisibleOriginalCapture(engine.db, auth, entry.space_id, entry.id, versionId, held)
  if (capture === undefined) throw versionNotFound(field)
  if (capture.kind === "url" || classifyFile(capture.fileName, capture.mediaType, engine.env) !== "text") return { kind: "not_text" }
  if (capture.declaredLength !== undefined && capture.declaredLength > VERSION_DIFF_MAX_BYTES) return { kind: "too_large" }
  return readTextOriginal(engine, auth.tenant_id, capture.origin, capture, VERSION_DIFF_MAX_BYTES)
}

function rendered(before: string, after: string, labels: { readonly before: string; readonly after: string }): Pick<VersionDiff, "unified_diff" | "diff_omitted"> {
  const diff = unifiedDiff(before, after, labels)
  return diff === undefined ? { diff_omitted: "too_large" } : { unified_diff: diff }
}

function notReady(version: Version): boolean {
  return version.processing_status === "accepted" || version.processing_status === "processing"
}

/**
 * For non-text files the parsed text is compared, which requires both versions to be processed. A side that has no text
 * after processing finished (binary, failed) is `not_text`.
 */
async function parsedDiff(
  engine: Engine,
  auth: AuthContext,
  input: {
    readonly entryId: string
    readonly from: Version
    readonly to: Version
    readonly labels: { readonly before: string; readonly after: string }
    readonly held: HeldVersionAccess | undefined
  },
): Promise<Pick<VersionDiff, "unified_diff" | "diff_omitted">> {
  const { entryId, from, to, labels, held } = input
  const before = await readVisibleVersionContent(engine.db, auth, entryId, from.version_id, undefined, held)
  const after = await readVisibleVersionContent(engine.db, auth, entryId, to.version_id, undefined, held)
  if (before === undefined || after === undefined) {
    const omitted: Omitted = (before === undefined && notReady(from)) || (after === undefined && notReady(to)) ? "content_not_ready" : "not_text"
    return { diff_omitted: omitted }
  }
  if (Buffer.byteLength(before.content, "utf8") > VERSION_DIFF_MAX_BYTES || Buffer.byteLength(after.content, "utf8") > VERSION_DIFF_MAX_BYTES) {
    return { diff_omitted: "too_large" }
  }
  return rendered(before.content, after.content, labels)
}

/**
 * `held` is passed only by the proposal endpoints, which have already checked that the caller is the author or a
 * reviewer. The `version.diff` audit event is still recorded; the proposal endpoints also record `proposal.read`.
 */
export async function diffVersions(
  engine: Engine,
  auth: AuthContext,
  entry: DeveloperEntry,
  input: { readonly from: string; readonly to: string | undefined; readonly held?: HeldVersionAccess },
): Promise<VersionDiff> {
  const { held } = input
  const toId = input.to ?? entry.latest_version_id
  const from = await requireVersion(engine, auth, entry.id, input.from, "from", held)
  const to = await requireVersion(engine, auth, entry.id, toId, "to", held)
  const base = { entry_id: entry.id, from_version_id: from.version_id, to_version_id: to.version_id }
  const audit = async (): Promise<void> => recordAccessEvent(engine.db, auth, {
    action: "version.diff", resourceKind: "version", resourceId: entry.id, versionId: to.version_id, spaceId: entry.space_id,
  })
  const sameBytes = from.version_id === to.version_id
    || (from.original_sha256 !== undefined && from.original_sha256 === to.original_sha256)
  if (sameBytes) {
    await audit()
    return { ...base, identical: true, basis: "original", unified_diff: "" }
  }
  const label = entry.file?.path ?? entry.id
  const labels = { before: `${label}@${from.version_id}`, after: `${label}@${to.version_id}` }
  const before = await originalText(engine, auth, entry, from.version_id, "from", held)
  const after = await originalText(engine, auth, entry, to.version_id, "to", held)
  let body: VersionDiff
  if (before.kind === "text" && after.kind === "text") {
    body = { ...base, identical: false, basis: "original", ...rendered(before.text, after.text, labels) }
  } else if (before.kind !== "not_text" && after.kind !== "not_text") {
    // Both sides are text files and at least one exceeds the limit: the parsed text is just as large, so there is no
    // fallback to `text`.
    body = { ...base, identical: false, basis: "original", diff_omitted: "too_large" }
  } else {
    body = { ...base, identical: false, basis: "text", ...await parsedDiff(engine, auth, { entryId: entry.id, from, to, labels, held }) }
  }
  await audit()
  return body
}
