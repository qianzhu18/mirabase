import type { Queryable } from "@mirabase/database"

import { EngineError } from "../../engine-error.js"
import { utcTimestampText } from "../../lifecycle/llm-usage-events.js"
import { parsePath, type ParsedPath } from "../../paths/normalize.js"
import { readCallerReadRoot } from "../../paths/read-root.js"
import { chainTarget, walkPath } from "../../paths/resolve.js"
import { snapshotNotFound } from "../../snapshots/store.js"
import type { AuthContext } from "../../access/auth/index.js"
import { entryVisibility, liveEntryClauses } from "../../entries/entry-store.js"

/**
 * Export manifest: which files, which pinned version, and where the original is. The live tree is read in one
 * REPEATABLE READ snapshot (path resolution and manifest at the same instant); a snapshot is read from its rows. Both
 * pass `entryVisibility` (read root, key narrowing, Agent-private memories). The live tree includes only files not in
 * the trash; a snapshot still exports files that were trashed later, as reading by snapshot does. Versions are
 * immutable, so the bytes cannot change once the manifest is fixed, unless a purge invalidates the export.
 */
export const EXPORT_MAX_FILES = 10_000

export type ManifestFile = {
  /** Display path, starting with `/`. */
  readonly path: string
  readonly entryId: string
  readonly versionId: string
  readonly sizeBytes: number
  readonly mediaType: string
  readonly sha256: string | undefined
  readonly origin: { readonly location: "l0"; readonly l0Path: string } | { readonly location: "object"; readonly objectRef: string }
}

export type ExportManifest = {
  readonly files: readonly ManifestFile[]
  /**
   * Files left out of the archive: the original is not bytes the caller supplied (a URL envelope) or its size is
   * unknown.
   */
  readonly skipped: number
  /** More than `EXPORT_MAX_FILES`: the caller reports `export_too_large`. */
  readonly truncated: boolean
  readonly createdAt: string
  /** Modification time of every archive member: the instant the manifest was fixed, in seconds. */
  readonly mtime: number
}

type Row = {
  readonly path: string
  readonly entry_id: string
  readonly version_id: string
  readonly capture_kind: string | null
  readonly l0_path: string | null
  readonly object_ref: string | null
  readonly size_text: string | null
  readonly media_type: string | null
  readonly original_sha256: string | null
}

type Clock = { readonly created_at: string; readonly epoch: string }

function fileOf(row: Row): ManifestFile | undefined {
  if (row.capture_kind === "url" || row.size_text === null || !/^[0-9]{1,18}$/u.test(row.size_text)) return undefined
  const origin = row.object_ref !== null && row.l0_path === null
    ? { location: "object" as const, objectRef: row.object_ref }
    : row.l0_path !== null && row.object_ref === null ? { location: "l0" as const, l0Path: row.l0_path } : undefined
  if (origin === undefined) return undefined
  const sizeBytes = Number(row.size_text)
  if (!Number.isSafeInteger(sizeBytes)) return undefined
  return {
    path: row.path, entryId: row.entry_id, versionId: row.version_id, sizeBytes,
    mediaType: row.media_type ?? "application/octet-stream",
    sha256: row.original_sha256 !== null && /^[0-9a-f]{64}$/u.test(row.original_sha256) ? row.original_sha256 : undefined,
    origin,
  }
}

const CAPTURE_COLUMNS = `cap.kind AS capture_kind, cap.l0_path, cap.object_ref,
  CASE WHEN cap.meta ->> 'size' ~ '^[0-9]{1,18}$' THEN cap.meta ->> 'size' END AS size_text,
  NULLIF(cap.meta ->> 'mime', '') AS media_type, ver.original_sha256`

/** Normalized key prefix of the subtree, in the same form as `path_norm` on snapshot rows. */
function normPrefix(path: ParsedPath): string {
  return `/${path.keys.join("/")}`
}

async function liveRows(db: Queryable, auth: AuthContext, spaceId: string, path: ParsedPath | undefined, limit: number): Promise<readonly Row[]> {
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const tenant = params.push(auth.tenant_id)
  const space = params.push(spaceId)
  let subtree = ""
  if (path !== undefined && path.keys.length > 0) {
    const node = chainTarget(await walkPath(db, { tenantId: auth.tenant_id, spaceId }, path), path)
    if (node === undefined) throw new EngineError("not_found", 404, "Path not found", "path")
    const id = params.push(node.id)
    subtree = `AND (n.id = $${String(id)} OR $${String(id)} = ANY (n.ancestor_ids))`
  }
  const max = params.push(limit)
  const rows = await db.query<Row>(
    `WITH visible AS (
       SELECT e.id, e.latest_version_id ${scope.from}
        WHERE ${[...scope.where, "e.deleted = FALSE", `e.collection_id = $${String(space)}`].join(" AND ")}
     ), located AS (
       SELECT n.entry_id, visible.latest_version_id AS version_id,
              ARRAY(SELECT ancestor.name FROM unnest(n.ancestor_ids) WITH ORDINALITY AS step(id, position)
                      JOIN path_nodes AS ancestor ON ancestor.tenant = n.tenant AND ancestor.id = step.id
                     ORDER BY step.position) || n.name AS names,
              ARRAY(SELECT ancestor.name_key::text FROM unnest(n.ancestor_ids) WITH ORDINALITY AS step(id, position)
                      JOIN path_nodes AS ancestor ON ancestor.tenant = n.tenant AND ancestor.id = step.id
                     ORDER BY step.position) || n.name_key::text AS keys
         FROM path_nodes AS n
         JOIN visible ON visible.id = n.entry_id
        WHERE n.tenant = $${String(tenant)} AND n.space_id = $${String(space)} AND n.kind = 'file' ${subtree}
     )
     SELECT '/' || array_to_string(located.names, '/') AS path, located.entry_id, located.version_id, ${CAPTURE_COLUMNS}
       FROM located
       JOIN versions AS ver ON ver.id = located.version_id AND ver.entry_id = located.entry_id
       LEFT JOIN captures AS cap ON cap.id = ver.capture_id AND cap.version_id = ver.id
      ORDER BY array_to_string(located.keys, '/') COLLATE "C", located.entry_id
      LIMIT $${String(max)}`,
    params,
  )
  return rows.rows
}

