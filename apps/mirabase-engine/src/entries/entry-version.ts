import { AsrHintsSchema, type AsrHints } from "../recognition/asr-hints.js"
import { recordGeneratedSources, type GeneratedSource } from "./generated-sources.js"
import type { WriteActor } from "../authority/write-authority.js"
import { recordChange } from "../change-feed/feed.js"
import type { CaptureOrigin } from "./capture-origin.js"
import type { CreateEntryRequest } from "../contract.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { requireExternalObjects } from "./external-objects.js"
import { newId } from "../ids.js"
import { enqueueJob } from "../ingest.js"
import { log } from "../observability/logger.js"
import { hashBytes } from "../processing/lineage-hash.js"
import { recordCaptureStage } from "../processing/lineage-stage.js"
import type { LineageDb } from "../processing/lineage-types.js"
import { assertNever } from "../processing-contracts.js"
import { decodeNativeNote, NATIVE_NOTE_MEDIA_TYPE } from "./native-note.js"
import { normalizedContentHash, type VersionAuthorship } from "./version-metadata.js"
import { writeAttributionColumns } from "../observability/provider-calls.js"
import { createHash } from "node:crypto"
import { snapshotHtmlInput } from "../adapters/styled-snapshot.js"

/**
 * An input only the server can construct: the original is already in the external object store and the engine holds an
 * opaque reference.
 *
 * Do not add it to `EntryInputSchema`: that schema parses HTTP request bodies, and any caller with write access could
 * then name an object key and create an entry from someone else's bytes or from an unverified object. `objectRef` may
 * only come from `upload_ledger`.
 */
export type ObjectCaptureInput = {
  readonly asr_hints?: AsrHints
  readonly kind: "object"
  readonly objectRef: string
  readonly fileName: string
  readonly mediaType: string
  readonly contentLength: number
  /**
   * Base64 sha256 declared at upload. The object store enforces it for a single-part upload; for a multipart upload
   * `prepareVersion` verifies it while streaming the object back.
   */
  readonly checksumSha256: string
}

/**
 * The inputs the write path accepts: the five public kinds plus the server-only ones. `CreateEntryRequest["input"]`
 * still has only the public kinds.
 */
export type NativeNoteCaptureInput = { readonly kind: "native-note"; readonly bundle: string }
/**
 * Bytes of a `/v2` Files write. They arrive in the request body and the engine stores them in the selected original
 * layer, so `ownsOrigin` is true. The stored kind is `file`: the format follows from file name and media type. `sha256`
 * is computed by the caller, which needs it first to detect a change.
 */
export type BytesCaptureInput = {
  readonly kind: "bytes"
  readonly body: Uint8Array
  readonly sha256: string
  readonly fileName: string
  readonly mediaType: string
}
// The reading copy of a cloud create is stored with the URL original, without widening the HTTP surface of the legacy
// `EntryInputSchema`.
type UrlCaptureInput = Extract<CreateEntryRequest["input"], { kind: "url" }> & { readonly snapshot_html?: string }
export type CaptureInput = Exclude<CreateEntryRequest["input"], { kind: "url" }> | UrlCaptureInput | ObjectCaptureInput | NativeNoteCaptureInput | BytesCaptureInput

type PersistedCapture = {
  readonly captureId: string
  /**
   * Hex sha256 of the original's bytes. Absent means not yet verified: a direct upload (`object`) is not read when the
   * entry is created, and the hash is recorded only after parse reads the bytes and checks the declared value
   * (`verifyObjectCapture` in `ingest/stage-parse.ts`).
   */
  readonly contentHash?: string
  /**
   * The content kind stored in `captures.kind`. Usually the input kind; `object` is a location, not a kind, and is
   * stored as `file`.
   */
  readonly kind: CreateEntryRequest["input"]["kind"]
  readonly origin: CaptureOrigin
  readonly mediaType?: string
  readonly meta: Record<string, unknown>
  /**
   * True when this write stored the original, so a rollback must remove it.
   *
   * The criterion is who stored it, not where: the engine owns small texts in L0 or the object store alike, but not
   * `file` (reuses an existing blob) or `object` (direct upload, owned by the ledger).
   */
  readonly ownsOrigin: boolean
}

