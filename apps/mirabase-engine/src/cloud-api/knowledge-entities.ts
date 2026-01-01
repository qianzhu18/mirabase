import type { Queryable } from "@mirabase/database"

import type { AuthContext } from "../access/auth/index.js"
import { scopeEngine } from "../access/tenant-scope.js"
import { FACT_ENTITY_TYPE } from "../consolidation/fact-entities.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { KNOWLEDGE_COUNT_CAP } from "../knowledge/model.js"
import { utcTimestampText } from "../lifecycle/llm-usage-events.js"
import { readEntryPaths } from "../paths/resolve.js"
import { bounded } from "./knowledge-view.js"
import { visibleFactRowsSql } from "./memory-view.js"

/**
 * Entities of the knowledge layer.
 * Nothing new is stored: distillation already registers the subject and object of every typed fact as an entity
 * (`consolidation/fact-entities.ts`): `canonical_entities` one row per tenant, type and normalized name, and
 * `entity_mentions` anchoring the name to the observations that are the evidence of the fact's open claim. These two
 * reads walk fact → open typed claim → evidence → mention → entity.
 *
 * Visibility comes only from `visibleFactRowsSql`, the predicate of `GET /v2/memories/{id}` (Space membership and
 * Space-bound keys, read roots, metadata scope, private agent memory). The entity tables are tenant wide, so nothing is
 * read from them except through a fact that passed it: an entity is listed only when the caller can read one of its
 * facts; its name is a spelling taken from those facts' mentions (not `display_name`, which is the first spelling seen in
 * the whole tenant); `fact_count`, `first_seen_at` and `last_seen_at` are computed over those facts alone. An entity with
 * no readable fact is 404, the same answer as an id that never existed.
 *
 * Facts counted: distilled facts in the project memory, confirmed or candidate (what the knowledge items list), from any
 * source the caller can read. A mention ties a name to an observation, not to a fact, so a fact counts for an entity
 * only when the entity's spelling is the subject or the object of the fact's own claim (two facts citing the same
 * observation do not borrow each other's names).
 *
 * `kind`: the extractor does not classify entities, so every one is registered as `term` (`FACT_ENTITY_TYPE`), and
 * `kind` is absent; another type, when a later extractor writes one, is reported as is.
 */

export const ENTITIES_DEFAULT_LIMIT = 20
export const ENTITIES_MAX_LIMIT = 100
/** Facts of one entity considered for the detail read, before visibility. */
export const ENTITY_FACT_SCAN = 5_000

const ENTITY_ID = /^ent_[0-9a-f]{32}$/u

export type KnowledgeEntity = {
  readonly id: string
  readonly name: string
  readonly kind?: string
  readonly fact_count: number
  readonly first_seen_at?: string
  readonly last_seen_at?: string
}

export type KnowledgeEntityFact = {
  readonly memory_id: string
  readonly space_id: string
  readonly text: string
  readonly kind: string
  readonly status: string
  readonly quote?: string
  readonly source: { readonly entry_id: string; readonly path?: string }
  readonly first_seen_at?: string
  readonly last_seen_at?: string
}

export function entityNotFound(): EngineError {
  return new EngineError("not_found", 404, "Entity not found", "entity_id")
}

/** Rows counted: what the knowledge items list as facts. Applied to the output of `visibleFactRowsSql`. */
const COUNTED = "vis.scope = 'project' AND vis.status IN ('confirmed', 'candidate')"

/** The join from a visible fact `vis` to the entities its own open typed claim names, with the observation's time. */
function mentionJoin(tenant: string): string {
  return `JOIN claims AS c ON c.tenant = ${tenant} AND c.source_fact_id = vis.id AND c.recorded_to IS NULL AND c.typing = 'typed'
       JOIN claim_evidence AS ce ON ce.tenant = c.tenant AND ce.claim_id = c.id
       JOIN entity_mentions AS m ON m.tenant = ce.tenant AND m.observation_id = ce.observation_id
        AND m.surface_text IN (c.predicate ->> 'subject', c.predicate ->> 'object')
       JOIN canonical_entities AS en ON en.tenant = m.tenant AND en.id = m.entity_id
       JOIN observations AS o ON o.tenant = m.tenant AND o.id = m.observation_id`
}

