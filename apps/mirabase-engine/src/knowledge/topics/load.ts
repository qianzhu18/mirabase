import { entryIsTaskRecordSql } from "../../paths/task-records-sql.js"
import type { Queryable, Transaction } from "@mirabase/database"

import { DISTILLED_FACT_ID_PREFIX, liveFactSql } from "../../consolidation/entry-distillation.js"
import { SUPERSEDED_CANDIDATE_STATE_PREFIX, SUPERSEDED_STATE_PREFIX } from "../../consolidation/fact-links.js"
import { entryCellSql } from "../../dreaming/cells.js"
import { labelLaneSql, labelScopeDimensions } from "../../entries/label-lanes.js"
import { AGENT_CONVERSATION_SOURCE_TYPE, ACCOUNT_MEMORY_SOURCE_TYPE, DOCUMENT_ATTACHMENT_SOURCE_TYPE, OWNER_NOTE_SOURCE_TYPE } from "../../entries/source-types.js"
import { withdrawnAtUserRequestSql } from "../../memory/provenance.js"
import { documentLanguage } from "../../memory-model/document-language.js"
import { statementKeySql } from "../../memory-model/statement-key.js"
import type { TopicNamingFact } from "../../adapters/topic-naming-prompt.js"
import type { TopicMember, TopicUnit } from "./cluster.js"
import { normalize } from "./vectors.js"

/**
 * Reads of a topics run, all in the compute transaction (`REPEATABLE READ`, read-only, no locks): the lanes and units
 * of a Space, its live topics, and the naming material of representatives.
 *
 * Since 2026-12-04 a topic is a group of FACTS. An input is a distilled fact the knowledge layer shows
 * (the map's fact count, `knowledge-view.ts` `readFactGroups`), judged here without a caller:
 * - its source entry (the entry its id names) is a topic input as before (`topicInputSql`: knowledge tier, not deleted,
 *   not superseded, `memory_exclude` false, a document source, not an agent's private memory, not a task record), is
 *   not itself a memory entry, is one of the document source types of the map (`file`, `note`, `web`) and belongs to
 *   the project cell;
 * - the fact is in effect: in its entry's distillation ledger and live (`liveFactSql`: active, or a candidate awaiting
 *   review, which the map lists too), not rejected, not closed by a correction, a merge or a supersede, not marked
 *   superseded by the model, and not withdrawn at the user's request.
 * Conversations never enter, so a forget request on a conversation can never reach topic text. Every reader still
 * filters by its own visibility (`read.ts`); these inputs only decide what is clustered.
 *
 * A unit is one statement (`statementKeySql`): the same statement distilled from several files is one unit, as the
 * map counts it, and its vector is that of its most recent fact. The vector is the statement's embedding, cached in
 * `knowledge_fact_vectors` (facts have no vector of their own); facts without one are embedded by the runner first
 * (`vectors-cache.ts`) and the rest counted as pending.
 */

export const EXCLUDED_SOURCE_TYPES = [
  AGENT_CONVERSATION_SOURCE_TYPE, DOCUMENT_ATTACHMENT_SOURCE_TYPE, ACCOUNT_MEMORY_SOURCE_TYPE, OWNER_NOTE_SOURCE_TYPE,
  "agent_profile",
] as const

/** The source types whose facts the knowledge map lists (`knowledge-view.ts` `DOCUMENT_SOURCE_TYPES`). */
export const FACT_SOURCE_TYPES = ["file", "note", "web"] as const

/**
 * SQL for an entry that may be a topic input; `alias` must be a constant from the call site. Task records (the shared
 * rule `entryIsTaskRecordSql`) are system files and never inputs; a record is excluded from distillation by definition,
 * so the `memory_exclude` test already keeps it out, and the record test stays as the rule's statement.
 */
export function topicInputSql(alias: string): string {
  return `(${alias}.deleted = FALSE AND ${alias}.tier = 'knowledge' AND ${alias}.superseded_by IS NULL
    AND ${alias}.memory_exclude = FALSE AND ${alias}.current_version_id IS NOT NULL
    AND ${alias}.source_type <> ALL(ARRAY[${EXCLUDED_SOURCE_TYPES.map((type) => `'${type}'`).join(", ")}]::text[])
    AND (${alias}.memory_scope IS NULL OR left(${alias}.memory_scope, 6) <> 'agent:')
    AND NOT ${entryIsTaskRecordSql(alias)})`
}

