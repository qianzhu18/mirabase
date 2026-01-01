import type { Engine } from "../../engine.js"
import { SKILL_FILE_KEY, SKILLS_KEY, SYSTEM_ROOT_KEY } from "../../paths/normalize.js"
import type { CandidateRef } from "../recall-candidates.js"
import { compileCandidateFilter, type CandidateFilter } from "../recall-scope.js"

/**
 * Candidate sources owned by the router. These functions return candidate ids only: no text is selected and no access
 * is decided. `rehydrateAuthorizedRecallCandidates` decides who can see what. `filter` only skips rows that are
 * obviously out; it is not a security boundary.
 */

/**
 * `op` and the time come from the change feed. They are kept beside the candidate and enter the response only after
 * authorization.
 */
export type ChangeFact = { readonly op: string; readonly at: string }
export type ChangeCandidates = { readonly refs: readonly CandidateRef[]; readonly facts: ReadonlyMap<string, ChangeFact> }

/** Names from the skill directories. The path literal is user-written, so it is used only after authorization. */
export type SkillCandidates = { readonly refs: readonly CandidateRef[]; readonly names: ReadonlyMap<string, string> }

const CHANGE_WINDOW = "7 days"
/**
 * Events read per Space. Consecutive edits of one file count as one candidate, so this is wider than the candidate
 * limit.
 */
const CHANGE_EVENTS_PER_SPACE = 64

function spacesOf(filter: CandidateFilter): readonly string[] {
  return filter.libraries?.ids ?? []
}

/** The first chunk stands for the file. Paths, changes and skills are per file, not per passage. */
async function firstChunks(engine: Engine, filter: CandidateFilter, entryIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
  if (entryIds.length === 0) return new Map()
  const scope = compileCandidateFilter(filter)
  const params = [...scope.params, [...entryIds]]
  const rows = await engine.db.query<{ readonly chunk_id: string; readonly entry_id: string }>(
    `SELECT DISTINCT ON (en.id) c.id AS chunk_id, en.id AS entry_id
       FROM entries en
       JOIN chunks c ON c.entry_id = en.id AND c.version_id = en.current_version_id
      WHERE ${scope.clauses.join(" AND ")} AND en.id = ANY($${String(params.length)}::text[])
      ORDER BY en.id, c.seq`,
    params,
  )
  return new Map(rows.rows.map((row) => [row.entry_id, row.chunk_id]))
}

function refsInOrder(entryIds: readonly string[], chunks: ReadonlyMap<string, string>): readonly CandidateRef[] {
  return entryIds.flatMap((entryId) => {
    const chunkId = chunks.get(entryId)
    return chunkId === undefined ? [] : [{ chunkId, entryId, score: 1 }]
  })
}

/**
 * Files named in the task: `name_key` matches exactly, or matches the stem when the name has no extension (`readme`
 * finds `README.md`).
 */
export async function namedFileCandidates(
  engine: Engine,
  filter: CandidateFilter,
  names: readonly string[],
  limit: number,
): Promise<readonly CandidateRef[]> {
  const spaces = spacesOf(filter)
  if (names.length === 0 || spaces.length === 0) return []
  const rows = await engine.db.query<{ readonly entry_id: string }>(
    `SELECT n.entry_id
       FROM path_nodes n
      WHERE n.tenant = $1 AND n.space_id = ANY($2::text[]) AND n.kind = 'file'
        AND (n.name_key = ANY($3::text[]) OR split_part(n.name_key, '.', 1) = ANY($3::text[]))
      ORDER BY n.name_key, n.entry_id
      LIMIT $4`,
    [filter.tenant, [...spaces], [...names], limit],
  )
  const entryIds = rows.rows.map((row) => row.entry_id)
  return refsInOrder(entryIds, await firstChunks(engine, filter, entryIds))
}

/** Recent changes. Deletions have no content to return; each file keeps only its latest event. */
/**
 * How many recently changed files the `changes` source nominates. They are pinned into the rerank pool, so every
 * one costs rerank time, but outside an audit they get a 5-20% share and are packed as pointers (at most six per pack),
 * so nominating as many as the candidate count (60) mostly paid for reranking files that could not be packed. Audits
 * keep the full count. `MIRABASE_CONTEXT_RECENT_CHANGES`: an integer from 1 to 200, or `all` for the earlier behavior;
 * an invalid value falls back to the default.
 */
export const DEFAULT_RECENT_CHANGE_NOMINATIONS = 12

export function recentChangeLimit(env: Readonly<Record<string, string | undefined>>, purpose: string, count: number): number {
  if (purpose === "audit") return count
  const raw = env["MIRABASE_CONTEXT_RECENT_CHANGES"]?.trim().toLowerCase()
  if (raw === "all") return count
  const parsed = raw === undefined || raw === "" ? Number.NaN : Number(raw)
  const cap = Number.isInteger(parsed) && parsed >= 1 && parsed <= 200 ? parsed : DEFAULT_RECENT_CHANGE_NOMINATIONS
  return Math.min(count, cap)
}

