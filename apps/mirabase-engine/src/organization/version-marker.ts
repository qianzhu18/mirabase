import type { Engine } from "../engine.js"

export type VersionMarkerTarget = {
  readonly entryId: string
  readonly versionId: string
}

export type VersionMarkerResult = {
  readonly markedEntryIds: readonly string[]
  readonly newlyMarkedCount: number
}

/**
 * Marks the exact published versions that entered a consolidation stage.
 * `latest_version_id` must still equal the expected version when the marker is
 * written; an edit that lands while the model is running therefore stays
 * pending instead of inheriting the older version's result.
 */
export async function markLatestPublishedVersions(
  engine: Engine,
  keyPrefix: string,
  targets: readonly VersionMarkerTarget[],
): Promise<VersionMarkerResult> {
  const uniqueTargets = [...new Map(
    targets.map((target) => [target.entryId, target.versionId]),
  ).entries()]
  if (uniqueTargets.length === 0) return { markedEntryIds: [], newlyMarkedCount: 0 }
  const entryIds = uniqueTargets.map(([entryId]) => entryId)
  const versionIds = uniqueTargets.map(([, versionId]) => versionId)

  return engine.db.transaction(async (tx) => {
    const result = await tx.query<{
      readonly id: string
      readonly latest_version_id: string
      readonly marked_version_id: string | null
    }>(
      `WITH expected(entry_id, version_id) AS (
         SELECT * FROM unnest($2::text[], $3::text[])
       )
       SELECT entry.id, entry.latest_version_id,
              marker.value AS marked_version_id
         FROM expected
         JOIN entries entry
           ON entry.id = expected.entry_id
          AND entry.latest_version_id = expected.version_id
         JOIN versions version ON version.id = entry.latest_version_id
         LEFT JOIN meta marker ON marker.key = $4 || entry.id
        WHERE entry.tenant = $1
          AND entry.deleted = FALSE
          AND version.status = 'published'`,
      [engine.tenant, entryIds, versionIds, keyPrefix],
    )
    for (const row of result.rows) {
      await tx.query(
        `INSERT INTO meta (key, value)
         VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = $2`,
        [`${keyPrefix}${row.id}`, row.latest_version_id],
      )
    }
    return {
      markedEntryIds: result.rows.map((row) => row.id),
      newlyMarkedCount: result.rows.filter(
        (row) => row.marked_version_id !== row.latest_version_id,
      ).length,
    }
  })
}