/**
 * SQL for a fact `f` that may be a topic input, with its source entry `e` and that entry's ledger row `ledger` (all
 * three constants from the call site). The one definition of an input: the load, the landing re-check and the undo
 * restore all use it.
 */
export function factTopicInputSql(f: string, e: string, ledger: string): string {
  return `(${topicInputSql(e)} AND ${e}.memory_kind IS NULL
    AND ${e}.source_type = ANY(ARRAY[${FACT_SOURCE_TYPES.map((type) => `'${type}'`).join(", ")}]::text[])
    AND ${entryCellSql(e)} = 'project'
    AND ${f}.tenant = ${e}.tenant AND ${f}.id LIKE '${DISTILLED_FACT_ID_PREFIX}%' AND split_part(${f}.id, ':', 2) = ${e}.id
    AND ${ledger}.tenant = ${e}.tenant AND ${ledger}.entry_id = ${e}.id AND ${f}.id = ANY(${ledger}.fact_ids)
    AND ${liveFactSql(f)}
    AND ${f}.status <> 'superseded'
    AND (${f}.review_state IS NULL OR (${f}.review_state <> 'rejected'
         AND left(${f}.review_state, ${String(SUPERSEDED_STATE_PREFIX.length)}) <> '${SUPERSEDED_STATE_PREFIX}'
         AND left(${f}.review_state, ${String(SUPERSEDED_CANDIDATE_STATE_PREFIX.length)}) <> '${SUPERSEDED_CANDIDATE_STATE_PREFIX}'))
    AND NOT (${f}.status = 'deleted' AND ${withdrawnAtUserRequestSql(f)}))`
}

/** SHA-256 (hex) of a fact's statement as stored: the vector cache and the naming key follow a rewrite. */
export function textKeySql(f: string): string {
  return `encode(sha256(convert_to(${f}.statement, 'UTF8')), 'hex')`
}

/** SHA-256 (hex) of the normalized statement: the clustering unit, the same statement from several files. */
export function unitKeySql(f: string): string {
  return `encode(sha256(convert_to(${statementKeySql(`${f}.statement`)}, 'UTF8')), 'hex')`
}

export type LaneInput = {
  readonly laneKey: string
  /** Most recent first. */
  readonly units: TopicUnit[]
}

export type SpaceInputs = {
  readonly changeSeq: string | null
  readonly lanes: readonly LaneInput[]
  /** Input facts whose statement has no cached vector yet. */
  readonly pendingUnits: number
  /** Input facts read. */
  readonly entries: number
  /** The newest distillation of the Space in this snapshot, ms since the epoch rounded up; undefined without any. */
  readonly distillMarkMs: number | undefined
}

/** The lane key stored on topics: the JSON of the entry's sorted labels on the scope dimensions (`[]` without any). */
export function laneKeyOf(labels: readonly string[]): string {
  return JSON.stringify(labels)
}

type InputRow = {
  readonly fact_id: string
  readonly entry_id: string
  readonly lane: readonly string[]
  readonly unit_key: string
  readonly text_key: string
  readonly vec: readonly number[] | null
}

/** The FROM and WHERE of the input facts of one Space ($1 tenant, $2 Space). */
export const INPUT_FACTS_FROM = `
       FROM entries AS e
       JOIN entry_distillations AS ledger ON ledger.tenant = e.tenant AND ledger.entry_id = e.id
       JOIN facts AS f ON f.id = ANY(ledger.fact_ids)
      WHERE e.tenant = $1 AND e.collection_id = $2 AND ${factTopicInputSql("f", "e", "ledger")}`

