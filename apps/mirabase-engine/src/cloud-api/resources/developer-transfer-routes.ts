import type { Context, Hono } from "hono"

import type { DeveloperApiLimits } from "../../developer-api/config.js"
import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { requireCapability, type AuthContext, type AuthServices } from "../../access/auth/index.js"
import { parseCloudResourceId } from "../../requests/cloud-resource-input.js"
import { developerSpaceId } from "../developer-default-space.js"
import { withSpaceWriteSlot, type DeveloperLimiter } from "../developer-limits.js"
import { authenticateCloudRequest, parseCloudInput, readCloudJson, type CloudHonoEnv } from "../http.js"
import type { ObjectStore } from "../../object-store/index.js"
import { createExport, CreateExportRequestSchema, createImport, CreateImportRequestSchema, signArchiveUrl } from "../transfers.js"
import { CONTENT_URL_MAX_SECONDS, parseContentUrlQuery, refuseHead } from "./developer-content-url.js"
import { assertOnlyQuery } from "./developer-page.js"

/**
 * Export and import: `POST /v2/spaces/{s}/exports`, `POST /v2/spaces/{s}/imports`, `GET /v2/jobs/{id}/content-url`.
 * Creating a job always returns 202 `DevJobReceipt` with `Location`. There is no synchronous variant, so no `Prefer` is
 * read and no `Preference-Applied` is returned. Jobs run in the worker's job executor.
 */

function jobLocation(jobId: string): Readonly<Record<string, string>> {
  return { location: `/v2/jobs/${jobId}` }
}

/** A delegated MCP identity cannot be rebuilt at execution time (as for `tree/operations` jobs), so it is refused. */
function refuseDelegation(auth: AuthContext): void {
  if (auth.delegation !== undefined) throw new EngineError("forbidden", 403, "a delegated grant cannot start an export or import job")
}

function registerTransferWrites(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  limiter: DeveloperLimiter,
  limits: DeveloperApiLimits,
): void {
  app.post("/v2/spaces/:space_id/exports", async (context) => {
    // Every field is optional: no body exports the whole Space, the same as `{}`.
    const raw = await readCloudJson(context, { allowEmpty: true })
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:read")
    refuseDelegation(auth)
    const spaceId = developerSpaceId(context)
    const request = parseCloudInput(CreateExportRequestSchema, raw)
    const receipt = await withSpaceWriteSlot(limiter, auth, spaceId, () => createExport(engine, auth, limits, {
      spaceId, request, idempotencyKey: context.req.header("idempotency-key"),
    }))
    return context.json(receipt, 202, jobLocation(receipt.job_id))
  })

  app.post("/v2/spaces/:space_id/imports", async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    // Reads the source and writes the target: both capabilities are required.
    requireCapability(auth, "knowledge:write")
    requireCapability(auth, "knowledge:read")
    refuseDelegation(auth)
    const spaceId = developerSpaceId(context)
    const request = parseCloudInput(CreateImportRequestSchema, raw)
    const receipt = await withSpaceWriteSlot(limiter, auth, spaceId, () => createImport(engine, auth, limits, {
      spaceId, request, idempotencyKey: context.req.header("idempotency-key"),
    }))
    return context.json(receipt, 202, jobLocation(receipt.job_id))
  })
}

function registerTransferReads(app: Hono<CloudHonoEnv>, engine: Engine, authServices: AuthServices, objectStore: ObjectStore): void {
  app.get("/v2/jobs/:job_id/content-url", async (context: Context<CloudHonoEnv>) => {
    const refused = refuseHead(context)
    if (refused !== undefined) return refused
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const raw = context.req.queries()
    assertOnlyQuery(raw, ["expires_in"])
    const { expiresIn } = parseContentUrlQuery(raw, CONTENT_URL_MAX_SECONDS)
    const jobId = parseCloudResourceId(context.req.param("job_id") ?? "", "job_id")
    const body = await signArchiveUrl(engine, auth, objectStore, { jobId, expiresIn })
    return context.json(body, 200, { "cache-control": "private, no-store" })
  })
}

export function registerDeveloperTransferRoutes(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  lanes: { readonly servesReads: boolean; readonly servesWrites: boolean },
  context: { readonly limiter: DeveloperLimiter; readonly limits: DeveloperApiLimits; readonly objectStore: ObjectStore },
): void {
  if (lanes.servesReads) registerTransferReads(app, engine, authServices, context.objectStore)
  if (lanes.servesWrites) registerTransferWrites(app, engine, authServices, context.limiter, context.limits)
}
