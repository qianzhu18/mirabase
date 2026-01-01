import type { Queryable } from "@mirabase/database"
import { z } from "zod"

import type { AuthContext } from "../access/auth/index.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import {
  AS_OF_HISTORY_DAYS, asOfHistoryTooLarge, readChangeSeqAt, trashedAtSql, AS_OF_MAX_ENTRIES, filesAt, listTreeAt, placementInReadRoot, placementsAt, readLiveFileNodes,
  readSpaceHistoryAt, unresolvedCandidates, type AsOfTreeNode, type FilePlacement,
} from "../paths/as-of.js"
import type { ParsedPath } from "../paths/normalize.js"
import { readCallerReadRoot } from "../paths/read-root.js"
import { pathNotFound } from "../paths/store.js"
import { versionAtSql } from "../entries/as-of.js"
import { entryVisibility } from "../entries/entry-store.js"
import { readDeveloperEntry, type DeveloperEntry } from "./resources/developer-entry.js"

/**
 * `as_of`: reading the developer API as it stood at an earlier moment.
 *
 * One rule decides what may come back: **`as_of` selects among what the caller can read now; it never widens it.** A
 * file read resolves to an entry and one of its versions and then goes through the same read as `?version=`; a memory
 * read is a filter over the rows `GET /v2/memories` can already return; retrieval keeps only hits whose version is the
 * one that was current then. So an entry in the trash, a purged entry, a forgotten memory, anything outside the
 * caller's Spaces, read root or metadata scope is as unreadable through `as_of` as it is without it.
 *
 * What is derived from where:
 *
 * - The version of an entry at the moment comes from `versions` (complete and never swept): the newest version written
 *   at or before it that is part of the entry's history (`versionAtSql`). This works for any moment.
 * - Where a file was (its path, whether it was in the trash) comes from the change feed, which is kept for
 *   `AS_OF_HISTORY_DAYS`. Reads that need it refuse older moments with 422 `as_of_out_of_range` rather than answer
 *   from an incomplete history (`assertWithinPathHistory`). See `paths/as-of.ts` for the derivation and for the one
 *   case it cannot decide (409 `as_of_unresolved`).
 */

const AsOfSchema = z.iso.datetime({ offset: true })

export type AsOf = {
  /**
   * The instant in UTC with microsecond digits, as passed to PostgreSQL: the caller's digits when it gave more than
   * three, otherwise the last microsecond of the millisecond it named (`parseAsOf`).
   */
  readonly text: string
  /** UTC, millisecond precision, for response headers and bodies. */
  readonly iso: string
  readonly at: Date
}

/** No data is older than the service; earlier instants are refused before they reach the database. */
const EARLIEST_MOMENT_MS = Date.UTC(2000, 0, 1)

/** Clock skew allowed between the caller and this server before a moment counts as the future. */
const FUTURE_TOLERANCE_MS = 5_000

export function asOfOutOfRange(message: string, field = "as_of"): EngineError {
  return new EngineError("as_of_out_of_range", 422, message, field)
}

export function asOfUnresolved(field = "path"): EngineError {
  return new EngineError(
    "as_of_unresolved", 409,
    "a file that existed at that moment was moved or renamed since, and its earlier path is no longer on record; read it by entry id with as_of",
    field,
  )
}

/** An RFC 3339 instant with an offset, not in the future. */
export function parseAsOf(raw: string, field = "as_of"): AsOf {
  if (!AsOfSchema.safeParse(raw).success) {
    throw new EngineError("validation_error", 422, "as_of must be an RFC 3339 time with an offset, such as 2026-11-20T08:00:00Z", field)
  }
  const at = new Date(raw)
  if (Number.isNaN(at.getTime())) throw new EngineError("validation_error", 422, "as_of is not a valid time", field)
  if (at.getTime() > Date.now() + FUTURE_TOLERANCE_MS) throw asOfOutOfRange("as_of is in the future; omit it to read the present", field)
  if (at.getTime() < EARLIEST_MOMENT_MS) throw asOfOutOfRange("as_of is earlier than anything stored", field)
  // The database gets a UTC instant built here, never the caller's string: an offset or a year PostgreSQL would not
  // parse must not become a 500. Digits beyond milliseconds are carried over (up to microseconds).
  //
  // A moment given to the millisecond or coarser stands for that whole millisecond, so the bound is its last
  // microsecond. This API writes times to the millisecond (a version's `created_at`, a memory's `valid_to`) while rows
  // keep microseconds: without this, the `created_at` of a version echoed back as `as_of` falls a few hundred
  // microseconds before the version and reads the one before it. A moment with more than three
  // fractional digits is exact. Two rows written within one millisecond cannot be told apart by a millisecond moment:
  // it reads the later.
  const iso = at.toISOString()
  const fraction = /\.(\d+)/u.exec(raw)?.[1] ?? ""
  const text = fraction.length <= 3 ? `${iso.slice(0, 23)}999Z` : `${iso.slice(0, 19)}.${fraction.slice(0, 6)}Z`
  return { text, iso, at }
}