/** Reads the Space's units by lane. `limit` bounds the facts read per run (most recent first). */
export async function readSpaceInputs(tx: Transaction, input: {
  readonly tenantId: string
  readonly spaceId: string
  readonly model: string
  readonly limit: number
}): Promise<SpaceInputs> {
  const head = (await tx.query<{ readonly seq: string }>(
    "SELECT seq::text AS seq FROM space_change_heads WHERE tenant = $1 AND space_id = $2",
    [input.tenantId, input.spaceId],
  )).rows[0]
  const dimensions = await labelScopeDimensions(tx, input.tenantId)
  const rows = (await tx.query<InputRow>(
    `/* knowledge-topic-inputs */ SELECT input.fact_id, input.entry_id, input.lane, input.unit_key, input.text_key, cache.vec_f32 AS vec
       FROM (SELECT f.id AS fact_id, f.tenant, f.created_at, e.id AS entry_id, ${labelLaneSql("e", "$3")} AS lane,
                    ${unitKeySql("f")} AS unit_key, ${textKeySql("f")} AS text_key
               ${INPUT_FACTS_FROM}
              ORDER BY f.created_at DESC, f.id
              LIMIT $5) AS input
       LEFT JOIN knowledge_fact_vectors AS cache
         ON cache.tenant = input.tenant AND cache.fact_id = input.fact_id AND cache.model = $4 AND cache.text_key = input.text_key
      ORDER BY input.created_at DESC, input.fact_id`,
    [input.tenantId, input.spaceId, dimensions, input.model, input.limit],
  )).rows
  const mark = (await tx.query<{ readonly mark: string | null }>(
    `SELECT ceil(extract(epoch FROM max(ledger.distilled_at)) * 1000)::bigint::text AS mark
       FROM entry_distillations AS ledger JOIN entries AS e ON e.tenant = ledger.tenant AND e.id = ledger.entry_id
      WHERE e.tenant = $1 AND e.collection_id = $2`,
    [input.tenantId, input.spaceId],
  )).rows[0]?.mark ?? null
  return { ...groupInputs(rows, head?.seq ?? null), distillMarkMs: mark === null ? undefined : Number(mark) }
}

function groupInputs(rows: readonly InputRow[], changeSeq: string | null): Omit<SpaceInputs, "distillMarkMs"> {
  const lanes = new Map<string, Map<string, { vector: Float32Array; members: TopicMember[] }>>()
  let pending = 0
  for (const row of rows) {
    const vector = row.vec === null ? undefined : normalize(row.vec)
    if (vector === undefined) {
      pending += 1
      continue
    }
    const laneKey = laneKeyOf(row.lane)
    const units = lanes.get(laneKey) ?? new Map<string, { vector: Float32Array; members: TopicMember[] }>()
    lanes.set(laneKey, units)
    const member: TopicMember = { factId: row.fact_id, entryId: row.entry_id, textKey: row.text_key }
    const unit = units.get(row.unit_key)
    if (unit === undefined) units.set(row.unit_key, { vector, members: [member] })
    else unit.members.push(member)
  }
  return {
    changeSeq,
    pendingUnits: pending,
    entries: rows.length,
    lanes: [...lanes.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([laneKey, units]) => ({
      laneKey,
      units: [...units.entries()].map(([key, unit]) => ({ key, vector: unit.vector, members: unit.members })),
    })),
  }
}

export type LiveTopic = {
  readonly id: string
  readonly laneKey: string
  readonly label: string | null
  readonly description: string | null
  readonly labelSource: "model" | "owner" | null
  readonly labelLocked: boolean
  readonly labelKey: string | null
  readonly labelLanguage: string | null
  /** Facts the stored label was made from (or given to, after an owner's rename). */
  readonly derivedFrom: readonly string[]
  /** Entries a label of the file era was made from; empty for a topic named since facts. */
  readonly derivedFromEntries: readonly string[]
  readonly generation: number
  readonly members: readonly { readonly factId: string; readonly entryId: string; readonly unitKey: string }[]
  /**
   * The unit keys this topic stands for when it is matched to a new plan. A topic of the file era (file members, no
   * fact members) stands for the statements of its files' current input facts, so the first run after the upgrade
   * keeps its id, its owner's rename and its lock where the facts still group the same way.
   */
  readonly unitKeys: readonly string[]
  /** Whether the topic still has file members (computed before facts); the run that lands it removes them. */
  readonly fileEra: boolean
}