const SEEN = "COALESCE(o.observed_at, o.recorded_at)"

type EntityRow = {
  readonly id: string
  readonly entity_type: string
  readonly name: string
  readonly facts: number
  readonly first_seen: string | null
  readonly last_seen: string | null
}

function entityOf(row: EntityRow): KnowledgeEntity {
  return {
    id: row.id, name: row.name,
    ...(row.entity_type === FACT_ENTITY_TYPE ? {} : { kind: row.entity_type }),
    fact_count: row.facts,
    ...(row.first_seen === null ? {} : { first_seen_at: row.first_seen }),
    ...(row.last_seen === null ? {} : { last_seen_at: row.last_seen }),
  }
}

/** Most facts first, then by name and id, so pages are stable. */
function byFacts(left: KnowledgeEntity, right: KnowledgeEntity): number {
  return right.fact_count - left.fact_count || left.name.localeCompare(right.name) || left.id.localeCompare(right.id)
}

/**
 * Every entity of the Space that the caller reaches through a readable fact, in the order of the list. One statement
 * with the knowledge layer's timeout; at most `KNOWLEDGE_COUNT_CAP` entities are returned, `capped` says there were more.
 */
export async function listKnowledgeEntities(engine: Engine, auth: AuthContext, spaceId: string): Promise<{
  readonly entities: readonly KnowledgeEntity[]
  readonly capped: boolean
}> {
  const params: unknown[] = []
  const visible = visibleFactRowsSql(params, auth, { spaceId })
  const tenant = `$${String(params.push(auth.tenant_id))}`
  const rows = await bounded(engine, auth, async (tx: Queryable) => (await tx.query<EntityRow>(
    `/* knowledge-entities */ SELECT en.id, en.entity_type, min(m.surface_text) AS name, count(DISTINCT vis.id)::int AS facts,
            ${utcTimestampText(`min(${SEEN})`)} AS first_seen, ${utcTimestampText(`max(${SEEN})`)} AS last_seen
       FROM (${visible}) AS vis
       ${mentionJoin(tenant)}
      WHERE ${COUNTED}
      GROUP BY en.id, en.entity_type
      ORDER BY count(DISTINCT vis.id) DESC, min(m.surface_text), en.id
      LIMIT ${String(KNOWLEDGE_COUNT_CAP + 1)}`,
    params,
  )).rows)
  const entities = rows.slice(0, KNOWLEDGE_COUNT_CAP).map(entityOf).toSorted(byFacts)
  return { entities, capped: rows.length > KNOWLEDGE_COUNT_CAP }
}

type FactRow = {
  readonly id: string
  readonly entry_id: string
  readonly space_id: string
  readonly kind: string
  readonly status: string
  readonly text: string
  readonly fact_sources: readonly { readonly rawEventId?: string; readonly quote?: string }[] | null
  readonly entity_type: string
  readonly name: string
  readonly first_seen: string | null
  readonly last_seen: string | null
}

/** The quote of the fact from its own source, as the knowledge items give it. */
function quoteOf(row: Pick<FactRow, "fact_sources" | "entry_id">): string | undefined {
  return (row.fact_sources ?? []).find((source) => source.rawEventId === row.entry_id && typeof source.quote === "string" && source.quote !== "")?.quote
}

/**
 * One entity with the facts the caller can read, newest mention first. `spaceId` narrows to one Space (which the route
 * has checked); without it, every Space the caller can read. Two statements: the candidate facts from the entity's
 * mentions (tenant wide, ids only, never returned), then those facts through `visibleFactRowsSql` with their mentions of
 * this entity, which is where every returned value comes from.
 */
