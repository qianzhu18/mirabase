import type { Queryable } from "@mirabase/database"

import type { AuthContext } from "../access/auth/index.js"
import { scopeEngine } from "../access/tenant-scope.js"
import { ATTRIBUTE_REVISION_RULE } from "../consolidation/claim-links.js"
import { DISTILLED_FACT_ID_PREFIX } from "../consolidation/entry-distillation.js"
import { normalizeEntityName } from "../consolidation/entity-identity.js"
import { factDigestSql } from "../dreaming/marks.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { utcTimestampText } from "../lifecycle/llm-usage-events.js"
import { EMPTY_QUOTE_HASH } from "../memory/provenance.js"
import {
  SUPERSEDED_CANDIDATE_STATE_PREFIX, SUPERSEDED_STATE_PREFIX, type DeveloperMemory,
} from "./memory-governance.js"
import { developerMemoryOfRow, visibleFactRowsSql, type VisibleFactRow } from "./memory-view.js"

/**
 * One read for the relations between memories, and a bounded walk along them. No model call, no write, no table of its
 * own: an edge is read from where it already lives and is valid only while both of its ends are memories the caller can
 * read now.
 *
 * | relation      | read from                                                              | origin   |
 * |---------------|------------------------------------------------------------------------|----------|
 * | `updates`     | attribute revision edges (`claim_links`, newer value → older value)     | `rule`   |
 * | `updates`     | supersedes applied by an approved dream (`memory_fact_links`)           | `dream`  |
 * | `merged_from` | merges applied by an approved dream (`memory_fact_links`, kept → merged) | `dream`  |
 * | `supports`    | two memories resting on the same located quote of one entry             | `rule`   |
 *
 * `memory_relations` is not read. Its `forgets` rows link a request to forget to what it retired, its dream rows are
 * the supersedes above, and nothing writes `extends`, `derives` or `contradicts` yet. Those must not be read by id
 * alone: distillation reuses the id of a fact for new content, and the table records no digest of what the two ends
 * said. The writer that adds them adds that check with its columns.
 *
 * Lifecycle needs no hook. The same-quote edge is computed from `live` provenance rows, so it follows every set
 * operation on them (`memory/provenance.ts`): a new version without the quote, a trash, a purge or a forget removes
 * the row and with it the edge. The stored edges are joined to both memories at read time, so an end that was retired,
 * trashed, withdrawn by a request to forget or erased takes the edge out of every answer, and an end that comes back
 * (restore, undo) brings it back. Dream edges are additionally checked like `mergeLinkStepSql`: the closed fact is
 * still the row that approval closed and both contents equal the digests recorded then, because distillation reuses
 * ids.
 *
 * Visibility is the fact branch of `GET /v2/memories/{id}` (`visibleFactRowsSql`), applied at every hop before the
 * next one is taken: the walk never passes through a memory the caller cannot read, so neither an id, a count nor the
 * existence of a path reveals one. An edge also needs both ends in the same Space and cell, which keeps an agent's
 * private memories apart from project memories for callers who can read both.
 */

export const PUBLIC_MEMORY_RELATIONS = ["updates", "extends", "derives", "contradicts", "supports", "merged_from"] as const
export type PublicMemoryRelation = (typeof PUBLIC_MEMORY_RELATIONS)[number]

export const MEMORY_RELATION_ORIGINS = ["rule", "dream"] as const
export type MemoryRelationOrigin = (typeof MEMORY_RELATION_ORIGINS)[number]

export type RelationDirection = "out" | "in" | "both"

export const RELATED_MAX_DEPTH = 3
export const RELATED_DEFAULT_LIMIT = 50
export const RELATED_MAX_LIMIT = 200
export const GRAPH_DEFAULT_NODES = 100
export const GRAPH_MAX_NODES = 500
export const GRAPH_MAX_START_IDS = 50
/**
 * Edges are read in pages of this size, in a fixed order, until a hop is exhausted or `HOP_EDGE_PAGES` pages were
 * read. Edges are counted before visibility is judged, so a hop cut at that bound is not reported: saying "there were
 * more" would tell a caller who sees few of them that others exist.
 */
