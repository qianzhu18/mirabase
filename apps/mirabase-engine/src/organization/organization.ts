import type { Db, Transaction } from "@mirabase/database"
import type { Engine } from "../engine.js"
import { collectionScopeClause } from "./lists.js"
import { newId } from "../ids.js"
import { requiredSpaceId } from "../db/space-truth.js"
import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"
import { EngineError } from "../engine-error.js"
import { MAX_EVENT_TOPIC_CHARS } from "../memory-model/event-tags.js"

/**
 * Runs a statement that locks an entry with `NOWAIT` while the Space lock is held; a row lock held by someone else
 * becomes a retryable 409.
 *
 * Workers lock the entry first and the Space second (updating an entry updates `collections` through the trigger
 * `bump_space_publication_revision`). A write request that holds the Space lock and waits for an entry would deadlock
 * with them. Not waiting and letting the caller retry matches `authority/write-authority.ts`.
 */
export async function withoutEntryLockWait<Result>(lock: () => Promise<Result>, field = "entry_id"): Promise<Result> {
  try {
    return await lock()
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "55P03") {
      throw new EngineError("conflict", 409, "Entry is busy; retry after the current write completes", field, true)
    }
    throw error
  }
}

// User-managed organization (folders and tags), stored as a side structure like highlights. It is independent of
// `event_tags`, which are model output and get recomputed: this is what the user set by hand. Deleting a folder or tag
// never touches entries.
//
// Folders and tags each carry `collection_id` (NULL means the personal Space, the default library). Filtering uses
// `collectionScopeClause` shared with lists, so the `"__default__"` sentinel means exactly the same everywhere.

export type FolderMetadataInput = {
  readonly favorite?: boolean
  readonly note?: string | null
}

export type EvoFolder = {
  readonly id: string
  readonly name: string
  readonly parentId?: string
  readonly position: number
  readonly favorite?: boolean
  readonly favoriteAt?: string
  readonly note?: string
}

export type EvoUserTag = {
  readonly id: string
  readonly name: string
}

export type EvoOrganizationSnapshot = {
  readonly folders: EvoFolder[]
  readonly tags: EvoUserTag[]
  readonly entryFolders: Record<string, string>
  readonly entryTags: Record<string, string[]>
}

/**
 * Runtime-facing organization scope. `spaceId` is always the public stable Space id; only this
 * domain module sees that the historical default taxonomy is stored as a nullable collection id.
 */
export type EvoOrganizationSpace = {
  readonly spaceId: string
  readonly collectionId: string | null
}

export type ScopedFolderMutationOutcome =
  | { readonly kind: "updated" }
  | { readonly kind: "not_found" }
  | { readonly kind: "depth_exceeded" }
  | { readonly kind: "cycle" }

export type ScopedFolderCreationOutcome =
  | { readonly kind: "created"; readonly folder: EvoFolder }
  | { readonly kind: "not_found" }
  | { readonly kind: "depth_exceeded" }

export type ScopedTagCreationOutcome = {
  readonly kind: "created" | "existing"
  readonly tag: EvoUserTag
}

function engineInTransaction(engine: Engine, tx: Transaction): Engine {
  const db: Db = {
    query: tx.query.bind(tx),
    exec: tx.exec.bind(tx),
    transaction: (callback) => callback(tx),
    close: () => Promise.resolve(),
  }
  return { ...engine, db }
}

function snapshotFromRows(
  folders: readonly FolderRow[],
  tags: readonly { readonly id: string; readonly name: string }[],
  entryFolders: readonly { readonly entry_id: string; readonly folder_id: string }[],
  entryTags: readonly { readonly entry_id: string; readonly tag_id: string }[],
): EvoOrganizationSnapshot {
  const folderIds = new Set(folders.map((folder) => folder.id))
  const entryFolderMap: Record<string, string> = {}
  for (const row of entryFolders) entryFolderMap[row.entry_id] = row.folder_id
  const entryTagMap: Record<string, string[]> = {}
  for (const row of entryTags) {
    entryTagMap[row.entry_id] = [...(entryTagMap[row.entry_id] ?? []), row.tag_id]
  }

  return {
    folders: folders.map((row) => ({
      id: row.id,
      name: row.name,
      position: row.position,
      ...(row.favorite_at === undefined ? {} : { favorite: row.favorite_at !== null }),
      ...(row.favorite_at == null ? {} : { favoriteAt: new Date(row.favorite_at).toISOString() }),
      ...(row.note == null ? {} : { note: row.note }),
      ...(row.parent_id === null || !folderIds.has(row.parent_id) ? {} : { parentId: row.parent_id }),
    })),
    tags: tags.map((row) => ({ id: row.id, name: row.name })),
    entryFolders: entryFolderMap,
    entryTags: entryTagMap,
  }
}

type FolderRow = {
  readonly id: string
  readonly name: string
  readonly parent_id: string | null
  readonly position: number
  readonly favorite_at?: string | null
  readonly note?: string | null
}

const FOLDER_MAX_DEPTH = 5