/** `?as_of=` given at most once. */
export function asOfQuery(raw: Readonly<Record<string, readonly string[]>>): AsOf | undefined {
  const values = raw["as_of"]
  if (values === undefined) return undefined
  if (values.length !== 1) throw new EngineError("validation_error", 422, "query parameter must be specified once", "as_of")
  return parseAsOf(values[0] ?? "")
}

export function pathHistoryStart(now = Date.now()): Date {
  return new Date(now - AS_OF_HISTORY_DAYS * 86_400_000)
}

/**
 * For reads that depend on the change feed (paths, trash state): events older than the retention are swept, so an
 * earlier moment cannot be rebuilt.
 */
export function assertWithinPathHistory(asOf: AsOf, field = "as_of"): void {
  const start = pathHistoryStart()
  if (asOf.at.getTime() < start.getTime()) {
    throw asOfOutOfRange(
      `paths and trash state are on record for ${String(AS_OF_HISTORY_DAYS)} days; as_of may not be earlier than ${start.toISOString()} (versions of an entry can be read by id for any time)`,
      field,
    )
  }
}

export type VersionAt = {
  readonly versionId: string
  readonly sizeBytes: number
  readonly mediaType: string
  readonly modifiedAt: string
}

type VersionAtRow = {
  readonly entry_id: string
  readonly version_id: string
  readonly size: string | null
  readonly mime: string | null
  readonly capture_kind: string | null
  readonly created_at: string | Date
}

/**
 * Of these entries, the ones the caller can read now (same visibility as reading the entry: Space access, read root,
 * metadata scope, agent-private memory; not in the trash) that had a version at the moment, with that version. Entries
 * missing from the result are either unreadable now or did not exist then; the caller must not tell the two apart.
 */
export async function readVersionsAt(
  db: Queryable,
  auth: AuthContext,
  entryIds: readonly string[],
  asOf: AsOf,
  /** Only entries that are in this Space now: a read by path is a read of one Space. */
  spaceId?: string,
): Promise<ReadonlyMap<string, VersionAt>> {
  if (entryIds.length === 0) return new Map()
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const ids = `$${String(params.push([...new Set(entryIds)]))}`
  const moment = `$${String(params.push(asOf.text))}`
  const space = spaceId === undefined ? [] : [`e.collection_id = $${String(params.push(spaceId))}`]
  const rows = await db.query<VersionAtRow>(
    `SELECT e.id AS entry_id, then_version.id AS version_id, then_capture.meta ->> 'size' AS size, then_capture.meta ->> 'mime' AS mime,
            then_capture.kind AS capture_kind, then_version.created_at
       ${scope.from}
       JOIN versions AS then_version ON then_version.id = ${versionAtSql("e", moment)}
       LEFT JOIN captures AS then_capture ON then_capture.version_id = then_version.id
      WHERE ${[...scope.where, "e.deleted = FALSE", `e.id = ANY(${ids}::text[])`, ...space].join(" AND ")}`,
    params,
  )
  return new Map(rows.rows.map((row) => [row.entry_id, {
    versionId: row.version_id,
    sizeBytes: row.size !== null && /^[0-9]{1,18}$/u.test(row.size) ? Number(row.size) : 0,
    mediaType: row.mime !== null && row.mime !== "" ? row.mime : row.capture_kind === "content" ? "text/plain" : "application/octet-stream",
    modifiedAt: new Date(row.created_at).toISOString(),
  }]))
}

/**
 * The version of one entry at the moment, for reads by id. The entry was already read under the caller's visibility.
 * 404 when it had no version yet: the same answer as an entry that does not exist.
 */
export async function entryVersionAt(engine: Engine, auth: AuthContext, entry: DeveloperEntry, asOf: AsOf): Promise<VersionAt> {
  const version = (await readVersionsAt(engine.db, auth, [entry.id], asOf)).get(entry.id)
  if (version === undefined) throw new EngineError("not_found", 404, "Entry not found", "entry_id")
  return version
}

export type FileAt = {
  readonly entry: DeveloperEntry
  readonly version: VersionAt
  /** The path as it was written at the moment. */
  readonly path: string
}

type SpaceFilesAt = {
  readonly files: readonly FilePlacement[]
  readonly readRoot: string | undefined
  readonly history: Awaited<ReturnType<typeof readSpaceHistoryAt>>
  /** Position of the change feed at the moment (`readChangeSeqAt`); undefined for a caller with a read root. */
  readonly changeSeq: bigint | undefined
}