export async function readKnowledgeEntity(engine: Engine, auth: AuthContext, entityId: string, spaceId: string | undefined): Promise<{
  readonly entity: KnowledgeEntity
  readonly facts: readonly KnowledgeEntityFact[]
}> {
  if (!ENTITY_ID.test(entityId)) throw entityNotFound()
  const rows = await bounded(engine, auth, async (tx: Queryable) => {
    const candidates = (await tx.query<{ readonly fact_id: string }>(
      `/* knowledge-entity-candidates */ SELECT DISTINCT c.source_fact_id AS fact_id
         FROM entity_mentions AS m
         JOIN claim_evidence AS ce ON ce.tenant = m.tenant AND ce.observation_id = m.observation_id
         JOIN claims AS c ON c.tenant = ce.tenant AND c.id = ce.claim_id AND c.recorded_to IS NULL AND c.typing = 'typed'
          AND m.surface_text IN (c.predicate ->> 'subject', c.predicate ->> 'object')
        WHERE m.tenant = $1 AND m.entity_id = $2
        ORDER BY c.source_fact_id
        LIMIT ${String(ENTITY_FACT_SCAN)}`,
      [auth.tenant_id, entityId],
    )).rows.map((row) => row.fact_id)
    if (candidates.length === 0) return []
    const params: unknown[] = []
    const visible = visibleFactRowsSql(params, auth, { memoryIds: candidates, ...(spaceId === undefined ? {} : { spaceId }) })
    const tenant = `$${String(params.push(auth.tenant_id))}`
    const entity = `$${String(params.push(entityId))}`
    return (await tx.query<FactRow>(
      `/* knowledge-entity-facts */ SELECT vis.id, vis.entry_id, vis.space_id, vis.kind, vis.status, vis.text, f.sources AS fact_sources,
              en.entity_type, min(m.surface_text) AS name,
              ${utcTimestampText(`min(${SEEN})`)} AS first_seen, ${utcTimestampText(`max(${SEEN})`)} AS last_seen
         FROM (${visible}) AS vis
         JOIN facts AS f ON f.tenant = ${tenant} AND f.id = vis.id
         ${mentionJoin(tenant)}
        WHERE ${COUNTED} AND en.id = ${entity}
        GROUP BY vis.id, vis.entry_id, vis.space_id, vis.kind, vis.status, vis.text, f.sources, en.entity_type`,
      params,
    )).rows
  })
  if (rows.length === 0) throw entityNotFound()
  const paths = await readEntryPaths(scopeEngine(engine, auth).db, auth.tenant_id, [...new Set(rows.map((row) => row.entry_id))])
  const facts = rows.map((row): KnowledgeEntityFact => {
    const quote = quoteOf(row)
    const path = paths.get(row.entry_id)?.path
    return {
      memory_id: row.id, space_id: row.space_id, text: row.text, kind: row.kind, status: row.status,
      ...(quote === undefined ? {} : { quote }),
      source: { entry_id: row.entry_id, ...(path === undefined ? {} : { path }) },
      ...(row.first_seen === null ? {} : { first_seen_at: row.first_seen }),
      ...(row.last_seen === null ? {} : { last_seen_at: row.last_seen }),
    }
  }).toSorted((left, right) => (right.last_seen_at ?? "").localeCompare(left.last_seen_at ?? "") || left.memory_id.localeCompare(right.memory_id))
  const seen = rows.flatMap((row) => [row.first_seen, row.last_seen]).filter((at): at is string => at !== null).toSorted()
  const first = rows[0]!
  const entity = entityOf({
    id: entityId, entity_type: first.entity_type,
    name: rows.map((row) => row.name).toSorted()[0] ?? first.name,
    facts: rows.length, first_seen: seen[0] ?? null, last_seen: seen.at(-1) ?? null,
  })
  return { entity, facts }
}
