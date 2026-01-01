import type { Queryable } from "@mirabase/database"
import { versionEditOf, VersionEditSchema } from "../entries/version-edit.js"
import { z } from "zod"

import { EngineError } from "../engine-error.js"
import { TENANT_ADMIN_ROLE } from "./api-key-service.js"
import type { AuthContext } from "../access/auth/index.js"
import { entryVisibility, readVisibleEntry, visibleVersionSql } from "../entries/entry-store.js"
import { readCallerReadRoot } from "../paths/read-root.js"
import { authContentNarrowed, authSpaceBound, spaceAccessMode, spaceAccessPredicate } from "../access/space-access.js"

/**
 * Lineage of an entry: where it came from (`origin`) and how each of its versions came about. Derived from existing
 * columns and `captures.provenance`; no extra table.
 *
 * Each hop of a copy chain is checked for visibility. An invisible hop reports only `visible: false` and ends the
 * chain, without an id: an id would reveal what exists in another Space. A purged source reports its id with `purged`:
 * the id is not user text and the tombstone row remains.
 */
export const LINEAGE_CHAIN_MAX_HOPS = 16

const StoredLineageSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("copy"), entry_id: z.string(), version_id: z.string() }),
  z.object({ kind: z.literal("branch_merge"), branch_id: z.string() }),
])

type StoredLineage = z.infer<typeof StoredLineageSchema>

export const LineageRefSchema = z.object({
  visible: z.boolean(),
  entry_id: z.string().optional(),
  version_id: z.string().optional(),
  purged: z.literal(true).optional(),
}).strict()

export type LineageRef = z.infer<typeof LineageRefSchema>

const VersionKindSchema = z.enum(["create", "edit", "revert", "title", "proposal_accept", "branch_merge", "copy"])

export const LineageSchema = z.object({
  entry_id: z.string(),
  origin: z.object({
    kind: z.enum(["created", "copy", "branch_merge"]),
    source: LineageRefSchema.optional(),
    branch_id: z.string().optional(),
    chain: z.array(LineageRefSchema).optional(),
    chain_truncated: z.literal(true).optional(),
  }).strict(),
  data: z.array(z.object({
    version_id: z.string(),
    parent_version_ids: z.array(z.string()),
    created_at: z.string(),
    author_principal_id: z.string().optional(),
    kind: VersionKindSchema,
    restored_from: z.string().optional(),
    proposal_id: z.string().optional(),
    branch_id: z.string().optional(),
    message: z.string().optional(),
    /** The caller's session that this version belongs to (`session_id` given at write time). */
    session_id: z.string().optional(),
    /**
     * The key and client that wrote the version (recorded since migration 0140). Only for callers who may read the
     * request log, where the same facts appear: a tenant admin with `knowledge:manage` and an un-narrowed credential.
     */
    written_by: z.object({
      key_id: z.string().optional(),
      client: z.string().optional(),
      client_name: z.string().optional(),
      client_version: z.string().optional(),
    }).strict().optional(),
    /** How the bytes were written (`entries/version-edit.ts`); absent for versions written before it was recorded. */
    edit: VersionEditSchema.optional(),
  }).strict()),
  next_cursor: z.string().optional(),
}).strict()

export type Lineage = z.infer<typeof LineageSchema>

type LineageVersion = Lineage["data"][number]

