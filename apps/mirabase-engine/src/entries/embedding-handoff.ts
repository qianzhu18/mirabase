import { createHash } from "node:crypto"
import type { Queryable } from "@mirabase/database"

/**
 * Hands the vectors computed by the write-time near-duplicate check to the index stage of the same version
 * (`version_embedding_handoff`, migration 0126), so the same text is not embedded twice.
 *
 * Rows are keyed by version, model and the hash of the index text. If the index text differs from what was embedded at
 * write time there is no hit and the stage embeds as usual. For long texts the index stage also stores each embedded
 * segment here (`ingest/stage-index.ts`), so a rerun embeds only the missing segments.
 *
 * Rows are deleted in the transaction that commits the index stage (`clearEmbeddingHandoff`), never on read: deleting
 * on read would lose paid-for vectors when the stage fails again.
 */
export type EmbeddedTexts = { readonly texts: readonly string[]; readonly vectors: readonly (readonly number[])[] }

const textKey = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex")

export async function storeEmbeddingHandoff(
  db: Queryable,
  input: { readonly tenant: string; readonly versionId: string; readonly model: string; readonly embedded: EmbeddedTexts },
): Promise<void> {
  const rows = new Map<string, readonly number[]>()
  input.embedded.texts.forEach((text, index) => {
    const vector = input.embedded.vectors[index]
    if (vector !== undefined && vector.length > 0) rows.set(textKey(text), vector)
  })
  if (rows.size === 0) return
  await db.query(
    `INSERT INTO version_embedding_handoff (version_id, tenant, model, text_sha256, vec_f32)
     SELECT $1, $2, $3, item.h, ARRAY(SELECT value::real FROM jsonb_array_elements_text(item.v) WITH ORDINALITY AS e(value, n) ORDER BY n)
       FROM jsonb_to_recordset($4::jsonb) AS item(h TEXT, v JSONB)
     ON CONFLICT DO NOTHING`,
    [input.versionId, input.tenant, input.model, JSON.stringify([...rows].map(([h, v]) => ({ h, v })))],
  )
}

/**
 * Reads the vectors stored for this version without deleting them, keyed by index text. Returns an empty map when there
 * are none.
 */
export async function readEmbeddingHandoff(
  db: Queryable,
  input: { readonly versionId: string; readonly model: string; readonly texts: readonly string[] },
): Promise<Map<string, number[]>> {
  const taken = await db.query<{ readonly text_sha256: string; readonly model: string; readonly vector_json: string }>(
    `SELECT text_sha256, model, array_to_json(vec_f32)::text AS vector_json
       FROM version_embedding_handoff WHERE version_id = $1`,
    [input.versionId],
  )
  const byKey = new Map<string, number[]>()
  for (const row of taken.rows) {
    if (row.model !== input.model) continue
    const parsed: unknown = JSON.parse(row.vector_json)
    if (Array.isArray(parsed) && parsed.every((value) => typeof value === "number")) byKey.set(row.text_sha256, parsed as number[])
  }
  const found = new Map<string, number[]>()
  for (const text of input.texts) {
    const vector = byKey.get(textKey(text))
    if (vector !== undefined) found.set(text, vector)
  }
  return found
}

/**
 * Deletes the handoff rows of this version. Call it inside the transaction that commits the index stage so a failed
 * commit keeps them for the rerun.
 */
export async function clearEmbeddingHandoff(db: Queryable, versionId: string): Promise<void> {
  await db.query("DELETE FROM version_embedding_handoff WHERE version_id = $1", [versionId])
}
