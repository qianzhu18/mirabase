import type { Transaction } from "@mirabase/database"

import { hasCapability } from "../../access/auth/capabilities.js"
import type { AuthContext } from "../../access/auth/index.js"
import { ownerSpaceAccessMode, spaceAccessPredicate } from "../../access/space-access.js"
import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { insertManualKnowledgeRun, KNOWLEDGE_UNDO_WINDOW_DAYS } from "../runs-store.js"
import { factTopicInputSql, topicInputSql } from "./load.js"

/**
 * The owner's commands on topics, engine-internal (no route in phase 2a; the route layer that exposes them adds
 * idempotency and audit). Each is one transaction and starts with the same check: the caller is the Space's owner and
 * holds `knowledge:manage`; anyone else gets 404 for an invisible Space and 403 otherwise.
 *
 * Lock order, the same as a run's landing: Space row `FOR KEY SHARE`, then the run row (undo), then topic rows.
 *
 * - `renameTopic`: the owner's label (and optional description) replaces the generated one and is locked: later runs
 *   change members but never the name. Its inputs are the topic's current member facts and their source files, so a
 *   caller who cannot read all of them sees the neutral label (same rule as generated text). A purge or a forget drops
 *   its entries and facts from those inputs (`lifecycle/knowledge-erase.ts`).
 * - `unlockTopicLabel`: drops the owner's label; the next run names the topic again.
 * - `undoTopicsRun`: restores the state of every topic the run changed from `knowledge_topic_snapshots` (topics it
 *   created are deleted, retired ones come back, members and generated text return to before), keeping an owner's
 *   later rename. Only the Space's latest successful topics run, within 7 days, with no run of the Space queued or
 *   running. Restored members that are no longer topic inputs (trashed, purged, moved, superseded) are left out.
 * - `startTopicsRun`: a manual run (409 when one is already queued or running).
 */

const LABEL_MAX = 120
const DESCRIPTION_MAX = 400

async function lockOwnedSpace(tx: Transaction, auth: AuthContext, spaceId: string): Promise<void> {
  const row = (await tx.query<{ owner: boolean }>(
    `SELECT ${spaceAccessPredicate("space", "$3", ownerSpaceAccessMode(auth))} AS owner
       FROM collections AS space
      WHERE space.tenant = $1 AND space.id = $2 AND space.deleted = FALSE AND space.state = 'active'
      FOR KEY SHARE`,
    [auth.tenant_id, spaceId, auth.principal_id],
  )).rows[0]
  if (row === undefined) throw new EngineError("not_found", 404, "space not found", "space_id")
  if (!row.owner || !hasCapability(auth, "knowledge:manage")) {
    throw new EngineError("forbidden", 403, "only the Space owner with knowledge:manage can change topics")
  }
}

function cleanText(value: string, max: number, field: string): string {
  const text = value.replace(/\s+/gu, " ").trim()
  if (text === "" || [...text].length > max) throw new EngineError("validation_error", 422, `${field} must be 1 to ${String(max)} characters`, field)
  return text
}

export async function renameTopic(engine: Engine, input: {
  readonly auth: AuthContext
  readonly spaceId: string
  readonly topicId: string
  readonly label: string
  readonly description?: string | null
}): Promise<void> {
  const label = cleanText(input.label, LABEL_MAX, "label")
  const description = input.description === undefined || input.description === null ? null : cleanText(input.description, DESCRIPTION_MAX, "description")
  await engine.db.transaction(async (tx) => {
    await lockOwnedSpace(tx, input.auth, input.spaceId)
    const updated = await tx.query(
      `UPDATE knowledge_topics AS t
          SET label = $4, description = $5, label_source = 'owner', label_locked = TRUE, label_key = NULL, label_language = NULL,
              derived_from_fact_ids = COALESCE((SELECT array_agg(m.fact_id ORDER BY m.fact_id) FROM knowledge_topic_fact_members AS m
                                                 WHERE m.tenant = t.tenant AND m.topic_id = t.id), '{}'),
              derived_from_entry_ids = COALESCE((SELECT array_agg(DISTINCT member.entry_id ORDER BY member.entry_id)
                                                   FROM (SELECT m.entry_id FROM knowledge_topic_fact_members AS m
                                                          WHERE m.tenant = t.tenant AND m.topic_id = t.id
                                                         UNION ALL
                                                         SELECT m.entry_id FROM knowledge_topic_members AS m
                                                          WHERE m.tenant = t.tenant AND m.topic_id = t.id) AS member), '{}'),
              updated_at = now()
        WHERE t.tenant = $1 AND t.space_id = $2 AND t.id = $3 AND t.retired_at IS NULL
        RETURNING t.id`,
      [input.auth.tenant_id, input.spaceId, input.topicId, label, description],
    )
    if (updated.rows.length === 0) throw new EngineError("not_found", 404, "topic not found", "topic_id")
  })
}

