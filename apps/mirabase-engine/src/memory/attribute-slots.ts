import type { Engine } from "../engine.js"

/**
 * Attribute slot registry (`MIRABASE_ATTRIBUTE_SLOTS`). A single-valued attribute's timeline (which value is current,
 * which one it replaced, `consolidation/attribute-revision.ts`) is keyed on the predicate name the model wrote. Left to
 * itself the model coins a new name for each wording ("lives_in", "moved_to", "relocated_to"), and the new value never
 * replaces the old one. The registry is the set of names already in use for single-valued attributes in the Space,
 * most used first; distillation lists it in the prompt (`knownAttributeLines`) so the model maps a new statement onto
 * an existing slot. The model does the matching (it sees the wording and the context); no synonym list in code.
 */

export const KNOWN_ATTRIBUTES_MAX = 40

export async function readKnownAttributes(engine: Engine, spaceId: string): Promise<readonly string[]> {
  const rows = await engine.db.query<{ readonly name: string; readonly category: string | null }>(
    `SELECT c.predicate ->> 'name' AS name, c.predicate ->> 'category' AS category
       FROM claims c
       JOIN memory_provenance p
         ON p.tenant = c.tenant AND p.memory_kind = 'fact' AND p.memory_id = c.source_fact_id AND p.state = 'live'
       JOIN entries en ON en.tenant = p.tenant AND en.id = p.entry_id
      WHERE c.tenant = $1 AND en.collection_id = $2 AND c.recorded_to IS NULL AND c.typing = 'typed'
        AND c.predicate ->> 'cardinality' = 'single' AND c.predicate ->> 'name' IS NOT NULL
      GROUP BY 1, 2
      ORDER BY count(DISTINCT c.id) DESC, 1, 2
      LIMIT $3`,
    [engine.tenant, spaceId, KNOWN_ATTRIBUTES_MAX],
  )
  // The timeline is keyed on name and category together (`partitionAttributeKey`), so the slot is the pair.
  return rows.rows.filter((row) => row.name.length <= 64 && (row.category ?? "").length <= 64)
    .map((row) => row.category === null ? row.name : `${row.name} (${row.category})`)
}
