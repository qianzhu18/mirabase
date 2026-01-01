import type { Context, Hono } from "hono"

import { listBranches, listCheckpoints, readBranchObject, readBranchWithDrift, requireBranch, type BranchListRow } from "../../branches/store.js"
import type { DeveloperApiLimits } from "../../developer-api/config.js"
import type { Engine } from "../../engine.js"
import { errorBody } from "../../contract.js"
import { EngineError } from "../../engine-error.js"
import { captureOriginOf } from "../../entries/capture-origin.js"
import { hashBytes } from "../../processing/lineage-hash.js"
import { recordAccessEvent } from "../../access/access-events.js"
import { requireCapability, type AuthContext, type AuthServices } from "../../access/auth/index.js"
import {
  abandonBranch, createBranch, CreateBranchRequestSchema, createCheckpoint, CreateCheckpointRequestSchema, developerBranch, developerCheckpoint,
  RollbackRequestSchema, rollbackBranch, updateBranch, UpdateBranchRequestSchema,
} from "../branches/commands.js"
import { mergeBranch, MergeRequestSchema } from "../branches/merge.js"
import { treeJobHeaders } from "../tree-jobs/receipt.js"
import { parseHandlingPreferences } from "../prefer-wait.js"
import { PROPOSAL_PREFERENCE_APPLIED } from "../proposals.js"
import { putBranchObject } from "../branches/objects.js"
import { readBranchDiff } from "../branches/reads.js"
import { developerSpaceId } from "../developer-default-space.js"
import { FILE_PUT_MAX_BYTES } from "../file-write.js"
import { withSpaceWriteSlot, type DeveloperLimiter } from "../developer-limits.js"
import { authenticateCloudRequest, parseCloudInput, readCloudBytes, readCloudJson, type CloudHonoEnv } from "../http.js"
import { targetPath } from "../tree-operations.js"
import { assertBranchesReadable, resolveBranchRef } from "./developer-branch-param.js"
import { overlayObjects, requestedRange, streamResponse } from "./developer-file-routes.js"
import { assertOnlyQuery, parseDeveloperPage, singleQuery } from "./developer-page.js"
import { requireVisibleSpace } from "./developer-space-routes.js"
import { byteRangeOf, openOriginal } from "./original-read.js"

const BRANCHES = "/v2/spaces/:space_id/branches"
const BRANCH = `${BRANCHES}/:branch_id`

function spaceIdOf(context: Context<CloudHonoEnv>): string {
  return developerSpaceId(context)
}

function branchIdOf(context: Context<CloudHonoEnv>, engine: Engine, auth: AuthContext, spaceId: string): Promise<string> {
  return resolveBranchRef(engine, auth, spaceId, context.req.param("branch_id") ?? "", "branch_id")
}

/** An object is named by the sha256 of its content, lowercase hex. */
function objectShaOf(context: Context<CloudHonoEnv>): string {
  const sha256 = context.req.param("sha256") ?? ""
  if (!/^[0-9a-f]{64}$/u.test(sha256)) throw new EngineError("validation_error", 422, "object name must be a lowercase hex sha256", "sha256")
  return sha256
}

function idempotencyKey(context: Context<CloudHonoEnv>): string | undefined {
  return context.req.header("idempotency-key")
}

function pageOf<T>(rows: readonly T[], limit: number, cursorOf: (row: T) => string) {
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  return { rows: page, ...(rows.length > limit && last !== undefined ? { next_cursor: cursorOf(last) } : {}) }
}

/**
 * Hono dispatches `HEAD` as `GET`, so one handler serves both. Objects stay readable after the branch is closed: old
 * checkpoints need them to restore.
 */
async function readObject(context: Context<CloudHonoEnv>, engine: Engine, authServices: AuthServices): Promise<Response> {
  const auth = await authenticateCloudRequest(context, authServices)
  requireCapability(auth, "knowledge:read")
  const spaceId = spaceIdOf(context)
  const branchId = await branchIdOf(context, engine, auth, spaceId)
  const sha256 = objectShaOf(context)
  await requireVisibleSpace(engine, auth, spaceId)
  await requireBranch(engine.db, { tenantId: auth.tenant_id, spaceId }, branchId)
  const object = await readBranchObject(engine.db, auth.tenant_id, branchId, sha256)
  if (object === undefined) throw new EngineError("object_not_found", 404, "Object not found", "sha256")
  const etag = `"sha256:${sha256}"`
  const headers = { etag, "mirabase-branch-id": branchId }
  const mediaType = "application/octet-stream"
  await recordAccessEvent(engine.db, auth, { action: "branch.read", resourceKind: "branch", resourceId: branchId, spaceId })
  if (context.req.method === "HEAD") {
    return new Response(null, { headers: { ...headers, "content-type": mediaType, "content-length": String(object.size_bytes) } })
  }
  const rangeHeader = requestedRange(context, etag)
  const opened = await openOriginal(engine, {
    indexState: "indexed", origin: captureOriginOf(object), kind: "file", mediaType, fileName: sha256, declaredLength: object.size_bytes,
  }, context.req.raw.signal, overlayObjects(engine, auth), byteRangeOf(rangeHeader))
  return streamResponse(context, { ...opened, mediaType, fileName: sha256 }, headers, rangeHeader)
}

