import type { Engine } from "../engine.js"

/**
 * Entry-level facts the model needs that are not in the evidence chunks.
 *
 * - Saved time is `entries.created_at`. A chunk's `created_at` (`captured_at` in `recall-authority.ts`) changes when
 *   chunks are rebuilt and is not the saved time.
 * - Event time is `entries.occurred_at` (declared by the writer, usually null). The two are given to the model
 *   separately.
 * - Text state: only a link was stored, or the text is still being processed. A link capture first stores the URL as
 *   the text and writes a new version once the page is fetched; if the fetch fails, the text stays a URL. Only engine
 *   data is consulted: whether the current text is a URL and whether a newer version is being processed.
 *
 * Reads only entries the caller has already authorized; there is no ACL check here. The queries run in the engine's
 * tenant scope (RLS) and still state `tenant =` explicitly, so tenant isolation does not rest on the connection scope
 * alone.
 */
export type AnswerEntryFacts = {
  readonly entryId: string
  /** ISO 8601, UTC. */
  readonly capturedAt: string
  readonly occurredAt: string | null
  readonly sourceType: string
  readonly bodyState: AnswerEntryBodyState | null
}

/**
 * `link_only`: the text is a single URL (fetch failed or not done yet). `processing`: a newer version is being
 * processed.
 */
export type AnswerEntryBodyState = "link_only" | "processing"

/**
 * Web source types. A short text with a newer version in processing counts as still processing. Link refetch
 * (`link-refetch-backlog.ts`) is limited to these types too: a user note whose text is a single URL is the user's own
 * words and must not be replaced by a fetched page.
 */
export const WEB_SOURCE_TYPES: ReadonlySet<string> = new Set(["web", "wechat_article", "url", "link"])
/** A web text shorter than this (UTF-16 code units) with a newer version in processing is a placeholder. */
export const THIN_WEB_BODY_CHARS = 300
const LONE_URL = /^https?:\/\/\S+$/iu

export function classifyEntryBody(input: {
  readonly sourceType: string
  /** Start of the current text, enough to tell whether it is a single URL. */
  readonly bodyHead: string
  readonly bodyChars: number
  /** A newer version exists that is not processed yet. */
  readonly newerPending: boolean
}): AnswerEntryBodyState | null {
  const linkOnly = LONE_URL.test(input.bodyHead.trim())
  if (linkOnly) return input.newerPending ? "processing" : "link_only"
  if (input.newerPending && WEB_SOURCE_TYPES.has(input.sourceType) && input.bodyChars < THIN_WEB_BODY_CHARS) {
    return "processing"
  }
  return null
}

type FactsRow = {
  readonly id: string
  readonly captured_at: string
  readonly occurred_at: string | null
  readonly source_type: string
  readonly body_head: string | null
  readonly body_chars: number | null
  readonly newer_pending: boolean
}

/** Only the start of the text is read; deciding whether it is a URL does not need the full text. */
const BODY_HEAD_CHARS = 2_048

export async function loadAnswerEntryFacts(
  engine: Engine,
  entryIds: readonly string[],
): Promise<ReadonlyMap<string, AnswerEntryFacts>> {
  const unique = [...new Set(entryIds)]
  if (unique.length === 0) return new Map()
  const result = await engine.db.query<FactsRow>(
    `SELECT e.id,
            to_char(e.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS captured_at,
            to_char(e.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS occurred_at,
            e.source_type,
            d.body_head,
            d.body_chars,
            (e.latest_version_id IS DISTINCT FROM e.current_version_id
              AND latest.status IN ('accepted', 'processing', 'indexed')) AS newer_pending
       FROM entries e
       LEFT JOIN versions latest ON latest.id = e.latest_version_id
       LEFT JOIN LATERAL (
         SELECT left(content, ${BODY_HEAD_CHARS}) AS body_head, char_length(content) AS body_chars
           FROM documents WHERE version_id = e.current_version_id
          ORDER BY created_at DESC LIMIT 1
       ) d ON TRUE
      WHERE e.tenant = $1 AND e.id = ANY($2::text[])`,
    [engine.tenant, unique],
  )
  return new Map(result.rows.map((row) => [row.id, {
    entryId: row.id,
    capturedAt: row.captured_at,
    occurredAt: row.occurred_at,
    sourceType: row.source_type,
    bodyState: classifyEntryBody({
      sourceType: row.source_type,
      bodyHead: row.body_head ?? "",
      bodyChars: row.body_chars ?? 0,
      newerPending: row.newer_pending,
    }),
  }]))
}
