import { z } from "zod"

import { agentOfCell } from "./cells.js"
import { DORMANT_REASONS } from "./marks.js"
import { D4_SKIP_REASONS, DREAM_STATUSES, DreamCountsSchema, DreamViewSchema, type D4SkipReason, type DreamD4Counts, type DreamStatus } from "./runs-store.js"

/**
 * Shape of the run report, filtered per requester: `dormant_marked`, `undone` and `conflict_skipped` are computed from
 * the action table over the source entries the requester can see; whole-cell numbers and `view` go only to requesters
 * without a read root in this Space. Visibility is decided in SQL by `cloud-api/memory-dreams.ts`, where the identity
 * is known; this file only turns rows into responses.
 */

/**
 * The six D4 skip reasons that reveal deployment configuration (`deployment_off`, `model_not_configured`,
 * `distill_disabled`) or account usage (`distill_paused`, `rate_limited`, `token_budget`) are shown only to requesters
 * allowed to see deployment state; everyone else sees `unavailable`. Otherwise a read-only Space key could learn that
 * the developer's usage is exhausted. The other three reasons describe the Space and are always shown.
 */
export const D4_DEPLOYMENT_STATE_REASONS: ReadonlySet<D4SkipReason> = new Set<D4SkipReason>([
  "deployment_off", "model_not_configured", "distill_disabled", "distill_paused", "rate_limited", "token_budget",
])

export const DeveloperDreamD4Schema = z.object({
  status: z.enum(["ran", "skipped"]),
  skipped: z.enum(["unavailable", ...D4_SKIP_REASONS]).optional(),
  nominated: z.number().int().nonnegative(),
  judged: z.number().int().nonnegative(),
  cached: z.number().int().nonnegative(),
  proposed: z.number().int().nonnegative(),
  shadow: z.number().int().nonnegative(),
  discarded: z.number().int().nonnegative(),
  stale_skipped: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  remaining: z.number().int().nonnegative(),
}).strict()

export const DeveloperDreamSchema = z.object({
  id: z.string(),
  space_id: z.string(),
  scope: z.enum(["project", "agent"]),
  agent_principal_id: z.string().optional(),
  status: z.enum(DREAM_STATUSES),
  trigger: z.enum(["manual", "schedule"]),
  started_by_principal_id: z.string().optional(),
  created_at: z.string(),
  started_at: z.string().optional(),
  finished_at: z.string().optional(),
  undone_at: z.string().optional(),
  undone_by_principal_id: z.string().optional(),
  undo_expires_at: z.string().optional(),
  undoable: z.boolean(),
  counts: DreamCountsSchema.omit({ dormant_marked: true, dormancy_candidates: true, dormant_unused: true, dormancy_handled: true, d4: true }).extend({
    dormant_marked: z.number().int().nonnegative(),
    dormancy_candidates: z.number().int().nonnegative().optional(),
    dormant_unused: z.number().int().nonnegative().optional(),
    superseded: z.number().int().nonnegative().optional(),
    merged: z.number().int().nonnegative().optional(),
    undone: z.number().int().nonnegative().optional(),
    conflict_skipped: z.number().int().nonnegative().optional(),
  }).strict(),
  view: DreamViewSchema.optional(),
  /** Whole-cell numbers; omitted for members with a read root. */
  d4: DeveloperDreamD4Schema.optional(),
  model_tokens: z.number().int().nonnegative(),
  error: z.object({ code: z.string(), message: z.string(), field: z.string().optional() }).strict().optional(),
}).strict()

export type DeveloperDream = z.infer<typeof DeveloperDreamSchema>

export const DREAM_ACTIONS = ["dormant", "supersede", "merge"] as const
export type DreamAction = (typeof DREAM_ACTIONS)[number]
export const DREAM_ACTION_REASONS = [...DORMANT_REASONS, "proposal"] as const
export type DreamActionReason = (typeof DREAM_ACTION_REASONS)[number]

export const DeveloperDreamActionSchema = z.object({
  seq: z.number().int().positive(),
  memory_id: z.string(),
  entry_id: z.string(),
  action: z.enum(DREAM_ACTIONS),
  reason: z.enum(DREAM_ACTION_REASONS),
  state: z.enum(["applied", "undone", "conflict_skipped", "reported"]),
  /** Present only on actions applied by an approval. */
  proposal_id: z.string().optional(),
  /** The memory that was kept. Omitted when its source entry is not visible to the requester. */
  target_memory_id: z.string().optional(),
  created_at: z.string(),
}).strict()

export type DeveloperDreamAction = z.infer<typeof DeveloperDreamActionSchema>

export type DreamReportRow = {
  readonly id: string
  readonly space_id: string
  readonly cell: string
  readonly status: DreamStatus
  readonly trigger: "manual" | "schedule"
  readonly principal_id: string | null
  readonly counts: unknown
  readonly view: unknown
  readonly error_code: string | null
  readonly error_field: string | null
  readonly created_at: string
  readonly started_at: string | null
  readonly finished_at: string | null
  readonly undone_at: string | null
  readonly undone_by: string | null
  readonly undo_expires_at: string | null
  readonly undoable: boolean
  /**
   * Whether the requester may see whole-cell numbers: no read root in this Space, or the requester's own agent cell.
   */
  readonly full: boolean
  readonly visible_actions: number
  /** `unused` actions visible to the requester: `reported` plus marked. */
  readonly visible_unused: number
  readonly visible_unused_marked: number
  /**
   * Approved changes visible to the requester, as superseded and merged counts. Undone ones still count, as for
   * `dormant_marked`.
   */
  readonly visible_superseded: number
  readonly visible_merged: number
  readonly visible_undone: number
  readonly visible_conflicts: number
}

