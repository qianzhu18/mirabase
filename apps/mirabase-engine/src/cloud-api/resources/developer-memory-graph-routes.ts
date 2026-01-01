import type { Hono } from "hono"
import { answerMasksSecrets } from "../../memory/capability-switches.js"
import { maskedMemoryJson } from "../evidence-masking.js"
import { z } from "zod"

import { recordAccessEvent } from "../../access/access-events.js"
import { requireCapability, type AuthContext, type AuthServices } from "../../access/auth/index.js"
import type { Engine } from "../../engine.js"
import { parseCloudResourceId } from "../../requests/cloud-resource-input.js"
import { assertDelegatedSpaces } from "../delegation-bounds.js"
import { developerSpaceId } from "../developer-default-space.js"
import { authenticateCloudRequest, parseCloudInput, readCloudJson, type CloudHonoEnv } from "../http.js"
import type { DeveloperMemory } from "../memory-governance.js"
import {
  GRAPH_DEFAULT_NODES, GRAPH_MAX_NODES, GRAPH_MAX_START_IDS, PUBLIC_MEMORY_RELATIONS, readMemoryGraph, readRelatedMemories,
  RELATED_DEFAULT_LIMIT, RELATED_MAX_DEPTH, RELATED_MAX_LIMIT, type PublicMemoryRelation, type RelationDirection,
} from "../memory-relations-view.js"
import { readDeveloperMemory, withRevisions } from "../memory-view.js"
import { assertOnlyQuery, queryError, singleQuery, type RawQuery } from "./developer-page.js"
import { requireVisibleSpace } from "./developer-space-routes.js"
import { waitForDeveloperRetrievalLease } from "./retrieval-concurrency.js"

/**
 * Relations between memories (`MIRABASE_MEMORY_LINKING`): `GET /v2/memories/{id}/related` and
 * `POST /v2/spaces/{id}/memory/graph`. Both are reads with no model call; the reads and the visibility rule are in
 * `memory-relations-view.ts`. Registered only when the switch is on.
 *
 * A walk holds one database connection for up to 15 seconds, so both routes take one of the caller's retrieval slots
 * for its duration, the same slots, queue and plan figures as search and context (`waitForDeveloperRetrievalLease`):
 * a key cannot run more walks at once than it can run searches, and walks and searches share the allowance. The slot is
 * taken after authentication and validation, so a refused or malformed request holds none.
 */
const DIRECTIONS: readonly RelationDirection[] = ["out", "in", "both"]

function relationsOf(raw: string | undefined): readonly PublicMemoryRelation[] {
  if (raw === undefined) return PUBLIC_MEMORY_RELATIONS
  const names = raw.split(",").map((name) => name.trim()).filter((name) => name !== "")
  if (names.length === 0) throw queryError(`relation must be one or more of ${PUBLIC_MEMORY_RELATIONS.join(", ")}`, "relation")
  return [...new Set(names.map((name) => {
    const known = PUBLIC_MEMORY_RELATIONS.find((relation) => relation === name)
    if (known === undefined) throw queryError(`relation must be one or more of ${PUBLIC_MEMORY_RELATIONS.join(", ")}`, "relation")
    return known
  }))]
}

function integerQuery(raw: RawQuery, key: string, bounds: { readonly min: number; readonly max: number; readonly fallback: number }): number {
  const value = singleQuery(raw, key)
  if (value === undefined) return bounds.fallback
  const parsed = /^\d{1,4}$/u.test(value) ? Number(value) : Number.NaN
  if (!(parsed >= bounds.min && parsed <= bounds.max)) throw queryError(`${key} must be an integer from ${String(bounds.min)} to ${String(bounds.max)}`, key)
  return parsed
}

function includeEvidence(raw: RawQuery): boolean {
  const include = singleQuery(raw, "include")
  if (include === undefined) return false
  if (include !== "evidence") throw queryError("include must be evidence", "include")
  return true
}

