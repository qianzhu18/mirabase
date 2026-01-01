import { z } from "zod"

import type { Engine } from "../engine.js"
import { newId } from "../ids.js"
import { legacyDefaultReferencePredicate, requiredSpaceId } from "../db/space-truth.js"

// Structured lists (tables), stored as a side structure like highlights. The field schema is JSONB; a row may link to
// an entry or be entered manually.

const FieldSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  type: z.enum(["text", "number", "date", "select", "checkbox"]),
  options: z.array(z.string()).optional(),
})

export const ListFieldsSchema = z.array(FieldSchema).max(20)

// Schema for a row. Lenient on purpose: invalid values degrade to "not provided". The keys of `cells` are the list's
// own user-defined fields, so they are dynamic and cannot be enumerated; `visibleCells` filters orphan keys on read.
//
// An array is not accepted as a `cells` object. A row that is not an object (`rows: [null]`) fails the whole batch,
// giving 201 with `saved: 0` and no write. Do not add a row-level `.catch({})`: it would persist a null row as an empty
// row counted in `saved`, and each retry would add another.
export const EvoListRowUpsertSchema = z
  .object({
    id: z.string().optional().catch(undefined),
    entryId: z.string().optional().catch(undefined),
    cells: z.record(z.string(), z.unknown()).optional().catch(undefined),
    position: z.number().optional().catch(undefined),
  })
  .loose()

export const EvoListRowsRequestSchema = z
  .object({
    rows: z.array(EvoListRowUpsertSchema).optional(),
  })
  .loose()

export type EvoListField = z.infer<typeof FieldSchema>

export type EvoStructuredRow = {
  readonly id: string
  readonly entryId?: string
  readonly cells: Record<string, unknown>
  readonly position: number
}

export type EvoStructuredList = {
  readonly id: string
  readonly name: string
  readonly fields: EvoListField[]
  readonly rows: EvoStructuredRow[]
}

type ListRow = {
  readonly id: string
  readonly name: string
  readonly fields: unknown
}

type RowRow = {
  readonly id: string
  readonly list_id: string
  readonly entry_id: string | null
  readonly cell_values: Record<string, unknown> | null
  readonly position: number
}

function parseFields(raw: unknown): EvoListField[] {
  const parsed = ListFieldsSchema.safeParse(raw)
  return parsed.success ? parsed.data : []
}

// Orphan cell keys left by a deleted field are filtered on read, so the data is still there if the field is added back.
function visibleCells(cells: Record<string, unknown> | null, fields: EvoListField[]): Record<string, unknown> {
  if (cells === null) return {}
  const allowed = new Set(fields.map((field) => field.id))
  return Object.fromEntries(Object.entries(cells).filter(([key]) => allowed.has(key)))
}

// WHERE fragment for Space filtering. The sentinel `"__default__"` means `collection_id IS NULL` (the personal Space,
// the default library), consistent with recall and instantSearch scopes.
//
// No scope means no filter, so clients unaware of Spaces still get every list.
//
// Folders and tags reuse this one fragment. Do not write a second copy: if the two WHERE clauses diverge, the divergent
// one leaks across Spaces. `collection_id` carries no table alias, so the caller must make sure it resolves uniquely in
// its statement; the link tables have no such column, so it stays unambiguous after a JOIN.
export function collectionScopeClause(
  collectionIds: readonly string[] | undefined,
  params: unknown[],
): string {
  if (collectionIds === undefined || collectionIds.length === 0) return ""
  const includeDefault = collectionIds.includes("__default__")
  const ids = collectionIds.filter((id) => id !== "__default__")
  const parts: string[] = []
  if (includeDefault) parts.push(legacyDefaultReferencePredicate("collection_id", "$1"))
  if (ids.length > 0) {
    params.push(ids)
    parts.push(`collection_id = ANY($${params.length})`)
  }
  if (parts.length === 0) return ""
  return ` AND (${parts.join(" OR ")})`
}

