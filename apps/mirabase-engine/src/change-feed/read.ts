import { createHash } from "node:crypto"

import type { Queryable } from "@mirabase/database"

import { EngineError } from "../engine-error.js"
import { CONTENT_CHANGE_OPS, PROCESSING_OPS, type ChangeOp, type ProcessingDetail } from "./feed.js"
import { WAITER_RECHECK_MS, type ChangeWaiter } from "./waiters.js"

export type ChangeScope = { readonly tenantId: string; readonly spaceId: string }

export type ChangeRow = {
  readonly seq: number
  readonly op: ChangeOp
  readonly entry_id: string
  readonly path?: string
  readonly version_id?: string
  readonly actor_principal_id?: string
  readonly created_at: string
  /** Only on processing events: `<space_id>:<seq>`, for deduplicating webhook redeliveries. */
  readonly event_id?: string
  /** Only on processing events: `searchable`, `processed`, `no_content`, `failed` or `discarded`. */
  readonly state?: ProcessingDetail["state"]
  /** Only on `processed`: a follow-up job failed or is parked. */
  readonly degraded?: boolean
  /**
   * Only on `processed` for an entry that was distilled: the number of memories distilled. The memories themselves are
   * read through the API.
   */
  readonly memory_count?: number
  /** Only on `processing_failed`: a stable error code. */
  readonly error_code?: string
}

/** Events read by default: the content operations. Processing events must be requested with `ops`. */
export const DEFAULT_CHANGE_OPS: ReadonlySet<ChangeOp> = new Set(CONTENT_CHANGE_OPS)
const PROCESSING_OP_SET: ReadonlySet<string> = new Set(PROCESSING_OPS)

export type ChangePage = {
  readonly data: readonly ChangeRow[]
  readonly cursor: string
  readonly has_more: boolean
}

const MAX_SEQ = 9_223_372_036_854_775_807n

function spaceTag(scope: ChangeScope): string {
  return createHash("sha256").update(JSON.stringify([scope.tenantId, scope.spaceId]), "utf8").digest("hex").slice(0, 16)
}

/**
 * An opaque cursor. The Space tag only guards against mix-ups: a sequence number from another Space is a valid number
 * here but points into a different history.
 */
export function changeCursor(scope: ChangeScope, seq: bigint): string {
  return `ch1.${spaceTag(scope)}.${seq.toString()}`
}

export function parseChangeCursor(scope: ChangeScope, cursor: string): bigint {
  const match = /^ch1\.([0-9a-f]{16})\.(\d{1,19})$/u.exec(cursor)
  const seq = match?.[2] === undefined ? undefined : BigInt(match[2])
  if (match?.[1] !== spaceTag(scope) || seq === undefined || seq > MAX_SEQ) {
    throw new EngineError("validation_error", 422, "cursor does not belong to this Space", "cursor")
  }
  return seq
}

export async function latestChangeCursor(db: Queryable, scope: ChangeScope): Promise<string> {
  const rows = await db.query<{ readonly seq: string }>(
    "SELECT seq::text AS seq FROM space_change_heads WHERE tenant = $1 AND space_id = $2",
    [scope.tenantId, scope.spaceId],
  )
  return changeCursor(scope, BigInt(rows.rows[0]?.seq ?? "0"))
}

/**
 * Returns the start point of the most recent `count` events: reading from it to the head yields them. Events removed by
 * retention do not count, so the start never falls on a missing sequence number. With no events the start is the head.
 */
export async function recentChangeStart(db: Queryable, scope: ChangeScope, count: number): Promise<{ readonly after: bigint; readonly capped: boolean }> {
  const row = (await db.query<{ readonly head: string; readonly oldest: string | null }>(
    `SELECT COALESCE((SELECT seq FROM space_change_heads WHERE tenant = $1 AND space_id = $2), 0)::text AS head,
            (SELECT min(seq)::text FROM space_change_events WHERE tenant = $1 AND space_id = $2) AS oldest`,
    [scope.tenantId, scope.spaceId],
  )).rows[0]
  const head = BigInt(row?.head ?? "0")
  if (row?.oldest === null || row?.oldest === undefined) return { after: head, capped: false }
  const floor = BigInt(row.oldest) - 1n
  const start = head - BigInt(count)
  return start > floor ? { after: start, capped: true } : { after: floor, capped: false }
}