const HOP_EDGE_PAGE = 2_000
const HOP_EDGE_PAGES = 5
/** Edges returned by one graph read. These are edges between readable memories, so reaching it is reported. */
const GRAPH_MAX_EDGES = 2_000
/** The whole walk, all statements together, in milliseconds. */
const WALK_DEADLINE_MS = 15_000
/** Evidence pointers listed per end of an edge. */
const EVIDENCE_PER_SIDE = 4
/** Statement timeout of each statement of a walk, in milliseconds. */
const WALK_STATEMENT_TIMEOUT_MS = 5_000

type EdgeRow = {
  readonly from_id: string
  readonly to_id: string
  readonly relation: PublicMemoryRelation
  readonly origin: MemoryRelationOrigin
  readonly created_text: string | null
}

type Node = { readonly memory: DeveloperMemory; readonly cell: string; readonly depth: number }

export type RelationEvidence = { readonly memory_id: string; readonly entry_id: string; readonly version_id: string }

export type MemoryEdge = {
  readonly from: string
  readonly to: string
  readonly relation: PublicMemoryRelation
  readonly origin: MemoryRelationOrigin
  readonly created_at?: string
  readonly evidence?: readonly RelationEvidence[]
}

export type RelatedMemory = {
  readonly relation: PublicMemoryRelation
  /** `out`: the nearer memory points at this one. */
  readonly direction: "out" | "in"
  readonly origin: MemoryRelationOrigin
  readonly depth: number
  /** The memory this one was reached from; absent at depth 1, where it is the memory asked about. */
  readonly via?: string
  readonly memory: DeveloperMemory
  readonly created_at?: string
  readonly evidence?: readonly RelationEvidence[]
}

/** The rule name without its version, as `attribute-revision.ts` matches it. */
const ATTRIBUTE_REVISION_RULE_NAME = ATTRIBUTE_REVISION_RULE.split("@")[0] ?? ATTRIBUTE_REVISION_RULE

const DREAM_CLOSED = (alias: string, link: string): string =>
  `${alias}.review_state IN ('${SUPERSEDED_STATE_PREFIX}dream:' || ${link}.dream_run_id, '${SUPERSEDED_CANDIDATE_STATE_PREFIX}dream:' || ${link}.dream_run_id)`

/**
 * One page of the edges with an end among `$2`, of the relations in `$3`, after the key `$4..$7` (NULL for the first
 * page). `$1` is the tenant. Each source is read once per end, so every arm starts from an index on that end.
 * Visibility is not judged here: the caller reads both ends through `visibleFactRowsSql` before it uses an edge.
 */
const REVISION_ARM = (end: "older" | "newer"): string => `
      SELECT newer.source_fact_id AS from_id, older.source_fact_id AS to_id, 'updates' AS relation, 'rule' AS origin, l.recorded_at AS created_at
        FROM claims ${end}
        JOIN claim_links l ON l.tenant = ${end}.tenant AND l.${end === "older" ? "object_claim_id" : "subject_claim_id"} = ${end}.id
        JOIN claims ${end === "older" ? "newer" : "older"}
          ON ${end === "older" ? "newer" : "older"}.tenant = l.tenant
         AND ${end === "older" ? "newer" : "older"}.id = l.${end === "older" ? "subject_claim_id" : "object_claim_id"}
       WHERE ${end}.tenant = $1 AND ${end}.source_fact_id = ANY($2::text[]) AND l.rule = '${ATTRIBUTE_REVISION_RULE_NAME}'
         AND older.recorded_to IS NULL AND newer.recorded_to IS NULL
         AND older.source_fact_id IS NOT NULL AND newer.source_fact_id IS NOT NULL`

const DREAM_ARM = (end: "fact_id" | "target_fact_id"): string => `
      SELECT link.target_fact_id, link.fact_id, CASE WHEN link.kind = 'merge' THEN 'merged_from' ELSE 'updates' END, 'dream', link.created_at
        FROM memory_fact_links link
        JOIN facts closed ON closed.tenant = link.tenant AND closed.id = link.fact_id
        JOIN facts kept ON kept.tenant = link.tenant AND kept.id = link.target_fact_id
       WHERE link.tenant = $1 AND link.${end} = ANY($2::text[])
         AND ${DREAM_CLOSED("closed", "link")}
         AND (link.fact_digest IS NULL OR link.fact_digest = ${factDigestSql("closed")})
         AND (link.target_digest IS NULL OR link.target_digest = ${factDigestSql("kept")})`

