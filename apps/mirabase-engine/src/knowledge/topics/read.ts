import type { Queryable } from "@mirabase/database"

import type { AuthContext } from "../../access/auth/index.js"
import { entrySpaceAccessPredicate, spaceAccessMode } from "../../access/space-access.js"
import { coveredByRequests } from "../../memory/directive-keywords.js"
import { neutralLabel } from "./naming.js"

/**
 * The read of topics for one caller: the narrow interface the knowledge map (`GET /v2/spaces/{s}/knowledge`, its
 * `INDEX.md` and MCP tool) and the topic's fact list (`GET …/knowledge/items?topic=`) call. Nothing here is a route;
 * the caller has already resolved the Space with `requireVisibleSpace` and checked `knowledge:read`.
 *
 * A topic is a group of facts. No leakage: one statement first selects, per
 * topic, the member facts this caller can read, and only then counts and names. "Can read" is the knowledge map's own
 * fact predicate, passed in by the caller as `visibleFacts` (`knowledge-view.ts` `knowledgeFactsCte`: the fact branch
 * of `GET /v2/memories` with the caller's identity, so a Space-narrowed key, a member's read root, a key's metadata
 * scope, private agent memory, trashed sources and every closed state apply; then the map's document-fact rules). So:
 * - a topic with no readable fact is not returned and not counted;
 * - `facts` counts readable statements (distinct statement keys, as the map counts facts), `files` the distinct source
 *   files of those facts, `sources` the independent ones among them (identical bytes fold); nothing of an unreadable
 *   fact is counted;
 * - the stored label and description (model output or the owner's rename) are returned only when the caller can read
 *   every fact they were made from (`derived_from_fact_ids`) and every entry a label of the file era or an owner's
 *   rename was given with (`derived_from_entry_ids`); otherwise the label is the neutral `Topic · <term>`, where the
 *   term comes from the titles of the readable source files only, and there is no description;
 * - member ids are readable facts and their files only.
 * A fact closed after the run (forgotten, corrected, rejected, merged away, its file trashed) drops out of every count
 * and list at once, and a name made from it turns neutral for every caller, before any run has touched the topic.
 * The one remaining influence, accepted in the design (§8.1, decision 9): unreadable facts took part in clustering, so
 * they may affect which readable facts share a topic. No text or count of theirs is exposed.
 *
 * One more rule on the way out: a generated label or description that a forget request in effect covers
 * (`forgotten`) is not returned, and no neutral label takes its term from a title such a request covers. An owner's
 * rename is the owner's own words and is returned as set.
 */

export type CallerTopic = {
  /** `kt_…`; stable across runs while the topic's core stays (Jaccard ≥ 0.5 on its statements). */
  readonly id: string
  readonly label: string
  /** `model`: generated (show as system-generated); `owner`: renamed by the Space owner; `neutral`: the replacement. */
  readonly label_source: "model" | "owner" | "neutral"
  readonly description?: string
  /** Readable facts (distinct statements). */
  readonly facts: number
  /** Readable source files of those facts. */
  readonly files: number
  /** Independent sources among those files. */
  readonly sources: number
  /** Readable member facts, closest to the topic's centre first, at most `memberLimit`. */
  readonly member_fact_ids: readonly string[]
  /** Their source files, best fact first, at most `memberLimit`. */
  readonly member_entry_ids: readonly string[]
  readonly updated_at: string
}

export type CallerTopics = {
  readonly topics: readonly CallerTopic[]
  /** Topics with at least one readable fact (the list is cut at `limit`). */
  readonly total: number
}

/**
 * Builds the CTEs of the caller's readable document facts into `params` and returns them; the last one must be named
 * `knowledge_facts` with the columns `id`, `entry_id`, `statement_key`.
 */
export type VisibleFactsCte = (params: unknown[]) => string

type Row = {
  readonly id: string
  readonly label: string | null
  readonly description: string | null
  readonly label_source: "model" | "owner" | null
  readonly text_visible: boolean
  readonly facts: number
  readonly files: number
  readonly sources: number
  readonly fact_ids: string[]
  readonly entry_ids: string[]
  readonly titles: string[]
  readonly updated_at: string
  readonly total: number
}