async function readSpaceFilesAt(engine: Engine, auth: AuthContext, spaceId: string, asOf: AsOf): Promise<SpaceFilesAt> {
  assertWithinPathHistory(asOf)
  const scope = { tenantId: auth.tenant_id, spaceId }
  // One snapshot for the three reads: a move committed between them would otherwise place a file twice or not at all.
  return engine.db.transaction(async (tx) => {
    await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
    const readRoot = await readCallerReadRoot(tx, auth, spaceId)
    const history = await readSpaceHistoryAt(tx, scope, asOf.text, readRoot)
    const live = await readLiveFileNodes(tx, scope, readRoot)
    // The feed's position at a moment counts every write of the Space. A member with a read root would read off it
    // how much was written outside the root, and when; such a caller gets no position (the route answers with the
    // head, as the live tree does).
    const changeSeq = readRoot === undefined ? await readChangeSeqAt(tx, scope, asOf.text) : undefined
    const files = filesAt(history, live).filter((file) => placementInReadRoot(readRoot, file))
    return { files, readRoot, history, changeSeq }
  })
}

/**
 * The file that was at this path at the moment. The caller has already checked that the Space is visible.
 *
 * 404 covers: nothing was there; the entry there is not readable now (trash, purge, read root, metadata scope); with a
 * read root, the file was outside it then. 409 `as_of_unresolved` only when nothing was found and an entry the caller
 * can read now existed then at an unknown path of the same depth.
 */
export async function resolveFileAt(engine: Engine, auth: AuthContext, spaceId: string, path: ParsedPath, asOf: AsOf): Promise<FileAt> {
  const state = await readSpaceFilesAt(engine, auth, spaceId, asOf)
  // Everything below is decided from entries the caller can read now. An entry at this path that is unreadable now
  // (trash, purge, another Space, outside the scope) is treated exactly as if nothing had been there: otherwise the
  // difference between this 404 and the 409 below would confirm that it was.
  const placed = placementsAt(state.files, path)
  const versions = await readVersionsAt(engine.db, auth, placed.map((file) => file.entryId), asOf, spaceId)
  const hits = placed.filter((file) => versions.has(file.entryId))
  if (hits.length > 1) throw asOfUnresolved()
  const [hit] = hits
  const version = hit === undefined ? undefined : versions.get(hit.entryId)
  if (hit !== undefined && version !== undefined) {
    const entry = await readDeveloperEntry(engine.db, auth, hit.entryId)
    if (entry !== undefined) return { entry, version, path: hit.path.display }
  }
  const candidates = unresolvedCandidates(state.history, { depth: path.keys.length, readRoot: state.readRoot })
  if (candidates.length > 0) {
    // Only an entry the caller can read now, and that existed then, makes the answer "unknown"; otherwise a 409 would
    // reveal that something unreadable was moved.
    const readable = await readVersionsAt(engine.db, auth, candidates.map((candidate) => candidate.entryId), asOf, spaceId)
    if (readable.size > 0) throw asOfUnresolved()
  }
  throw pathNotFound("path")
}

export type TreeAtRow = {
  readonly path: string
  readonly name: string
  readonly kind: "dir" | "file"
  readonly entry_id?: string
  readonly version_id?: string
  readonly size_bytes?: number
  readonly media_type?: string
  readonly modified_at?: string
}

export type TreeAtPage = {
  readonly rows: readonly TreeAtRow[]
  readonly nextCursor?: string
  /**
   * Entries the caller can read now that existed at the moment but whose path then is not on record: they are missing
   * from every listing of this Space at this moment. Zero means the listing is complete.
   */
  readonly unresolvedEntries: number
  /** Position of the change feed at the moment: `changes` from it returns what happened since. Not for a read root. */
  readonly changeSeq: bigint | undefined
}

function treeCursor(key: string): string {
  return `a.${Buffer.from(key, "utf8").toString("base64url")}`
}

function readTreeCursor(cursor: string | undefined): string | undefined {
  if (cursor === undefined) return undefined
  const value = cursor.startsWith("a.") ? Buffer.from(cursor.slice(2), "base64url").toString("utf8") : ""
  if (value === "" || value.includes("\0")) throw new EngineError("validation_error", 422, "cursor does not belong to this listing", "cursor")
  return value
}

function cursorKey(node: AsOfTreeNode): string {
  // Directories sort before a file of the same key; the cursor carries the kind so paging resumes after the right one.
  return `${node.key}\u0001${node.kind === "dir" ? "0" : "1"}`
}

