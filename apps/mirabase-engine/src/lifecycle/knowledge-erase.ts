import type { Queryable } from "@mirabase/database"

/**
 * Erase propagation into the knowledge layer's topic tables. Lives in the
 * domain layer so that `entries/`, `lifecycle/` and `cloud-api/` can call it without importing `knowledge/` (an
 * upward edge).
 *
 * Topics group facts (since 0146). What is gone for good leaves no trace in a topic:
 * - its member rows are deleted;
 * - generated text (`label_source = 'model'`) made from it is cleared, in current topics and in undo snapshots, and
 *   the next run names the topic again from what is left (the cleared `label_key` and `stale_at` make the Space due);
 * - an owner's rename is the owner's own text: the fact or entry is only dropped from its inputs.
 * What can come back (a trashed file, a fact rejected, corrected, merged away or superseded) is not written here: the
 * read path stops counting it and turns a name made from it neutral at once, and `markTopicsOfFactsStale` makes the
 * Space due so the next run drops it and renames.
 *
 * Developer API only: no route outside it writes these tables, and statements outside it stay unchanged.
 */

/** `alias.derived_from_fact_ids` holds a fact named by `matches` (a predicate over `input.fact_id`). */
function derivedFromFacts(alias: string, matches: string): string {
  return `EXISTS (SELECT 1 FROM unnest(${alias}.derived_from_fact_ids) AS input(fact_id) WHERE ${matches})`
}

async function clearTextMadeFrom(tx: Queryable, tenantId: string, input: {
  /** Predicate over `input.fact_id`, with parameters from $2. */
  readonly facts: string
  /** An entry to drop from `derived_from_entry_ids` (a purge), or undefined. */
  readonly entryParam?: string
  readonly params: readonly unknown[]
}): Promise<void> {
  const entryHit = input.entryParam === undefined ? "FALSE" : `derived_from_entry_ids @> ARRAY[${input.entryParam}::text]`
  const keepEntries = input.entryParam === undefined ? "derived_from_entry_ids" : `array_remove(derived_from_entry_ids, ${input.entryParam})`
  const keepFacts = `ARRAY(SELECT input.fact_id FROM unnest(derived_from_fact_ids) AS input(fact_id) WHERE NOT (${input.facts}))`
  const hit = `(${entryHit} OR ${derivedFromFacts("t", input.facts)})`
  await tx.query(
    `UPDATE knowledge_topics AS t
        SET label = CASE WHEN label_source = 'owner' THEN label END,
            description = CASE WHEN label_source = 'owner' THEN description END,
            label_language = CASE WHEN label_source = 'owner' THEN label_language END,
            label_key = CASE WHEN label_source = 'owner' THEN label_key END,
            label_source = CASE WHEN label_source = 'owner' THEN label_source END,
            derived_from_entry_ids = CASE WHEN label_source = 'owner' THEN ${keepEntries} ELSE '{}' END,
            derived_from_fact_ids = CASE WHEN label_source = 'owner' THEN ${keepFacts} ELSE '{}' END,
            stale_at = now(), updated_at = now()
      WHERE tenant = $1 AND ${hit}`,
    [tenantId, ...input.params],
  )
  await tx.query(
    `UPDATE knowledge_topic_snapshots AS t
        SET label = CASE WHEN label_source = 'owner' THEN label END,
            description = CASE WHEN label_source = 'owner' THEN description END,
            label_language = CASE WHEN label_source = 'owner' THEN label_language END,
            label_key = CASE WHEN label_source = 'owner' THEN label_key END,
            label_locked = CASE WHEN label_source = 'owner' THEN label_locked ELSE FALSE END,
            label_source = CASE WHEN label_source = 'owner' THEN label_source END,
            derived_from_entry_ids = CASE WHEN label_source = 'owner' THEN ${keepEntries} ELSE '{}' END,
            derived_from_fact_ids = CASE WHEN label_source = 'owner' THEN ${keepFacts} ELSE '{}' END
      WHERE tenant = $1 AND ${hit}`,
    [tenantId, ...input.params],
  )
}

/**
 * Purge of an entry: its file members (0144) and the members of facts distilled from it go, with every generated text
 * made from it or from one of its facts. Called after the Space lock, in the purge request's transaction
 * (`deleteEntryInTransaction`) and again when the relational purge completes; the second call is a no-op.
 */