// Returns a full snapshot in one call.
//
// An omitted `collectionIds` means no Space filter, so older clients still get everything. All four queries share one
// scope fragment: narrowing only folders and tags would still reveal through the mappings that an entry is filed under
// a category of another Space.
export async function organizationSnapshot(
  engine: Engine,
  collectionIds?: readonly string[],
): Promise<EvoOrganizationSnapshot> {
  const folderParams: unknown[] = [engine.tenant]
  const folders = await engine.db.query<FolderRow>(
    `SELECT id, name, parent_id, position
       FROM folders
      WHERE tenant = $1 AND system_key IS NULL AND deleted = FALSE${collectionScopeClause(collectionIds, folderParams)}
      ORDER BY position ASC, created_at ASC`,
    folderParams,
  )
  const tagParams: unknown[] = [engine.tenant]
  const tags = await engine.db.query<{ readonly id: string; readonly name: string }>(
    `SELECT id, name FROM user_tags
      WHERE tenant = $1${collectionScopeClause(collectionIds, tagParams)}
      ORDER BY created_at ASC`,
    tagParams,
  )
  // `collection_id` is deliberately unaliased in the two mapping queries: the link tables (`entry_folders`,
  // `entry_user_tags`) have no such column, so after the JOIN the bare name resolves to the parent table. Sharing one
  // scope fragment depends on this.
  const entryFolderParams: unknown[] = [engine.tenant]
  const entryFolders = await engine.db.query<{ readonly entry_id: string; readonly folder_id: string }>(
    `SELECT ef.entry_id, ef.folder_id
       FROM entry_folders ef
       JOIN folders f ON f.id = ef.folder_id AND f.deleted = FALSE AND f.system_key IS NULL
      WHERE ef.tenant = $1${collectionScopeClause(collectionIds, entryFolderParams)}`,
    entryFolderParams,
  )
  const entryTagParams: unknown[] = [engine.tenant]
  const entryTags = await engine.db.query<{ readonly entry_id: string; readonly tag_id: string }>(
    `SELECT eut.entry_id, eut.tag_id
       FROM entry_user_tags eut
       JOIN user_tags ut ON ut.id = eut.tag_id
      WHERE eut.tenant = $1${collectionScopeClause(collectionIds, entryTagParams)}`,
    entryTagParams,
  )

  return snapshotFromRows(folders.rows, tags.rows, entryFolders.rows, entryTags.rows)
}

/**
 * One authorized Space snapshot. Unlike the legacy optional-filter snapshot, relation rows are
 * also joined to Entries in the exact public Space, so a corrupt cross-Space link cannot disclose
 * an Entry id through a taxonomy projection.
 */
export async function organizationSnapshotForSpace(
  engine: Engine,
  scope: EvoOrganizationSpace,
): Promise<EvoOrganizationSnapshot> {
  const folders = await engine.db.query<FolderRow>(
    `SELECT id, name, parent_id, position, favorite_at::text, note
       FROM folders
      WHERE tenant = $1 AND system_key IS NULL AND deleted = FALSE
        AND collection_id IS NOT DISTINCT FROM $2::text
      ORDER BY position ASC, created_at ASC, id ASC`,
    [engine.tenant, scope.collectionId],
  )
  const tags = await engine.db.query<{ readonly id: string; readonly name: string }>(
    `SELECT id, name FROM user_tags
      WHERE tenant = $1 AND collection_id IS NOT DISTINCT FROM $2::text
      ORDER BY created_at ASC, id ASC`,
    [engine.tenant, scope.collectionId],
  )
  const entryFolders = await engine.db.query<{ readonly entry_id: string; readonly folder_id: string }>(
    `SELECT ef.entry_id, ef.folder_id
       FROM entry_folders AS ef
       JOIN folders AS f
         ON f.tenant = ef.tenant AND f.id = ef.folder_id AND f.deleted = FALSE AND f.system_key IS NULL
       JOIN entries AS e
         ON e.tenant = ef.tenant AND e.id = ef.entry_id AND e.deleted = FALSE AND e.memory_kind IS NULL AND e.source_type <> 'agent_profile'
      WHERE ef.tenant = $1
        AND f.collection_id IS NOT DISTINCT FROM $2::text
        AND e.collection_id = $3
      ORDER BY ef.entry_id ASC`,
    [engine.tenant, scope.collectionId, scope.spaceId],
  )
  const entryTags = await engine.db.query<{ readonly entry_id: string; readonly tag_id: string }>(
    `SELECT eut.entry_id, eut.tag_id
       FROM entry_user_tags AS eut
       JOIN user_tags AS ut ON ut.tenant = eut.tenant AND ut.id = eut.tag_id
       JOIN entries AS e
         ON e.tenant = eut.tenant AND e.id = eut.entry_id AND e.deleted = FALSE AND e.memory_kind IS NULL AND e.source_type <> 'agent_profile'
      WHERE eut.tenant = $1
        AND ut.collection_id IS NOT DISTINCT FROM $2::text
        AND e.collection_id = $3
      ORDER BY eut.entry_id ASC, ut.created_at ASC, ut.id ASC`,
    [engine.tenant, scope.collectionId, scope.spaceId],
  )
  return snapshotFromRows(folders.rows, tags.rows, entryFolders.rows, entryTags.rows)
}

/**
 * Names of user-created folders in one Space, given to the classifier.
 *
 * Narrowed to the Space: a batch for the personal Space sees only personal folders, and likewise for other Spaces.
 * Folder names enter the prompt verbatim, so crossing Spaces would expose one Space's structure to the model on behalf
 * of another.
 */
export async function classifierFolders(
  engine: Engine,
  collectionId: string | undefined,
): Promise<string[]> {
  const params: unknown[] = [engine.tenant]
  const scope = collectionScopeClause([collectionId ?? "__default__"], params)
  const folders = await engine.db.query<{ readonly name: string }>(
    `SELECT name FROM folders
      WHERE tenant = $1 AND deleted = FALSE${scope}
      ORDER BY position ASC, created_at ASC`,
    params,
  )
  return folders.rows.map((row) => row.name)
}