export async function readLiveTopics(tx: Queryable, input: { readonly tenantId: string; readonly spaceId: string }): Promise<LiveTopic[]> {
  const rows = (await tx.query<{
    id: string; lane_key: string; label: string | null; description: string | null; label_source: "model" | "owner" | null
    label_locked: boolean; label_key: string | null; label_language: string | null; derived_from_fact_ids: string[]
    derived_from_entry_ids: string[]; generation: number; members: { fact_id: string; entry_id: string; unit_key: string }[]
    file_unit_keys: string[] | null; file_era: boolean
  }>(
    `/* knowledge-live-topics */ SELECT t.id, t.lane_key, t.label, t.description, t.label_source, t.label_locked, t.label_key,
            t.label_language, t.derived_from_fact_ids, t.derived_from_entry_ids, t.generation,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('fact_id', m.fact_id, 'entry_id', m.entry_id, 'unit_key', m.unit_key)
                                       ORDER BY m.fact_id)
                        FROM knowledge_topic_fact_members AS m WHERE m.tenant = t.tenant AND m.topic_id = t.id), '[]'::jsonb) AS members,
            EXISTS (SELECT 1 FROM knowledge_topic_members AS old WHERE old.tenant = t.tenant AND old.topic_id = t.id) AS file_era,
            CASE WHEN NOT EXISTS (SELECT 1 FROM knowledge_topic_fact_members AS m WHERE m.tenant = t.tenant AND m.topic_id = t.id)
                 THEN ARRAY(SELECT DISTINCT ${unitKeySql("f")}
                              FROM knowledge_topic_members AS old
                              JOIN entries AS e ON e.tenant = old.tenant AND e.id = old.entry_id
                              JOIN entry_distillations AS ledger ON ledger.tenant = e.tenant AND ledger.entry_id = e.id
                              JOIN facts AS f ON f.id = ANY(ledger.fact_ids)
                             WHERE old.tenant = t.tenant AND old.topic_id = t.id AND e.collection_id = t.space_id
                               AND ${factTopicInputSql("f", "e", "ledger")}) END AS file_unit_keys
       FROM knowledge_topics AS t
      WHERE t.tenant = $1 AND t.space_id = $2 AND t.retired_at IS NULL
      ORDER BY t.id`,
    [input.tenantId, input.spaceId],
  )).rows
  return rows.map((row) => {
    const members = row.members.map((member) => ({ factId: member.fact_id, entryId: member.entry_id, unitKey: member.unit_key }))
    return {
      id: row.id, laneKey: row.lane_key, label: row.label, description: row.description, labelSource: row.label_source,
      labelLocked: row.label_locked, labelKey: row.label_key, labelLanguage: row.label_language,
      derivedFrom: row.derived_from_fact_ids, derivedFromEntries: row.derived_from_entry_ids, generation: row.generation,
      members,
      unitKeys: members.length > 0 ? [...new Set(members.map((member) => member.unitKey))] : row.file_unit_keys ?? [],
      fileEra: row.file_era,
    }
  })
}

export type NamingMaterial = {
  readonly language: string | undefined
  readonly facts: readonly TopicNamingFact[]
  /** Distinct titles of the representatives' source files, most frequent first. */
  readonly files: readonly string[]
}

/**
 * The statements of the representatives (one fact per unit, nearest the centre first), the titles of their source
 * files (file name, else the document title) as context, and the main language of the statements
 * (`documentLanguage` on their joined text).
 */
export async function readNamingMaterial(tx: Queryable, input: {
  readonly tenantId: string
  readonly representatives: readonly { readonly factId: string }[]
}): Promise<NamingMaterial> {
  const ids = input.representatives.map((representative) => representative.factId)
  const rows = (await tx.query<{ fact_id: string; statement: string; title: string | null }>(
    `/* knowledge-topic-naming */ SELECT f.id AS fact_id, f.statement,
            COALESCE((SELECT node.name FROM path_nodes AS node WHERE node.tenant = e.tenant AND node.entry_id = e.id AND node.kind = 'file' LIMIT 1),
                     (SELECT d.title FROM documents AS d WHERE d.version_id = e.current_version_id ORDER BY d.created_at LIMIT 1)) AS title
       FROM facts AS f
       JOIN entries AS e ON e.tenant = f.tenant AND e.id = split_part(f.id, ':', 2)
      WHERE f.tenant = $1 AND f.id = ANY($2::text[])`,
    [input.tenantId, ids],
  )).rows
  const byId = new Map(rows.map((row) => [row.fact_id, row]))
  const facts: TopicNamingFact[] = []
  const titles = new Map<string, number>()
  for (const id of ids) {
    const row = byId.get(id)
    if (row === undefined) continue
    facts.push({ statement: row.statement })
    if (row.title !== null && row.title.trim() !== "") titles.set(row.title, (titles.get(row.title) ?? 0) + 1)
  }
  const language = facts.length === 0 ? undefined : documentLanguage(facts.map((fact) => fact.statement).join("\n").slice(0, 2000))
  const files = [...titles.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([title]) => title)
  return { language, facts, files }
}