export type PreparedVersion = {
  readonly id: string
  readonly inputKind: CaptureInput["kind"]
  readonly capture: PersistedCapture
  readonly contentSha256?: string
}

type PreparedVersionCommit = {
  readonly sources?: readonly GeneratedSource[]
  readonly sourceActor?: WriteActor
  readonly sourceReplayVersionId?: string
  readonly entryId: string
  readonly version: PreparedVersion
  readonly provenance: Record<string, unknown>
  readonly authorship?: VersionAuthorship
  readonly indexState?: "indexed" | "held"
  readonly restoredFrom?: string
}

function localOrigin(l0Path: string): CaptureOrigin {
  return { location: "l0", l0Path }
}

/**
 * Stores engine-authored content in the original layer selected for this deployment.
 *
 * Both layers give the same durability by different means: L0 uses a temporary file, fsync and rename (`writeDurable`
 * in `l0.ts`); the object store verifies the sha256 signed into the PUT. Neither has a partially written success state,
 * so the caller may write to the database once this returns.
 *
 * `suffix` affects only the L0 key; the object key is derived from the capture id.
 */
async function putEngineAuthoredOrigin(
  engine: Engine,
  input: {
    readonly captureId: string
    readonly versionId: string
    readonly kind: "content" | "url" | "record" | "event" | "file"
    readonly body: string | Uint8Array
    readonly mediaType: string
    readonly suffix: "txt" | "json" | "bin"
  },
): Promise<CaptureOrigin> {
  if (engine.captureOriginStore === "l0") {
    const key = `captures/${input.captureId}.${input.suffix}`
    await engine.l0.put(key, input.body, { kind: input.kind, version_id: input.versionId })
    return localOrigin(key)
  }
  const objectRef = await requireExternalObjects(engine).putObject({
    tenantId: engine.tenant,
    objectId: input.captureId,
    body: typeof input.body === "string" ? Buffer.from(input.body, "utf8") : input.body,
    mediaType: input.mediaType,
  })
  return { location: "object", objectRef }
}