function registerBranchReads(app: Hono<CloudHonoEnv>, engine: Engine, authServices: AuthServices): void {
  app.get(`${BRANCH}/objects/:sha256`, (context) => readObject(context, engine, authServices))
  app.on("HEAD", `${BRANCH}/objects/:sha256`, (context) => readObject(context, engine, authServices))

  app.get(BRANCHES, async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const spaceId = spaceIdOf(context)
    const { limit, cursor } = parseDeveloperPage(context.req.queries())
    await requireVisibleSpace(engine, auth, spaceId)
    await assertBranchesReadable(engine, auth, spaceId, "branch")
    const rows = await listBranches(engine.db, { tenantId: auth.tenant_id, spaceId }, {
      limit: limit + 1, ...(cursor === undefined ? {} : { after: cursor }),
    })
    const { rows: page, next_cursor: next } = pageOf<BranchListRow>(rows, limit, (row) => row.id)
    return context.json({ data: page.map(developerBranch), ...(next === undefined ? {} : { next_cursor: next }) })
  })

  app.get(BRANCH, async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const spaceId = spaceIdOf(context)
    const branchId = await branchIdOf(context, engine, auth, spaceId)
    await requireVisibleSpace(engine, auth, spaceId)
    const scope = { tenantId: auth.tenant_id, spaceId }
    await requireBranch(engine.db, scope, branchId)
    const row = await readBranchWithDrift(engine.db, scope, branchId)
    if (row === undefined) await requireBranch(engine.db, scope, branchId)
    return context.json(developerBranch(row as BranchListRow))
  })

  app.get(`${BRANCH}/checkpoints`, async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const spaceId = spaceIdOf(context)
    const branchId = await branchIdOf(context, engine, auth, spaceId)
    const { limit, cursor } = parseDeveloperPage(context.req.queries())
    await requireVisibleSpace(engine, auth, spaceId)
    await requireBranch(engine.db, { tenantId: auth.tenant_id, spaceId }, branchId)
    const rows = await listCheckpoints(engine.db, auth.tenant_id, branchId, {
      limit: limit + 1, ...(cursor === undefined ? {} : { after: cursor }),
    })
    const { rows: page, next_cursor: next } = pageOf(rows, limit, (row) => row.id)
    return context.json({ data: page.map(developerCheckpoint), ...(next === undefined ? {} : { next_cursor: next }) })
  })

  app.get(`${BRANCH}/diff`, async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const spaceId = spaceIdOf(context)
    const branchId = await branchIdOf(context, engine, auth, spaceId)
    const raw = context.req.queries()
    assertOnlyQuery(raw, ["path", "cursor", "limit"])
    const { path: rawPath, ...pageQuery } = raw
    const { limit, cursor } = parseDeveloperPage(pageQuery)
    const pathText = singleQuery(raw, "path")
    const path = pathText === undefined ? undefined : targetPath(pathText, "path")
    await requireVisibleSpace(engine, auth, spaceId)
    const scope = { tenantId: auth.tenant_id, spaceId }
    const branch = await requireBranch(engine.db, scope, branchId)
    const page = await readBranchDiff(engine, scope, branch, { path, limit, cursor })
    await recordAccessEvent(engine.db, auth, { action: "branch.diff", resourceKind: "branch", resourceId: branchId, spaceId })
    return context.json(page)
  })
}

