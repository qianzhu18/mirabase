import { createHash } from "node:crypto"

import type { Hono } from "hono"

import { recordAccessEvent } from "../../access/access-events.js"
import { requireCapability, type AuthServices } from "../../access/auth/index.js"
import type { Engine } from "../../engine.js"
import { answerMasksSecrets } from "../../memory/capability-switches.js"
import { parseCloudResourceId } from "../../requests/cloud-resource-input.js"
import { assertDelegatedSpaces } from "../delegation-bounds.js"
import { developerSpaceId } from "../developer-default-space.js"
import { maskedMemoryJson } from "../evidence-masking.js"
import { authenticateCloudRequest, type CloudHonoEnv } from "../http.js"
import { ENTITIES_DEFAULT_LIMIT, ENTITIES_MAX_LIMIT, listKnowledgeEntities, readKnowledgeEntity } from "../knowledge-entities.js"
import { sessionReadLease } from "./developer-knowledge-routes.js"
import { assertOnlyQuery, queryError, singleQuery, type RawQuery } from "./developer-page.js"
import { requireVisibleSpace } from "./developer-space-routes.js"

/**
 * The two entity reads of the knowledge layer (`MIRABASE_KNOWLEDGE_MAP`, spec feature `knowledge-map`, owner
 * 2026-12-04): the entities of a Space and one entity with its facts. Reads only; no model call, no write except the
 * access event. Open to a console session and to a key with a metadata scope; every value passes the fact predicate
 * first (`knowledge-entities.ts`). Under a console session the list takes a retrieval slot, like the map: it covers
 * the whole Space.
 */

function limitOf(raw: RawQuery): number {
  const value = singleQuery(raw, "limit")
  if (value === undefined) return ENTITIES_DEFAULT_LIMIT
  const parsed = /^\d{1,3}$/u.test(value) ? Number(value) : Number.NaN
  if (!(parsed >= 1 && parsed <= ENTITIES_MAX_LIMIT)) throw queryError(`limit must be an integer from 1 to ${String(ENTITIES_MAX_LIMIT)}`, "limit")
  return parsed
}

/** Offset cursor bound to what it pages (`ke1.<offset>.<digest>`), so a cursor of another list is refused. */
function digestOf(parts: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 12)
}

function offsetOf(raw: RawQuery, digest: string): number {
  const cursor = singleQuery(raw, "cursor")
  if (cursor === undefined) return 0
  const match = /^ke1\.(\d{1,5})\.([0-9a-f]{12})$/u.exec(cursor)
  if (match === null || match[2] !== digest) throw queryError("cursor does not belong to this list", "cursor")
  return Number(match[1])
}

function page<T>(items: readonly T[], offset: number, limit: number, digest: string): { readonly data: readonly T[]; readonly next_cursor?: string } {
  const end = offset + limit
  return { data: items.slice(offset, end), ...(end < items.length ? { next_cursor: `ke1.${String(end)}.${digest}` } : {}) }
}

export function registerDeveloperKnowledgeEntityRoutes(app: Hono<CloudHonoEnv>, engine: Engine, authServices: AuthServices): void {
  // Names, fact text and quotes leave the process with credentials masked, as the other knowledge reads do.
  const masked = <T>(body: T): T => maskedMemoryJson(body, answerMasksSecrets(engine.env))

  app.get("/v2/spaces/:space_id/knowledge/entities", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const raw = context.req.queries()
    assertOnlyQuery(raw, ["limit", "cursor"])
    const limit = limitOf(raw)
    const spaceId = developerSpaceId(context)
    assertDelegatedSpaces(auth, [spaceId])
    await requireVisibleSpace(engine, auth, spaceId)
    const digest = digestOf(["entities", spaceId])
    const offset = offsetOf(raw, digest)
    const lease = await sessionReadLease(context, engine, auth)
    let listed: Awaited<ReturnType<typeof listKnowledgeEntities>>
    try {
      listed = await listKnowledgeEntities(engine, auth, spaceId)
    } finally {
      lease?.release()
    }
    await recordAccessEvent(engine.db, auth, { action: "knowledge.entities.read", resourceKind: "space", resourceId: spaceId, spaceId })
    return context.json(masked({ space_id: spaceId, ...page(listed.entities, offset, limit, digest), ...(listed.capped ? { capped: true } : {}) }))
  })

  app.get("/v2/knowledge/entities/:entity_id", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const raw = context.req.queries()
    assertOnlyQuery(raw, ["space_id", "limit", "cursor"])
    const limit = limitOf(raw)
    const entityId = parseCloudResourceId(context.req.param("entity_id") ?? "", "entity_id")
    const requested = singleQuery(raw, "space_id")
    if (requested !== undefined) {
      assertDelegatedSpaces(auth, [requested])
      await requireVisibleSpace(engine, auth, requested)
    }
    const digest = digestOf(["entity", entityId, requested ?? ""])
    const offset = offsetOf(raw, digest)
    const { entity, facts } = await readKnowledgeEntity(engine, auth, entityId, requested)
    await recordAccessEvent(engine.db, auth, {
      action: "knowledge.entity.read", resourceKind: "entity", resourceId: entityId, ...(requested === undefined ? {} : { spaceId: requested }),
    })
    const { data, next_cursor: next } = page(facts, offset, limit, digest)
    return context.json(masked({ ...entity, facts: data, ...(next === undefined ? {} : { next_cursor: next }) }))
  })
}