async function persistCapture(
  engine: Engine,
  versionId: string,
  input: CaptureInput,
): Promise<PersistedCapture> {
  const captureId = newId("cap")
  switch (input.kind) {
    case "native-note": {
      const note = decodeNativeNote(Buffer.from(input.bundle,"utf8"))
      return {
        captureId, contentHash:hashBytes(input.bundle), kind:"file",
        origin:await putEngineAuthoredOrigin(engine,{captureId,versionId,kind:"content",body:input.bundle,
          mediaType:NATIVE_NOTE_MEDIA_TYPE,suffix:"json"}),
        mediaType:NATIVE_NOTE_MEDIA_TYPE,
        meta:{kind:"file",filename:`${note.draft_id}.miranote`,mime:NATIVE_NOTE_MEDIA_TYPE,size:Buffer.byteLength(input.bundle)},
        ownsOrigin:true,
      }
    }
    case "bytes": {
      return {
        captureId,
        contentHash: input.sha256,
        kind: "file",
        origin: await putEngineAuthoredOrigin(engine, {
          captureId, versionId, kind: "file", body: input.body, mediaType: input.mediaType, suffix: "bin",
        }),
        mediaType: input.mediaType,
        meta: { kind: "file", filename: input.fileName, mime: input.mediaType, size: input.body.byteLength },
        ownsOrigin: true,
      }
    }
    case "content": {
      return {
        captureId,
        contentHash: hashBytes(input.content),
        kind: "content",
        origin: await putEngineAuthoredOrigin(engine, {
          captureId,
          versionId,
          kind: "content",
          body: input.content,
          mediaType: "text/plain",
          suffix: "txt",
        }),
        mediaType: "text/plain",
        meta: { kind: "content" },
        ownsOrigin: true,
      }
    }
    case "url": {
      if (input.cover_blob_ref !== undefined && !engine.l0.has(`files/${input.cover_blob_ref}`)) {
        throw new EngineError("not_found", 404, "cover blob not found", "input.cover_blob_ref")
      }
      const snapshotHtml = input.html === undefined ? undefined : snapshotHtmlInput(input.snapshot_html)
      const body = JSON.stringify({
        url: input.url,
        ...(input.html === undefined ? {} : { html: input.html }),
        ...(snapshotHtml === undefined ? {} : { snapshot_html: snapshotHtml }),
        ...(input.cover_blob_ref === undefined ? {} : { cover_blob_ref: input.cover_blob_ref }),
        ...(input.fallback_text === undefined ? {} : { fallback_text: input.fallback_text }),
      })
      return {
        captureId,
        contentHash: hashBytes(body),
        kind: "url",
        origin: await putEngineAuthoredOrigin(engine, {
          captureId,
          versionId,
          kind: "url",
          body,
          mediaType: "application/json",
          suffix: "json",
        }),
        mediaType: "application/json",
        meta: {
          kind: "url",
          url: input.url,
          ...(input.cover_blob_ref === undefined ? {} : { cover_blob_ref: input.cover_blob_ref }),
        },
        ownsOrigin: true,
      }
    }
    case "file": {
      const key = `files/${input.file_id}`
      if (!engine.l0.has(key)) {
        throw new EngineError("not_found", 404, `file ${input.file_id} not found — upload via POST /v1/files first`, "input.file_id")
      }
      const fileMeta = (await engine.l0.getMeta(key)) ?? {}
      return {
        captureId,
        contentHash: hashBytes(await engine.l0.getBytes(key)),
        kind: "file",
        origin: localOrigin(key),
        meta: { kind: "file", file_id: input.file_id, ...fileMeta },
        ownsOrigin: false,
      }
    }
    case "object": {
      // Persist the provider reference first. prepareVersion verifies the byte stream before
      // inserting the immutable version hash; this declaration alone is never authoritative.
      return {
        captureId,
        kind: "file",
        origin: { location: "object", objectRef: input.objectRef },
        mediaType: input.mediaType,
        // The parse stage picks a parser from `filename` and `mime`, with the same meaning as in the L0 meta of a local
        // file capture (see ingest/stage-parse.ts).
        meta: {
          kind: "file",
          filename: input.fileName,
          mime: input.mediaType,
          size: input.contentLength,
          ...(input.asr_hints === undefined ? {} : { asr_hints: AsrHintsSchema.parse(input.asr_hints) }),
          declared_checksum_sha256: Buffer.from(input.checksumSha256, "base64").toString("hex"),
        },
        ownsOrigin: false,
      }
    }
    case "record": {
      const body = JSON.stringify(input.fields)
      return {
        captureId,
        contentHash: hashBytes(body),
        kind: "record",
        origin: await putEngineAuthoredOrigin(engine, {
          captureId,
          versionId,
          kind: "record",
          body,
          mediaType: "application/json",
          suffix: "json",
        }),
        mediaType: "application/json",
        meta: { kind: "record" },
        ownsOrigin: true,
      }
    }
    case "event": {
      const body = JSON.stringify({ name: input.name, payload: input.payload })
      return {
        captureId,
        contentHash: hashBytes(body),
        kind: "event",
        origin: await putEngineAuthoredOrigin(engine, {
          captureId,
          versionId,
          kind: "event",
          body,
          mediaType: "application/json",
          suffix: "json",
        }),
        mediaType: "application/json",
        meta: { kind: "event", name: input.name },
        ownsOrigin: true,
      }
    }
    default:
      return assertNever(input)
  }
}

