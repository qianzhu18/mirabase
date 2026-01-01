import type { Context, Hono } from "hono"

import { requireCapability, type AuthServices } from "../../access/auth/index.js"
import type { Engine } from "../../engine.js"
import { entryNotFound } from "../../entries/entry-store.js"
import { parseCloudResourceId } from "../../requests/cloud-resource-input.js"
import { developerSpaceId } from "../developer-default-space.js"
import { authenticateCloudRequest, type CloudHonoEnv } from "../http.js"
import { readSourceDossier, USAGE_DEFAULT_DAYS, USAGE_MAX_DAYS } from "../source-dossier.js"
import { targetPath } from "../tree-operations.js"
import { readDeveloperEntry } from "./developer-entry.js"
import { locateFile } from "./developer-file-routes.js"
import { sessionReadLease } from "./developer-knowledge-routes.js"
import { assertOnlyQuery, queryError, singleQuery, type RawQuery } from "./developer-page.js"

/**
 * The source dossier (`source-dossier.ts`), registered with the knowledge layer (`MIRABASE_KNOWLEDGE_MAP` on and a
 * read lane). One contract, two ways to name the source: by id, with the visibility of `GET /v2/entries/{id}`; by path,
 * resolved exactly as `GET files` and the File Card resolve it. `knowledge:read`; not open to keys with a metadata scope
 * (not in `METADATA_SCOPE_ROUTES`). `branch` and unknown parameters 422.
 *
 * By id it is also a console session route, with the session principal's own
 * visibility and attribution rule (an Owner or Admin session reads the request log, so it sees every caller's usage, as
 * a `tenant_admin` key does). Under a session it counts against the plan's API read rate (`isSessionPlanRead`) and
 */

function daysOf(raw: RawQuery): number {
  const value = singleQuery(raw, "days")
  if (value === undefined) return USAGE_DEFAULT_DAYS
  const parsed = /^\d{1,2}$/u.test(value) ? Number(value) : Number.NaN
  if (!(parsed >= 1 && parsed <= USAGE_MAX_DAYS)) throw queryError(`days must be an integer from 1 to ${String(USAGE_MAX_DAYS)}`, "days")
  return parsed
}

function rejectBranch(raw: RawQuery): void {
  if (raw["branch"] !== undefined) throw queryError("a branch has no processed content; the dossier describes main", "branch")
}

function requiredPath(raw: RawQuery): ReturnType<typeof targetPath> {
  const value = singleQuery(raw, "path")
  if (value === undefined || value === "") throw queryError("path is required", "path")
  return targetPath(value, "path")
}

export function registerDeveloperDossierRoutes(app: Hono<CloudHonoEnv>, engine: Engine, authServices: AuthServices): void {
  app.get("/v2/entries/:entry_id/dossier", async (context: Context<CloudHonoEnv>) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const raw = context.req.queries()
    rejectBranch(raw)
    assertOnlyQuery(raw, ["days"])
    const days = daysOf(raw)
    const entryId = parseCloudResourceId(context.req.param("entry_id") ?? "", "entry_id")
    const entry = await readDeveloperEntry(engine.db, auth, entryId, { summary: true })
    // Invisible and missing are the same 404 (`entryNotFound` of the entry routes).
    if (entry === undefined) throw entryNotFound()
    const lease = await sessionReadLease(context, engine, auth)
    try {
      return context.json(await readSourceDossier(engine, auth, entry, { days }))
    } finally {
      lease?.release()
    }
  })

  app.get("/v2/spaces/:space_id/files/dossier", async (context: Context<CloudHonoEnv>) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const raw = context.req.queries()
    rejectBranch(raw)
    assertOnlyQuery(raw, ["path", "days"])
    const days = daysOf(raw)
    const entry = await locateFile(engine, auth, developerSpaceId(context), requiredPath(raw), { summary: true })
    return context.json(await readSourceDossier(engine, auth, entry, { days }))
  })
}
