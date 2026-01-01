import type { Hono } from "hono"

import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { CREATED_AT_TEXT, decodeUsageCursor, encodeUsageCursor } from "../../lifecycle/llm-usage-events.js"
import { auditGovernanceAttempt, recordAccessEvent } from "../../access/access-events.js"
import { TENANT_ADMIN_ROLE } from "../api-key-service.js"
import type { AuthContext, AuthServices } from "../../access/auth/index.js"
import { parseCloudResourceId } from "../../requests/cloud-resource-input.js"
import { unknownQueryParameter } from "../../requests/unknown-query.js"
import { assertNotSpaceBoundKey } from "../delegation-bounds.js"
import { resolveDefaultSpace } from "../developer-default-space.js"
import { authenticateCloudRequest, type CloudHonoEnv } from "../http.js"
import { scopeEngine } from "../../access/tenant-scope.js"

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 100
const QUERY_KEYS = new Set(["cursor", "limit", "space_id", "key_id", "actor_id"])

type AuditQuery = {
  readonly limit: number
  readonly cursor?: { readonly createdAt: string; readonly id: string }
  readonly spaceId?: string
  readonly keyId?: string
  readonly actorId?: string
}

type AuditRow = {
  readonly id: string
  readonly action: string
  readonly outcome: string
  readonly principal_id: string
  readonly key_id: string | null
  readonly space_id: string | null
  readonly resource_kind: string
  readonly resource_id: string | null
  readonly version_id: string | null
  readonly request_id: string | null
  readonly client: string | null
  readonly client_name: string | null
  readonly client_version: string | null
  readonly created_text: string
}

function invalidQuery(message: string, field: string): EngineError {
  return new EngineError("validation_error", 422, message, field)
}

function parseCursor(raw: string): NonNullable<AuditQuery["cursor"]> {
  try {
    return decodeUsageCursor(raw)
  } catch (error) {
    if (error instanceof EngineError) throw invalidQuery("cursor is not a cursor this service issued", "cursor")
    throw error
  }
}

function parseLimit(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_LIMIT
  const limit = /^\d{1,3}$/.test(raw) ? Number(raw) : 0
  if (limit < 1 || limit > MAX_LIMIT) throw invalidQuery(`limit must be an integer between 1 and ${MAX_LIMIT}`, "limit")
  return limit
}

function parseAuditQuery(raw: Readonly<Record<string, readonly string[]>>): AuditQuery {
  for (const [key, values] of Object.entries(raw)) {
    if (!QUERY_KEYS.has(key)) throw unknownQueryParameter(key, QUERY_KEYS)
    if (values.length !== 1) throw invalidQuery("query parameter must be specified once", key)
  }
  const cursor = raw["cursor"]?.[0]
  const spaceId = raw["space_id"]?.[0]
  const keyId = raw["key_id"]?.[0]
  const actorId = raw["actor_id"]?.[0]
  return {
    limit: parseLimit(raw["limit"]?.[0]),
    ...(cursor === undefined ? {} : { cursor: parseCursor(cursor) }),
    ...(spaceId === undefined ? {} : { spaceId: parseCloudResourceId(spaceId, "space_id") }),
    ...(keyId === undefined ? {} : { keyId: parseCloudResourceId(keyId, "key_id") }),
    ...(actorId === undefined ? {} : { actorId: parseCloudResourceId(actorId, "actor_id") }),
  }
}

function assertAuditReader(auth: AuthContext): void {
  // The audit log is tenant-level; it cannot be narrowed to a Space.
  assertNotSpaceBoundKey(auth, "read the audit log")
  if (!auth.roles.includes(TENANT_ADMIN_ROLE)) {
    throw new EngineError("forbidden", 403, "Only a tenant admin can read the audit log")
  }
}

/**
 * Absent fields are omitted, matching the optional fields of the spec. `created_at` is the PostgreSQL microsecond text
 * unchanged.
 */
function auditEvent(row: AuditRow) {
  return {
    id: row.id,
    action: row.action,
    outcome: row.outcome,
    principal_id: row.principal_id,
    resource_kind: row.resource_kind,
    ...(row.key_id === null ? {} : { key_id: row.key_id }),
    ...(row.space_id === null ? {} : { space_id: row.space_id }),
    ...(row.resource_id === null ? {} : { resource_id: row.resource_id }),
    ...(row.version_id === null ? {} : { version_id: row.version_id }),
    ...(row.request_id === null ? {} : { request_id: row.request_id }),
    // The client that made the request (recorded since migration 0140).
    ...(row.client === null ? {} : { client: row.client }),
    ...(row.client_name === null ? {} : { client_name: row.client_name }),
    ...(row.client_version === null ? {} : { client_version: row.client_version }),
    created_at: row.created_text,
  }
}

async function readAuditPage(engine: Engine, auth: AuthContext, query: AuditQuery) {
  const params: unknown[] = [auth.tenant_id]
  const clauses = ["tenant = $1"]
  if (query.spaceId !== undefined) clauses.push(`space_id = $${params.push(query.spaceId)}`)
  if (query.keyId !== undefined) {
    // Actions made with this key plus governance actions others took on it.
    const keyId = `$${params.push(query.keyId)}`
    clauses.push(`(key_id = ${keyId} OR (resource_kind = 'api_key' AND resource_id = ${keyId}))`)
  }
  if (query.actorId !== undefined) clauses.push(`principal_id = $${params.push(query.actorId)}`)
  if (query.cursor !== undefined) {
    clauses.push(`(created_at, id) < ($${params.push(query.cursor.createdAt)}::timestamptz, $${params.push(query.cursor.id)})`)
  }
  // The alias is not `created_at`: ORDER BY prefers output columns, which would sort text and skip the index.
  const rows = (await engine.db.query<AuditRow>(
    `SELECT id, action, outcome, principal_id, key_id, space_id, resource_kind, resource_id, version_id,
            request_id, client, client_name, client_version, ${CREATED_AT_TEXT} AS created_text
       FROM access_events
      WHERE ${clauses.join(" AND ")}
      ORDER BY created_at DESC, id DESC
      LIMIT $${params.push(query.limit + 1)}`,
    params,
  )).rows
  const page = rows.slice(0, query.limit)
  const last = page.at(-1)
  return {
    data: page.map(auditEvent),
    ...(rows.length > query.limit && last !== undefined
      ? { next_cursor: encodeUsageCursor(last.created_text, last.id) }
      : {}),
  }
}

/**
 * The query parameter is `actor_id`: `principal_id` is an identity field and `assertNoAuthContextOverrides` rejects it
 * in a query string.
 */
export function registerAuditReadRoutes(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
): void {
  app.get("/v2/audit/events", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    const scoped = scopeEngine(engine, auth)
    const attempt = { action: "audit.read", resourceKind: "tenant", resourceId: auth.tenant_id } as const
    await auditGovernanceAttempt(scoped, auth, attempt, async () => assertAuditReader(auth))
    const parsed = parseAuditQuery(context.req.queries())
    // `default` is accepted here as in paths and other query parameters (`DevSpace.id` in `spaces.tsp`); filtering on
    // the literal would silently match nothing.
    const query = parsed.spaceId === "default" ? { ...parsed, spaceId: await resolveDefaultSpace(scoped.db, auth) } : parsed
    const page = await readAuditPage(scoped, auth, query)
    // Paging is not another audit read: only the first page is recorded, as for export.
    if (query.cursor === undefined) await recordAccessEvent(scoped.db, auth, attempt)
    return context.json(page)
  })
}