export async function listStructuredLists(
  engine: Engine,
  collectionIds?: readonly string[],
): Promise<EvoStructuredList[]> {
  const params: unknown[] = [engine.tenant]
  const scope = collectionScopeClause(collectionIds, params)
  const lists = await engine.db.query<ListRow>(
    `SELECT id, name, fields FROM structured_lists
      WHERE tenant = $1 AND deleted = FALSE${scope}
      ORDER BY created_at ASC`,
    params,
  )
  const rows = await engine.db.query<RowRow>(
    `SELECT r.id, r.list_id, r.entry_id, r.cell_values, r.position
       FROM structured_rows r
       JOIN structured_lists l ON l.id = r.list_id AND l.deleted = FALSE
      WHERE r.tenant = $1
      ORDER BY r.position ASC, r.created_at ASC`,
    [engine.tenant],
  )
  return lists.rows.map((list) => {
    const fields = parseFields(list.fields)
    return {
      id: list.id,
      name: list.name,
      fields,
      rows: rows.rows
        .filter((row) => row.list_id === list.id)
        .map((row) => ({
          id: row.id,
          position: row.position,
          cells: visibleCells(row.cell_values, fields),
          ...(row.entry_id === null ? {} : { entryId: row.entry_id }),
        })),
    }
  })
}

export async function createStructuredList(
  engine: Engine,
  payload: { name: string; fields?: EvoListField[] | undefined; collectionId?: string | undefined },
): Promise<EvoStructuredList> {
  const id = newId("lst")
  const fields = payload.fields ?? [{ id: newId("row"), name: "标题", type: "text" as const }]
  await engine.db.transaction(async (tx) => {
    const spaceId = await requiredSpaceId(tx, engine.tenant, payload.collectionId)
    await tx.query(
      "INSERT INTO structured_lists (id, tenant, name, fields, collection_id) VALUES ($1, $2, $3, $4, $5)",
      [id, engine.tenant, payload.name, JSON.stringify(fields), spaceId],
    )
  })
  return { id, name: payload.name, fields, rows: [] }
}

export async function updateStructuredList(
  engine: Engine,
  id: string,
  payload: { name?: string | undefined; fields?: EvoListField[] | undefined },
): Promise<boolean> {
  const existing = await engine.db.query<{ readonly id: string }>(
    "SELECT id FROM structured_lists WHERE id = $1 AND tenant = $2 AND deleted = FALSE",
    [id, engine.tenant],
  )
  if (existing.rows[0] === undefined) return false
  await engine.db.query(
    `UPDATE structured_lists
        SET name = COALESCE($1, name),
            fields = COALESCE($2, fields),
            updated_at = now()
      WHERE id = $3 AND tenant = $4`,
    [payload.name ?? null, payload.fields === undefined ? null : JSON.stringify(payload.fields), id, engine.tenant],
  )
  return true
}

// Soft-deletes a list. Rows are kept so restoring the list restores its data.
export async function deleteStructuredList(engine: Engine, id: string): Promise<void> {
  await engine.db.query(
    "UPDATE structured_lists SET deleted = TRUE, updated_at = now() WHERE id = $1 AND tenant = $2",
    [id, engine.tenant],
  )
}

export async function upsertStructuredRows(
  engine: Engine,
  listId: string,
  rows: readonly { id?: string | undefined; entryId?: string | undefined; cells?: Record<string, unknown> | undefined; position?: number | undefined }[],
): Promise<string[]> {
  const list = await engine.db.query<{ readonly id: string }>(
    "SELECT id FROM structured_lists WHERE id = $1 AND tenant = $2 AND deleted = FALSE",
    [listId, engine.tenant],
  )
  if (list.rows[0] === undefined) return []
  const ids: string[] = []
  for (const row of rows) {
    const id = row.id ?? newId("row")
    await engine.db.query(
      `INSERT INTO structured_rows (id, tenant, list_id, entry_id, cell_values, position)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO UPDATE
         SET entry_id = $4, cell_values = $5, position = $6, updated_at = now()`,
      [id, engine.tenant, listId, row.entryId ?? null, JSON.stringify(row.cells ?? {}), row.position ?? 0],
    )
    ids.push(id)
  }
  return ids
}

export async function deleteStructuredRow(engine: Engine, listId: string, rowId: string): Promise<void> {
  await engine.db.query(
    "DELETE FROM structured_rows WHERE id = $1 AND list_id = $2 AND tenant = $3",
    [rowId, listId, engine.tenant],
  )
}

function scopedCollectionClause(parameter: number): string {
  return `collection_id IS NOT DISTINCT FROM $${parameter}::text`
}