async function snapshotRows(
  db: Queryable,
  auth: AuthContext,
  input: { readonly spaceId: string; readonly snapshotId: string; readonly path: ParsedPath | undefined; readonly readRoot: string | undefined; readonly limit: number },
): Promise<readonly Row[]> {
  const exists = await db.query(
    "SELECT 1 FROM space_snapshots WHERE tenant = $1 AND id = $2 AND space_id = $3",
    [auth.tenant_id, input.snapshotId, input.spaceId],
  )
  if (exists.rows.length === 0) throw snapshotNotFound("snapshot")
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const tenant = params.push(auth.tenant_id)
  const space = params.push(input.spaceId)
  const snapshot = params.push(input.snapshotId)
  const filters: string[] = []
  if (input.readRoot !== undefined) filters.push(`f.ancestor_ids @> ARRAY[$${String(params.push(input.readRoot))}::text]`)
  if (input.path !== undefined && input.path.keys.length > 0) {
    const prefix = params.push(normPrefix(input.path))
    filters.push(`(f.path_norm = $${String(prefix)} OR left(f.path_norm, length($${String(prefix)}) + 1) = $${String(prefix)} || '/')`)
  }
  const max = params.push(input.limit)
  const rows = await db.query<Row>(
    `WITH visible AS (
       SELECT e.id ${scope.from}
        WHERE ${[...scope.where, ...liveEntryClauses({ includeTrashed: true }), `e.collection_id = $${String(space)}`].join(" AND ")}
     )
     SELECT f.path, f.entry_id, f.version_id, ${CAPTURE_COLUMNS}
       FROM space_snapshot_files AS f
       JOIN visible ON visible.id = f.entry_id
       JOIN versions AS ver ON ver.id = f.version_id AND ver.entry_id = f.entry_id
       LEFT JOIN captures AS cap ON cap.id = ver.capture_id AND cap.version_id = ver.id
      WHERE f.tenant = $${String(tenant)} AND f.snapshot_id = $${String(snapshot)} ${filters.map((filter) => `AND ${filter}`).join(" ")}
      ORDER BY f.path_norm COLLATE "C", f.entry_id
      LIMIT $${String(max)}`,
    params,
  )
  return rows.rows
}

/**
 * Reads the manifest. The caller supplies a REPEATABLE READ transaction so path resolution, read root and manifest see
 * the same instant. One extra row is fetched to detect the limit.
 */
export async function readExportManifest(
  db: Queryable,
  auth: AuthContext,
  input: { readonly spaceId: string; readonly snapshotId?: string | undefined; readonly path?: string | undefined },
): Promise<ExportManifest> {
  const path = input.path === undefined ? undefined : parsePath(input.path, "path")
  const readRoot = await readCallerReadRoot(db, auth, input.spaceId)
  const clock = (await db.query<Clock>(`SELECT ${utcTimestampText("now()")} AS created_at, floor(extract(epoch FROM now()))::bigint::text AS epoch`)).rows[0]
  if (clock === undefined) throw new EngineError("internal_error", 500, "clock is not readable")
  const limit = EXPORT_MAX_FILES + 1
  const rows = input.snapshotId === undefined
    ? await liveRows(db, auth, input.spaceId, path, limit)
    : await snapshotRows(db, auth, { spaceId: input.spaceId, snapshotId: input.snapshotId, path, readRoot, limit })
  const files: ManifestFile[] = []
  let skipped = 0
  for (const row of rows.slice(0, EXPORT_MAX_FILES)) {
    const file = fileOf(row)
    if (file === undefined) skipped += 1
    else files.push(file)
  }
  return { files, skipped, truncated: rows.length > EXPORT_MAX_FILES, createdAt: clock.created_at, mtime: Number(clock.epoch) }
}

/**
 * Total bytes of the manifest's files. The count taken when the job is created uses the same manifest function as
 * execution, so the two cannot diverge.
 */
export function manifestBytes(manifest: Pick<ExportManifest, "files">): number {
  return manifest.files.reduce((total, file) => total + file.sizeBytes, 0)
}