export async function prepareVersion(
  engine: Engine,
  input: CaptureInput,
): Promise<PreparedVersion> {
  const versionId = newId("ver")
  const capture = await persistCapture(engine, versionId, input)
  let originalHash: string | undefined
  if (input.kind === "object") {
    // Immutable original hashes must describe verified bytes, never an upload declaration.
    // Stream without buffering or spooling the file in the API process.
    const objects = requireExternalObjects(engine)
    if (objects.streamObject === undefined) throw new EngineError("internal_error", 500, "Streaming original reader is required")
    const original = await objects.streamObject({ tenantId: engine.tenant, objectRef: input.objectRef })
    const reader = original.body.getReader()
    const hash = createHash("sha256")
    let size = 0
    try {
      if (original.contentLength !== input.contentLength) throw new EngineError("validation_error", 422, "Uploaded length does not match declaration")
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        size += chunk.value.byteLength
        if (size > input.contentLength) throw new EngineError("validation_error", 422, "Uploaded length does not match declaration")
        hash.update(chunk.value)
      }
      originalHash = hash.digest("hex")
      if (size !== input.contentLength || originalHash !== Buffer.from(input.checksumSha256, "base64").toString("hex")) {
        throw new EngineError("validation_error", 422, "Uploaded checksum does not match original bytes")
      }
    } finally {
      await reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }
  }
  const fingerprint = input.kind === "content" ? normalizedContentHash(input.content)
    : input.kind === "url" ? hashBytes(JSON.stringify({ html: input.html ?? null, fallback_text: input.fallback_text ?? null })) : undefined
  return {
    id: versionId,
    inputKind: input.kind,
    capture: { ...capture, ...(originalHash === undefined ? {} : { contentHash: originalHash }),
      meta: { ...capture.meta, ...(fingerprint === undefined ? {} : { dedupe_input_sha256: fingerprint }) } },
    ...(input.kind === "content" ? { contentSha256: normalizedContentHash(input.content) } : {}),
  }
}