function storedLineage(value: unknown): StoredLineage | undefined {
  const parsed = StoredLineageSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

/**
 * The provenance of the first version is the origin of the entry. Reads only ids and the lineage in provenance, never
 * content.
 */
async function originLineage(db: Queryable, tenantId: string, entryId: string): Promise<StoredLineage | undefined> {
  const rows = await db.query<{ readonly lineage: unknown }>(
    `SELECT cap.provenance -> 'lineage' AS lineage
       FROM versions AS ver
       JOIN entries AS e ON e.id = ver.entry_id AND e.tenant = $1
       LEFT JOIN captures AS cap ON cap.version_id = ver.id
      WHERE ver.entry_id = $2
      ORDER BY ver.created_at, ver.id LIMIT 1`,
    [tenantId, entryId],
  )
  return storedLineage(rows.rows[0]?.lineage)
}

/**
 * A purged entry has no visible row, so the visibility of its former Space decides: the id is given only if the caller
 * can see that Space.
 */
async function spaceVisible(db: Queryable, auth: AuthContext, spaceId: string): Promise<boolean> {
  const params: unknown[] = [auth.tenant_id, spaceId, auth.principal_id]
  const bound = authSpaceBound(auth)
  const narrowed = bound === undefined ? "" : `AND l.id = ANY($${String(params.push(bound))}::text[])`
  const rows = await db.query(
    `SELECT 1 FROM collections AS l
      WHERE l.tenant = $1 AND l.id = $2 AND l.deleted = FALSE AND l.state = 'active'
        AND ${spaceAccessPredicate("l", "$3", spaceAccessMode(auth))} ${narrowed}`,
    params,
  )
  return rows.rows.length > 0
}

type Hop = { readonly ref: LineageRef; readonly next: boolean }

/** Resolves one hop. A visible entry in the trash counts as visible: the caller can restore it. */
async function resolveHop(db: Queryable, auth: AuthContext, source: { readonly entry_id: string; readonly version_id: string }): Promise<Hop> {
  const hidden: Hop = { ref: { visible: false }, next: false }
  const row = (await db.query<{ readonly collection_id: string | null; readonly deletion_mode: string | null }>(
    "SELECT collection_id, deletion_mode FROM entries WHERE tenant = $1 AND id = $2", [auth.tenant_id, source.entry_id],
  )).rows[0]
  if (row === undefined) return hidden
  const ref = { visible: true, entry_id: source.entry_id, version_id: source.version_id }
  if (row.deletion_mode === "purge") {
    // A purged entry has no node, so for a caller with a read root it cannot be told whether it was inside the root: it
    // is always invisible.
    return row.collection_id !== null && await spaceVisible(db, auth, row.collection_id)
      && await readCallerReadRoot(db, auth, row.collection_id) === undefined
      ? { ref: { ...ref, purged: true }, next: false }
      : hidden
  }
  return await readVisibleEntry(db, auth, source.entry_id, { includeDeleted: true }) === undefined ? hidden : { ref, next: true }
}

async function copyChain(db: Queryable, auth: AuthContext, sourceEntryId: string): Promise<Pick<Lineage["origin"], "chain" | "chain_truncated">> {
  const chain: LineageRef[] = []
  let current = sourceEntryId
  for (;;) {
    const upstream = await originLineage(db, auth.tenant_id, current)
    if (upstream?.kind !== "copy") break
    if (chain.length === LINEAGE_CHAIN_MAX_HOPS) return { chain, chain_truncated: true }
    const hop = await resolveHop(db, auth, upstream)
    chain.push(hop.ref)
    if (!hop.next) break
    current = upstream.entry_id
  }
  return chain.length === 0 ? {} : { chain }
}

async function readOrigin(db: Queryable, auth: AuthContext, entryId: string): Promise<Lineage["origin"]> {
  const lineage = await originLineage(db, auth.tenant_id, entryId)
  if (lineage === undefined) return { kind: "created" }
  if (lineage.kind === "branch_merge") return { kind: "branch_merge", branch_id: lineage.branch_id }
  const source = await resolveHop(db, auth, lineage)
  return { kind: "copy", source: source.ref, ...(source.next ? await copyChain(db, auth, lineage.entry_id) : {}) }
}

type VersionRow = {
  readonly version_id: string
  readonly parent_version_ids: string[]
  readonly created_at: string | Date
  readonly created_at_text: string
  readonly actor_kind: string
  readonly actor_ref: string | null
  readonly message: string | null
  readonly key_id: string | null
  readonly client: string | null
  readonly client_name: string | null
  readonly client_version: string | null
  readonly restored_from: string | null
  readonly lineage: unknown
  readonly accepted_proposal_id: string | null
  readonly session_id: string | null
  readonly updated_from: string | null
  readonly title: string | null
  readonly parent_title: string | null
  readonly same_bytes: boolean
  readonly edit: unknown
}

/**
 * Derives the kind of a version from existing columns and provenance, in this order: accepted proposal, revert, copy or
 * merge, first version, title change only, otherwise edit.
 * Merged versions without a recorded branch report `edit`. A title change only means the title changed and the original
 * did not (same original or same hash).
 */
function versionKind(row: VersionRow): Pick<LineageVersion, "kind" | "proposal_id" | "branch_id" | "restored_from"> {
  if (row.accepted_proposal_id !== null) return { kind: "proposal_accept", proposal_id: row.accepted_proposal_id }
  if (row.restored_from !== null) return { kind: "revert", restored_from: row.restored_from }
  const lineage = storedLineage(row.lineage)
  if (lineage?.kind === "copy") return { kind: "copy" }
  if (lineage?.kind === "branch_merge") return { kind: "branch_merge", branch_id: lineage.branch_id }
  if (row.updated_from === null) return { kind: "create" }
  if (row.same_bytes && row.parent_title !== row.title) return { kind: "title" }
  return { kind: "edit" }
}

/** Whether the caller sees who wrote each version: the same rule as the request log (`developer-request-log-routes.ts`). */
function seesWriters(auth: AuthContext): boolean {
  return auth.roles.includes(TENANT_ADMIN_ROLE) && auth.capabilities.includes("knowledge:manage") && !authContentNarrowed(auth)
}

function writtenBy(row: VersionRow): Pick<LineageVersion, "written_by"> {
  if (row.key_id === null && row.client === null) return {}
  return { written_by: {
    ...(row.key_id === null ? {} : { key_id: row.key_id }),
    ...(row.client === null ? {} : { client: row.client }),
    ...(row.client_name === null ? {} : { client_name: row.client_name }),
    ...(row.client_version === null ? {} : { client_version: row.client_version }),
  } }
}

function lineageVersion(row: VersionRow, writers: boolean): LineageVersion {
  const edit = versionEditOf(row.edit)
  return {
    version_id: row.version_id,
    parent_version_ids: row.parent_version_ids,
    created_at: new Date(row.created_at).toISOString(),
    ...(row.actor_kind === "agent" && row.actor_ref !== null ? { author_principal_id: row.actor_ref } : {}),
    ...versionKind(row),
    ...(row.message === null ? {} : { message: row.message }),
    ...(row.session_id === null ? {} : { session_id: row.session_id }),
    ...(writers ? writtenBy(row) : {}),
    ...(edit === undefined ? {} : { edit }),
  }
}

const CursorSchema = z.tuple([z.string().regex(/^\d{4}-\d{2}-\d{2} /u), z.string().min(1).max(256)])

/**
 * The time in the cursor is PostgreSQL text (microseconds) and is never parsed as a JS Date. Same format as
 * `listVisibleVersions`.
 */
function decodeCursor(cursor: string): z.infer<typeof CursorSchema> {
  let raw: unknown
  try {
    raw = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    raw = undefined
  }
  const decoded = CursorSchema.safeParse(raw)
  if (!decoded.success) throw new EngineError("validation_error", 422, "Invalid lineage cursor", "cursor")
  return decoded.data
}

/**
 * Lists versions by `(created_at, id)` descending. Held versions are shown only to those who can see them, by the same
 * rule as `GET .../versions`.
 */
async function listLineageVersions(
  db: Queryable,
  auth: AuthContext,
  entryId: string,
  page: { readonly limit: number; readonly cursor?: string | undefined },
): Promise<Pick<Lineage, "data" | "next_cursor">> {
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const clauses = [...scope.where, "e.deleted = FALSE", `e.id = $${String(params.push(entryId))}`, visibleVersionSql(params, auth)]
  if (page.cursor !== undefined) {
    const [createdAt, versionId] = decodeCursor(page.cursor)
    clauses.push(`(ver.created_at, ver.id) < ($${String(params.push(createdAt))}::timestamptz, $${String(params.push(versionId))})`)
  }
  const rows = (await db.query<VersionRow>(
    `SELECT ver.id AS version_id, ver.parent_version_ids, ver.created_at, ver.created_at::text AS created_at_text,
            ver.actor_kind, ver.actor_ref, ver.message, ver.restored_from,
            ver.key_id, ver.client, ver.client_name, ver.client_version,
            vcap.provenance -> 'lineage' AS lineage,
            vcap.provenance ->> 'accepted_proposal_id' AS accepted_proposal_id,
            vcap.provenance ->> 'sessionId' AS session_id,
            vcap.provenance ->> 'updated_from' AS updated_from,
            vcap.provenance ->> 'title' AS title,
            pcap.provenance ->> 'title' AS parent_title, vcap.provenance -> 'edit' AS edit,
            COALESCE(
              (ver.original_sha256 IS NOT NULL AND ver.original_sha256 = pver.original_sha256)
              OR (pcap.id IS NOT NULL AND COALESCE(vcap.object_ref, vcap.l0_path) = COALESCE(pcap.object_ref, pcap.l0_path)),
              FALSE) AS same_bytes
       ${scope.from}
       JOIN versions AS ver ON ver.entry_id = e.id
       LEFT JOIN captures AS vcap ON vcap.version_id = ver.id
       LEFT JOIN versions AS pver ON pver.id = ver.parent_version_ids[1]
       LEFT JOIN captures AS pcap ON pcap.version_id = pver.id
      WHERE ${clauses.join(" AND ")}
      ORDER BY ver.created_at DESC, ver.id DESC
      LIMIT $${String(params.push(page.limit + 1))}`,
    params,
  )).rows
  const visible = rows.slice(0, page.limit)
  const last = visible.at(-1)
  return {
    data: visible.map((row) => lineageVersion(row, seesWriters(auth))),
    ...(rows.length > page.limit && last !== undefined
      ? { next_cursor: Buffer.from(JSON.stringify([last.created_at_text, last.version_id])).toString("base64url") }
      : {}),
  }
}

export async function readLineage(
  db: Queryable,
  auth: AuthContext,
  entryId: string,
  page: { readonly limit: number; readonly cursor?: string | undefined },
): Promise<Lineage> {
  return {
    entry_id: entryId,
    origin: await readOrigin(db, auth, entryId),
    ...await listLineageVersions(db, auth, entryId, page),
  }
}

/** Only the origin of an Entry (copy or merge), with the same per-hop visibility as `readLineage`. */
export function readLineageOrigin(db: Queryable, auth: AuthContext, entryId: string): Promise<Lineage["origin"]> {
  return readOrigin(db, auth, entryId)
}
