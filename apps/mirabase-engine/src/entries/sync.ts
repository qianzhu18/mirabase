import type { Engine } from "../engine.js"
import { legacyDefaultSpacePredicate } from "../db/space-truth.js"
import type { RawEventLike } from "../consolidation/content-attribution.js"
import { CLASSIFICATION_KEY_PREFIX } from "../organization/classification.js"
import { classificationState, type ClassificationState } from "../memory-model/event-tags.js"
import { ACCOUNT_MEMORY_SOURCE_TYPE } from "../recall/recall-scope.js"

// evo compatibility: expose published entries in the evo RawEvent shape the App's
// library renders. Content kind is reconstructed best-effort — a canonical_url
// makes it a url capture, otherwise the parsed document text is a note.

type SyncRow = {
  readonly id: string
  readonly latest_version_id: string
  readonly collection_id: string | null
  readonly source_type: string
  readonly occurred_at: string | null
  readonly canonical_url: string | null
  readonly created_at: string
  readonly content: string | null
  readonly title: string | null
  readonly capture_kind: string | null
  readonly capture_meta: Record<string, unknown> | null
  readonly latest_status: string
  readonly latest_error: string | null
  readonly classified_version_id: string | null
  readonly understood_version_id: string | null
  readonly tag_confidence: number | null
}

export type EvoSyncEvent = RawEventLike & {
  readonly latestVersionId: string
  readonly collectionId?: string
  readonly userId: string
  readonly idempotencyKey: string
  readonly timezone: string
  readonly processingStatus:
    | "pending"
    | "processing"
    | "failed"
    | "no_recallable_content"
    | "done"
  readonly classificationStatus: "pending" | "done"
  /**
   * Sub-state under `classificationStatus === "done"`: whether the classification is confident enough to file
   * automatically or needs the user's confirmation.
   *
   * Do not add a third value to `classificationStatus`: the frozen interface promises only that fields are added, not
   * that status values widen, and older clients send unknown values to their default branch. The rule is
   * `classificationState()`, shared with `/v1/event-tags`.
   */
  readonly classificationState?: ClassificationState
  readonly understandingStatus: "pending" | "done"
  readonly processingError?: string
}

// Maps `versions.status` (a projection of the job state machine) to the status shown by clients.
// `no_recallable_content` is a state of its own, not part of done: a client must tell a real failure from content that
// needs no recovery, so an image without text is not listed for recovery. Older clients that cannot decode the value
// fall back to done, which shows no badge either.
function processingStatus(
  status: string,
): "pending" | "processing" | "failed" | "no_recallable_content" | "done" {
  switch (status) {
    case "accepted":
      return "pending"
    case "processing":
    case "indexed":
      return "processing"
    case "failed":
      return "failed"
    case "no_recallable_content":
      return "no_recallable_content"
    default:
      return "done"
  }
}

// Version statuses that `processingStatus()` maps to pending or processing. The count queries below must share this
// list with that mapping; separate copies would drift and progress would never reach zero or would report done too
// early.
const IN_FLIGHT_VERSION_STATUSES = ["accepted", "processing", "indexed"] as const

// Version statuses that `processingStatus()` maps to failed or `no_recallable_content`. These are terminal: the retry
// budget is exhausted and another run gives the same result.
const TERMINAL_VERSION_STATUSES = ["failed", "no_recallable_content"] as const

/**
 * Returns the ids of entries still being indexed.
 *
 * Used for progress polling, so it reads only ids and touches neither `documents` nor text. Ids are returned instead of
 * a count so the waiting logic can keep progress monotonic: newly pending ids join the tracked set and the progress
 * never moves backwards.
 */
export async function listIndexingEntryIds(engine: Engine): Promise<string[]> {
  const result = await engine.db.query<{ readonly id: string }>(
    `SELECT e.id
       FROM entries e
       JOIN versions vl ON vl.id = e.latest_version_id
      WHERE e.tenant = $1 AND e.deleted = FALSE AND e.latest_version_id IS NOT NULL
        AND e.source_type <> '${ACCOUNT_MEMORY_SOURCE_TYPE}'
        AND vl.status = ANY($2::text[])
      ORDER BY e.created_at ASC`,
    [engine.tenant, [...IN_FLIGHT_VERSION_STATUSES]],
  )
  return result.rows.map((row) => row.id)
}

/**
 * Counts entries that are not settled: indexing is still running or classification has not caught up with the latest
 * version.
 *
 * Only entries that can still change count. Terminal statuses (failed, `no_recallable_content`) are excluded from both
 * conditions. Classification handles only entries whose `processingStatus` is done, so a terminally failed entry is
 * never classified; counting it would report consolidation as unfinished forever.
 *
 * The classification test is the same as for `classificationStatus` in `syncChangesAsRawEvents` (marker differs from
 * the latest version, NULL counts as pending, hence IS DISTINCT FROM). That field reports whether an entry is
 * classified; this count answers whether anything will still change.
 */
