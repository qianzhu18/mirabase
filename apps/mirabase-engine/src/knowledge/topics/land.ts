import type { Transaction } from "@mirabase/database"

import { factTopicInputSql, textKeySql } from "./load.js"
import type { FactInput } from "./naming.js"

/**
 * Landing of one label lane (the short write transaction of a topics run). The caller holds, in this order, the Space
 * row `FOR KEY SHARE` and the run row (lease checked). Here the touched topic rows are locked `FOR UPDATE` (the order
 * renames, undo and purge also use after the Space), their prior state is copied into `knowledge_topic_snapshots` for
 * undo, and then topics and fact members are written.
 *
 * Everything computed outside the transaction is re-checked against the database: a member fact must still be a topic
 * input in this Space (`factTopicInputSql`: forgotten, corrected, rejected, merged away, withdrawn, its file trashed,
 * purged, moved or excluded meanwhile means it is skipped), and generated text is written only when every fact it was
 * made from is still an input with the statement it was named from (otherwise the topic falls back to a neutral label
 * until the next run names it). Skips are counted as `stale_skipped`. Topics an owner renamed (`label_locked`) keep
 * their label whatever the run computed; its fact inputs shrink to the facts still in effect (its file inputs stay).
 *
 * A topic of the file era (file members from before 0146) loses its file members when it lands: from then on its
 * files are the source entries of its facts.
 */

export type LandingLabel =
  | { readonly kind: "keep" }
  | { readonly kind: "clear" }
  | {
    readonly kind: "set"
    readonly label: string
    readonly description?: string | undefined
    readonly language?: string | undefined
    readonly key: string
    /** The facts the text was made from, with the statement hashes it was made from. */
    readonly inputs: readonly FactInput[]
  }

export type LandingMember = { readonly factId: string; readonly entryId: string; readonly unitKey: string; readonly score: number }

export type LandingTopic = {
  readonly id: string
  readonly isNew: boolean
  readonly members: readonly LandingMember[]
  readonly centroid: Float32Array
  readonly label: LandingLabel
  /** Whether membership differs from the live topic (always true for a new one and for one of the file era). */
  readonly membershipChanged: boolean
}

export type LandingCounts = { created: number; updated: number; retired: number; stale_skipped: number }