const EDGES_SQL = `
  SELECT from_id, to_id, relation, origin, ${utcTimestampText("created_at")} AS created_text
    FROM (
      SELECT from_id, to_id, relation, origin, min(created_at) AS created_at
        FROM (${REVISION_ARM("older")}
          UNION ALL${REVISION_ARM("newer")}
          UNION ALL${DREAM_ARM("fact_id")}
          UNION ALL${DREAM_ARM("target_fact_id")}
          UNION ALL
          SELECT LEAST(a.memory_id, b.memory_id), GREATEST(a.memory_id, b.memory_id), 'supports', 'rule', GREATEST(a.created_at, b.created_at)
            FROM memory_provenance a
            JOIN memory_provenance b
              ON b.tenant = a.tenant AND b.memory_kind = 'fact' AND b.entry_id = a.entry_id AND b.quote_hash = a.quote_hash
             AND b.memory_id <> a.memory_id AND b.origin = 'source' AND b.state = 'live' AND b.byte_start IS NOT NULL
           WHERE a.tenant = $1 AND a.memory_kind = 'fact' AND a.memory_id = ANY($2::text[])
             AND a.origin = 'source' AND a.state = 'live' AND a.byte_start IS NOT NULL AND a.quote_hash <> '${EMPTY_QUOTE_HASH}'
        ) AS edge
       WHERE relation = ANY($3::text[]) AND from_id <> to_id
       GROUP BY from_id, to_id, relation, origin
    ) AS grouped
   WHERE $4::text IS NULL OR (from_id, to_id, relation, origin) > ($4::text, $5::text, $6::text, $7::text)
   ORDER BY from_id, to_id, relation, origin
   LIMIT ${String(HOP_EDGE_PAGE)}`

/** PostgreSQL's code for a statement cancelled by `statement_timeout`. */
const QUERY_CANCELED = "57014"

function walkDeadlineError(): EngineError {
  return new EngineError("deadline_exceeded", 504, "the walk took too long; lower depth or max_nodes, or name fewer relations")
}

type WalkDb = Queryable & { readonly deadlineAtMs: number }

/**
 * Runs the statements of one read on one connection with a statement timeout and an overall deadline; either one
 * ends the request with 504 `deadline_exceeded` instead of a generic failure.
 */
async function withTimeout<T>(engine: Engine, auth: AuthContext, work: (db: WalkDb) => Promise<T>): Promise<T> {
  const deadlineAtMs = Date.now() + WALK_DEADLINE_MS
  try {
    return await scopeEngine(engine, auth).db.transaction(async (tx) => {
      await tx.query(`SET LOCAL statement_timeout = ${String(WALK_STATEMENT_TIMEOUT_MS)}`)
      return work({ query: tx.query.bind(tx), deadlineAtMs } as WalkDb)
    })
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === QUERY_CANCELED) throw walkDeadlineError()
    throw error
  }
}

async function readEdges(db: WalkDb, tenant: string, ids: readonly string[], relations: readonly PublicMemoryRelation[]): Promise<readonly EdgeRow[]> {
  if (ids.length === 0 || relations.length === 0) return []
  const edges: EdgeRow[] = []
  let after: EdgeRow | undefined
  for (let page = 0; page < HOP_EDGE_PAGES; page += 1) {
    if (Date.now() > db.deadlineAtMs) throw walkDeadlineError()
    const rows = (await db.query<EdgeRow>(EDGES_SQL, [
      tenant, [...ids], [...relations], after?.from_id ?? null, after?.to_id ?? null, after?.relation ?? null, after?.origin ?? null,
    ])).rows
    edges.push(...rows)
    after = rows.at(-1)
    if (rows.length < HOP_EDGE_PAGE) break
  }
  return edges
}

/**
 * The facts among `ids` that may stand at an end of an edge for this caller: readable like `GET /v2/memories/{id}` and
 * confirmed or superseded. Candidates and rejected memories take no part: nobody has reviewed them, and a link must
 * not let unreviewed text reach a reader through a memory in effect.
 */
async function readVisibleFacts(db: Queryable, auth: AuthContext, ids: readonly string[], spaceId?: string): Promise<ReadonlyMap<string, VisibleFactRow>> {
  const wanted = [...new Set(ids)].filter((id) => id.startsWith(DISTILLED_FACT_ID_PREFIX))
  if (wanted.length === 0) return new Map()
  const params: unknown[] = []
  const sql = visibleFactRowsSql(params, auth, { memoryIds: wanted, ...(spaceId === undefined ? {} : { spaceId }) })
  const rows = (await db.query<VisibleFactRow>(`${sql} AND status IN ('confirmed', 'superseded')`, params)).rows
  return new Map(rows.map((row) => [row.id, row]))
}

