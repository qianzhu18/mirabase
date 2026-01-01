import type { Context } from "hono"

import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { recordRequiredAccessEvent } from "../../access/access-events.js"
import type { AuthContext } from "../../access/auth/index.js"
import { parseCloudResourceId } from "../../requests/cloud-resource-input.js"
import type { CloudHonoEnv } from "../http.js"
import { ObjectStoreError, type ObjectStore } from "../../object-store/index.js"
import type { DeveloperEntry } from "./developer-entry.js"
import { queryError, singleQuery } from "./developer-page.js"
import { readVisibleOriginalCapture } from "../../entries/entry-store.js"
import { originalUnavailable, safeOriginalMediaType } from "./original-read.js"

/**
 * `GET /v2/entries/{id}/content-url` and `GET /v2/spaces/{s}/files/content-url`: a short-lived signed URL for the
 * original bytes. Routes resolve the id or path to a visible entry; this handler does the rest. Same checks as `GET
 * files?view=raw`: the entry is visible (read root included), the version is visible (held versions only to the author
 * and owner, `readVisibleOriginalCapture`), and URL entries have no original bytes.
 *
 * The audit event is written before signing: once issued, the URL is fetched without passing through the API, so there
 * is no second record. If the write fails, the response is 500 and no URL is issued.
 */

/**
 * A presigned URL lives at most 5 minutes. The minimum leaves a slow client time to receive the URL and send the
 * request.
 *
 * A signed URL cannot be revoked on its own: removing the member or revoking the key stops the API at once, but a URL
 * issued before keeps working until it expires (with the old 300 s default a URL still answered 200 at 122 s).
 * The default is therefore the minimum, so the window after a revocation is 60 s unless the caller asks for more.
 */
export const CONTENT_URL_MIN_SECONDS = 60
export const CONTENT_URL_MAX_SECONDS = 300
export const CONTENT_URL_DEFAULT_SECONDS = CONTENT_URL_MIN_SECONDS

export type ContentUrlQuery = { readonly version?: string; readonly expiresIn: number }

export type DeveloperContentUrl = {
  readonly url: string
  readonly method: "GET"
  readonly expires_at: string
  readonly entry_id: string
  readonly version_id: string
  readonly size_bytes: number
  readonly media_type: string
  readonly sha256?: string
}

function parseExpiresIn(value: string | undefined, defaultSeconds: number): number {
  if (value === undefined) return defaultSeconds
  const parsed = /^[0-9]{1,4}$/u.test(value) ? Number(value) : Number.NaN
  if (!Number.isInteger(parsed) || parsed < CONTENT_URL_MIN_SECONDS || parsed > CONTENT_URL_MAX_SECONDS) {
    throw queryError(`expires_in must be an integer from ${String(CONTENT_URL_MIN_SECONDS)} to ${String(CONTENT_URL_MAX_SECONDS)}`, "expires_in")
  }
  return parsed
}

/**
 * The caller runs `assertOnlyQuery` first: the two routes allow different keys. An export archive
 * (`GET /v2/jobs/{id}/content-url`) keeps its 300 s default: it is signed for the job's starter or the Space owner, not
 * for a reader whose access can be withdrawn.
 */
export function parseContentUrlQuery(
  raw: Readonly<Record<string, readonly string[]>>,
  defaultSeconds: number = CONTENT_URL_DEFAULT_SECONDS,
): ContentUrlQuery {
  const version = singleQuery(raw, "version")
  return {
    expiresIn: parseExpiresIn(singleQuery(raw, "expires_in"), defaultSeconds),
    ...(version === undefined ? {} : { version: parseCloudResourceId(version, "version") }),
  }
}

/**
 * An original kept in local L0 (small text with `MIRABASE_CAPTURE_ORIGIN_STORE=l0`) has no URL to sign; the caller
 * reads `GET .../content?view=raw` instead.
 */
function contentUrlUnavailable(): EngineError {
  return new EngineError("content_url_unavailable", 409, "this original is not in object storage; read GET .../content?view=raw")
}

async function originalSha256(engine: Engine, entryId: string, versionId: string): Promise<string | undefined> {
  const result = await engine.db.query<{ readonly original_sha256: string | null }>(
    "SELECT original_sha256 FROM versions WHERE id = $1 AND entry_id = $2",
    [versionId, entryId],
  )
  return result.rows[0]?.original_sha256 ?? undefined
}

export async function signContentUrl(
  engine: Engine,
  auth: AuthContext,
  objectStore: ObjectStore,
  entry: DeveloperEntry,
  query: ContentUrlQuery,
  /** For snapshots: a pinned version is still signed after its entry is in the trash. */
  access: { readonly includeTrashed?: true } = {},
): Promise<DeveloperContentUrl> {
  const versionId = query.version ?? entry.latest_version_id
  const capture = await readVisibleOriginalCapture(engine.db, auth, entry.space_id, entry.id, versionId, access)
  if (capture === undefined) throw new EngineError("not_found", 404, "Version not found", "version")
  // Same response as `view=raw`: the original of a URL entry is an envelope written by the engine, not bytes from the
  // caller.
  if (capture.kind === "url") throw new EngineError("view_not_available", 422, "this Entry has no raw bytes; read view=text")
  if (capture.origin.location !== "object") throw contentUrlUnavailable()
  // Every original in the object store records its length; a missing length means the row is incomplete, so no URL is
  // signed.
  if (capture.declaredLength === undefined) throw originalUnavailable()
  const mediaType = safeOriginalMediaType(capture.mediaType)
  const sha256 = await originalSha256(engine, entry.id, versionId)
  await recordRequiredAccessEvent(engine.db, auth, {
    action: "version.content_url", resourceKind: "version", resourceId: entry.id, versionId, spaceId: entry.space_id,
  })
  let signed: Awaited<ReturnType<ObjectStore["presignDownload"]>>
  try {
    signed = await objectStore.presignDownload({
      tenantId: auth.tenant_id, objectRef: capture.origin.objectRef, expiresInSeconds: query.expiresIn, mediaType,
    })
  } catch (error) {
    if (error instanceof ObjectStoreError) throw originalUnavailable()
    throw error
  }
  return {
    url: signed.url, method: "GET", expires_at: signed.expiresAt.toISOString(),
    entry_id: entry.id, version_id: versionId, size_bytes: capture.declaredLength, media_type: mediaType,
    ...(sha256 === undefined ? {} : { sha256 }),
  }
}

/** The URL is a credential: the response must not be cached. */
export function contentUrlResponse(context: Context<CloudHonoEnv>, body: DeveloperContentUrl): Response {
  return context.json(body, 200, { "cache-control": "private, no-store" })
}

/**
 * Hono dispatches `HEAD` as `GET`: a `HEAD` would sign a URL, discard it and still be audited as signed. The spec has
 * no `HEAD` here.
 */
export function refuseHead(context: Context<CloudHonoEnv>): Response | undefined {
  return context.req.method === "HEAD" ? context.body(null, 405, { allow: "GET" }) : undefined
}
