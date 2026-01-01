import type { Hono } from "hono"

import type { DeveloperApiLimits } from "../../developer-api/config.js"
import type { Engine } from "../../engine.js"
import { requireCapability, type AuthServices } from "../../access/auth/index.js"
import { developerSpaceId } from "../developer-default-space.js"
import { createTaskRecordLimiter, withSpaceWriteSlot, type DeveloperLimiter } from "../developer-limits.js"
import { isProposal } from "../file-write.js"
import { EngineError } from "../../engine-error.js"
import { authenticateCloudRequest, parseCloudInput, readCloudJson, type CloudHonoEnv } from "../http.js"
import { recordTaskTrace, TaskTraceRequestSchema } from "../task-record.js"
import { versionEtag } from "./developer-entry.js"

/**
 * Routes of the experience layer, phase 0. Registered only with `MIRABASE_EXPERIENCE=on` (spec feature `experience`,
 * reconciled as `cloud_developer_experience`), on the write lane.
 */
export function registerDeveloperTaskRoutes(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  limiter: DeveloperLimiter,
  limits: DeveloperApiLimits,
): void {
  const taskRecords = createTaskRecordLimiter()
  app.post("/v2/spaces/:space_id/tasks", async (context) => {
    // The schema bounds a trace at about 1 MB (500 calls with a command or a path each), above the small-body limit.
    const raw = await readCloudJson(context, { content: true })
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:write")
    const spaceId = developerSpaceId(context)
    const request = parseCloudInput(TaskTraceRequestSchema, raw)
    // 200 records per key and 1,000 per tenant per hour (`developer-limits.ts`), taken after the request is known to be
    // well-formed and before anything reads the Space. They are not per Space, so a 429 says nothing about a Space the
    // key cannot see. A request refused for access or a busy Space (403, 404, 409, the write slot's 429) gives its place
    // back. One refused for its content after the work was done (413 `payload_too_large`, a 422 from the record) keeps
    // it: a trace is resolved and rendered before its size is known, and a caller resending the same oversized trace
    // must spend its allowance doing so (review 1201 m2).
    const giveBack = taskRecords.take(auth)
    // Resolving touched files reads the Space; it runs inside the slot so a busy Space answers before any of it.
    const receipt = await withSpaceWriteSlot(limiter, auth, spaceId, () => recordTaskTrace(engine, auth, limits, {
      spaceId, request, idempotencyKey: context.req.header("idempotency-key"),
    })).catch((error: unknown) => {
      if (!(error instanceof EngineError && (error.status === 413 || error.status === 422))) giveBack()
      throw error
    })
    const { write } = receipt
    // A new path has no owner to propose to, so the write is never turned into a proposal.
    if (isProposal(write)) throw new Error("a task record cannot be a proposal")
    return context.json({
      task_id: receipt.task_id,
      path: receipt.path,
      entry_id: write.entry.id,
      version_id: write.version_id,
      steps: receipt.steps,
      dead_ends_removed: receipt.dead_ends_removed,
      files_touched: receipt.files_touched,
      files_resolved: receipt.files_resolved,
      secrets_redacted: receipt.secrets_redacted,
      outcome: receipt.outcome,
    }, 201, { etag: versionEtag(write.version_id) })
  })
}