/**
 * A bounded, stable set of existing tag names as reference for the classifier. User tags are not modified and names
 * from other Spaces are never given to the model.
 */
export const CLASSIFIER_TAG_NAME_LIMIT = 100

export async function classifierTagNames(
  engine: Engine,
  collectionId: string | undefined,
): Promise<string[]> {
  const params: unknown[] = [engine.tenant]
  const scope = collectionScopeClause([collectionId ?? "__default__"], params)
  const maxChars = params.push(MAX_EVENT_TOPIC_CHARS)
  const limit = params.push(CLASSIFIER_TAG_NAME_LIMIT)
  const tags = await engine.db.query<{ readonly name: string }>(
    `SELECT name FROM user_tags
      WHERE tenant = $1${scope}
        AND char_length(name) BETWEEN 1 AND $${maxChars}
      ORDER BY created_at ASC, id ASC LIMIT $${limit}`,
    params,
  )
  // Names are not truncated: a long tag is still what the user set, though it cannot be reused verbatim beyond the
  // topic length limit.
  return tags.rows.map((row) => row.name)
}

export async function createFolder(
  engine: Engine,
  payload: {
    name: string
    parentId?: string | undefined
    position?: number | undefined
    collectionId?: string | undefined
  },
): Promise<EvoFolder | undefined> {
  if (payload.parentId !== undefined) {
    const depth = await folderDepth(engine, payload.parentId)
    if (depth === undefined || depth >= FOLDER_MAX_DEPTH) return undefined
  }
  const id = newId("fld")
  await engine.db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, engine.tenant)
    const spaceId = await requiredSpaceId(tx, engine.tenant, payload.collectionId)
    await tx.query(
      "INSERT INTO folders (id, tenant, name, parent_id, position, collection_id) VALUES ($1, $2, $3, $4, $5, $6)",
      [id, engine.tenant, payload.name, payload.parentId ?? null, payload.position ?? 0, spaceId],
    )
  })
  return { id, name: payload.name, position: payload.position ?? 0, ...(payload.parentId === undefined ? {} : { parentId: payload.parentId }) }
}

/** Stable-Space folder creation used by the public runtime port. */
export async function createFolderForSpace(
  engine: Engine,
  scope: EvoOrganizationSpace,
  payload: { readonly name: string; readonly parentId?: string; readonly position?: number } & FolderMetadataInput,
): Promise<ScopedFolderCreationOutcome> {
  return engine.db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, engine.tenant)
    // Serializes append-position allocation and closes the race with Space deletion.
    const activeSpace = await tx.query<{ readonly id: string }>(
      `SELECT id FROM collections
        WHERE tenant = $1 AND id = $2 AND state = 'active' AND deleted = FALSE
        FOR UPDATE`,
      [engine.tenant, scope.spaceId],
    )
    if (activeSpace.rows[0] === undefined) return { kind: "not_found" as const }

    if (payload.parentId !== undefined) {
      const ancestry = await scopedFolderAncestry(tx, engine.tenant, scope.collectionId, payload.parentId)
      if (ancestry.kind === "not_found" || ancestry.kind === "cycle") return { kind: "not_found" as const }
      if (ancestry.kind === "depth_exceeded" || ancestry.depth >= FOLDER_MAX_DEPTH) {
        return { kind: "depth_exceeded" as const }
      }
    }

    const position = payload.position ?? Number((await tx.query<{ readonly position: number }>(
      `SELECT COALESCE(MAX(position), -1)::int + 1 AS position
         FROM folders
        WHERE tenant = $1 AND deleted = FALSE
          AND collection_id IS NOT DISTINCT FROM $2::text`,
      [engine.tenant, scope.collectionId],
    )).rows[0]?.position ?? 0)
    const id = newId("fld")
    const inserted = await tx.query<{ favorite_at: string | null; note: string | null }>(
      `INSERT INTO folders (id, tenant, name, parent_id, position, collection_id, favorite_at, note)
       VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $7::boolean THEN now() END, $8)
       RETURNING favorite_at::text, note`,
      [id, engine.tenant, payload.name, payload.parentId ?? null, position, scope.collectionId,
        payload.favorite ?? false, payload.note ?? null],
    )
    const metadata = inserted.rows[0]!
    const folder: EvoFolder = {
      id,
      name: payload.name,
      position,
      favorite: metadata.favorite_at !== null,
      ...(metadata.favorite_at === null ? {} : { favoriteAt: new Date(metadata.favorite_at).toISOString() }),
      ...(metadata.note === null ? {} : { note: metadata.note }),
      ...(payload.parentId === undefined ? {} : { parentId: payload.parentId }),
    }
    return { kind: "created" as const, folder }
  })
}

// Returns the depth from the root to the folder (root is 1), or undefined when missing or deleted. Also guards against
// cycles.
type ParentRow = { readonly parent_id: string | null }

async function folderDepth(engine: Engine, id: string): Promise<number | undefined> {
  let current: string | null = id
  let depth = 0
  const seen = new Set<string>()
  while (current !== null) {
    if (seen.has(current) || depth > FOLDER_MAX_DEPTH) return undefined
    seen.add(current)
    // The explicit annotation breaks the result → row → current inference cycle (TS7022 in declaration builds).
    const result: { readonly rows: readonly ParentRow[] } = await engine.db.query<ParentRow>(
      "SELECT parent_id FROM folders WHERE id = $1 AND tenant = $2 AND deleted = FALSE",
      [current, engine.tenant],
    )
    const row: ParentRow | undefined = result.rows[0]
    if (row === undefined) return undefined
    depth += 1
    current = row.parent_id
  }
  return depth
}

