import type { Queryable } from "@mirabase/database"

/**
 * How dormant marks are read. `memory_fact_marks` holds one row per fact and reason (the primary key includes `reason`
 * since migration 0107). Each reason takes effect on its own, and a fact is dormant when any does. Both reasons require
 * that the mark's version is the ledger's current version (the fact is still in the ledger) and that the fact's content
 * digest equals the digest at marking. After re-distillation changes the version, removes the fact or rewrites it, the
 * mark stops applying without cleanup; dangling rows are removed by retention. Per reason:
 *
 * - `quote_missing` (D1): the fact is not confirmed. Confirmation by a person ends it.
 * - `unused` (dormancy): the fact is not confirmed and has not been served since the mark
 *   (`memory_served.last_served_at > mark.created_at` wakes it). Confirmed facts are never changed by the machine, and
 *   an agent that reads only `MEMORY.md` could not wake one through retrieval. Served is recorded only at the `/v2`
 *   exits; waking is a read-path rule and never rewrites the mark. An upsert of the mark refreshes `created_at`.
 *
 * Dormant affects only the `dormant` field of `/v2/memories`, the new `MEMORY.md` and `RECENT.md` format, and the view
 * counts of the report. Retrieval is unchanged: a dormant fact is still searchable, a hit records served, and an
 * `unused` fact wakes.
 */

export const DORMANT_REASONS = ["quote_missing", "unused"] as const
export type DormantReason = (typeof DORMANT_REASONS)[number]

/**
 * SQL for a fact that has had no review action. `review_state` is written by the service as `confirmed`, `pending`,
 * `rejected` or one of two `superseded…:` prefixes, but the example in the distillation prompt contains
 * `"reviewState": "none"` and models copy it. Unreviewed therefore means NULL or any value the service does not write
 * itself.
 */
export function unreviewedFactSql(fact: string): string {
  return `(${fact}.review_state IS NULL OR NOT (${fact}.review_state IN ('confirmed', 'pending', 'rejected')
    OR ${fact}.review_state LIKE 'superseded:%' OR ${fact}.review_state LIKE 'superseded-candidate:%'))`
}

/** Reason reported when both apply: `quote_missing` is the stronger signal and comes first. */
export const DORMANT_REASON_PRIORITY: readonly DormantReason[] = ["quote_missing", "unused"]

/**
 * SQL for a confirmed distilled fact. D1 does not mark it, marks do not apply to it, and the new `MEMORY.md` format
 * lists only it; all three use this one rule:
 *
 * - `review_state = 'confirmed'`: a candidate passed review, or a confirmed sentence was distilled again.
 * - Unreviewed (`unreviewedFactSql`) and the source version is a conversation ingested with `memory:confirm`
 *   (`captures.provenance.conversationReview = 'confirmed'`).
 * - Unreviewed and the source entry is a confirmed memory-tier entry (`tier = 'memory' AND memory_confirmed`).
 *
 * The last two match `memoryConfirmed` in `ingest/stage-distill.ts`. `ledger` is the ledger row (`entry_distillations`)
 * of the fact's entry. Both aliases must be constants from the call site.
 */
export function confirmedFactSql(fact: string, ledger: string): string {
  return `(${fact}.review_state IS NOT DISTINCT FROM 'confirmed' OR (${unreviewedFactSql(fact)} AND (
    EXISTS (SELECT 1 FROM captures AS confirmed_capture
             WHERE confirmed_capture.version_id = ${ledger}.version_id
               AND confirmed_capture.provenance ->> 'conversationReview' = 'confirmed')
    OR EXISTS (SELECT 1 FROM entries AS confirmed_entry
                WHERE confirmed_entry.tenant = ${ledger}.tenant AND confirmed_entry.id = ${ledger}.entry_id
                  AND confirmed_entry.tier = 'memory' AND confirmed_entry.memory_confirmed))))`
}

/**
 * SQL for the content digest of a fact (64 lowercase hex characters) over its statement and sources, quotes included.
 * Re-distilling the same version reuses ids such as `distill:<entry>:f1` and rewrites statement and quotes
 * (`ON CONFLICT DO UPDATE` in `ingestFacts`) without changing the version. A D1 result holds only for the content that
 * was marked, so the phase 2 re-check, mark effect, undo and vetoes all compare this digest. The statement is prefixed
 * with its byte length so the concatenation is unambiguous.
 */
export function factDigestSql(fact: string): string {
  return `encode(sha256(convert_to(octet_length(${fact}.statement)::text || ':' || ${fact}.statement
    || COALESCE(${fact}.sources::text, ''), 'UTF8')), 'hex')`
}