export async function eraseKnowledgeOfEntry(tx: Queryable, tenantId: string, entryId: string): Promise<void> {
  await tx.query("DELETE FROM knowledge_topic_members WHERE tenant = $1 AND entry_id = $2", [tenantId, entryId])
  await tx.query("DELETE FROM knowledge_topic_fact_members WHERE tenant = $1 AND entry_id = $2", [tenantId, entryId])
  await clearTextMadeFrom(tx, tenantId, { facts: "split_part(input.fact_id, ':', 2) = $2", entryParam: "$2", params: [entryId] })
  await tx.query(
    `UPDATE knowledge_topic_snapshots
        SET members = COALESCE((SELECT jsonb_agg(member) FROM jsonb_array_elements(members) AS member
                                 WHERE member ->> 'entry_id' IS DISTINCT FROM $2), '[]'::jsonb),
            fact_members = COALESCE((SELECT jsonb_agg(member) FROM jsonb_array_elements(fact_members) AS member
                                      WHERE member ->> 'entry_id' IS DISTINCT FROM $2), '[]'::jsonb)
      WHERE tenant = $1 AND (members @> jsonb_build_array(jsonb_build_object('entry_id', $2::text))
                             OR fact_members @> jsonb_build_array(jsonb_build_object('entry_id', $2::text)))`,
    [tenantId, entryId],
  )
}

/**
 * Facts deleted for good (`eraseFacts`: forgetting, forgetting a correction's replacement, the lifecycle sweep, a
 * forget request): their member rows go (the foreign key would also remove them with the fact row) and every generated
 * text made from them is cleared, in topics and in undo snapshots. Called before the facts are deleted, in the same
 * transaction.
 */
export async function eraseKnowledgeOfFacts(tx: Queryable, tenantId: string, factIds: readonly string[]): Promise<void> {
  if (factIds.length === 0) return
  await tx.query("DELETE FROM knowledge_topic_fact_members WHERE tenant = $1 AND fact_id = ANY($2::text[])", [tenantId, [...factIds]])
  await clearTextMadeFrom(tx, tenantId, { facts: "input.fact_id = ANY($2::text[])", params: [[...factIds]] })
  await tx.query(
    `UPDATE knowledge_topic_snapshots
        SET fact_members = COALESCE((SELECT jsonb_agg(member) FROM jsonb_array_elements(fact_members) AS member
                                      WHERE NOT (member ->> 'fact_id' = ANY($2::text[]))), '[]'::jsonb)
      WHERE tenant = $1 AND EXISTS (SELECT 1 FROM jsonb_array_elements(fact_members) AS member
                                     WHERE member ->> 'fact_id' = ANY($2::text[]))`,
    [tenantId, [...factIds]],
  )
}

/**
 * Facts closed but kept on record (rejected, corrected, merged away or superseded by dreaming: `closeFacts`). Nothing is
 * erased (an undo can bring them back), but the topics holding them are marked stale so the scheduler runs the Space
 * again: the read path already hides them and neutralises a name made from them. One statement, no lock beyond the
 * topic rows it touches.
 */
export async function markTopicsOfFactsStale(tx: Queryable, tenantId: string, factIds: readonly string[]): Promise<void> {
  if (factIds.length === 0) return
  await tx.query(
    `UPDATE knowledge_topics AS t SET stale_at = now()
      WHERE t.tenant = $1 AND t.retired_at IS NULL
        AND (EXISTS (SELECT 1 FROM knowledge_topic_fact_members AS m
                      WHERE m.tenant = t.tenant AND m.topic_id = t.id AND m.fact_id = ANY($2::text[]))
             OR t.derived_from_fact_ids && $2::text[])`,
    [tenantId, [...factIds]],
  )
}

/**
 * Facts may have come back into effect anywhere in the Space (a request to forget undone): every live topic of the
 * Space is marked stale, so the scheduler runs it again and the facts rejoin. Their former topics no longer list them
 * (the run that dropped them removed the rows), so no narrower mark finds them.
 */
export async function markSpaceTopicsStale(tx: Queryable, tenantId: string, spaceId: string): Promise<void> {
  await tx.query("UPDATE knowledge_topics SET stale_at = now() WHERE tenant = $1 AND space_id = $2 AND retired_at IS NULL", [tenantId, spaceId])
}
