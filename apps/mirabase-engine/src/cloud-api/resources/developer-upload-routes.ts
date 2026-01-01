import type { Hono } from "hono"

import type { DeveloperApiLimits } from "../../developer-api/config.js"
import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { requireCapability, type AuthServices } from "../../access/auth/index.js"
import { parseCloudResourceId } from "../../requests/cloud-resource-input.js"
import { developerSpaceId } from "../developer-default-space.js"
import { branchQuery } from "./developer-branch-param.js"
import { assertOnlyQuery } from "./developer-page.js"
import { withSpaceWriteSlot, type DeveloperLimiter } from "../developer-limits.js"
import { parsePreconditions } from "../file-precondition.js"
import {
  abortUpload, completeUpload, CompleteUploadRequestSchema, createUpload, CreateUploadRequestSchema, signUploadParts, UploadPartsRequestSchema,
} from "../file-upload.js"
import { entryAttributesOf } from "../entry-attributes.js"
import { parseMediaType } from "../file-write.js"
import { authenticateCloudRequest, parseCloudInput, readCloudJson, type CloudHonoEnv } from "../http.js"
import type { ObjectStore } from "../../object-store/index.js"
import { applyPreferWait, parseHandlingPreferences, parseLenientWait } from "../prefer-wait.js"
import { withWriteStatus } from "../write-status-response.js"
import { proposalReceiptHeaders } from "../proposals.js"
import { versionEtag } from "./developer-entry.js"
import { targetPath, virtualFileOptions } from "../tree-operations.js"

/**
 * Every route here is a write and is mounted only on the receiving side. `abort` takes neither the Space lock nor a
 * write slot.
 */
export function registerDeveloperUploadRoutes(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  objectStore: ObjectStore,
  limiter: DeveloperLimiter,
  limits: DeveloperApiLimits,
): void {
  app.post("/v2/spaces/:space_id/uploads", async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:write")
    const spaceId = developerSpaceId(context)
    const input = parseCloudInput(CreateUploadRequestSchema, raw)
    const path = targetPath(input.path, "path", virtualFileOptions(engine))
    const mediaType = parseMediaType(input.media_type, "media_type")
    const branchId = await branchQuery(engine, auth, spaceId, context.req.queries())
    // Same rule as `PUT files`: unknown parameters are 422, so a misspelled `branch` cannot silently send the upload to
    // main; `mode` is meaningful only on a branch.
    assertOnlyQuery(context.req.queries(), branchId === undefined ? [] : ["branch", "mode"])
    const mode = branchId === undefined ? undefined : context.req.query("mode")
    if (mode !== undefined && mode !== "644" && mode !== "755") throw new EngineError("validation_error", 422, "mode must be 644 or 755", "mode")
    const upload = await withSpaceWriteSlot(limiter, auth, spaceId, () => createUpload(engine, auth, objectStore, limits, {
      spaceId,
      path,
      size: input.size,
      mediaType,
      checksumSha256: input.checksum_sha256,
      idempotencyKey: context.req.header("idempotency-key"),
      branchId,
      mode,
    }))
    return context.json(upload, 201)
  })

  app.post("/v2/uploads/:upload_id/parts", async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:write")
    const uploadId = parseCloudResourceId(context.req.param("upload_id"), "upload_id")
    const { part_numbers: partNumbers } = parseCloudInput(UploadPartsRequestSchema, raw)
    return context.json(await signUploadParts(engine, auth, objectStore, limiter, { uploadId, partNumbers }))
  })

  app.post("/v2/uploads/:upload_id/complete", async (context) => {
    const raw = await readCloudJson(context, { content: true })
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:write")
    const uploadId = parseCloudResourceId(context.req.param("upload_id"), "upload_id")
    const { parts, session_id: sessionId, ...fields } = parseCloudInput(CompleteUploadRequestSchema, raw)
    const attributes = entryAttributesOf(fields)
    const preconditions = parsePreconditions({
      ifMatch: context.req.header("if-match"), ifNoneMatch: context.req.header("if-none-match"),
    })
    const { proposal } = parseHandlingPreferences(context.req.header("prefer"))
    const completed = await completeUpload(engine, auth, objectStore, { limiter, limits }, { uploadId, parts, preconditions, proposal, sessionId, attributes })
    // A write turned into a proposal is 202, as for `PUT`. A replay returns the same receipt, which decides the status
    // code.
    if ("applied" in completed) return context.json(completed, 202, proposalReceiptHeaders(completed))
    // Carries the ETag of the written version, like `PUT files`. On a branch the ETag is the content hash, already in
    // the receipt.
    if ("etag" in completed) return context.json(completed, 200, { etag: completed.etag })
    // `Prefer: wait` is honored only when processing events are enabled; otherwise the header is not read. `status` is
    // read on each response.
    const wait = engine.changeFeed.processingEvents ? parseLenientWait(context.req.header("prefer")) : undefined
    const waited = await applyPreferWait({
      engine, auth, spaceId: completed.entry.space_id, entryId: completed.entry.id, versionId: completed.version_id, seconds: wait?.seconds,
      ...(wait === undefined ? {} : { waitFor: wait.waitFor }), signal: context.req.raw.signal,
    })
    const body = await withWriteStatus(engine, auth, { ...completed, entry: waited.entry ?? completed.entry })
    return context.json(body, 200, { etag: versionEtag(completed.version_id), ...waited.headers })
  })

  app.post("/v2/uploads/:upload_id/abort", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:write")
    const uploadId = parseCloudResourceId(context.req.param("upload_id"), "upload_id")
    await abortUpload(engine, auth, objectStore, uploadId)
    return context.body(null, 204)
  })
}