export async function unlockTopicLabel(engine: Engine, input: { readonly auth: AuthContext; readonly spaceId: string; readonly topicId: string }): Promise<void> {
  await engine.db.transaction(async (tx) => {
    await lockOwnedSpace(tx, input.auth, input.spaceId)
    const updated = await tx.query(
      `UPDATE knowledge_topics
          SET label = NULL, description = NULL, label_source = NULL, label_locked = FALSE, label_key = NULL,
              label_language = NULL, derived_from_entry_ids = '{}', derived_from_fact_ids = '{}', updated_at = now()
        WHERE tenant = $1 AND space_id = $2 AND id = $3 AND retired_at IS NULL
        RETURNING id`,
      [input.auth.tenant_id, input.spaceId, input.topicId],
    )
    if (updated.rows.length === 0) throw new EngineError("not_found", 404, "topic not found", "topic_id")
  })
}

export async function startTopicsRun(engine: Engine, input: { readonly auth: AuthContext; readonly spaceId: string }): Promise<string> {
  return engine.db.transaction(async (tx) => {
    await lockOwnedSpace(tx, input.auth, input.spaceId)
    const id = await insertManualKnowledgeRun(tx, {
      tenantId: input.auth.tenant_id, spaceId: input.spaceId, kind: "topics", principalId: input.auth.principal_id,
      keyId: input.auth.api_key?.key_id,
    })
    if (id === undefined) throw new EngineError("knowledge_run_in_flight", 409, "a topics run is already queued or running for this Space")
    return id
  })
}

export type UndoOutcome = { readonly restored: number; readonly removed: number; readonly kept_owner_label: number }