function cursorExpired(): EngineError {
  return new EngineError("cursor_expired", 410, "this cursor is past the change feed's retention; resync from tree", "cursor")
}

type StoredChange = {
  readonly head: string
  readonly read_root: string | null
  readonly ancestor_ids: readonly string[] | null
  readonly prior_ancestor_ids: readonly string[] | null
  readonly seq: string | null
  readonly op: ChangeOp | null
  readonly entry_id: string | null
  readonly path: string | null
  readonly version_id: string | null
  readonly actor_principal_id: string | null
  readonly created_at: string | null
  readonly detail?: ProcessingDetail | null
}

// Times are read as text, not through a JS Date, which keeps only milliseconds. The head and the events come from one
// statement and one snapshot; reading the head separately would misjudge writes committed in between as expired.
//
// The caller's read root is read in the same statement for the same reason: a change of the root and later writes are
// either both visible or both invisible, so events under a new root are never passed by the old one. It is NULL when
// `$5` is NULL (a branch reading main, no principal).
const READ_CHANGES_SQL = `
  SELECT head.seq::text AS head, head.read_root, event.seq::text AS seq, event.op, event.entry_id, event.path,
         event.version_id, event.actor_principal_id, event.ancestor_ids, event.prior_ancestor_ids,
         to_char(event.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
    FROM (SELECT COALESCE((SELECT seq FROM space_change_heads WHERE tenant = $1 AND space_id = $2), 0) AS seq,
                 (SELECT acl.read_root_node_id FROM space_acl AS acl
                    JOIN collections AS space ON space.tenant = acl.tenant AND space.id = acl.space_id
                   WHERE acl.tenant = $1 AND acl.space_id = $2 AND acl.principal_id = $5
                     AND space.owner_principal_id IS DISTINCT FROM acl.principal_id) AS read_root) AS head
    LEFT JOIN LATERAL (
      SELECT * FROM space_change_events
       WHERE tenant = $1 AND space_id = $2 AND seq > $3::bigint
       ORDER BY seq LIMIT $4
    ) AS event ON TRUE
   ORDER BY event.seq`

const READ_CHANGES_WITH_DETAIL_SQL = READ_CHANGES_SQL.replace(
  "event.version_id, event.actor_principal_id, event.ancestor_ids, event.prior_ancestor_ids,",
  "event.version_id, event.actor_principal_id, event.ancestor_ids, event.prior_ancestor_ids, event.detail,",
)

function toChange(row: StoredChange, spaceId: string): ChangeRow | undefined {
  if (row.seq === null || row.op === null || row.entry_id === null || row.created_at === null) return undefined
  const processing = PROCESSING_OP_SET.has(row.op)
  const detail = processing ? row.detail ?? undefined : undefined
  return {
    seq: Number(row.seq),
    op: row.op,
    entry_id: row.entry_id,
    ...(row.path === null ? {} : { path: row.path }),
    ...(row.version_id === null ? {} : { version_id: row.version_id }),
    ...(row.actor_principal_id === null ? {} : { actor_principal_id: row.actor_principal_id }),
    created_at: row.created_at,
    ...(processing ? { event_id: `${spaceId}:${row.seq}` } : {}),
    ...(detail === undefined ? {} : {
      state: detail.state,
      ...(detail.degraded === undefined ? {} : { degraded: detail.degraded }),
      ...(detail.memory_count === undefined ? {} : { memory_count: detail.memory_count }),
      ...(detail.error_code === undefined ? {} : { error_code: detail.error_code }),
    }),
  }
}

/**
 * Sequence numbers have no gaps, so no separate watermark is stored: if the first event after `after` is not
 * `after + 1`, retention removed it. If the read is interrupted only the part before the break is returned; the next
 * request lands on the break and gets 410. No event is skipped.
 */
export async function readChanges(
  db: Queryable,
  scope: ChangeScope,
  input: { readonly after: bigint; readonly limit: number; readonly ops?: ReadonlySet<ChangeOp> },
): Promise<ChangePage> {
  return (await readChangeWindow(db, scope, { ...input, principalId: undefined })).page
}

export type ScopedChangePage = {
  readonly page: ChangePage
  /** The last raw sequence number read for this page; `cursor` points at it. */
  readonly last: bigint
}