/** Stable-Space list update used by the supported runtime port. */
export async function updateStructuredListForSpace(
  engine: Engine,
  collectionId: string | null,
  id: string,
  payload: { name?: string | undefined; fields?: EvoListField[] | undefined },
): Promise<boolean> {
  const updated = await engine.db.query<{ readonly id: string }>(
    `UPDATE structured_lists
        SET name = COALESCE($1, name), fields = COALESCE($2, fields), updated_at = now()
      WHERE id = $3 AND tenant = $4 AND deleted = FALSE
        AND ${scopedCollectionClause(5)}
      RETURNING id`,
    [
      payload.name ?? null,
      payload.fields === undefined ? null : JSON.stringify(payload.fields),
      id,
      engine.tenant,
      collectionId,
    ],
  )
  return updated.rows[0] !== undefined
}

/** Stable-Space list delete used by the supported runtime port. */
export async function deleteStructuredListForSpace(
  engine: Engine,
  collectionId: string | null,
  id: string,
): Promise<boolean> {
  const deleted = await engine.db.query<{ readonly id: string }>(
    `UPDATE structured_lists SET deleted = TRUE, updated_at = now()
      WHERE id = $1 AND tenant = $2 AND deleted = FALSE
        AND ${scopedCollectionClause(3)}
      RETURNING id`,
    [id, engine.tenant, collectionId],
  )
  return deleted.rows[0] !== undefined
}

export type ScopedStructuredRowInput = {
  readonly id?: string | undefined
  readonly entryId?: string | undefined
  readonly cells?: Record<string, unknown> | undefined
  readonly position?: number | undefined
}

/**
 * Stable-Space row upsert. The list and every optional entry link must belong to the same Space;
 * a conflicting row id outside the list is indistinguishable from not-found and is never moved.
 */
export async function upsertStructuredRowsForSpace(
  engine: Engine,
  collectionId: string | null,
  listId: string,
  rows: readonly ScopedStructuredRowInput[],
): Promise<{ readonly kind: "saved"; readonly ids: readonly string[] } | { readonly kind: "not_found" }> {
  const list = await engine.db.query<{ readonly id: string }>(
    `SELECT id FROM structured_lists
      WHERE id = $1 AND tenant = $2 AND deleted = FALSE
        AND ${scopedCollectionClause(3)}`,
    [listId, engine.tenant, collectionId],
  )
  if (list.rows[0] === undefined) return { kind: "not_found" }
  const entryIds = [...new Set(rows.flatMap((row) => row.entryId === undefined ? [] : [row.entryId]))]
  if (entryIds.length > 0) {
    const entries = await engine.db.query<{ readonly id: string }>(
      `SELECT id FROM entries
        WHERE tenant = $1 AND id = ANY($2::text[]) AND deleted = FALSE
          AND collection_id IS NOT DISTINCT FROM $3::text`,
      [engine.tenant, entryIds, collectionId],
    )
    if (entries.rows.length !== entryIds.length) return { kind: "not_found" }
  }
  const ids: string[] = []
  for (const row of rows) {
    const id = row.id ?? newId("row")
    const saved = await engine.db.query<{ readonly id: string }>(
      `INSERT INTO structured_rows (id, tenant, list_id, entry_id, cell_values, position)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO UPDATE
         SET entry_id = $4, cell_values = $5, position = $6, updated_at = now()
       WHERE structured_rows.tenant = $2 AND structured_rows.list_id = $3
       RETURNING id`,
      [id, engine.tenant, listId, row.entryId ?? null, JSON.stringify(row.cells ?? {}), row.position ?? 0],
    )
    if (saved.rows[0] === undefined) return { kind: "not_found" }
    ids.push(id)
  }
  return { kind: "saved", ids }
}

export async function deleteStructuredRowForSpace(
  engine: Engine,
  collectionId: string | null,
  listId: string,
  rowId: string,
): Promise<boolean> {
  const deleted = await engine.db.query<{ readonly id: string }>(
    `DELETE FROM structured_rows AS row
      USING structured_lists AS list
      WHERE row.id = $1 AND row.list_id = $2 AND row.tenant = $3
        AND list.id = row.list_id AND list.tenant = row.tenant AND list.deleted = FALSE
        AND list.collection_id IS NOT DISTINCT FROM $4::text
      RETURNING row.id`,
    [rowId, listId, engine.tenant, collectionId],
  )
  return deleted.rows[0] !== undefined
}