type ScopedFolderAncestryOutcome =
  | { readonly kind: "valid"; readonly depth: number }
  | { readonly kind: "not_found" }
  | { readonly kind: "depth_exceeded" }
  | { readonly kind: "cycle" }

/** Validate and lock every ancestor through the same stable-Space predicate used by public writes. */
async function scopedFolderAncestry(
  tx: Transaction,
  tenant: string,
  collectionId: string | null,
  startId: string,
  forbiddenId?: string,
): Promise<ScopedFolderAncestryOutcome> {
  let current: string | null = startId
  let depth = 0
  const seen = new Set<string>()
  while (current !== null) {
    if (current === forbiddenId) return { kind: "cycle" }
    if (seen.has(current)) return { kind: "not_found" }
    if (depth >= FOLDER_MAX_DEPTH) return { kind: "depth_exceeded" }
    seen.add(current)
    const result: { readonly rows: readonly ParentRow[] } = await tx.query<ParentRow>(
      `SELECT parent_id FROM folders
        WHERE tenant = $1 AND id = $2 AND deleted = FALSE AND system_key IS NULL
          AND collection_id IS NOT DISTINCT FROM $3::text
        FOR SHARE`,
      [tenant, current, collectionId],
    )
    const row = result.rows[0]
    if (row === undefined) return { kind: "not_found" }
    depth += 1
    current = row.parent_id
  }
  return { kind: "valid", depth }
}

export async function updateFolder(
  engine: Engine,
  id: string,
  payload: { name?: string | undefined; parentId?: string | null | undefined; position?: number | undefined },
): Promise<boolean> {
  const existing = await engine.db.query<{ readonly id: string }>(
    "SELECT id FROM folders WHERE id = $1 AND tenant = $2 AND deleted = FALSE",
    [id, engine.tenant],
  )
  if (existing.rows[0] === undefined) return false

  if (payload.parentId !== undefined && payload.parentId !== null) {
    if (payload.parentId === id) return false
    const depth = await folderDepth(engine, payload.parentId)
    if (depth === undefined || depth >= FOLDER_MAX_DEPTH) return false
    let scan: string | null = payload.parentId
    while (scan !== null) {
      if (scan === id) return false
      const result: { readonly rows: readonly ParentRow[] } = await engine.db.query<ParentRow>(
        "SELECT parent_id FROM folders WHERE id = $1 AND tenant = $2",
        [scan, engine.tenant],
      )
      scan = result.rows[0]?.parent_id ?? null
    }
  }

  await engine.db.query(
    `UPDATE folders
        SET name = COALESCE($1, name),
            parent_id = CASE WHEN $2 THEN $3 ELSE parent_id END,
            position = COALESCE($4, position),
            updated_at = now()
      WHERE id = $5 AND tenant = $6`,
    [
      payload.name ?? null,
      payload.parentId !== undefined,
      payload.parentId ?? null,
      payload.position ?? null,
      id,
      engine.tenant,
    ],
  )
  return true
}

export async function updateFolderForSpace(
  engine: Engine,
  scope: EvoOrganizationSpace,
  id: string,
  payload: { readonly name?: string; readonly parentId?: string | null; readonly position?: number } & FolderMetadataInput,
): Promise<ScopedFolderMutationOutcome> {
  return engine.db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, engine.tenant)
    const existing = await tx.query<{ readonly id: string }>(
      `SELECT id FROM folders
        WHERE tenant = $1 AND id = $2 AND deleted = FALSE AND system_key IS NULL
          AND collection_id IS NOT DISTINCT FROM $3::text
        FOR UPDATE`,
      [engine.tenant, id, scope.collectionId],
    )
    if (existing.rows[0] === undefined) return { kind: "not_found" as const }

    if (payload.parentId !== undefined && payload.parentId !== null) {
      if (payload.parentId === id) return { kind: "cycle" as const }
      const ancestry = await scopedFolderAncestry(
        tx,
        engine.tenant,
        scope.collectionId,
        payload.parentId,
        id,
      )
      if (ancestry.kind !== "valid") return ancestry
      if (ancestry.depth >= FOLDER_MAX_DEPTH) return { kind: "depth_exceeded" as const }
    }

    const updated = await tx.query<{ readonly id: string }>(
      `UPDATE folders
          SET name = COALESCE($1, name),
              parent_id = CASE WHEN $2 THEN $3 ELSE parent_id END,
              position = COALESCE($4, position),
              favorite_at = CASE WHEN $8::boolean IS NULL THEN favorite_at
                WHEN $8 THEN COALESCE(favorite_at, now()) ELSE NULL END,
              note = CASE WHEN $9::boolean THEN $10::text ELSE note END,
              updated_at = now()
        WHERE id = $5 AND tenant = $6 AND deleted = FALSE AND system_key IS NULL
          AND collection_id IS NOT DISTINCT FROM $7::text
        RETURNING id`,
      [
        payload.name ?? null,
        payload.parentId !== undefined,
        payload.parentId ?? null,
        payload.position ?? null,
        id,
        engine.tenant,
        scope.collectionId,
        payload.favorite ?? null,
        payload.note !== undefined,
        payload.note ?? null,
      ],
    )
    return updated.rows[0] === undefined ? { kind: "not_found" as const } : { kind: "updated" as const }
  })
}