export async function recentChangeCandidates(engine: Engine, filter: CandidateFilter, limit: number): Promise<ChangeCandidates> {
  const spaces = spacesOf(filter)
  if (spaces.length === 0) return { refs: [], facts: new Map() }
  const rows = await engine.db.query<{ readonly entry_id: string; readonly op: string; readonly at: string }>(
    `SELECT recent.entry_id, recent.op,
            to_char(recent.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
       FROM unnest($2::text[]) AS space(id)
       CROSS JOIN LATERAL (
         SELECT event.entry_id, event.op, event.created_at, event.seq
           FROM space_change_events event
          WHERE event.tenant = $1 AND event.space_id = space.id
            AND event.created_at > clock_timestamp() - interval '${CHANGE_WINDOW}'
          ORDER BY event.seq DESC
          LIMIT $3
       ) AS recent
      ORDER BY recent.created_at DESC, recent.entry_id`,
    [filter.tenant, [...spaces], CHANGE_EVENTS_PER_SPACE],
  )
  const facts = new Map<string, ChangeFact>()
  for (const row of rows.rows) {
    if (!facts.has(row.entry_id)) facts.set(row.entry_id, { op: row.op, at: row.at })
  }
  const entryIds = [...facts].filter(([, fact]) => fact.op !== "delete").map(([entryId]) => entryId).slice(0, limit)
  return { refs: refsInOrder(entryIds, await firstChunks(engine, filter, entryIds)), facts }
}

/**
 * `/.mirabase/skills/<name>/SKILL.md`. Only this level counts; other files in the directory are the skill's own
 * resources.
 */
export async function skillCandidates(engine: Engine, filter: CandidateFilter, limit: number): Promise<SkillCandidates> {
  const spaces = spacesOf(filter)
  if (spaces.length === 0) return { refs: [], names: new Map() }
  const rows = await engine.db.query<{ readonly entry_id: string; readonly skill: string }>(
    `SELECT file.entry_id, directory.name AS skill
       FROM path_nodes system_root
       JOIN path_nodes skills ON skills.tenant = system_root.tenant AND skills.parent_id = system_root.id AND skills.name_key = $3
       JOIN path_nodes directory ON directory.tenant = skills.tenant AND directory.parent_id = skills.id AND directory.kind = 'dir'
       JOIN path_nodes file ON file.tenant = directory.tenant AND file.parent_id = directory.id
        AND file.kind = 'file' AND file.name_key = $4
      WHERE system_root.tenant = $1 AND system_root.space_id = ANY($2::text[])
        AND system_root.parent_id IS NULL AND system_root.name_key = $5
      ORDER BY directory.name_key, system_root.space_id
      LIMIT $6`,
    [filter.tenant, [...spaces], SKILLS_KEY, SKILL_FILE_KEY, SYSTEM_ROOT_KEY, limit],
  )
  const entryIds = rows.rows.map((row) => row.entry_id)
  return {
    refs: refsInOrder(entryIds, await firstChunks(engine, filter, entryIds)),
    names: new Map(rows.rows.map((row) => [row.entry_id, row.skill])),
  }
}

/**
 * The calling agent's own profile. The scope is fixed to `agent:<ref>`, so another agent's profile is never a
 * candidate.
 */
export async function agentProfileCandidates(
  engine: Engine,
  filter: CandidateFilter,
  agentRef: string,
  limit: number,
): Promise<readonly CandidateRef[]> {
  const scope = compileCandidateFilter(filter)
  const params = [...scope.params, `agent:${agentRef}`, limit]
  const rows = await engine.db.query<{ readonly chunk_id: string; readonly entry_id: string }>(
    `SELECT c.id AS chunk_id, c.entry_id
       FROM chunks c JOIN entries en ON en.id = c.entry_id
      WHERE c.version_id = en.current_version_id AND ${scope.clauses.join(" AND ")}
        AND en.source_type = 'agent_profile' AND en.memory_scope = $${String(params.length - 1)}
      ORDER BY en.created_at DESC, c.seq, c.id
      LIMIT $${String(params.length)}`,
    params,
  )
  return rows.rows.map((row) => ({ chunkId: row.chunk_id, entryId: row.entry_id, score: 1, ftsMatch: true }))
}