const GraphRequestSchema = z.object({
  start: z.union([
    z.object({ memory_ids: z.array(z.string().min(1).max(512)).min(1).max(GRAPH_MAX_START_IDS) }).strict(),
    z.object({ entity: z.string().trim().min(1).max(200) }).strict(),
  ]),
  relations: z.array(z.enum(PUBLIC_MEMORY_RELATIONS)).min(1).max(PUBLIC_MEMORY_RELATIONS.length).optional(),
  direction: z.enum(["out", "in", "both"]).optional(),
  depth: z.number().int().min(1).max(RELATED_MAX_DEPTH).optional(),
  max_nodes: z.number().int().min(1).max(GRAPH_MAX_NODES).optional(),
  scope: z.enum(["project", "agent"]).optional(),
  include: z.array(z.enum(["evidence"])).max(1).optional(),
}).strict()

export function registerDeveloperMemoryGraphRoutes(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  features: { readonly memoryEvidence: boolean },
): void {
  /** With evidence enabled, a replaced value carries `valid_to` and `replaced_by`, as on `GET /v2/memories/{id}`. */
  const revised = async (auth: AuthContext, memories: readonly DeveloperMemory[]): Promise<readonly DeveloperMemory[]> =>
    features.memoryEvidence ? withRevisions(engine, auth, memories) : memories

  app.get("/v2/memories/:memory_id/related", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const raw = context.req.queries()
    assertOnlyQuery(raw, ["relation", "direction", "depth", "limit", "include"])
    const direction = singleQuery(raw, "direction") ?? "both"
    const known = DIRECTIONS.find((candidate) => candidate === direction)
    if (known === undefined) throw queryError(`direction must be one of ${DIRECTIONS.join(", ")}`, "direction")
    const query = {
      relations: relationsOf(singleQuery(raw, "relation")),
      direction: known,
      depth: integerQuery(raw, "depth", { min: 1, max: RELATED_MAX_DEPTH, fallback: 1 }),
      limit: integerQuery(raw, "limit", { min: 1, max: RELATED_MAX_LIMIT, fallback: RELATED_DEFAULT_LIMIT }),
      evidence: includeEvidence(raw),
    }
    // Invisible and missing are the same 404; an account memory read by a narrowed identity is 403, as on the read by id.
    const memoryId = parseCloudResourceId(context.req.param("memory_id") ?? "", "memory_id")
    const lease = await waitForDeveloperRetrievalLease(engine.env, auth, context.req.raw.signal, context.get("developerPlanLimits"))
    try {
      const memory = await readDeveloperMemory(engine, auth, memoryId)
      const related = await readRelatedMemories(engine, auth, memory, query)
      const memories = await revised(auth, related.data.map((item) => item.memory))
      await recordAccessEvent(engine.db, auth, {
        action: "memory.related.read", resourceKind: "memory", resourceId: memory.id, spaceId: memory.space_id,
      })
      return context.json(maskedMemoryJson({ ...related, data: related.data.map((item, index) => ({ ...item, memory: memories[index] ?? item.memory })) }, answerMasksSecrets(engine.env)))
    } finally {
      lease.release()
    }
  })

  app.post("/v2/spaces/:space_id/memory/graph", async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:read")
    const input = parseCloudInput(GraphRequestSchema, raw)
    const spaceId = developerSpaceId(context)
    assertDelegatedSpaces(auth, [spaceId])
    await requireVisibleSpace(engine, auth, spaceId)
    const lease = await waitForDeveloperRetrievalLease(engine.env, auth, context.req.raw.signal, context.get("developerPlanLimits"))
    try {
      const graph = await readMemoryGraph(engine, auth, {
        spaceId,
        scope: input.scope ?? "project",
        start: "entity" in input.start ? { entity: input.start.entity } : { memoryIds: input.start.memory_ids },
        relations: input.relations ?? PUBLIC_MEMORY_RELATIONS,
        direction: input.direction ?? "both",
        depth: input.depth ?? 1,
        maxNodes: input.max_nodes ?? GRAPH_DEFAULT_NODES,
        evidence: input.include?.includes("evidence") === true,
      })
      await recordAccessEvent(engine.db, auth, { action: "memory.graph.read", resourceKind: "memory", spaceId })
      return context.json(maskedMemoryJson({ ...graph, nodes: await revised(auth, graph.nodes) }, answerMasksSecrets(engine.env)))
    } finally {
      lease.release()
    }
  })
}