/**
 * Reads a page rewritten and filtered by the caller's read root. Expiry is still judged on raw sequence numbers and
 * filtering comes after: a page reads at most `limit` raw events and may return fewer or none, `cursor` points at the
 * last one read, and `has_more` is computed on raw sequence numbers. Without a read root it equals `readChanges`.
 */
export async function readScopedChanges(
  db: Queryable,
  scope: ChangeScope,
  input: { readonly after: bigint; readonly limit: number; readonly principalId: string; readonly ops?: ReadonlySet<ChangeOp> },
): Promise<ScopedChangePage> {
  return readChangeWindow(db, scope, input)
}

async function readChangeWindow(
  db: Queryable,
  scope: ChangeScope,
  input: { readonly after: bigint; readonly limit: number; readonly principalId: string | undefined; readonly ops?: ReadonlySet<ChangeOp> },
): Promise<ScopedChangePage> {
  const { after, limit } = input
  // Processing events go only to callers that request them. As with the read root, a page is read by raw sequence and
  // filtered afterwards, so it may be shorter or empty.
  const ops = input.ops ?? DEFAULT_CHANGE_OPS
  const withDetail = [...ops].some((op) => PROCESSING_OP_SET.has(op))
  const rows = (await db.query<StoredChange>(
    withDetail ? READ_CHANGES_WITH_DETAIL_SQL : READ_CHANGES_SQL,
    [scope.tenantId, scope.spaceId, after.toString(), limit + 1, input.principalId ?? null],
  )).rows
  const head = BigInt(rows[0]?.head ?? "0")
  const readRoot = rows[0]?.read_root ?? null
  if (after > head) throw cursorExpired()
  const data: ChangeRow[] = []
  let last = after
  let read = 0
  for (const row of rows) {
    const change = toChange(row, scope.spaceId)
    if (change === undefined || row.seq === null || BigInt(row.seq) !== last + 1n || read === limit) break
    read += 1
    last += 1n
    const visible = readRoot === null ? change : scopedChange(change, row, readRoot)
    if (visible !== undefined && ops.has(visible.op)) data.push(visible)
  }
  if (read === 0 && after < head) throw cursorExpired()
  return { page: { data, cursor: changeCursor(scope, last), has_more: last < head }, last }
}

/**
 * The event as seen by a caller with read root R. `in(x)` means `x` is non-null and contains R. Events without
 * ancestors (entries without a path, rows from before migration 0100) are omitted: the failure mode is to return less.
 */
function scopedChange(change: ChangeRow, row: StoredChange, readRoot: string): ChangeRow | undefined {
  const inside = (ids: readonly string[] | null): boolean => ids !== null && ids.includes(readRoot)
  const now = inside(row.ancestor_ids)
  if (change.op !== "move") return now ? change : undefined
  const before = inside(row.prior_ancestor_ids)
  if (now && before) return change
  if (now) return { ...change, op: "create" }
  if (!before) return undefined
  const { path: _path, ...rest } = change
  return { ...rest, op: "delete" }
}

/**
 * Long polling. Returns the first page if it has content, otherwise waits in the Hub. `read` runs outside the wait,
 * which holds no transaction or connection. `reauthorize` runs before the awaited content is returned: the key may have
 * been revoked, or the caller removed from the Space, during the wait.
 */
export async function waitForChanges<Page extends { readonly data: readonly unknown[] }>(input: {
  readonly read: () => Promise<Page>
  readonly reauthorize: () => Promise<void>
  readonly enter: () => ChangeWaiter
  readonly waitMs: number
  readonly signal?: AbortSignal
  readonly recheckMs?: number
}): Promise<Page> {
  const first = await input.read()
  if (first.data.length > 0 || input.waitMs <= 0) return first
  const recheckMs = input.recheckMs ?? WAITER_RECHECK_MS
  const deadline = performance.now() + input.waitMs
  const waiter = input.enter()
  try {
    // Reads again after registering: a notification that arrives between the read and the registration has no receiver.
    let page = await input.read()
    while (page.data.length === 0) {
      const remaining = deadline - performance.now()
      if (remaining <= 0 || input.signal?.aborted === true) return page
      await waiter.next(Math.min(remaining, recheckMs), input.signal)
      page = await input.read()
    }
    await input.reauthorize()
    return page
  } finally {
    waiter.leave()
  }
}
