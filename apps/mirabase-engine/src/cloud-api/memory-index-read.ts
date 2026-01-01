import { sensitiveAccountMemoryCategory } from "../memory-store/sensitivity.js"
import { DISTILLED_FACT_ID_PREFIX } from "../consolidation/entry-distillation.js"
import { entryCellSql } from "../dreaming/cells.js"
import { confirmedFactSql, dormantMarkSql } from "../dreaming/marks.js"
import {
  RECENT_MAX_ITEMS, renderMemoryIndex, renderRecent, type IndexItem, type MemoryIndexInput,
} from "../dreaming/memory-index.js"
import { memoryEvidenceEnabled } from "../developer-api/config.js"
import type { Engine } from "../engine.js"
import { statementKeySql } from "../memory-model/statement-key.js"
import { readMemoryContext } from "../recall/memory-fusion-read.js"
import type { AuthContext } from "../access/auth/index.js"
import { listRecentMemories, revisionsOf } from "./memory-view.js"
import { entryVisibility } from "../entries/entry-store.js"
import type { MemoryContextSection } from "../contracts/memory-context-contract.js"
import { scopeEngine } from "../access/tenant-scope.js"

/**
 * Reads for `MEMORY.md` and `RECENT.md` when dreaming is enabled. Rendering is in `dreaming/memory-index.ts`; this file
 * gathers the inputs for the caller. Visibility always goes through `entryVisibility` (which applies the read root), so
 * group ids, line counts, citation numbers and the ETag depend only on what the caller can see.
 *
 * The human-written half calls `readMemoryContext(agent_start, 2000)` unchanged; it filters account memories and memory
 * entries by sensitivity, expiry, supersession and purpose. All reads are read-only statements and do not record
 * `served`.
 */
const MEMORY_CONTEXT_BUDGET_TOKENS = 2_000
/** The 800-token fact budget cannot hold more rows than this; the rest are only counted. */
const INDEX_FACT_FETCH_LIMIT = 200

function humanItemOf(section: MemoryContextSection): IndexItem | undefined {
  const ref = section.source_ref
  const memoryId = ref.memory_id ?? ref.entry_id ?? ref.candidate_id
  return memoryId === undefined ? undefined : { memoryId, kind: section.kind, text: section.text }
}

type IndexFactRow = {
  readonly id: string; readonly kind: string; readonly text: string; readonly total: number
  readonly member_ids: readonly string[]
}

/**
 * Reads the confirmed distilled facts of this Space, one per group. A fact qualifies under `confirmedFactSql`:
 * `review_state = 'confirmed'`, or `review_state` is NULL while the source version came from a conversation ingest
 * holding `memory:confirm` and the source entry is a confirmed memory-layer entry. Dreaming never marks such facts
 * dormant. The fact must also be in the ledger, not a candidate, without an effective dormant mark, and within its
 * validity interval. Facts distilled from ordinary files are excluded, and so are facts distilled from memory entries,
 * which appear in the human-written half.
 *
 * Grouping uses the same key as `/v2/memories` (cell plus `statementKeySql`); the group id is the smallest visible id
 * and the text and kind come from that row. Order: `created_at` of the group id row descending, then group id
 * ascending. Both depend only on the fact row (re-distillation reuses the id and keeps `created_at`), so recording
 * `served` for a retrieval hit does not change the row order, renumber `[mN]` or change the ETag.
 */
