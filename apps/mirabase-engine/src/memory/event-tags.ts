import type { Engine } from "../engine.js"
import { entrySpacePredicate, type EntrySpaceFilter } from "../entries/entry-space-filter.js"
import { scheduleProjectionRefresh } from "../search-projection/refresh.js"
import { attributionTagsCurrentParams, attributionTagsCurrentSql } from "../recall/recall-authority.js"

import {
  classificationState, type ContentRole, type UserRelation, type ReadingSuitability,
  type EventSourceMetadata, type EvoEventTag,
} from "../memory-model/event-tags.js"

type EventTagRow = {
  readonly entry_id: string
  readonly collection: string
  readonly topics: string[] | null
  readonly content_role: ContentRole
  readonly user_relation: UserRelation
  readonly relation_reason: string
  readonly confidence: number | null
  readonly reading_suitability: ReadingSuitability | null
  readonly source_metadata: EventSourceMetadata
}

/**
 * Saves tags and queues a reprojection in the same transaction.
 *
 * `collection` and `topics` are filterable fields of the projection payload, and tagging does not create a version.
 * Without a reprojection the vector index keeps filtering on the old tags, and a newly tagged entry silently drops out
 * of searches by that tag. If the two writes were separate transactions, a tag could be saved without its reprojection
 * and the payload would stay stale forever.
 */
export async function saveEventTags(engine: Engine, tags: readonly EvoEventTag[]): Promise<number> {
  let saved = 0
  for (const tag of tags) {
    await engine.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO event_tags (
           tenant, entry_id, collection, topics, content_role, user_relation,
           relation_reason, confidence, source_metadata, analysis_version, reading_suitability
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 2, $10)
         ON CONFLICT (tenant, entry_id) DO UPDATE
           SET collection = $3, topics = $4, content_role = $5, user_relation = $6,
               relation_reason = $7, confidence = $8, source_metadata = $9,
               reading_suitability = $10,
               analysis_version = 2, updated_at = now()`,
        [
          engine.tenant,
          tag.rawEventId,
          tag.collection,
          JSON.stringify(tag.topics ?? []),
          tag.contentRole,
          tag.userRelation,
          tag.relationReason,
          tag.confidence ?? null,
          JSON.stringify(tag.sourceMetadata ?? {}),
          tag.readingSuitability ?? null,
        ],
      )
      // A tag may target an entry that is not published yet or no longer exists. Without a current version there is no
      // projection to refresh; publishing computes the payload from the new tags.
      const current = await tx.query<{ readonly current_version_id: string | null }>(
        "SELECT current_version_id FROM entries WHERE id = $1",
        [tag.rawEventId],
      )
      const versionId = current.rows[0]?.current_version_id
      if (versionId != null) {
        await scheduleProjectionRefresh(tx, engine, {
          tenant: engine.tenant,
          entryId: tag.rawEventId,
          versionId,
        })
      }
    })
    saved += 1
  }
  return saved
}

export async function listEventTags(engine: Engine, space?: EntrySpaceFilter): Promise<EvoEventTag[]> {
  const params: unknown[] = [engine.tenant]
  const scoped = space === undefined
    ? ""
    : `AND ${entrySpacePredicate("entry", `$${params.push(space.collectionIds)}`, `$${params.push(space.includesDefault)}`)}`
  const result = await engine.db.query<EventTagRow>(
    `SELECT entry_id, collection, topics, content_role, user_relation,
            relation_reason, confidence, source_metadata, reading_suitability
       FROM event_tags tag
       JOIN entries entry
         ON entry.id = tag.entry_id AND entry.tenant = tag.tenant
      WHERE tag.tenant = $1 AND tag.analysis_version >= 2
        AND entry.deleted = FALSE ${scoped}`,
    params,
  )
  return result.rows.map(eventTagFromRow)
}

/**
 * Classification of one entry, in exactly the shape `listEventTags` returns, because per-entry distillation puts it
 * into the prompt verbatim. Same criteria: second-generation analysis only, entry not deleted.
 */
export async function readEventTag(engine: Engine, entryId: string): Promise<EvoEventTag | undefined> {
  const result = await engine.db.query<EventTagRow>(
    `SELECT entry_id, collection, topics, content_role, user_relation,
            relation_reason, confidence, source_metadata, reading_suitability
       FROM event_tags tag
       JOIN entries entry
         ON entry.id = tag.entry_id AND entry.tenant = tag.tenant
      WHERE tag.tenant = $1 AND tag.entry_id = $2 AND tag.analysis_version >= 2
        AND entry.deleted = FALSE`,
    [engine.tenant, entryId],
  )
  const row = result.rows[0]
  return row === undefined ? undefined : eventTagFromRow(row)
}

/**
 * Like `readEventTag`, but only returns an attribution that was judged against this version's text. `event_tags` has
 * one row per entry and no version column, so a row can outlive the version it describes when reclassification fails.
 * Uses the same predicate as retrieval (`attributionTagsCurrentSql`).
 */
export async function readCurrentEventTag(
  engine: Engine,
  entryId: string,
  versionId: string,
): Promise<EvoEventTag | undefined> {
  const params: unknown[] = [engine.tenant, entryId, versionId]
  const tagsCurrent = attributionTagsCurrentSql({
    ...attributionTagsCurrentParams(params),
    tags: "tag",
    entry: "entry",
    version: "v",
    document: "d",
  })
  const result = await engine.db.query<EventTagRow>(
    `SELECT tag.entry_id, tag.collection, tag.topics, tag.content_role, tag.user_relation,
            tag.relation_reason, tag.confidence, tag.source_metadata, tag.reading_suitability
       FROM event_tags tag
       JOIN entries entry
         ON entry.id = tag.entry_id AND entry.tenant = tag.tenant
       JOIN versions v ON v.id = $3 AND v.entry_id = entry.id AND v.id = entry.current_version_id
       LEFT JOIN LATERAL (
         SELECT content FROM documents WHERE version_id = v.id ORDER BY created_at DESC LIMIT 1
       ) AS d ON TRUE
       JOIN LATERAL (${tagsCurrent}) tags ON tags.current
      WHERE tag.tenant = $1 AND tag.entry_id = $2 AND tag.analysis_version >= 2
        AND entry.deleted = FALSE`,
    params,
  )
  const row = result.rows[0]
  return row === undefined ? undefined : eventTagFromRow(row)
}

function eventTagFromRow(row: EventTagRow): EvoEventTag {
  // A tag row means classification ran, so `classified` is always true; only the confidence may be missing (NULL on old
  // rows).
  const state = classificationState(true, row.confidence)
  return {
    rawEventId: row.entry_id,
    collection: row.collection,
    topics: row.topics ?? [],
    contentRole: row.content_role,
    userRelation: row.user_relation,
    relationReason: row.relation_reason,
    ...(row.confidence === null ? {} : { confidence: row.confidence }),
    ...(state === undefined ? {} : { classificationState: state }),
    ...(row.reading_suitability === null ? {} : { readingSuitability: row.reading_suitability }),
    sourceMetadata: row.source_metadata,
  }
}

export async function taggedEventIds(engine: Engine): Promise<Set<string>> {
  const result = await engine.db.query<{ entry_id: string }>(
    `SELECT tag.entry_id
       FROM event_tags tag
       JOIN entries entry
         ON entry.id = tag.entry_id AND entry.tenant = tag.tenant
      WHERE tag.tenant = $1 AND tag.analysis_version >= 2
        AND entry.deleted = FALSE`,
    [engine.tenant],
  )
  return new Set(result.rows.map((row) => row.entry_id))
}