/**
 * SQL for the subject of a dormant veto: `<fact_id>@<version_id>@<content digest>`. After an undo the same version and
 * content is never marked again; rewritten content is a new judgment and the old veto does not block it. The three
 * arguments are SQL expressions and must be constants from the call site.
 */
export function dormantVetoSubjectSql(factId: string, versionId: string, digest: string): string {
  return `(${factId} || '@' || ${versionId} || '@' || ${digest})`
}

/**
 * Returns the veto kind written on undo: `dormant` for `quote_missing`, `dormant:unused` for `unused`. Undoing one does
 * not block the other.
 */
export function dormantVetoAction(reason: DormantReason): "dormant" | "dormant:unused" {
  return reason === "unused" ? "dormant:unused" : "dormant"
}

export function dormantVetoActionSql(reason: string): string {
  return `(CASE WHEN ${reason} = 'unused' THEN 'dormant:unused' ELSE 'dormant' END)`
}

export const DORMANT_VETO_ACTIONS = ["dormant", "dormant:unused"] as const

/**
 * Regular expression that extracts the fact id from a dormant veto subject (`substring(subject FROM …)`). A fact id may
 * contain `@`; the version id and digest cannot.
 */
export const DORMANT_VETO_FACT_PATTERN = "^(.*)@[^@]*@[0-9a-f]{64}$"

/**
 * SQL for mark row `mark` taking effect on fact `fact`, without the `mark.fact_id = fact.id` and tenant conditions:
 * version, digest, in the ledger, then one rule per reason. The three aliases must be constants from the call site.
 */
export function effectiveMarkSql(mark: string, fact: string, ledger: string): string {
  return `(${mark}.entry_id = ${ledger}.entry_id AND ${mark}.version_id = ${ledger}.version_id
    AND ${mark}.fact_digest = ${factDigestSql(fact)} AND ${fact}.id = ANY(${ledger}.fact_ids)
    AND NOT ${confirmedFactSql(fact, ledger)}
    AND (${mark}.reason = 'quote_missing'
      OR (${mark}.reason = 'unused' AND NOT EXISTS (
            SELECT 1 FROM memory_served AS woke
             WHERE woke.tenant = ${mark}.tenant AND woke.fact_id = ${mark}.fact_id AND woke.last_served_at > ${mark}.created_at))))`
}

/**
 * SQL for fact `fact` having an effective dormant mark of any reason. `ledger` is the ledger row
 * (`entry_distillations`) of the fact's entry. Both aliases must be constants from the call site.
 */
export function dormantMarkSql(fact: string, ledger: string): string {
  return `EXISTS (
    SELECT 1 FROM memory_fact_marks AS dormant_mark
     WHERE dormant_mark.tenant = ${fact}.tenant AND dormant_mark.fact_id = ${fact}.id
       AND ${effectiveMarkSql("dormant_mark", fact, ledger)})`
}

export type DormantMark = {
  readonly reason: DormantReason
  readonly dreamRunId: string
  /** When the dream wrote the mark (`memory_fact_marks.created_at`), UTC ISO text. */
  readonly markedAt: string
}

/**
 * Reads the effective mark of each fact, one per fact; `quote_missing` wins when both apply. The caller has already
 * checked that the facts are visible to the requester.
 */
export async function readDormantMarks(
  db: Queryable,
  tenant: string,
  factIds: readonly string[],
): Promise<ReadonlyMap<string, DormantMark>> {
  if (factIds.length === 0) return new Map()
  const rows = await db.query<{ readonly fact_id: string; readonly reason: DormantReason; readonly dream_run_id: string; readonly marked_at: string }>(
    `SELECT DISTINCT ON (m.fact_id) m.fact_id, m.reason, m.dream_run_id,
            to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS marked_at
       FROM memory_fact_marks AS m
       JOIN facts AS f ON f.tenant = m.tenant AND f.id = m.fact_id
       JOIN entry_distillations AS ledger ON ledger.tenant = m.tenant AND ledger.entry_id = m.entry_id
      WHERE m.tenant = $1 AND m.fact_id = ANY($2::text[]) AND m.state = 'dormant'
        AND ${effectiveMarkSql("m", "f", "ledger")}
      ORDER BY m.fact_id, array_position($3::text[], m.reason)`,
    [tenant, [...factIds], [...DORMANT_REASON_PRIORITY]],
  )
  return new Map(rows.rows.map((row) => [row.fact_id, { reason: row.reason, dreamRunId: row.dream_run_id, markedAt: row.marked_at }]))
}