/**
 * Lists a directory as it was at the moment. Only files the caller can read now are listed (and only the directories
 * they imply), so a member with a read root sees the root and what was under it. Returns undefined for a path that did
 * not exist then, was outside the read root, or is the Space root for a member with a read root (as on the live tree).
 */
export async function listTreeAsOf(
  engine: Engine,
  auth: AuthContext,
  spaceId: string,
  query: { readonly path: ParsedPath; readonly recursive: boolean; readonly limit: number; readonly cursor?: string },
  asOf: AsOf,
): Promise<TreeAtPage | undefined> {
  const state = await readSpaceFilesAt(engine, auth, spaceId, asOf)
  if (state.readRoot !== undefined && query.path.keys.length === 0) return undefined
  if (state.files.length > AS_OF_MAX_ENTRIES) throw asOfHistoryTooLarge()
  const versions = await readVersionsAt(engine.db, auth, state.files.map((file) => file.entryId), asOf, spaceId)
  const readable = state.files.filter((file) => versions.has(file.entryId))
  const nodes = listTreeAt(readable, query)
  if (nodes === undefined) return undefined
  const after = readTreeCursor(query.cursor)
  const rest = after === undefined ? nodes : nodes.filter((node) => Buffer.compare(Buffer.from(cursorKey(node)), Buffer.from(after)) > 0)
  const page = rest.slice(0, query.limit)
  const last = page.at(-1)
  const candidates = unresolvedCandidates(state.history, { readRoot: state.readRoot })
  const unresolved = candidates.length === 0 ? 0
    : (await readVersionsAt(engine.db, auth, candidates.map((candidate) => candidate.entryId), asOf, spaceId)).size
  return {
    rows: page.map((node): TreeAtRow => {
      if (node.kind === "dir") return { path: node.path, name: node.name, kind: "dir" }
      const version = versions.get(node.entryId)
      return {
        path: node.path, name: node.name, kind: "file", entry_id: node.entryId,
        ...(version === undefined ? {} : {
          version_id: version.versionId, size_bytes: version.sizeBytes, media_type: version.mediaType, modified_at: version.modifiedAt,
        }),
      }
    }),
    ...(rest.length > query.limit && last !== undefined ? { nextCursor: treeCursor(cursorKey(last)) } : {}),
    unresolvedEntries: unresolved,
    changeSeq: state.changeSeq,
  }
}

export type NotSearchableAt = {
  readonly count: number
  readonly capped: boolean
  readonly entries: readonly { readonly entry_id: string; readonly version_id: string }[]
}

const NOT_SEARCHABLE_COUNT_CAP = 100
const NOT_SEARCHABLE_LISTED = 20

/**
 * What retrieval at a moment cannot answer from: entries in these Spaces that the caller can read now, that existed and
 * were not in the trash then, and whose version of that moment is not the indexed one (they changed since). The search
 * index holds current versions only, so the text those entries had then is absent from the result; the caller is told
 * which, with the version to read by id. `updated_at` moves with every version switch, so it bounds the scan.
 */
export async function readNotSearchableAt(engine: Engine, auth: AuthContext, spaceIds: readonly string[], asOf: AsOf): Promise<NotSearchableAt> {
  if (spaceIds.length === 0) return { count: 0, capped: false, entries: [] }
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const moment = `$${String(params.push(asOf.text))}`
  const spaces = `$${String(params.push([...spaceIds]))}`
  const tenant = `$${String(params.push(auth.tenant_id))}`
  const rows = await engine.db.query<{ readonly entry_id: string; readonly version_id: string }>(
    `WITH trashed AS MATERIALIZED (${trashedAtSql(tenant, moment, { spaceIds: spaces })})
     SELECT changed.entry_id, changed.version_id FROM (
       SELECT e.id AS entry_id, e.current_version_id, ${versionAtSql("e", moment)} AS version_id
         ${scope.from}
        WHERE ${[...scope.where, "e.deleted = FALSE", `e.collection_id = ANY(${spaces}::text[])`, `e.updated_at > ${moment}::timestamptz`].join(" AND ")}
          AND NOT EXISTS (SELECT 1 FROM trashed WHERE trashed.entry_id = e.id)
     ) AS changed
      WHERE changed.version_id IS NOT NULL AND changed.version_id IS DISTINCT FROM changed.current_version_id
      ORDER BY changed.entry_id
      LIMIT ${String(NOT_SEARCHABLE_COUNT_CAP + 1)}`,
    params,
  )
  return {
    count: Math.min(rows.rows.length, NOT_SEARCHABLE_COUNT_CAP),
    capped: rows.rows.length > NOT_SEARCHABLE_COUNT_CAP,
    entries: rows.rows.slice(0, NOT_SEARCHABLE_LISTED).map((row) => ({ entry_id: row.entry_id, version_id: row.version_id })),
  }
}