function registerBranchWrites(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  limiter: DeveloperLimiter,
  limits: DeveloperApiLimits,
): void {
  app.post(BRANCHES, async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:write")
    const spaceId = spaceIdOf(context)
    const input = parseCloudInput(CreateBranchRequestSchema, raw)
    await assertBranchesReadable(engine, auth, spaceId, "branch")
    const branch = await withSpaceWriteSlot(limiter, auth, spaceId, () => createBranch(engine, auth, limits, {
      spaceId, name: input.name, from: input.from, checkpointId: input.checkpoint_id, ttlDays: input.ttl_days,
      idempotencyKey: idempotencyKey(context),
    }))
    return context.json(branch, 201)
  })

  app.patch(BRANCH, async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:write")
    const spaceId = spaceIdOf(context)
    const branchId = await branchIdOf(context, engine, auth, spaceId)
    const input = parseCloudInput(UpdateBranchRequestSchema, raw)
    return context.json(await withSpaceWriteSlot(limiter, auth, spaceId, () => updateBranch(engine, auth, limits, {
      spaceId, branchId, name: input.name, ttlDays: input.ttl_days, idempotencyKey: idempotencyKey(context),
    })))
  })

  app.delete(BRANCH, async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:write")
    const spaceId = spaceIdOf(context)
    const branchId = await branchIdOf(context, engine, auth, spaceId)
    return context.json(await withSpaceWriteSlot(limiter, auth, spaceId, () => abandonBranch(engine, auth, limits, {
      spaceId, branchId, idempotencyKey: undefined,
    })))
  })

  app.put(`${BRANCH}/objects/:sha256`, async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:write")
    const spaceId = spaceIdOf(context)
    const branchId = await branchIdOf(context, engine, auth, spaceId)
    const sha256 = objectShaOf(context)
    const bytes = await readCloudBytes(context, FILE_PUT_MAX_BYTES)
    if (hashBytes(bytes) !== sha256) throw new EngineError("checksum_mismatch", 422, "the body does not hash to this name", "sha256")
    const object = await withSpaceWriteSlot(limiter, auth, spaceId, () => putBranchObject(engine, auth, limits, { spaceId, branchId, sha256, bytes }))
    return context.json(object, object.created ? 201 : 200)
  })

  app.post(`${BRANCH}/checkpoints`, async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:write")
    const spaceId = spaceIdOf(context)
    const branchId = await branchIdOf(context, engine, auth, spaceId)
    const input = parseCloudInput(CreateCheckpointRequestSchema, raw)
    const checkpoint = await withSpaceWriteSlot(limiter, auth, spaceId, () => createCheckpoint(engine, auth, limits, {
      spaceId, branchId, name: input.name, git: input.git, idempotencyKey: idempotencyKey(context),
    }))
    return context.json(checkpoint, 201)
  })

  app.post(`${BRANCH}/rollback`, async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:write")
    const spaceId = spaceIdOf(context)
    const branchId = await branchIdOf(context, engine, auth, spaceId)
    const { checkpoint_id: checkpointId } = parseCloudInput(RollbackRequestSchema, raw)
    return context.json(await withSpaceWriteSlot(limiter, auth, spaceId, () => rollbackBranch(engine, auth, limits, {
      spaceId, branchId, checkpointId, idempotencyKey: idempotencyKey(context),
    })))
  })

  app.post(`${BRANCH}/merge`, async (context) => {
    const raw = await readCloudJson(context, { content: true })
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:write")
    const spaceId = spaceIdOf(context)
    const branchId = await branchIdOf(context, engine, auth, spaceId)
    const request = parseCloudInput(MergeRequestSchema, raw)
    const { proposal, respondAsync } = parseHandlingPreferences(context.req.header("prefer"))
    const outcome = await withSpaceWriteSlot(limiter, auth, spaceId, () => mergeBranch(engine, auth, limits, {
      spaceId, branchId, request, idempotencyKey: idempotencyKey(context), proposal, respondAsync,
    }))
    if (outcome.kind === "queued") return context.json(outcome.receipt, 202, treeJobHeaders(outcome.receipt.job_id))
    if (outcome.kind === "merged") {
      const applied = outcome.body.proposed_items !== undefined
      return context.json(outcome.body, 200, applied ? { "preference-applied": PROPOSAL_PREFERENCE_APPLIED } : {})
    }
    // The conflict list is in the error body: the caller needs each base, main and branch to decide. Nothing was
    // written, so the idempotency ledger is not touched.
    const { error } = errorBody("merge_conflict", 409, "main changed these paths after the branch based on them", context.get("requestId"))
    return context.json({ error: { ...error, conflicts: outcome.conflicts } }, 409)
  })
}

export function registerDeveloperBranchRoutes(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  lanes: { readonly servesReads: boolean; readonly servesWrites: boolean },
  limiter: DeveloperLimiter,
  limits: DeveloperApiLimits,
): void {
  if (lanes.servesReads) registerBranchReads(app, engine, authServices)
  if (lanes.servesWrites) registerBranchWrites(app, engine, authServices, limiter, limits)
}
