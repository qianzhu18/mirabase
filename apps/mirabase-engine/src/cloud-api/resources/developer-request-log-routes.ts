import type { Hono } from "hono"

import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { recordAccessEvent } from "../../access/access-events.js"
import { TENANT_ADMIN_ROLE } from "../api-key-service.js"
import { requireCapability, type AuthContext, type AuthServices } from "../../access/auth/index.js"
import { parseCloudResourceId } from "../../requests/cloud-resource-input.js"
import { assertNotSpaceBoundKey } from "../delegation-bounds.js"
import { authenticateCloudRequest, type CloudHonoEnv } from "../http.js"
import { parseRequestLogQuery, readRequestLog, readRequestLogs, requestLogRetentionDays } from "../../request-logs/store.js"
import { readRetrievalTrace } from "../request-logs/trace-read.js"
import { traceQueryRetentionDays } from "../../request-logs/trace-retention.js"
import { scopeEngine } from "../../access/tenant-scope.js"

/**
 * Tenant-level observability: request logs and retrieval traces. Stricter than audit, which needs `tenant_admin` and an
 * un-narrowed key but no capability (`audit-routes.ts`): a team Owner or Admin (`tenant_admin`) with a console
 * session, or an un-narrowed key with `knowledge:manage`. Members and narrowed keys
 * cannot read them: the logs contain other callers' requests and the traces other callers' questions.
 */
function assertObservabilityReader(auth: AuthContext, action: string): void {
  assertNotSpaceBoundKey(auth, action)
  requireCapability(auth, "knowledge:manage")
  if (!auth.roles.includes(TENANT_ADMIN_ROLE)) throw new EngineError("forbidden", 403, `Only a tenant admin can ${action}`)
}

export function registerDeveloperRequestLogRoutes(app: Hono<CloudHonoEnv>, engine: Engine, authServices: AuthServices): void {
  const retentionDays = requestLogRetentionDays(engine.env)
  // The sweep reads the value itself; reading it here makes a bad value fail at assembly time, not on the first sweep.
  traceQueryRetentionDays(engine.env)

  app.get("/v2/request-logs", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    assertObservabilityReader(auth, "read request logs")
    const query = parseRequestLogQuery(context.req.queries())
    const scoped = scopeEngine(engine, auth)
    const page = await readRequestLogs(scoped.db, auth.tenant_id, query, retentionDays)
    // Paging is not another read: only the first page is recorded, as for audit.
    if (query.cursor === undefined) await recordAccessEvent(scoped.db, auth, { action: "request_logs.read", resourceKind: "tenant", resourceId: auth.tenant_id })
    return context.json(page)
  })

  app.get("/v2/request-logs/:log_id", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    assertObservabilityReader(auth, "read request logs")
    const id = parseCloudResourceId(context.req.param("log_id"), "log_id")
    const found = await readRequestLog(scopeEngine(engine, auth).db, auth.tenant_id, id, retentionDays)
    if (found === undefined) throw new EngineError("not_found", 404, "Request log not found", "log_id")
    return context.json(found)
  })

  // Managers read every trace of the tenant. Others (member sessions, keys without the manage capability) read only
  // traces they started; anything else is 404. Narrowed keys read none: a trace may hold entries outside their scope.
  app.get("/v2/retrieval/traces/:trace_id", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    assertNotSpaceBoundKey(auth, "read retrieval traces")
    requireCapability(auth, "knowledge:read")
    const manager = auth.roles.includes(TENANT_ADMIN_ROLE) && auth.capabilities.includes("knowledge:manage")
    const id = parseCloudResourceId(context.req.param("trace_id"), "trace_id")
    const scoped = scopeEngine(engine, auth)
    const trace = await readRetrievalTrace(scoped.db, auth.tenant_id, id, { stageTimings: manager })
    if (trace === undefined || (!manager && trace.principal_id !== auth.principal_id)) {
      throw new EngineError("not_found", 404, "Trace not found", "trace_id")
    }
    await recordAccessEvent(scoped.db, auth, { action: "retrieval.trace_read", resourceKind: "recall", resourceId: id })
    return context.json(trace)
  })
}
