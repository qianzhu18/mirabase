import type { Hono } from "hono"

import type { DeveloperApiLimits } from "../../developer-api/config.js"
import type { Engine } from "../../engine.js"
import { requireCapability, type AuthServices } from "../../access/auth/index.js"
import { developerSpaceId } from "../developer-default-space.js"
import { withSpaceWriteSlot, type DeveloperLimiter } from "../developer-limits.js"
import { ingestSource, IngestRequestSchema } from "../entry-ingest.js"
import { authenticateCloudRequest, parseCloudInput, readCloudJson, type CloudHonoEnv } from "../http.js"
import { forAudience } from "../memory-processing.js"
import { MCP_TRANSPORT_HEADER } from "../mcp/client-identity.js"
import { readMemoryChanges } from "../memory-changes.js"
import { applyPreferWait, applyPreferWaitMemories, parsePreferences } from "../prefer-wait.js"
import { withWriteStatus } from "../write-status-response.js"

export function registerDeveloperIngestRoutes(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  limiter: DeveloperLimiter,
  limits: DeveloperApiLimits,
): void {
  app.post("/v2/spaces/:space_id/ingest", async (context) => {
    const raw = await readCloudJson(context, { content: true })
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:write")
    const spaceId = developerSpaceId(context)
    const request = parseCloudInput(IngestRequestSchema, raw)
    const { wait: seconds, waitFor } = parsePreferences(context.req.header("prefer"))
    const receipt = await withSpaceWriteSlot(limiter, auth, spaceId, () => ingestSource(engine, auth, limits, {
      spaceId, request, idempotencyKey: context.req.header("idempotency-key"),
      viaMcp: context.req.header(MCP_TRANSPORT_HEADER) === "mcp",
    }))
    const signal = context.req.raw.signal
    // `for=memories` on a batch that will be distilled: wait for the memories and return what changed. A replayed
    // receipt still says `pending`, so a retry of the same key waits and reads the same way.
    // A batch that will not be distilled (`skipped`) has nothing to wait for and answers at once.
    // Only a conversation batch waits for its memories: a text or URL carries `memory` too since texts and pages are
    // document memory, but `for=memories` there keeps its documented meaning (an ordinary wait).
    if (waitFor === "memories" && seconds !== undefined && receipt.memory !== undefined && request.kind === "conversation") {
      const waited = await applyPreferWaitMemories({
        engine, auth, spaceId, entryId: receipt.entry_id, versionId: receipt.version_id, signal,
        seconds: receipt.memory.state === "pending" ? seconds : 0,
      })
      const memory = waited.memory === undefined || receipt.memory.state !== "pending" ? receipt.memory : forAudience(waited.memory, auth)
      const changes = waited.memory?.state !== "ready" ? undefined
        : await readMemoryChanges(engine, auth, receipt.entry_id)
      const body = await withWriteStatus(engine, auth, { ...receipt, memory, ...(changes === undefined ? {} : { memory_changes: changes }) })
      return context.json(body, 202, { location: "/v2/jobs/" + receipt.job_id, ...waited.headers, ...(waited.memory === undefined ? {} : { "preference-applied": `wait=${String(seconds)}; for=memories` }) })
    }
    const waited = await applyPreferWait({
      engine, auth, spaceId, entryId: receipt.entry_id, versionId: receipt.version_id, seconds, waitFor, signal,
    })
    const state = waited.entry?.knowledge.state ?? receipt.knowledge.state
    // `status`: the current processing state of this version, read on each response and not stored in the idempotency
    // ledger.
    const written = await withWriteStatus(engine, auth, { ...receipt, knowledge: { state } })
    // The receipt's `memory` is what was known at write time; `status.memory` is read now. One response says one thing
    //.
    const current = written.status?.memory
    const body = current !== undefined && written.memory !== undefined ? { ...written, memory: current } : written
    return context.json(body, 202, { location: "/v2/jobs/" + receipt.job_id, ...waited.headers })
  })
}