export async function writePreparedVersion(
  db: LineageDb,
  engine: Engine,
  commit: PreparedVersionCommit,
): Promise<void> {
  const { capture } = commit.version
  // Who wrote it (migration 0140): the key and client of the request, or in a job the key of the request that enqueued
  // it. `actor_kind` / `actor_ref` keep their meaning (an agent's grant or principal); these columns are set for every
  // credential, and are NULL when the write has no request behind it.
  await db.query(`INSERT INTO versions (id, entry_id, status, actor_kind, actor_ref,
    parent_version_ids, content_sha256, original_sha256, restored_from, index_state,
    key_id, client, client_name, client_version)
    VALUES ($1, $2, 'accepted', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`, [
    commit.version.id, commit.entryId, commit.authorship?.kind ?? "user", commit.authorship?.ref ?? null,
    typeof commit.provenance["updated_from"] === "string" ? [commit.provenance["updated_from"]] : [],
    commit.version.contentSha256 ?? null, capture.kind === "file" ? capture.contentHash ?? null : null,
    commit.restoredFrom ?? null, commit.indexState ?? "indexed",
    ...writeAttributionColumns(),
  ])
  // Exactly one of the two columns is non-null; `captures_origin_ck` (migration 0030) enforces it.
  const origin = capture.origin
  await db.query(
    `INSERT INTO captures (id, version_id, kind, l0_path, object_ref, meta, provenance)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      capture.captureId,
      commit.version.id,
      capture.kind,
      origin.location === "l0" ? origin.l0Path : null,
      origin.location === "object" ? origin.objectRef : null,
      JSON.stringify(capture.meta),
      JSON.stringify(commit.provenance),
    ],
  )
  await db.query("UPDATE versions SET capture_id = $1 WHERE id = $2", [capture.captureId, commit.version.id])
  if (commit.indexState !== "held") {
    await db.query("UPDATE entries SET latest_version_id = $1, updated_at = now() WHERE id = $2", [
      commit.version.id,
      commit.entryId,
    ])
    // A held proposal is not a change; accepting it writes a version through here.
    recordChange(db, {
      entryId: commit.entryId,
      op: typeof commit.provenance["updated_from"] === "string" ? "update" : "create",
      versionId: commit.version.id,
    })
  }
  // An unverified original (direct upload) records no source hash yet; parse records it after verification.
  if (capture.contentHash === undefined) return
  await recordCaptureStage(db, {
    tenant: engine.tenant,
    entryId: commit.entryId,
    versionId: commit.version.id,
    captureId: capture.captureId,
    contentHash: capture.contentHash,
    ...(capture.mediaType === undefined ? {} : { mediaType: capture.mediaType }),
  })
  await recordGeneratedSources(db, { tenant: engine.tenant, entryId: commit.entryId, versionId: commit.version.id,
    contentHash: capture.contentHash,
    ...(commit.sources === undefined ? {} : { sources: commit.sources }),
    ...(commit.sourceActor === undefined ? {} : { actor: commit.sourceActor }),
    ...(commit.sourceReplayVersionId === undefined ? {} : { replayVersionId: commit.sourceReplayVersionId }),
  })
}

/**
 * Removes the original stored by this write after its transaction rolled back.
 *
 * The criterion is `ownsOrigin`, not the location. A direct upload (`object`, `ownsOrigin: false`) is never touched:
 * the upload ledger owns it, and its expiry scan (`listExpiredPendingUploads`) reclaims orphans. A small text the
 * engine just stored (`ownsOrigin: true`) must be deleted, because no capture row or ledger record refers to it and no
 * reclaim path would find it.
 *
 * A failed delete is not rethrown, so it does not mask the original error. The object key is derived from the capture
 * id, so a retried write overwrites the same object.
 */
export async function discardPreparedVersion(engine: Engine, version: PreparedVersion): Promise<void> {
  const { capture } = version
  if (!capture.ownsOrigin) return
  // First confirm the version was not stored: a COMMIT can take effect while its acknowledgement is lost, and the
  // caller sees an exception either way. Deleting the original then would make the version unparseable. If the version
  // exists, or the check itself fails, keep the original; an orphan is better than deleting a registered original.
  if (await versionMayBeCommitted(engine, version.id)) return
  if (capture.origin.location === "l0") {
    await engine.l0.delete(capture.origin.l0Path)
    return
  }
  const objectRef = capture.origin.objectRef
  try {
    await requireExternalObjects(engine).deleteObject({ tenantId: engine.tenant, objectRef })
  } catch (error) {
    log.error("capture.discard_object_failed", { capture_id: capture.captureId }, error)
  }
}

async function versionMayBeCommitted(engine: Engine, versionId: string): Promise<boolean> {
  try {
    const found = await engine.db.query<{ readonly id: string }>("SELECT id FROM versions WHERE id = $1", [versionId])
    return found.rows.length > 0
  } catch (error) {
    log.warn("capture.discard_skipped_unverified", { version_id: versionId }, error)
    return true
  }
}

/**
 * Enqueues the parse job. It must share the transaction of the version write: enqueueing after commit could leave a
 * version in accepted that nothing advances. A job written in the same transaction is invisible to workers until
 * commit.
 */
export async function enqueuePreparedVersion(
  db: LineageDb,
  version: { readonly tenant: string; readonly entryId: string; readonly prepared: PreparedVersion },
): Promise<void> {
  const { tenant, entryId } = version
  await enqueueJob(db, { tenant, entryId, versionId: version.prepared.id, stage: "parse" })
  if (version.prepared.inputKind === "url") {
    await enqueueJob(db, { tenant, entryId, versionId: version.prepared.id, stage: "snapshot" })
  }
}