function sameStatement(left: DeveloperMemory, right: DeveloperMemory): boolean {
  return left.text.trim().toLowerCase() === right.text.trim().toLowerCase()
}

type WalkInput = {
  readonly start: readonly VisibleFactRow[]
  readonly relations: readonly PublicMemoryRelation[]
  readonly direction: RelationDirection
  readonly depth: number
  /** Nodes kept at most, the start included. */
  readonly maxNodes: number
  /** Also keeps edges between two nodes found at the last hop (the induced subgraph). */
  readonly closeLastHop: boolean
}

type Walk = {
  readonly nodes: ReadonlyMap<string, Node>
  readonly edges: readonly (EdgeRow & { readonly via: string; readonly depth: number })[]
  readonly truncated: boolean
}

function directionAllows(direction: RelationDirection, edge: EdgeRow, from: string): boolean {
  // `supports` has no direction: its two ends are ordered by id only to make the pair unique.
  if (direction === "both" || edge.relation === "supports") return true
  return direction === "out" ? edge.from_id === from : edge.to_id === from
}

/**
 * Breadth first, one hop at a time: read the edges of the frontier, read the far ends through the visibility branch,
 * and only then step. A far end that is not returned by that read does not exist for this walk.
 */
async function walk(db: WalkDb, auth: AuthContext, input: WalkInput): Promise<Walk> {
  const nodes = new Map<string, Node>(input.start.map((row) => [row.id, { memory: developerMemoryOfRow(row), cell: row.cell, depth: 0 }]))
  const edges = new Map<string, EdgeRow & { readonly via: string; readonly depth: number }>()
  let truncated = false
  let frontier = [...nodes.keys()].sort()
  const usable = (edge: EdgeRow): boolean => {
    const from = nodes.get(edge.from_id)
    const to = nodes.get(edge.to_id)
    if (from === undefined || to === undefined) return false
    if (from.cell !== to.cell || from.memory.space_id !== to.memory.space_id) return false
    // Two wordings of one sentence resting on one quote say nothing about each other.
    return !(edge.relation === "supports" && sameStatement(from.memory, to.memory))
  }
  for (let depth = 1; depth <= input.depth && frontier.length > 0; depth += 1) {
    const inFrontier = new Set(frontier)
    const read = await readEdges(db, auth.tenant_id, frontier, input.relations)
    const stepping = read.flatMap((edge) => {
      const via = inFrontier.has(edge.from_id) ? edge.from_id : edge.to_id
      const steps = [{ edge, via }]
      // An edge between two frontier nodes can be taken from either end.
      if (inFrontier.has(edge.from_id) && inFrontier.has(edge.to_id)) steps.push({ edge, via: edge.to_id })
      return steps.filter((step) => directionAllows(input.direction, step.edge, step.via))
    })
    const farIds = [...new Set(stepping.map(({ edge, via }) => edge.from_id === via ? edge.to_id : edge.from_id))].filter((id) => !nodes.has(id))
    const visible = await readVisibleFacts(db, auth, farIds)
    const next: string[] = []
    for (const { edge, via } of stepping) {
      const far = edge.from_id === via ? edge.to_id : edge.from_id
      if (!nodes.has(far)) {
        const row = visible.get(far)
        if (row === undefined) continue
        const origin = nodes.get(via)
        if (origin === undefined || origin.cell !== row.cell || origin.memory.space_id !== (row.space_id ?? undefined)) continue
        const memory = developerMemoryOfRow(row)
        if (edge.relation === "supports" && sameStatement(origin.memory, memory)) continue
        if (nodes.size >= input.maxNodes) {
          truncated = true
          continue
        }
        nodes.set(far, { memory, cell: row.cell, depth })
        next.push(far)
      }
      if (!usable(edge)) continue
      const key = `${edge.from_id}\n${edge.to_id}\n${edge.relation}\n${edge.origin}`
      if (!edges.has(key)) edges.set(key, { ...edge, via, depth })
    }
    frontier = next.sort()
  }
  if (input.closeLastHop && frontier.length > 0) {
    for (const edge of await readEdges(db, auth.tenant_id, frontier, input.relations)) {
      const key = `${edge.from_id}\n${edge.to_id}\n${edge.relation}\n${edge.origin}`
      if (usable(edge) && !edges.has(key)) edges.set(key, { ...edge, via: edge.from_id, depth: input.depth })
    }
  }
  return { nodes, edges: [...edges.values()], truncated }
}