/**
 * Standing context (`MIRABASE_CONTEXT_STANDING`): the Space's current rules and preferences reach the pack whatever the
 * task says. "Suggest a dinner" shares no word with "I'm vegetarian" said weeks earlier, so similarity retrieval misses
 * it; a rule has to be carried, not found.
 *
 * Reads distilled facts of the rule layer (`dreaming/layers.ts`: preference, workflow, lesson, commitment, profile)
 * that are in effect, follows their live provenance rows (`memory_provenance`) to the chunk that holds the quote, and
 * returns those chunks as pinned candidates. Order: rules about how to act first (preference, workflow, lesson,
 * commitment), then facts about the person (profile); newest first within a kind. At most `STANDING_MAX_CHUNKS`
 * distinct chunks; the rerank still orders them and the knowledge budget still caps them, so a long profile cannot
 * crowd out the task's own evidence. Candidate ids only: authorization is the usual rehydration.
 */
export const STANDING_MAX_CHUNKS = 6
const STANDING_KINDS = ["preference", "workflow", "lesson", "commitment", "profile"] as const

export async function standingCandidates(engine: Engine, filter: CandidateFilter): Promise<readonly CandidateRef[]> {
  if (spacesOf(filter).length === 0) return []
  const scope = compileCandidateFilter(filter)
  const params: unknown[] = [...scope.params, [...STANDING_KINDS], STANDING_MAX_CHUNKS]
  const kinds = `$${String(params.length - 1)}::text[]`
  const rows = await engine.db.query<{ readonly chunk_id: string; readonly entry_id: string }>(
    `WITH standing AS (
       SELECT DISTINCT ON (c.id) c.id AS chunk_id, en.id AS entry_id,
              array_position(${kinds}, f.kind) AS kind_rank,
              COALESCE(f.valid_from, f.created_at) AS said_at
         FROM facts f
         JOIN memory_provenance p
           ON p.tenant = f.tenant AND p.memory_kind = 'fact' AND p.memory_id = f.id AND p.state = 'live'
          AND p.byte_start IS NOT NULL
         JOIN entries en ON en.tenant = p.tenant AND en.id = p.entry_id AND en.current_version_id = p.version_id
         JOIN chunks c ON c.entry_id = en.id AND c.version_id = p.version_id
          AND c.char_start <= p.byte_start AND c.char_end > p.byte_start
        WHERE ${scope.clauses.join(" AND ")}
          AND f.tenant = en.tenant AND f.status = 'active' AND f.kind = ANY(${kinds})
        ORDER BY c.id, array_position(${kinds}, f.kind), COALESCE(f.valid_from, f.created_at) DESC
     )
     SELECT chunk_id, entry_id FROM standing
      ORDER BY kind_rank, said_at DESC, chunk_id
      LIMIT $${String(params.length)}`,
    params,
  )
  return rows.rows.map((row) => ({ chunkId: row.chunk_id, entryId: row.entry_id, score: 1, ftsMatch: true }))
}

/**
 * Most chunks nominated for a position named in the task (`positional.ts`). A chapter can be far longer than a pack;
 * the first chunks from where it starts are nominated, and the source budget decides how many of them are packed.
 */
export const POSITION_MAX_CHUNKS = 8

/**
 * The chunks of one entry's current version that overlap a byte range of its stored text, in document order. The range
 * comes from `resolvePosition` over text the caller was already authorized to read; this returns ids only, and the
 * candidates pass the usual rehydration like any other. They are nominated by presence at the place, like standing
 * context: `ftsMatch` keeps them through the tiers without rerank scores, whose only relevance signal is lexical.
 */
export async function positionChunkCandidates(
  engine: Engine,
  filter: CandidateFilter,
  target: { readonly entryId: string; readonly versionId: string; readonly byteStart: number; readonly byteEnd: number },
  limit: number = POSITION_MAX_CHUNKS,
): Promise<readonly CandidateRef[]> {
  if (target.byteEnd <= target.byteStart) return []
  const scope = compileCandidateFilter(filter)
  const params = [...scope.params, target.entryId, target.versionId, target.byteStart, target.byteEnd, limit]
  const at = (offset: number): string => `$${String(scope.params.length + offset)}`
  const rows = await engine.db.query<{ readonly chunk_id: string; readonly entry_id: string }>(
    `SELECT c.id AS chunk_id, en.id AS entry_id
       FROM entries en
       JOIN chunks c ON c.entry_id = en.id AND c.version_id = en.current_version_id
      WHERE ${scope.clauses.join(" AND ")} AND en.id = ${at(1)} AND c.version_id = ${at(2)}
        AND c.char_start IS NOT NULL AND c.char_end IS NOT NULL
        AND c.char_start < ${at(4)}::int AND c.char_end > ${at(3)}::int
      ORDER BY c.seq, c.id
      LIMIT ${at(5)}`,
    params,
  )
  return rows.rows.map((row) => ({ chunkId: row.chunk_id, entryId: row.entry_id, score: 1, ftsMatch: true }))
}