async function readIndexFacts(engine: Engine, auth: AuthContext, spaceId: string): Promise<{
  readonly facts: readonly IndexItem[]
  readonly total: number
}> {
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const clauses = [
    ...scope.where,
    `e.collection_id = $${params.push(spaceId)}`,
    "e.deleted = FALSE", "e.source_type <> 'agent_profile'", "e.memory_kind IS NULL",
    "e.superseded_by IS NULL", "e.memory_exclude = FALSE",
    "f.status = 'active'",
    // A forget request restates what the user asked to forget; `/v2/forget-requests` lists it.
    "f.kind <> 'directive'",
    confirmedFactSql("f", "ledger"),
    `NOT ${dormantMarkSql("f", "ledger")}`,
    "(claim.valid_to IS NULL OR claim.valid_to > now())",
    "(COALESCE(claim.valid_from, f.valid_from) IS NULL OR COALESCE(claim.valid_from, f.valid_from) <= now())",
  ]
  const rows = (await scopeEngine(engine, auth).db.query<IndexFactRow>(
    `WITH visible AS (
       SELECT f.id, f.kind, f.statement AS text, f.created_at,
              ${entryCellSql("e")} AS cell, ${statementKeySql("f.statement")} AS statement_key
         ${scope.from}
         JOIN entry_distillations ledger ON ledger.tenant = e.tenant AND ledger.entry_id = e.id
         JOIN facts f ON f.tenant = e.tenant AND f.id = ANY(ledger.fact_ids)
           AND f.id LIKE '${DISTILLED_FACT_ID_PREFIX}%' AND split_part(f.id, ':', 2) = e.id
         LEFT JOIN LATERAL (
           SELECT c.valid_from, c.valid_to FROM claims c
            WHERE c.tenant = f.tenant AND c.source_fact_id = f.id ORDER BY c.recorded_from DESC LIMIT 1
         ) AS claim ON TRUE
        WHERE ${clauses.join(" AND ")}
     ), groups AS (
       SELECT min(id) AS group_id, array_agg(id ORDER BY id) AS member_ids
         FROM visible
        GROUP BY cell, statement_key
     )
     SELECT v.id, v.kind, v.text, g.member_ids, (count(*) OVER ())::int AS total
       FROM groups g JOIN visible v ON v.id = g.group_id
      ORDER BY v.created_at DESC, v.id
      LIMIT $${params.push(INDEX_FACT_FETCH_LIMIT)}`,
    params,
  )).rows
  const current = await currentValues(engine, auth, rows)
  return { facts: current.map((row) => ({ memoryId: row.id, kind: row.kind, text: row.text })), total: rows[0]?.total ?? 0 }
}

/**
 * Drops facts replaced by a newer value (attribute revision edges): `MEMORY.md` lists what holds now, and a reader
 * could not tell the current value if both old and new were listed. Same rule as `replaced_by` on `/v2/memories`
 * (`revisionsOf`: the new value must be readable by the caller), and a group is dropped only when every member is
 * replaced. Dropped facts do not count toward the overflow line, like sensitive ones. Skipped when evidence is off.
 */
async function currentValues(engine: Engine, auth: AuthContext, rows: readonly IndexFactRow[]): Promise<readonly IndexFactRow[]> {
  if (rows.length === 0 || !memoryEvidenceEnabled(engine.env)) return rows
  const revised = await revisionsOf(scopeEngine(engine, auth).db, auth, [...new Set(rows.flatMap((row) => row.member_ids))])
  return revised.size === 0 ? rows : rows.filter((row) => !row.member_ids.every((id) => revised.has(id)))
}

/** Renders `MEMORY.md` in the dreaming format. The caller has already checked that the Space is visible. */
export async function renderMemoryIndexFor(engine: Engine, auth: AuthContext, spaceId: string): Promise<string> {
  const [context, facts] = await Promise.all([
    readMemoryContext(engine, auth, { purpose: "agent_start", budget_tokens: MEMORY_CONTEXT_BUDGET_TOKENS }, [spaceId]),
    readIndexFacts(engine, auth, spaceId),
  ])
  const human = context.sections.flatMap((section) => humanItemOf(section) ?? [])
  const budgetOmitted = context.omitted.find((omission) => omission.reason === "budget")?.count ?? 0
  // The merge layer omits sensitive human-written items (`sensitiveAccountMemoryCategory`); distilled facts follow the
  // same rule and likewise do not count toward the overflow line.
  const shown = facts.facts.filter((fact) => sensitiveAccountMemoryCategory(fact.text) === null)
  const input: MemoryIndexInput = {
    spaceId, human, facts: shown, hiddenCount: budgetOmitted + Math.max(0, facts.total - facts.facts.length),
  }
  return renderMemoryIndex(input)
}

/** Renders `RECENT.md`. The caller has already checked that the Space is visible. */
export async function renderRecentFor(engine: Engine, auth: AuthContext, spaceId: string): Promise<string> {
  const recent = await listRecentMemories(engine, auth, spaceId, RECENT_MAX_ITEMS)
  return renderRecent({
    spaceId,
    items: recent.data.map((memory) => ({ memoryId: memory.id, kind: memory.kind, text: memory.text, status: memory.status })),
    total: recent.total,
  })
}