export async function undoTopicsRun(engine: Engine, input: { readonly auth: AuthContext; readonly spaceId: string; readonly runId: string }): Promise<UndoOutcome> {
  return engine.db.transaction(async (tx) => {
    await lockOwnedSpace(tx, input.auth, input.spaceId)
    const tenant = input.auth.tenant_id
    const run = (await tx.query<{ undoable: boolean; undone: boolean }>(
      `SELECT run.undone_at IS NOT NULL AS undone,
              (run.status = 'succeeded' AND run.undone_at IS NULL
               AND run.finished_at > now() - make_interval(days => ${String(KNOWLEDGE_UNDO_WINDOW_DAYS)})
               AND NOT EXISTS (SELECT 1 FROM knowledge_runs AS other
                                WHERE other.tenant = run.tenant AND other.space_id = run.space_id AND other.kind = run.kind
                                  AND other.id <> run.id
                                  AND (other.status IN ('queued', 'running')
                                       OR (other.status = 'succeeded' AND other.undone_at IS NULL AND other.finished_at > run.finished_at)))) AS undoable
         FROM knowledge_runs AS run
        WHERE run.tenant = $1 AND run.space_id = $2 AND run.id = $3 AND run.kind = 'topics'
        FOR UPDATE`,
      [tenant, input.spaceId, input.runId],
    )).rows[0]
    if (run === undefined) throw new EngineError("not_found", 404, "run not found", "run_id")
    if (!run.undoable) throw new EngineError(run.undone ? "undo_not_applicable" : "undo_window_expired", 409, "only the Space's latest topics run can be undone, within 7 days and while no other run is queued or running")
    const snapshots = (await tx.query<{ topic_id: string; existed: boolean }>(
      "SELECT topic_id, existed FROM knowledge_topic_snapshots WHERE tenant = $1 AND run_id = $2 ORDER BY topic_id",
      [tenant, input.runId],
    )).rows
    const ids = snapshots.map((snapshot) => snapshot.topic_id)
    const current = new Map((await tx.query<{ id: string; label_locked: boolean; locked_after: boolean }>(
      `SELECT t.id, t.label_locked,
              (t.label_locked AND (snap.label_locked IS DISTINCT FROM TRUE OR snap.label IS DISTINCT FROM t.label)) AS locked_after
         FROM knowledge_topics AS t
         LEFT JOIN knowledge_topic_snapshots AS snap ON snap.tenant = t.tenant AND snap.run_id = $2 AND snap.topic_id = t.id
        WHERE t.tenant = $1 AND t.id = ANY($3::text[]) ORDER BY t.id FOR UPDATE OF t`,
      [tenant, input.runId, ids],
    )).rows.map((row) => [row.id, row]))
    let restored = 0
    let removed = 0
    let keptOwnerLabel = 0
    for (const snapshot of snapshots) {
      if (!snapshot.existed) {
        await tx.query("DELETE FROM knowledge_topics WHERE tenant = $1 AND id = $2", [tenant, snapshot.topic_id])
        removed += 1
        continue
      }
      // The owner renamed the topic after the run: the rename stays, everything else returns.
      const keepLabel = current.get(snapshot.topic_id)?.locked_after === true
      if (keepLabel) keptOwnerLabel += 1
      await tx.query(
        `UPDATE knowledge_topics AS t
            SET lane_key = snap.lane_key, centroid = snap.centroid, generation = snap.generation, run_id = snap.prior_run_id,
                retired_at = snap.retired_at, updated_at = now(),
                label = CASE WHEN $4 THEN t.label ELSE snap.label END,
                description = CASE WHEN $4 THEN t.description ELSE snap.description END,
                label_source = CASE WHEN $4 THEN t.label_source ELSE snap.label_source END,
                label_language = CASE WHEN $4 THEN t.label_language ELSE snap.label_language END,
                label_key = CASE WHEN $4 THEN t.label_key ELSE snap.label_key END,
                label_locked = CASE WHEN $4 THEN t.label_locked ELSE snap.label_locked END,
                derived_from_entry_ids = CASE WHEN $4 THEN t.derived_from_entry_ids ELSE snap.derived_from_entry_ids END,
                derived_from_fact_ids = CASE WHEN $4 THEN t.derived_from_fact_ids ELSE snap.derived_from_fact_ids END
           FROM knowledge_topic_snapshots AS snap
          WHERE t.tenant = $1 AND t.id = $3 AND snap.tenant = t.tenant AND snap.run_id = $2 AND snap.topic_id = t.id`,
        [tenant, input.runId, snapshot.topic_id, keepLabel],
      )
      // Members as they were: fact members (and, for a snapshot from before 0146, file members), each only while it is
      // still a topic input. A restored fact must still be one; a restored file member must still be a document input.
      await tx.query("DELETE FROM knowledge_topic_members WHERE tenant = $1 AND topic_id = $2", [tenant, snapshot.topic_id])
      await tx.query("DELETE FROM knowledge_topic_fact_members WHERE tenant = $1 AND topic_id = $2", [tenant, snapshot.topic_id])
      await tx.query(
        `INSERT INTO knowledge_topic_fact_members (tenant, topic_id, fact_id, entry_id, unit_key, score, run_id)
         SELECT $1, $3, member ->> 'fact_id', member ->> 'entry_id', member ->> 'unit_key', (member ->> 'score')::real, snap.prior_run_id
           FROM knowledge_topic_snapshots AS snap, jsonb_array_elements(snap.fact_members) AS member
          WHERE snap.tenant = $1 AND snap.run_id = $2 AND snap.topic_id = $3
            AND EXISTS (SELECT 1 FROM facts AS f
                          JOIN entries AS e ON e.tenant = f.tenant AND e.id = split_part(f.id, ':', 2)
                          JOIN entry_distillations AS ledger ON ledger.tenant = e.tenant AND ledger.entry_id = e.id
                         WHERE f.tenant = $1 AND f.id = member ->> 'fact_id' AND e.collection_id = $4
                           AND ${factTopicInputSql("f", "e", "ledger")})
         ON CONFLICT DO NOTHING`,
        [tenant, input.runId, snapshot.topic_id, input.spaceId],
      )
      await tx.query(
        `INSERT INTO knowledge_topic_members (tenant, topic_id, entry_id, version_id, unit_key, score, run_id)
         SELECT $1, $3, member ->> 'entry_id', member ->> 'version_id', member ->> 'unit_key', (member ->> 'score')::real, snap.prior_run_id
           FROM knowledge_topic_snapshots AS snap, jsonb_array_elements(snap.members) AS member
          WHERE snap.tenant = $1 AND snap.run_id = $2 AND snap.topic_id = $3
            AND EXISTS (SELECT 1 FROM entries AS e
                         WHERE e.tenant = $1 AND e.id = member ->> 'entry_id' AND e.collection_id = $4 AND ${topicInputSql("e")})
         ON CONFLICT DO NOTHING`,
        [tenant, input.runId, snapshot.topic_id, input.spaceId],
      )
      restored += 1
    }
    await tx.query(
      "UPDATE knowledge_runs SET undone_at = now(), undone_by = $3 WHERE tenant = $1 AND id = $2",
      [tenant, input.runId, input.auth.principal_id],
    )
    return { restored, removed, kept_owner_label: keptOwnerLabel }
  })
}