export async function listTopicsForCaller(db: Queryable, input: {
  readonly auth: AuthContext
  readonly spaceId: string
  readonly visibleFacts: VisibleFactsCte
  /** Topics returned, largest first (default 8, at most 200). */
  readonly limit?: number
  /** Member ids per topic (default 20, at most 200). */
  readonly memberLimit?: number
  /** Only this topic (the fact list of one topic). */
  readonly topicId?: string
  /** Forget requests in effect in the Space: a generated label or description they cover is not returned. */
  readonly forgotten?: readonly { readonly keywords: readonly string[] }[]
}): Promise<CallerTopics> {
  const mode = spaceAccessMode(input.auth)
  const limit = Math.min(Math.max(input.limit ?? 8, 1), 200)
  const memberLimit = Math.min(Math.max(input.memberLimit ?? 20, 0), 200)
  const params: unknown[] = []
  const ctes = input.visibleFacts(params)
  const tenant = `$${String(params.push(input.auth.tenant_id))}`
  const space = `$${String(params.push(input.spaceId))}`
  const principal = `$${String(params.push(input.auth.principal_id))}`
  const members = `$${String(params.push(memberLimit))}`
  const cap = `$${String(params.push(limit))}`
  const only = input.topicId === undefined ? "" : `AND t.id = $${String(params.push(input.topicId))}`
  const readable = (alias: string): string => `(${alias}.deleted = FALSE AND ${entrySpaceAccessPredicate(alias, principal, mode)})`
  const rows = (await db.query<Row>(
    `/* knowledge-topics-read */ WITH ${ctes},
     topic AS (
       SELECT t.tenant, t.id, t.space_id, t.label, t.description, t.label_source, t.derived_from_fact_ids,
              t.derived_from_entry_ids, t.updated_at
         FROM knowledge_topics AS t
        WHERE t.tenant = ${tenant} AND t.space_id = ${space} AND t.retired_at IS NULL ${only}
     ), visible AS MATERIALIZED (
       SELECT m.topic_id, m.fact_id, kf.entry_id, kf.statement_key, m.score,
              COALESCE((SELECT v.original_sha256 FROM entries AS src JOIN versions AS v ON v.id = src.current_version_id
                         WHERE src.tenant = m.tenant AND src.id = kf.entry_id), kf.entry_id) AS source_key
         FROM knowledge_topic_fact_members AS m
         JOIN topic AS t ON t.tenant = m.tenant AND t.id = m.topic_id
         JOIN knowledge_facts AS kf ON kf.id = m.fact_id
     ), visible_files AS MATERIALIZED (
       SELECT v.topic_id, v.entry_id, max(v.score) AS score, count(*) AS weight,
              COALESCE((SELECT node.name FROM path_nodes AS node
                         WHERE node.tenant = ${tenant} AND node.entry_id = v.entry_id AND node.kind = 'file' LIMIT 1),
                       (SELECT d.title FROM entries AS src JOIN documents AS d ON d.version_id = src.current_version_id
                         WHERE src.tenant = ${tenant} AND src.id = v.entry_id ORDER BY d.created_at LIMIT 1),
                       '') AS title
         FROM visible AS v
        GROUP BY v.topic_id, v.entry_id
     )
     SELECT t.id, t.label, t.description, t.label_source, t.updated_at,
            (t.label IS NOT NULL
             AND (t.label_source = 'owner' OR cardinality(t.derived_from_fact_ids) > 0 OR cardinality(t.derived_from_entry_ids) > 0)
             AND NOT EXISTS (SELECT 1 FROM unnest(t.derived_from_fact_ids) AS input(fact_id)
                              WHERE NOT EXISTS (SELECT 1 FROM knowledge_facts AS kf WHERE kf.id = input.fact_id))
             AND NOT EXISTS (
               SELECT 1 FROM unnest(t.derived_from_entry_ids) AS input(entry_id)
                WHERE NOT EXISTS (SELECT 1 FROM entries AS source
                                   WHERE source.tenant = t.tenant AND source.id = input.entry_id
                                     AND source.collection_id = t.space_id AND ${readable("source")}))) AS text_visible,
            (SELECT count(DISTINCT v.statement_key)::int FROM visible AS v WHERE v.topic_id = t.id) AS facts,
            (SELECT count(DISTINCT v.entry_id)::int FROM visible AS v WHERE v.topic_id = t.id) AS files,
            (SELECT count(DISTINCT v.source_key)::int FROM visible AS v WHERE v.topic_id = t.id) AS sources,
            ARRAY(SELECT v.fact_id FROM visible AS v WHERE v.topic_id = t.id ORDER BY v.score DESC, v.fact_id LIMIT ${members}) AS fact_ids,
            ARRAY(SELECT f.entry_id FROM visible_files AS f WHERE f.topic_id = t.id ORDER BY f.score DESC, f.entry_id LIMIT ${members}) AS entry_ids,
            ARRAY(SELECT f.title FROM visible_files AS f WHERE f.topic_id = t.id ORDER BY f.weight DESC, f.score DESC, f.entry_id LIMIT 50) AS titles,
            count(*) OVER ()::int AS total
       FROM topic AS t
      WHERE EXISTS (SELECT 1 FROM visible AS v WHERE v.topic_id = t.id)
      ORDER BY facts DESC, files DESC, t.id
      LIMIT ${cap}`,
    params,
  )).rows
  return {
    total: rows[0]?.total ?? 0,
    topics: rows.map((row) => {
      const forgotten = row.label_source === "model" && (coveredByRequests(row.label ?? "", input.forgotten ?? [])
        || coveredByRequests(row.description ?? "", input.forgotten ?? []))
      const shown = row.text_visible && !forgotten && row.label !== null && row.label_source !== null
      return {
        id: row.id,
        // The neutral name is built from titles; with forget requests in effect a title they cover gives it no term.
        label: shown ? row.label as string : neutralLabel((input.forgotten ?? []).length === 0 ? row.titles
          : row.titles.filter((title) => !coveredByRequests(title, input.forgotten ?? []))),
        label_source: shown ? row.label_source as "model" | "owner" : "neutral",
        ...(shown && row.description !== null ? { description: row.description } : {}),
        facts: row.facts,
        files: row.files,
        sources: row.sources,
        member_fact_ids: row.fact_ids,
        member_entry_ids: row.entry_ids,
        updated_at: new Date(row.updated_at).toISOString(),
      }
    }),
  }
}

/**
 * The member facts of one live topic of the Space, unfiltered: callers intersect them with facts they already read
 * through their own visibility (the fact list of `GET …/knowledge/items?topic=`), so nothing here reaches a caller on
 * its own. An unknown or retired topic has none.
 */
export async function readTopicFactIds(db: Queryable, input: { readonly tenantId: string; readonly spaceId: string; readonly topicId: string }): Promise<readonly string[]> {
  return (await db.query<{ fact_id: string }>(
    `/* knowledge-topic-facts */ SELECT m.fact_id FROM knowledge_topic_fact_members AS m
       JOIN knowledge_topics AS t ON t.tenant = m.tenant AND t.id = m.topic_id
      WHERE t.tenant = $1 AND t.space_id = $2 AND t.id = $3 AND t.retired_at IS NULL`,
    [input.tenantId, input.spaceId, input.topicId],
  )).rows.map((row) => row.fact_id)
}
