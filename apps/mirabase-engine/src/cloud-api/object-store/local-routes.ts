import type { Context, Hono } from "hono"

import { errorBody } from "../../contract.js"
import { ObjectStoreError } from "../../object-store/errors.js"
import { LOCAL_OBJECT_ROUTE_PREFIX, type LocalObjectStore } from "../../object-store/local.js"
import type { ObjectStoreByteRange } from "../../object-store/port.js"

/**
 * Serves the signed URLs of the local object store (`local.ts`): with the S3 driver these requests go to the storage
 * service, here the engine is the storage service.
 *
 *   PUT /local-objects/u/{token}   upload of one object (`initiateUpload`)
 *   PUT /local-objects/p/{token}   upload of one part (`initiateMultipartUpload`); the response carries `ETag`
 *   GET /local-objects/d/{token}   download (`presignDownload`)
 *
 * The token is the credential: no API key is read, as with any presigned URL. It names one object, one operation, the
 * media type and length, and an expiry, and is signed with a key derived from the store's key secret. The routes are
 * registered only when the local driver is selected, on every role that serves requests.
 */
export function registerLocalObjectRoutes<E extends { Variables: { requestId: string } }>(app: Hono<E>, store: LocalObjectStore): void {
  const upload = async (context: Context<E>): Promise<Response> => {
    try {
      const received = await store.acceptSignedUpload({
        token: context.req.param("token") ?? "",
        contentType: context.req.header("content-type"),
        contentLength: context.req.header("content-length"),
        checksumSha256: context.req.header("x-amz-checksum-sha256"),
        body: context.req.raw.body,
        signal: context.req.raw.signal,
      })
      return new Response(null, { status: 200, headers: received.eTag === undefined ? {} : { etag: `"${received.eTag}"` } })
    } catch (error) {
      return failure(context, error)
    }
  }
  app.put(`${LOCAL_OBJECT_ROUTE_PREFIX}/u/:token`, upload)
  app.put(`${LOCAL_OBJECT_ROUTE_PREFIX}/p/:token`, upload)

  app.get(`${LOCAL_OBJECT_ROUTE_PREFIX}/d/:token`, async (context) => {
    try {
      const requested = singleRange(context.req.header("range"))
      const opened = await store.openSignedDownload(context.req.param("token") ?? "", requested, context.req.raw.signal)
      const headers: Record<string, string> = {
        "content-type": opened.mediaType,
        "content-disposition": "attachment",
        "cache-control": "private, no-store",
        "accept-ranges": "bytes",
        "x-content-type-options": "nosniff",
      }
      if (opened.range === undefined) {
        headers["content-length"] = String(opened.contentLength)
        return new Response(opened.body, { status: 200, headers })
      }
      headers["content-length"] = String(opened.range.end - opened.range.start + 1)
      headers["content-range"] = `bytes ${opened.range.start}-${opened.range.end}/${opened.contentLength}`
      return new Response(opened.body, { status: 206, headers })
    } catch (error) {
      return failure(context, error)
    }
  })
}

/** `bytes=a-b` and `bytes=a-` only. Anything else is served whole, which a client must accept for any Range request. */
function singleRange(header: string | undefined): ObjectStoreByteRange | undefined {
  const match = header === undefined ? null : /^bytes=(\d{1,15})-(\d{1,15})?$/u.exec(header.trim())
  if (match === null) return undefined
  const start = Number(match[1])
  const end = match[2] === undefined ? Number.MAX_SAFE_INTEGER : Number(match[2])
  return start <= end ? { start, end } : undefined
}

function failure<E extends { Variables: { requestId: string } }>(context: Context<E>, error: unknown): Response {
  if (!(error instanceof ObjectStoreError)) throw error
  // The message of an object-store error names no path and no tenant; the reference in it is the opaque key.
  const message = error.status === 404 ? "the signed URL is not valid for any object" : error.message
  return context.json(errorBody(error.code, error.status, message, context.get("requestId"), error.field), error.status)
}