// Deletes a folder: soft-deletes the row, moves child folders up to the parent and unfiles its entries. Never deletes
// entries.
export async function deleteFolder(engine: Engine, id: string): Promise<boolean> {
  return engine.db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, engine.tenant)
    const existing = await tx.query<{ readonly parent_id: string | null }>(
      "SELECT parent_id FROM folders WHERE id = $1 AND tenant = $2 AND deleted = FALSE FOR UPDATE",
      [id, engine.tenant],
    )
    const row = existing.rows[0]
    if (row === undefined) return false
    await tx.query(
      "UPDATE folders SET parent_id = $1, updated_at = now() WHERE parent_id = $2 AND tenant = $3 AND deleted = FALSE",
      [row.parent_id, id, engine.tenant],
    )
    await tx.query("DELETE FROM entry_folders WHERE folder_id = $1 AND tenant = $2", [id, engine.tenant])
    await tx.query(
      "UPDATE folders SET deleted = TRUE, updated_at = now() WHERE id = $1 AND tenant = $2",
      [id, engine.tenant],
    )
    return true
  })
}

export async function deleteFolderForSpace(
  engine: Engine,
  scope: EvoOrganizationSpace,
  id: string,
): Promise<{ readonly kind: "deleted" } | { readonly kind: "not_found" }> {
  return engine.db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, engine.tenant)
    const existing = await tx.query<{ readonly parent_id: string | null }>(
      `SELECT parent_id FROM folders
        WHERE tenant = $1 AND id = $2 AND deleted = FALSE
          AND collection_id IS NOT DISTINCT FROM $3::text
        FOR UPDATE`,
      [engine.tenant, id, scope.collectionId],
    )
    const row = existing.rows[0]
    if (row === undefined) return { kind: "not_found" as const }
    await tx.query(
      `UPDATE folders
          SET parent_id = $1, updated_at = now()
        WHERE tenant = $2 AND parent_id = $3 AND deleted = FALSE
          AND collection_id IS NOT DISTINCT FROM $4::text`,
      [row.parent_id, engine.tenant, id, scope.collectionId],
    )
    await tx.query("DELETE FROM entry_folders WHERE tenant = $1 AND folder_id = $2", [engine.tenant, id])
    await tx.query(
      `UPDATE folders SET deleted = TRUE, updated_at = now()
        WHERE tenant = $1 AND id = $2
          AND collection_id IS NOT DISTINCT FROM $3::text`,
      [engine.tenant, id, scope.collectionId],
    )
    return { kind: "deleted" as const }
  })
}

// Moves an entry into a folder; a null `folderId` removes it. `entry_id` is the primary key, so an entry is in at most
// one folder.
export async function setEntryFolder(engine: Engine, entryId: string, folderId: string | null): Promise<boolean> {
  const entry = await engine.db.query<{ readonly id: string }>(
    "SELECT id FROM entries WHERE id = $1 AND tenant = $2 AND deleted = FALSE",
    [entryId, engine.tenant],
  )
  if (entry.rows[0] === undefined) return false
  if (folderId === null) {
    await engine.db.query("DELETE FROM entry_folders WHERE entry_id = $1 AND tenant = $2", [entryId, engine.tenant])
    return true
  }
  const folder = await engine.db.query<{ readonly id: string }>(
    "SELECT id FROM folders WHERE id = $1 AND tenant = $2 AND deleted = FALSE",
    [folderId, engine.tenant],
  )
  if (folder.rows[0] === undefined) return false
  await engine.db.query(
    `INSERT INTO entry_folders (tenant, entry_id, folder_id) VALUES ($1, $2, $3)
     ON CONFLICT (entry_id) DO UPDATE SET folder_id = $3`,
    [engine.tenant, entryId, folderId],
  )
  return true
}

export async function setEntryFolderForSpace(
  engine: Engine,
  scope: EvoOrganizationSpace,
  entryId: string,
  folderId: string | null,
): Promise<boolean> {
  return engine.db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, engine.tenant)
    // Locking the Entry makes concurrent move/clear requests last-writer-wins instead of interleaving.
    // The caller already holds the Space lock, so the entry lock does not wait (lock order: `withoutEntryLockWait`).
    const entry = await withoutEntryLockWait(() => tx.query<{ readonly id: string }>(
      `SELECT id FROM entries
        WHERE tenant = $1 AND id = $2 AND collection_id = $3 AND deleted = FALSE
        FOR UPDATE NOWAIT`,
      [engine.tenant, entryId, scope.spaceId],
    ))
    if (entry.rows[0] === undefined) return false
    if (folderId !== null) {
      const folder = await tx.query<{ readonly id: string }>(
        `SELECT id FROM folders
          WHERE tenant = $1 AND id = $2 AND deleted = FALSE
            AND collection_id IS NOT DISTINCT FROM $3::text
          FOR SHARE`,
        [engine.tenant, folderId, scope.collectionId],
      )
      if (folder.rows[0] === undefined) return false
    }
    return setEntryFolder(engineInTransaction(engine, tx), entryId, folderId)
  })
}