export async function landLane(tx: Transaction, input: {
  readonly tenantId: string
  readonly spaceId: string
  readonly runId: string
  readonly laneKey: string
  readonly topics: readonly LandingTopic[]
  readonly retired: readonly string[]
}): Promise<LandingCounts> {
  const counts: LandingCounts = { created: 0, updated: 0, retired: 0, stale_skipped: 0 }
  const touched = input.topics.filter((topic) => topic.isNew || topic.membershipChanged || topic.label.kind !== "keep")
  const existingIds = [...touched.filter((topic) => !topic.isNew).map((topic) => topic.id), ...input.retired].sort()
  if (touched.length === 0 && input.retired.length === 0) return counts

  // Which facts are still inputs, with which statement.
  const wanted = [...new Set(touched.flatMap((topic) => [
    ...topic.members.map((member) => member.factId),
    ...(topic.label.kind === "set" ? topic.label.inputs.map((fact) => fact.factId) : []),
  ]))]
  const live = new Map((await tx.query<{ id: string; text_key: string }>(
    `/* knowledge-topic-land-inputs */ SELECT f.id, ${textKeySql("f")} AS text_key
       FROM facts AS f
       JOIN entries AS e ON e.tenant = f.tenant AND e.id = split_part(f.id, ':', 2)
       JOIN entry_distillations AS ledger ON ledger.tenant = e.tenant AND ledger.entry_id = e.id
      WHERE f.tenant = $1 AND f.id = ANY($2::text[]) AND e.collection_id = $3 AND ${factTopicInputSql("f", "e", "ledger")}`,
    [input.tenantId, wanted, input.spaceId],
  )).rows.map((row) => [row.id, row.text_key]))

  const locked = new Map((await tx.query<{ id: string; label_locked: boolean; retired_at: string | null }>(
    `SELECT id, label_locked, retired_at FROM knowledge_topics
      WHERE tenant = $1 AND space_id = $2 AND id = ANY($3::text[]) ORDER BY id FOR UPDATE`,
    [input.tenantId, input.spaceId, existingIds],
  )).rows.map((row) => [row.id, row]))

  await tx.query(
    `INSERT INTO knowledge_topic_snapshots (tenant, run_id, topic_id, existed, lane_key, label, description, label_source,
                                            label_language, label_key, label_locked, derived_from_entry_ids,
                                            derived_from_fact_ids, centroid, generation, prior_run_id, retired_at, members,
                                            fact_members)
     SELECT t.tenant, $2, t.id, TRUE, t.lane_key, t.label, t.description, t.label_source, t.label_language, t.label_key,
            t.label_locked, t.derived_from_entry_ids, t.derived_from_fact_ids, t.centroid, t.generation, t.run_id, t.retired_at,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('entry_id', m.entry_id, 'version_id', m.version_id,
                                                          'unit_key', m.unit_key, 'score', m.score) ORDER BY m.entry_id)
                        FROM knowledge_topic_members AS m WHERE m.tenant = t.tenant AND m.topic_id = t.id), '[]'::jsonb),
            COALESCE((SELECT jsonb_agg(jsonb_build_object('fact_id', m.fact_id, 'entry_id', m.entry_id,
                                                          'unit_key', m.unit_key, 'score', m.score) ORDER BY m.fact_id)
                        FROM knowledge_topic_fact_members AS m WHERE m.tenant = t.tenant AND m.topic_id = t.id), '[]'::jsonb)
       FROM knowledge_topics AS t
      WHERE t.tenant = $1 AND t.id = ANY($3::text[])
     ON CONFLICT (tenant, run_id, topic_id) DO NOTHING`,
    [input.tenantId, input.runId, [...locked.keys()]],
  )
  const created = touched.filter((topic) => topic.isNew).map((topic) => topic.id)
  if (created.length > 0) {
    await tx.query(
      `INSERT INTO knowledge_topic_snapshots (tenant, run_id, topic_id, existed)
       SELECT $1, $2, id, FALSE FROM unnest($3::text[]) AS id
       ON CONFLICT (tenant, run_id, topic_id) DO NOTHING`,
      [input.tenantId, input.runId, created],
    )
  }

  for (const topic of touched) {
    const members = topic.members.filter((member) => live.has(member.factId))
    counts.stale_skipped += topic.members.length - members.length
    const current = locked.get(topic.id)
    if (!topic.isNew && (current === undefined || current.retired_at !== null)) {
      // Retired or removed meanwhile (an undo, the Space going away): leave it.
      counts.stale_skipped += 1
      continue
    }
    let label = topic.label
    if (label.kind === "set" && !label.inputs.every((fact) => live.get(fact.factId) === fact.textKey)) {
      counts.stale_skipped += 1
      label = { kind: "clear" }
    }
    const centroid = `{${Array.from(topic.centroid, (value) => String(value)).join(",")}}`
    const derived = label.kind === "set" ? label.inputs.map((fact) => fact.factId) : []
    if (topic.isNew) {
      if (members.length === 0) continue
      const set = label.kind === "set" ? label : undefined
      await tx.query(
        `INSERT INTO knowledge_topics (tenant, id, space_id, lane_key, label, description, label_source, label_language,
                                       label_key, derived_from_fact_ids, centroid, run_id, created_run_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::text[], $11::real[], $12, $12)`,
        [
          input.tenantId, topic.id, input.spaceId, input.laneKey, set?.label ?? null, set?.description ?? null,
          set === undefined ? null : "model", set?.language ?? null, set?.key ?? null, derived, centroid, input.runId,
        ],
      )
      counts.created += 1
    } else {
      const lockedLabel = current?.label_locked === true
      const set = label.kind === "set" && !lockedLabel ? label : undefined
      const clear = label.kind === "clear" && !lockedLabel
      await tx.query(
        `UPDATE knowledge_topics
            SET centroid = $3::real[], run_id = $4, updated_at = now(),
                generation = generation + CASE WHEN $5 THEN 1 ELSE 0 END,
                label = CASE WHEN $6 THEN $7 WHEN $8 THEN NULL ELSE label END,
                description = CASE WHEN $6 THEN $9 WHEN $8 THEN NULL ELSE description END,
                label_source = CASE WHEN $6 THEN 'model' WHEN $8 THEN NULL ELSE label_source END,
                label_language = CASE WHEN $6 THEN $10 WHEN $8 THEN NULL ELSE label_language END,
                label_key = CASE WHEN $6 THEN $11 WHEN $8 THEN NULL ELSE label_key END,
                derived_from_fact_ids = CASE WHEN $6 THEN $12::text[] WHEN $8 THEN '{}'
                  -- An owner's name keeps only the facts still in effect: one closed for good (rejected, corrected,
                  -- merged away) would hide the name from everyone. Its files stay inputs (derived_from_entry_ids), so a
                  -- caller must still read every file the owner saw.
                  WHEN label_source = 'owner' THEN ARRAY(
                    SELECT input.fact_id FROM unnest(derived_from_fact_ids) AS input(fact_id)
                     WHERE EXISTS (SELECT 1 FROM facts AS f
                                     JOIN entries AS e ON e.tenant = f.tenant AND e.id = split_part(f.id, ':', 2)
                                     JOIN entry_distillations AS ledger ON ledger.tenant = e.tenant AND ledger.entry_id = e.id
                                    WHERE f.tenant = $1 AND f.id = input.fact_id AND ${factTopicInputSql("f", "e", "ledger")}))
                  ELSE derived_from_fact_ids END,
                derived_from_entry_ids = CASE WHEN $6 OR $8 THEN '{}' ELSE derived_from_entry_ids END
          WHERE tenant = $1 AND id = $2`,
        [
          input.tenantId, topic.id, centroid, input.runId, topic.membershipChanged, set !== undefined, set?.label ?? null, clear,
          set?.description ?? null, set?.language ?? null, set?.key ?? null, derived,
        ],
      )
      counts.updated += 1
    }
    if (topic.isNew || topic.membershipChanged) {
      await tx.query("DELETE FROM knowledge_topic_members WHERE tenant = $1 AND topic_id = $2", [input.tenantId, topic.id])
      await tx.query(
        "DELETE FROM knowledge_topic_fact_members WHERE tenant = $1 AND topic_id = $2 AND NOT (fact_id = ANY($3::text[]))",
        [input.tenantId, topic.id, members.map((member) => member.factId)],
      )
      await tx.query(
        `INSERT INTO knowledge_topic_fact_members (tenant, topic_id, fact_id, entry_id, unit_key, score, run_id)
         SELECT $1, $2, member.fact_id, member.entry_id, member.unit_key, member.score, $3
           FROM unnest($4::text[], $5::text[], $6::text[], $7::real[]) AS member(fact_id, entry_id, unit_key, score)
         ON CONFLICT (tenant, topic_id, fact_id) DO UPDATE
            SET entry_id = EXCLUDED.entry_id, unit_key = EXCLUDED.unit_key, score = EXCLUDED.score, run_id = EXCLUDED.run_id`,
        [
          input.tenantId, topic.id, input.runId, members.map((member) => member.factId), members.map((member) => member.entryId),
          members.map((member) => member.unitKey), members.map((member) => member.score),
        ],
      )
    }
  }
  const retired = input.retired.filter((id) => locked.get(id)?.retired_at === null)
  if (retired.length > 0) {
    await tx.query("DELETE FROM knowledge_topic_members WHERE tenant = $1 AND topic_id = ANY($2::text[])", [input.tenantId, retired])
    await tx.query("DELETE FROM knowledge_topic_fact_members WHERE tenant = $1 AND topic_id = ANY($2::text[])", [input.tenantId, retired])
    await tx.query(
      "UPDATE knowledge_topics SET retired_at = now(), run_id = $3, updated_at = now() WHERE tenant = $1 AND id = ANY($2::text[])",
      [input.tenantId, retired, input.runId],
    )
    counts.retired += retired.length
  }
  return counts
}