/**
 * For each memory, the provenance rows it rests on now: the entry and version, never the quote text (that is
 * `GET /v2/memories/{id}/provenance`). Only rows on a memory's own source entry are listed: that entry is the one the
 * visibility check passed, while rows inherited through a merge may name an entry the caller cannot read. Located
 * (`live`) rows come first, at most `EVIDENCE_PER_SIDE`; they are pointers to where to look, not the rows a particular
 * relation was derived from.
 */
async function readEvidence(db: Queryable, tenant: string, memoryIds: readonly string[]): Promise<ReadonlyMap<string, readonly RelationEvidence[]>> {
  if (memoryIds.length === 0) return new Map()
  const rows = (await db.query<RelationEvidence & { readonly ordinal: number }>(
    `SELECT memory_id, entry_id, version_id, ordinal FROM (
       SELECT p.memory_id, p.entry_id, p.version_id,
              row_number() OVER (PARTITION BY p.memory_id ORDER BY (p.state = 'live') DESC, p.byte_start NULLS LAST, p.quote_hash) AS ordinal
         FROM memory_provenance p
        WHERE p.tenant = $1 AND p.memory_kind = 'fact' AND p.memory_id = ANY($2::text[])
          AND p.origin = 'source' AND p.state IN ('live', 'stale') AND p.version_id IS NOT NULL
          AND p.entry_id = split_part(p.memory_id, ':', 2)
     ) AS ranked
     WHERE ordinal <= $3
     ORDER BY memory_id, ordinal`,
    [tenant, [...new Set(memoryIds)], EVIDENCE_PER_SIDE],
  )).rows
  const byMemory = new Map<string, RelationEvidence[]>()
  for (const { ordinal: _ordinal, ...row } of rows) byMemory.set(row.memory_id, [...byMemory.get(row.memory_id) ?? [], row])
  return byMemory
}

function evidenceOf(pointers: ReadonlyMap<string, readonly RelationEvidence[]>, edge: EdgeRow): readonly RelationEvidence[] {
  return [...pointers.get(edge.from_id) ?? [], ...pointers.get(edge.to_id) ?? []]
}

export type RelatedQuery = {
  readonly relations: readonly PublicMemoryRelation[]
  readonly direction: RelationDirection
  readonly depth: number
  readonly limit: number
  readonly evidence: boolean
}

/**
 * The memories related to `memory`, nearest first. `memory` was read by the caller through `readDeveloperMemory`, so it
 * is visible. A memory that is not a confirmed or superseded distilled fact has no relations and yields an empty list.
 */
export async function readRelatedMemories(engine: Engine, auth: AuthContext, memory: DeveloperMemory, query: RelatedQuery): Promise<{
  readonly memory_id: string; readonly data: readonly RelatedMemory[]; readonly has_more: boolean
}> {
  return withTimeout(engine, auth, async (db) => {
    const start = (await readVisibleFacts(db, auth, [memory.id])).get(memory.id)
    if (start === undefined) return { memory_id: memory.id, data: [], has_more: false }
    // One node more than asked for tells whether there is more.
    const found = await walk(db, auth, {
      start: [start], relations: query.relations, direction: query.direction, depth: query.depth,
      maxNodes: query.limit + 2, closeLastHop: false,
    })
    const steps = found.edges.flatMap((edge) => {
      const far = edge.from_id === edge.via ? edge.to_id : edge.from_id
      const node = found.nodes.get(far)
      // Only the edges that lead one hop outward: an edge back toward the start says nothing new about `far`.
      return node === undefined || node.depth !== edge.depth ? [] : [{ edge, far, node }]
    }).sort((left, right) => left.node.depth - right.node.depth || left.far.localeCompare(right.far)
      || left.edge.relation.localeCompare(right.edge.relation) || left.edge.origin.localeCompare(right.edge.origin))
    const page = steps.slice(0, query.limit)
    const pointers = query.evidence ? await readEvidence(db, auth.tenant_id, page.flatMap(({ edge }) => [edge.from_id, edge.to_id])) : undefined
    return {
      memory_id: memory.id,
      data: page.map(({ edge, far, node }) => ({
        relation: edge.relation,
        direction: edge.from_id === edge.via ? "out" as const : "in" as const,
        origin: edge.origin,
        depth: node.depth,
        ...(edge.via === memory.id ? {} : { via: edge.via }),
        memory: found.nodes.get(far)?.memory ?? node.memory,
        ...(edge.created_text === null ? {} : { created_at: edge.created_text }),
        ...(pointers === undefined ? {} : { evidence: evidenceOf(pointers, edge) }),
      })),
      has_more: steps.length > query.limit || found.truncated,
    }
  })
}