// Normalizes a tag name. `createTag` and `renameTag` must share it; otherwise a difference such as a leading `#` would
// let a renamed tag and a new tag of the same name coexist.
function normalizeTagName(name: string): string {
  return name.trim().replace(/^#/, "")
}

// Each of the two partial unique indexes is a separate arbiter, so the `ON CONFLICT` inference clause must include the
// predicate; with column names alone PostgreSQL finds no matching unique index and raises an error. Both branches are
// compile-time constants, not user data.
const TAG_CONFLICT_TARGET = {
  default: "(tenant, name) WHERE collection_id IS NULL",
  scoped: "(tenant, collection_id, name) WHERE collection_id IS NOT NULL",
} as const

export async function createTag(engine: Engine, name: string, collectionId?: string): Promise<EvoUserTag> {
  const trimmed = normalizeTagName(name)
  // An omitted `collectionId` means the default library (personal Space). Name uniqueness is therefore per Space: two
  // Spaces may each have a tag of the same name.
  return engine.db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, engine.tenant)
    const scope = await requiredSpaceId(tx, engine.tenant, collectionId)
    const existing = await tx.query<{ readonly id: string; readonly name: string }>(
      "SELECT id, name FROM user_tags WHERE tenant = $1 AND name = $2 AND collection_id = $3",
      [engine.tenant, trimmed, scope],
    )
    const hit = existing.rows[0]
    if (hit !== undefined) return { id: hit.id, name: hit.name }
    // The strict schema has no NULL branch: every tag competes inside one concrete Space.
    const id = newId("tag")
    const inserted = await tx.query<{ readonly id: string; readonly name: string }>(
      `INSERT INTO user_tags (id, tenant, name, collection_id) VALUES ($1, $2, $3, $4)
       ON CONFLICT ${TAG_CONFLICT_TARGET.scoped} DO UPDATE SET name = EXCLUDED.name
       RETURNING id, name`,
      [id, engine.tenant, trimmed, scope],
    )
    const row = inserted.rows[0]
    if (row === undefined) throw new Error("createTag: upsert returned no row")
    return { id: row.id, name: row.name }
  })
}

export async function createTagForSpace(
  engine: Engine,
  scope: EvoOrganizationSpace,
  name: string,
): Promise<ScopedTagCreationOutcome> {
  const trimmed = normalizeTagName(name)
  const existing = await engine.db.query<{ readonly id: string; readonly name: string }>(
    `SELECT id, name FROM user_tags
      WHERE tenant = $1 AND name = $2
        AND collection_id IS NOT DISTINCT FROM $3::text`,
    [engine.tenant, trimmed, scope.collectionId],
  )
  const found = existing.rows[0]
  if (found !== undefined) return { kind: "existing", tag: { id: found.id, name: found.name } }

  const id = newId("tag")
  const conflictTarget = scope.collectionId === null ? TAG_CONFLICT_TARGET.default : TAG_CONFLICT_TARGET.scoped
  const result = await engine.db.query<{
    readonly id: string
    readonly name: string
    readonly created: boolean
  }>(
    `INSERT INTO user_tags (id, tenant, name, collection_id) VALUES ($1, $2, $3, $4)
     ON CONFLICT ${conflictTarget} DO UPDATE SET name = EXCLUDED.name
     RETURNING id, name, id = $1 AS created`,
    [id, engine.tenant, trimmed, scope.collectionId],
  )
  const row = result.rows[0]
  if (row === undefined) throw new Error("createTagForSpace: upsert returned no row")
  return {
    kind: row.created ? "created" : "existing",
    tag: { id: row.id, name: row.name },
  }
}

export async function deleteTag(engine: Engine, id: string): Promise<void> {
  await engine.db.query("DELETE FROM user_tags WHERE id = $1 AND tenant = $2", [id, engine.tenant])
}

export async function deleteTagForSpace(
  engine: Engine,
  scope: EvoOrganizationSpace,
  id: string,
): Promise<boolean> {
  const deleted = await engine.db.query<{ readonly id: string }>(
    `DELETE FROM user_tags
      WHERE tenant = $1 AND id = $2
        AND collection_id IS NOT DISTINCT FROM $3::text
      RETURNING id`,
    [engine.tenant, id, scope.collectionId],
  )
  return deleted.rows[0] !== undefined
}

export async function setEntryTags(engine: Engine, entryId: string, tagIds: readonly string[]): Promise<boolean> {
  return engine.db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, engine.tenant)
    const entry = await tx.query<{ readonly id: string }>(
      "SELECT id FROM entries WHERE id = $1 AND tenant = $2 AND deleted = FALSE FOR UPDATE",
      [entryId, engine.tenant],
    )
    if (entry.rows[0] === undefined) return false
    await tx.query("DELETE FROM entry_user_tags WHERE entry_id = $1 AND tenant = $2", [entryId, engine.tenant])
    for (const tagId of tagIds) {
      await tx.query(
        `INSERT INTO entry_user_tags (tenant, entry_id, tag_id)
         SELECT $1, $2, $3 WHERE EXISTS (SELECT 1 FROM user_tags WHERE id = $3 AND tenant = $1)
         ON CONFLICT (entry_id, tag_id) DO NOTHING`,
        [engine.tenant, entryId, tagId],
      )
    }
    return true
  })
}