export async function countUnsettledEntries(engine: Engine): Promise<number> {
  const result = await engine.db.query<{ readonly count: number }>(
    `SELECT count(*)::int AS count
       FROM entries e
       JOIN versions vl ON vl.id = e.latest_version_id
       LEFT JOIN meta classification ON classification.key = $2 || e.id
      WHERE e.tenant = $1 AND e.deleted = FALSE AND e.latest_version_id IS NOT NULL
        AND e.source_type <> '${ACCOUNT_MEMORY_SOURCE_TYPE}'
        AND (
          vl.status = ANY($3::text[])
          OR (
            classification.value IS DISTINCT FROM e.latest_version_id
            AND vl.status <> ALL($4::text[])
          )
        )`,
    [
      engine.tenant,
      CLASSIFICATION_KEY_PREFIX,
      [...IN_FLIGHT_VERSION_STATUSES],
      [...TERMINAL_VERSION_STATUSES],
    ],
  )
  return result.rows[0]?.count ?? 0
}

function rawEventContent(row: SyncRow): Record<string, unknown> {
  // scrapedText/extractedText carry the parsed body so the fact extractor sees
  // real content, not just a url; the App ignores these extra fields.
  if (row.capture_kind === "file") {
    const meta = row.capture_meta ?? {}
    return {
      kind: "file",
      blobRef: meta["file_id"],
      filename: meta["filename"] ?? "文件",
      mime: meta["mime"] ?? "application/octet-stream",
      ...(row.content ? { extractedText: row.content } : {}),
    }
  }
  if (row.canonical_url !== null) {
    return {
      kind: "url",
      url: row.canonical_url,
      ...(row.title ? { title: row.title } : {}),
      ...(row.content ? { scrapedText: row.content } : {}),
    }
  }
  return { kind: "text", text: row.content ?? "" }
}

/**
 * @param since Returns only entries changed after this time (ISO 8601). Omitted means everything.
 *
 * The default stays a full snapshot: existing clients treat entries missing from a response as deleted.
 */
export async function syncChangesAsRawEvents(
  engine: Engine,
  since?: string,
): Promise<EvoSyncEvent[]> {
  // Status comes from the latest version and content from the current version, falling back to latest. Unpublished and
  // failed entries are listed too; otherwise a failed capture would never appear on the client.
  //
  // A change to the entry or to any of its versions counts as changed: `entries.updated_at` alone does not reflect
  // pipeline progress such as a version going from processing to done.
  const params: unknown[] = [engine.tenant, CLASSIFICATION_KEY_PREFIX]
  let sinceClause = ""
  if (since !== undefined && since !== "" && !Number.isNaN(Date.parse(since))) {
    params.push(since)
    sinceClause = `AND (e.updated_at > $${params.length} OR vl.updated_at > $${params.length})`
  }
  const result = await engine.db.query<SyncRow>(
    `SELECT e.id, e.latest_version_id,
            CASE WHEN ${legacyDefaultSpacePredicate("space")}
              THEN NULL ELSE e.collection_id END AS collection_id,
            e.source_type, e.occurred_at, e.canonical_url, e.created_at,
            d.content, d.title, cap.kind AS capture_kind, cap.meta AS capture_meta,
            vl.status AS latest_status, vl.error AS latest_error,
            classification.value AS classified_version_id,
            understanding.value AS understood_version_id,
            tag.confidence AS tag_confidence
       FROM entries e
       JOIN versions vl ON vl.id = e.latest_version_id
       LEFT JOIN versions vc ON vc.id = e.current_version_id
       LEFT JOIN documents d ON d.version_id = COALESCE(vc.id, vl.id)
       LEFT JOIN captures cap ON cap.version_id = COALESCE(vc.id, vl.id)
       JOIN collections space ON space.tenant = e.tenant AND space.id = e.collection_id
       LEFT JOIN meta classification ON classification.key = $2 || e.id
       LEFT JOIN meta understanding ON understanding.key = 'understood:' || e.id
       -- event_tags has primary key (tenant, entry_id), at most one row per entry,
       -- so this LEFT JOIN does not multiply the result set.
       LEFT JOIN event_tags tag ON tag.tenant = e.tenant AND tag.entry_id = e.id
      WHERE e.tenant = $1 AND e.deleted = FALSE AND e.latest_version_id IS NOT NULL
        AND e.source_type <> '${ACCOUNT_MEMORY_SOURCE_TYPE}'
        ${sinceClause}
      ORDER BY e.created_at ASC`,
    // The prefix carries the prompt version and must be the same constant the marker writer uses; with a literal, a
    // prompt version bump would make every entry read as unclassified.
    params,
  )
  return result.rows.map((row): EvoSyncEvent => {
    const status = processingStatus(row.latest_status)
    const classified = row.classified_version_id === row.latest_version_id
    const confirmState = classificationState(classified, row.tag_confidence)
    return {
      id: row.id,
      latestVersionId: row.latest_version_id,
      ...(row.collection_id !== null ? { collectionId: row.collection_id } : {}),
      userId: "user_001",
      idempotencyKey: row.id,
      // Columns come back as Date objects; the App needs ISO 8601.
      capturedAt: new Date(row.occurred_at ?? row.created_at).toISOString(),
      timezone: "Asia/Shanghai",
      source: { kind: row.source_type, deviceId: row.source_type },
      content: rawEventContent(row),
      processingStatus: status,
      classificationStatus: classified ? "done" : "pending",
      ...(confirmState === undefined ? {} : { classificationState: confirmState }),
      understandingStatus:
        row.understood_version_id === row.latest_version_id ? "done" : "pending",
      ...(status === "failed" && row.latest_error !== null ? { processingError: row.latest_error } : {}),
    }
  })
}