export type GraphQuery = {
  readonly spaceId: string
  readonly scope: "project" | "agent"
  readonly start: { readonly memoryIds: readonly string[] } | { readonly entity: string }
  readonly relations: readonly PublicMemoryRelation[]
  readonly direction: RelationDirection
  readonly depth: number
  readonly maxNodes: number
  readonly evidence: boolean
}

/** Seeds for `start.entity`: readable memories of the Space whose current claims mention an entity of this name. */
async function entitySeeds(db: Queryable, auth: AuthContext, query: GraphQuery & { readonly start: { readonly entity: string } }): Promise<readonly VisibleFactRow[]> {
  const name = normalizeEntityName(query.start.entity)
  if (name === "") return []
  const params: unknown[] = []
  const visible = visibleFactRowsSql(params, auth, { spaceId: query.spaceId })
  // The entity is looked up only through memories that passed the visibility branch: `canonical_entities` is tenant
  // wide, and a name with no readable mention must look exactly like a name nobody ever wrote.
  return (await db.query<VisibleFactRow>(
    `SELECT seed.* FROM (${visible} AND status = 'confirmed') AS seed
      WHERE seed.scope = $${params.push(query.scope)}
        AND EXISTS (
          SELECT 1 FROM claims c
            JOIN claim_evidence ce ON ce.tenant = c.tenant AND ce.claim_id = c.id
            JOIN entity_mentions m ON m.tenant = ce.tenant AND m.observation_id = ce.observation_id
            JOIN canonical_entities en ON en.tenant = m.tenant AND en.id = m.entity_id
           WHERE c.tenant = $${params.push(auth.tenant_id)} AND c.source_fact_id = seed.id AND c.recorded_to IS NULL
             AND en.normalized_name = $${params.push(name)})
      ORDER BY seed.id
      LIMIT ${String(GRAPH_MAX_START_IDS)}`,
    params,
  )).rows
}

/**
 * The subgraph reached from the start memories. Start ids the caller cannot read, or that are outside the Space or
 * scope, are ignored without a trace: the answer is the same as for ids that never existed.
 */
export async function readMemoryGraph(engine: Engine, auth: AuthContext, query: GraphQuery): Promise<{
  readonly nodes: readonly DeveloperMemory[]; readonly edges: readonly MemoryEdge[]; readonly truncated: boolean
}> {
  return withTimeout(engine, auth, async (db) => {
    const seeds = "entity" in query.start
      ? await entitySeeds(db, auth, { ...query, start: query.start })
      : [...(await readVisibleFacts(db, auth, query.start.memoryIds, query.spaceId)).values()]
    const start = seeds.filter((row) => row.scope === query.scope).sort((left, right) => left.id.localeCompare(right.id))
    const kept = start.slice(0, query.maxNodes)
    const found = await walk(db, auth, {
      start: kept, relations: query.relations, direction: query.direction, depth: query.depth, maxNodes: query.maxNodes, closeLastHop: true,
    })
    const edges = [...found.edges].sort((left, right) => left.from_id.localeCompare(right.from_id) || left.to_id.localeCompare(right.to_id)
      || left.relation.localeCompare(right.relation) || left.origin.localeCompare(right.origin))
    const listed = edges.slice(0, GRAPH_MAX_EDGES)
    const pointers = query.evidence ? await readEvidence(db, auth.tenant_id, listed.flatMap((edge) => [edge.from_id, edge.to_id])) : undefined
    return {
      nodes: [...found.nodes.values()].sort((left, right) => left.depth - right.depth || left.memory.id.localeCompare(right.memory.id))
        .map((node) => node.memory),
      edges: listed.map((edge) => ({
          from: edge.from_id, to: edge.to_id, relation: edge.relation, origin: edge.origin,
          ...(edge.created_text === null ? {} : { created_at: edge.created_text }),
          ...(pointers === undefined ? {} : { evidence: evidenceOf(pointers, edge) }),
        })),
      truncated: found.truncated || start.length > kept.length || edges.length > listed.length,
    }
  })
}