export async function replaceEntryTagsForSpace(
  engine: Engine,
  scope: EvoOrganizationSpace,
  entryId: string,
  tagIds: readonly string[],
): Promise<{ readonly kind: "replaced"; readonly tagIds: readonly string[] } | { readonly kind: "not_found" }> {
  const uniqueTagIds = [...new Set(tagIds)]
  return engine.db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, engine.tenant)
    const entry = await withoutEntryLockWait(() => tx.query<{ readonly id: string }>(
      `SELECT id FROM entries
        WHERE tenant = $1 AND id = $2 AND collection_id = $3 AND deleted = FALSE
        FOR UPDATE NOWAIT`,
      [engine.tenant, entryId, scope.spaceId],
    ))
    if (entry.rows[0] === undefined) return { kind: "not_found" as const }

    if (uniqueTagIds.length > 0) {
      const tags = await tx.query<{ readonly id: string }>(
        `SELECT id FROM user_tags
          WHERE tenant = $1 AND id = ANY($2::text[])
            AND collection_id IS NOT DISTINCT FROM $3::text
          FOR SHARE`,
        [engine.tenant, uniqueTagIds, scope.collectionId],
      )
      if (tags.rows.length !== uniqueTagIds.length) return { kind: "not_found" as const }
    }

    const scopedEngine = engineInTransaction(engine, tx)
    const applied = await setEntryTags(scopedEngine, entryId, uniqueTagIds)
    if (!applied) return { kind: "not_found" as const }
    return { kind: "replaced" as const, tagIds: uniqueTagIds }
  })
}

/**
 * Adds and removes tags of an entry atomically: one transaction locks the entry, applies `add` and `remove` and reads
 * the result back.
 *
 * Unlike `replaceEntryTagsForSpace`, the caller does not read a snapshot first. A full replace done by two API replicas
 * from the same old set lets the later write erase the earlier one; with increments the result is the composition of
 * both in either order.
 *
 * Every tag to add must be in this Space, otherwise the whole call is `not_found` and nothing changes. Removing a tag
 * the entry does not have is a no-op, so a replayed request gives the same result.
 */
export async function changeEntryTagsForSpace(
  engine: Engine,
  scope: EvoOrganizationSpace,
  entryId: string,
  change: { readonly add: readonly string[]; readonly remove: readonly string[] },
): Promise<{ readonly kind: "replaced"; readonly tagIds: readonly string[] } | { readonly kind: "not_found" }> {
  const add = [...new Set(change.add)].sort()
  const remove = [...new Set(change.remove)].sort()
  return engine.db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, engine.tenant)
    const entry = await withoutEntryLockWait(() => tx.query<{ readonly id: string }>(
      `SELECT id FROM entries
        WHERE tenant = $1 AND id = $2 AND collection_id = $3 AND deleted = FALSE
        FOR UPDATE NOWAIT`,
      [engine.tenant, entryId, scope.spaceId],
    ))
    if (entry.rows[0] === undefined) return { kind: "not_found" as const }

    if (add.length > 0) {
      const tags = await tx.query<{ readonly id: string }>(
        `SELECT id FROM user_tags
          WHERE tenant = $1 AND id = ANY($2::text[])
            AND collection_id IS NOT DISTINCT FROM $3::text
          ORDER BY id
          FOR SHARE`,
        [engine.tenant, add, scope.collectionId],
      )
      if (tags.rows.length !== add.length) return { kind: "not_found" as const }
      await tx.query(
        `INSERT INTO entry_user_tags (tenant, entry_id, tag_id)
         SELECT $1, $2, tag_id FROM unnest($3::text[]) AS added(tag_id)
         ON CONFLICT (entry_id, tag_id) DO NOTHING`,
        [engine.tenant, entryId, add],
      )
    }
    if (remove.length > 0) {
      await tx.query(
        "DELETE FROM entry_user_tags WHERE tenant = $1 AND entry_id = $2 AND tag_id = ANY($3::text[])",
        [engine.tenant, entryId, remove],
      )
    }
    const current = await tx.query<{ readonly tag_id: string }>(
      "SELECT tag_id FROM entry_user_tags WHERE tenant = $1 AND entry_id = $2 ORDER BY tag_id",
      [engine.tenant, entryId],
    )
    return { kind: "replaced" as const, tagIds: current.rows.map((row) => row.tag_id) }
  })
}

export type RenameTagOutcome = "renamed" | "not_found" | "name_taken"

/**
 * Renames a tag.
 *
 * A name collision is never turned into a merge. Renaming onto an existing name returns `name_taken` and the caller
 * must call `mergeTags` explicitly: an automatic merge would delete a tag the user did not ask to delete.
 */
export async function renameTag(engine: Engine, id: string, name: string): Promise<RenameTagOutcome> {
  const trimmed = normalizeTagName(name)
  // Collisions are checked within one Space only. Uniqueness is enforced by two partial indexes
  // (`collection_id IS NULL` and `IS NOT NULL`), and different Spaces may each have a tag of the same name; a
  // tenant-wide check would reject a valid rename with a 409.
  const current = await engine.db.query<{ readonly collection_id: string | null }>(
    "SELECT collection_id FROM user_tags WHERE id = $1 AND tenant = $2",
    [id, engine.tenant],
  )
  const row = current.rows[0]
  if (row === undefined) return "not_found"
  // The lookup exists only to answer `name_taken` clearly. Under concurrency the two partial unique indexes remain the
  // safeguard: the later of two renames to the same name fails on the index instead of creating a duplicate.
  const clash = await engine.db.query<{ readonly id: string }>(
    `SELECT id FROM user_tags
      WHERE tenant = $1 AND name = $2 AND id <> $3
        AND collection_id IS NOT DISTINCT FROM $4`,
    [engine.tenant, trimmed, id, row.collection_id],
  )
  if (clash.rows[0] !== undefined) return "name_taken"
  // RETURNING instead of a row count: `QueryResult` in the db contract deliberately has only `rows`.
  const updated = await engine.db.query<{ readonly id: string }>(
    "UPDATE user_tags SET name = $1 WHERE id = $2 AND tenant = $3 RETURNING id",
    [trimmed, id, engine.tenant],
  )
  return updated.rows[0] === undefined ? "not_found" : "renamed"
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "23505"
}