const FULL_ONLY_COUNTS = [
  "checked", "skipped_confirmed", "skipped_not_ready", "skipped_no_quote", "stale_skipped", "vetoed", "already_dormant",
  "groups", "grouped_facts", "remaining",
] as const

function d4Report(counts: DreamD4Counts): z.infer<typeof DeveloperDreamD4Schema> {
  const { tokens: _tokens, ...report } = counts
  return report
}

/**
 * Replaces `d4.skipped` by what the requester may see (see `D4_DEPLOYMENT_STATE_REASONS`). Replayed stored reports pass
 * through here too.
 */
export function dreamForAudience(dream: DeveloperDream, seesDeploymentState: boolean): DeveloperDream {
  const skipped = dream.d4?.skipped
  if (seesDeploymentState || dream.d4 === undefined || skipped === undefined || skipped === "unavailable" || !D4_DEPLOYMENT_STATE_REASONS.has(skipped)) return dream
  return { ...dream, d4: { ...dream.d4, skipped: "unavailable" } }
}

export function developerDream(row: DreamReportRow): DeveloperDream {
  const stored = DreamCountsSchema.safeParse(row.counts)
  const counts = stored.success ? stored.data : {}
  const full = row.full ? Object.fromEntries(FULL_ONLY_COUNTS.flatMap((key) => counts[key] === undefined ? [] : [[key, counts[key]]])) : {}
  const view = row.full ? DreamViewSchema.safeParse(row.view) : undefined
  const agent = agentOfCell(row.cell)
  return DeveloperDreamSchema.parse({
    id: row.id,
    space_id: row.space_id,
    scope: agent === undefined ? "project" : "agent",
    ...(agent === undefined ? {} : { agent_principal_id: agent }),
    status: row.status,
    trigger: row.trigger,
    ...(row.principal_id === null ? {} : { started_by_principal_id: row.principal_id }),
    created_at: row.created_at,
    ...(row.started_at === null ? {} : { started_at: row.started_at }),
    ...(row.finished_at === null ? {} : { finished_at: row.finished_at }),
    ...(row.undone_at === null ? {} : { undone_at: row.undone_at }),
    ...(row.undone_by === null ? {} : { undone_by_principal_id: row.undone_by }),
    ...(row.undo_expires_at === null || !row.undoable ? {} : { undo_expires_at: row.undo_expires_at }),
    undoable: row.undoable,
    counts: {
      ...full,
      dormant_marked: row.visible_actions,
      ...(counts.dormancy_candidates === undefined ? {} : {
        dormancy_candidates: row.visible_unused, dormant_unused: row.visible_unused_marked,
      }),
      ...(row.visible_superseded === 0 ? {} : { superseded: row.visible_superseded }),
      ...(row.visible_merged === 0 ? {} : { merged: row.visible_merged }),
      ...(row.undone_at === null ? {} : { undone: row.visible_undone, conflict_skipped: row.visible_conflicts }),
    },
    ...(view?.success === true ? { view: view.data } : {}),
    ...(row.full && counts.d4 !== undefined ? { d4: d4Report(counts.d4) } : {}),
    model_tokens: row.full ? counts.d4?.tokens ?? 0 : 0,
    ...(row.error_code === null ? {} : {
      error: {
        code: row.error_code,
        message: `the dream stopped with ${row.error_code}`,
        ...(row.error_field === null ? {} : { field: row.error_field }),
      },
    }),
  })
}

export type DreamActionRow = {
  readonly seq: number
  readonly fact_id: string
  readonly entry_id: string
  readonly action: DreamAction
  readonly reason: DreamActionReason
  readonly state: "applied" | "undone" | "conflict_skipped" | "reported"
  readonly proposal_id: string | null
  /** Set only when the source entry of the kept memory is visible to the requester. */
  readonly target_fact_id: string | null
  readonly created_at: string
}

export function developerDreamAction(row: DreamActionRow): DeveloperDreamAction {
  return {
    seq: row.seq, memory_id: row.fact_id, entry_id: row.entry_id, action: row.action, reason: row.reason, state: row.state,
    ...(row.proposal_id === null ? {} : { proposal_id: row.proposal_id }),
    ...(row.target_fact_id === null ? {} : { target_memory_id: row.target_fact_id }),
    created_at: row.created_at,
  }
}

const SEQ_CURSOR = /^a\.([1-9]\d{0,9})$/u

export function actionCursor(seq: number): string {
  return Buffer.from(`a.${String(seq)}`, "utf8").toString("base64url")
}

/** Returns undefined for an unrecognized cursor; the caller answers 422. */
export function parseActionCursor(cursor: string): number | undefined {
  const match = SEQ_CURSOR.exec(Buffer.from(cursor, "base64url").toString("utf8"))
  return match?.[1] === undefined ? undefined : Number(match[1])
}
