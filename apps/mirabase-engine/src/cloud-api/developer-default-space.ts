import type { Context, MiddlewareHandler } from "hono"

import type { Queryable } from "@mirabase/database"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import type { AuthContext } from "../access/auth/index.js"
import { parseCloudResourceId } from "../requests/cloud-resource-input.js"
import type { CloudHonoEnv } from "./http.js"
import { findSpaceByExternalId, SpaceExternalIdSchema } from "./space-external-id.js"
import { scopeEngine, selectVisibleSpaceIds } from "../access/tenant-scope.js"

/**
 * `/v2/spaces/default/...` lets a caller write without a Space id. Space ids are server-issued `col_` ids, so the word
 * cannot collide with one.
 *
 * Resolution: the caller's own default Space if visible; otherwise the only Space the caller can see. A key narrowed to
 * one Space and an agent that joined one Space therefore need no change. Anything else is a 404: choosing among several
 * Spaces could silently write to the wrong one.
 */
export async function resolveDefaultSpace(queryable: Queryable, auth: AuthContext): Promise<string> {
  const visible = await selectVisibleSpaceIds(queryable, auth)
  const own = await queryable.query<{ readonly id: string }>(
    `SELECT id FROM collections
      WHERE tenant = $1 AND owner_principal_id = $2 AND is_default = TRUE AND id = ANY($3::text[])
      ORDER BY id LIMIT 1`,
    [auth.tenant_id, auth.principal_id, visible],
  )
  const chosen = own.rows[0]?.id ?? (visible.length === 1 ? visible[0] : undefined)
  if (chosen === undefined) throw new EngineError("not_found", 404, "This caller has no default Space; pass a Space id", "space_id")
  return chosen
}

/**
 * `ext:<external_id>` addresses a Space by the caller's own id. Server-issued Space ids start with `col_`, so a prefix
 * with a colon cannot collide with one.
 */
export const SPACE_EXTERNAL_REF_PREFIX = "ext:"

export function externalIdOfSpaceRef(value: string): string | undefined {
  if (!value.startsWith(SPACE_EXTERNAL_REF_PREFIX)) return undefined
  const parsed = SpaceExternalIdSchema.safeParse(value.slice(SPACE_EXTERNAL_REF_PREFIX.length))
  if (!parsed.success) throw new EngineError("validation_error", 422, "ext:<external_id> needs an external_id of 1 to 256 characters", "space_id")
  return parsed.data
}

/** Returns the Space with this `external_id` if the caller can see it. An invisible Space is reported as missing. */
export async function findVisibleSpaceByExternalId(queryable: Queryable, auth: AuthContext, externalId: string): Promise<string | undefined> {
  const id = await findSpaceByExternalId(queryable, auth.tenant_id, externalId)
  if (id === undefined) return undefined
  return (await selectVisibleSpaceIds(queryable, auth)).includes(id) ? id : undefined
}

async function resolveExternalSpace(queryable: Queryable, auth: AuthContext, externalId: string): Promise<string> {
  const id = await findVisibleSpaceByExternalId(queryable, auth, externalId)
  if (id === undefined) throw new EngineError("not_found", 404, "No Space you can see has this external_id; create it with PUT /v2/spaces/ext:<external_id>", "space_id")
  return id
}

/**
 * Resolves a Space reference (the same in a path, query string or body) to a real id: `default` and `ext:<external_id>`
 * are resolved, anything else is returned as is.
 * The caller still validates a returned id and checks its visibility.
 */
export async function resolveSpaceRef(engine: Engine, auth: AuthContext, value: string): Promise<string> {
  if (value === "default") return resolveDefaultSpace(scopeEngine(engine, auth).db, auth)
  const externalId = externalIdOfSpaceRef(value)
  return externalId === undefined ? value : resolveExternalSpace(scopeEngine(engine, auth).db, auth, externalId)
}

/** Returns the decoded Space segment of `/v2/spaces/<segment>/...`, or undefined. */
function spaceSegment(path: string): string | undefined {
  const segment = /^\/v2\/spaces\/([^/]+)/u.exec(path)?.[1]
  if (segment === undefined) return undefined
  try {
    return decodeURIComponent(segment)
  } catch {
    return undefined
  }
}

/**
 * Resolves `default` and `ext:<external_id>` in the path to a real Space, so handlers always see a real id.
 * Runs after rate limiting because it queries the database. Requests without an identity are not resolved (the route
 * returns 401); delegated tokens are left to the route's 403.
 * `PUT /v2/spaces/ext:<external_id>` (create if missing) handles the segment itself.
 */
export function developerDefaultSpace(engine: Engine): MiddlewareHandler<CloudHonoEnv> {
  return async (context, next) => {
    const auth = context.get("cloudAuth")
    const segment = spaceSegment(context.req.path)
    if (auth !== undefined && auth.delegation === undefined && segment !== undefined) {
      if (segment === "default") {
        context.set("defaultSpaceId", await resolveDefaultSpace(scopeEngine(engine, auth).db, auth))
      } else if (segment.startsWith(SPACE_EXTERNAL_REF_PREFIX) && !isEnsureSpaceRequest(context.req.method, context.req.path)) {
        const externalId = externalIdOfSpaceRef(segment)
        if (externalId !== undefined) context.set("defaultSpaceId", await resolveExternalSpace(scopeEngine(engine, auth).db, auth, externalId))
      }
    }
    await next()
  }
}

function isEnsureSpaceRequest(method: string, path: string): boolean {
  return method === "PUT" && /^\/v2\/spaces\/[^/]+\/?$/u.test(path)
}

/**
 * Resolves the Space in a query string (`?space_id=`). `default` means the same as in a path; otherwise
 * `?space_id=default` would match no Space and a list would return an empty page instead of an error.
 */
export async function querySpaceId(engine: Engine, auth: AuthContext, value: string): Promise<string> {
  const resolved = await resolveSpaceRef(engine, auth, value)
  return resolved === value ? parseCloudResourceId(value, "space_id") : resolved
}

/** Returns the Space of the path. The middleware above has already resolved `default` to a real id. */
export function developerSpaceId(context: Context<CloudHonoEnv>): string {
  return context.get("defaultSpaceId") ?? parseCloudResourceId(context.req.param("space_id") ?? "", "space_id")
}