export async function renameTagForSpace(
  engine: Engine,
  scope: EvoOrganizationSpace,
  id: string,
  name: string,
): Promise<RenameTagOutcome> {
  return engine.db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, engine.tenant)
    const existing = await tx.query<{ readonly id: string }>(
      `SELECT id FROM user_tags
        WHERE tenant = $1 AND id = $2
          AND collection_id IS NOT DISTINCT FROM $3::text
        FOR UPDATE`,
      [engine.tenant, id, scope.collectionId],
    )
    if (existing.rows[0] === undefined) return "not_found"
    // A concurrent rename can still win after renameTag's useful preflight clash check. PostgreSQL
    // marks the whole transaction aborted on 23505, so a plain catch cannot translate it. Keep the
    // speculative UPDATE behind a savepoint and explicitly restore the transaction before returning
    // the typed name_taken outcome.
    await tx.query("SAVEPOINT organization_rename_tag")
    try {
      const outcome = await renameTag(engineInTransaction(engine, tx), id, name)
      await tx.query("RELEASE SAVEPOINT organization_rename_tag")
      return outcome
    } catch (error) {
      if (isUniqueViolation(error)) {
        await tx.query("ROLLBACK TO SAVEPOINT organization_rename_tag")
        await tx.query("RELEASE SAVEPOINT organization_rename_tag")
        return "name_taken"
      }
      throw error
    }
  })
}

export type MergeTagsOutcome =
  /**
   * `movedEntries` counts entries that had the source tag; those that already had the target collapse into one link.
   */
  | { readonly kind: "merged"; readonly movedEntries: number }
  | { readonly kind: "not_found" }
  | { readonly kind: "same_tag" }
  | { readonly kind: "cross_space" }

/**
 * Merges `sourceId` into `targetId`: entries of the source are re-linked to the target and the source is removed, all
 * in one transaction.
 *
 * - An entry with both tags ends up with one link. Tags are set membership; the primary key `(entry_id, tag_id)` with
 *   `ON CONFLICT DO NOTHING` handles it.
 * - References to the source disappear with it. `entry_user_tags.tag_id` is the only reference to `user_tags.id` and
 *   has ON DELETE CASCADE, so nothing dangles. Ids held by clients become invalid and are corrected by the next full
 *   organization snapshot. No tombstone is kept: it would be a second source of truth for a snapshot-style interface.
 *
 * This must be one engine transaction. Composing createTag, per-entry setEntryTags and deleteTag at the API layer is
 * not atomic and a failure midway would leave both tags with some entries linked to both.
 */
export async function mergeTags(
  engine: Engine,
  targetId: string,
  sourceId: string,
): Promise<MergeTagsOutcome> {
  if (targetId === sourceId) return { kind: "same_tag" }
  return engine.db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, engine.tenant)
    const present = await tx.query<{ readonly id: string; readonly collection_id: string | null }>(
      "SELECT id, collection_id FROM user_tags WHERE tenant = $1 AND id = ANY($2::text[])",
      [engine.tenant, [targetId, sourceId]],
    )
    if (present.rows.length !== 2) return { kind: "not_found" as const }
    // A cross-Space merge is always rejected. `entry_user_tags` has no Space column; membership follows the parent tag,
    // so merging a tag into one from another Space would move those entries' tagging across the Space boundary without
    // the user noticing.
    const [first, second] = present.rows
    if (first?.collection_id !== second?.collection_id) return { kind: "cross_space" as const }
    // Counts entries that had the source tag, with a separate query: the RETURNING of the INSERT would miss rows
    // collapsed by ON CONFLICT.
    const moved = await tx.query<{ readonly entry_id: string }>(
      "SELECT entry_id FROM entry_user_tags WHERE tenant = $1 AND tag_id = $2",
      [engine.tenant, sourceId],
    )
    await tx.query(
      `INSERT INTO entry_user_tags (tenant, entry_id, tag_id)
       SELECT tenant, entry_id, $3 FROM entry_user_tags
        WHERE tenant = $1 AND tag_id = $2
       ON CONFLICT (entry_id, tag_id) DO NOTHING`,
      [engine.tenant, sourceId, targetId],
    )
    await tx.query("DELETE FROM user_tags WHERE id = $1 AND tenant = $2", [sourceId, engine.tenant])
    return { kind: "merged" as const, movedEntries: moved.rows.length }
  })
}

/**
 * Remove the two canonical organization bindings before an entry changes Space. The caller owns
 * the surrounding transaction; keeping these statements in the organization domain prevents an
 * embedded host from copying taxonomy SQL or forgetting one side of the invariant.
 */
export async function clearEntryOrganizationBindings(
  db: Pick<Db, "query">,
  tenant: string,
  entryId: string,
): Promise<void> {
  await db.query("DELETE FROM entry_folders WHERE tenant = $1 AND entry_id = $2", [
    tenant,
    entryId,
  ])
  await db.query("DELETE FROM entry_user_tags WHERE tenant = $1 AND entry_id = $2", [
    tenant,
    entryId,
  ])
}
