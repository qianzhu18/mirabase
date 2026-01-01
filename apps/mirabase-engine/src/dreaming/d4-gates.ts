import type { Queryable } from "@mirabase/database"

import { developerAccountBlockedSql } from "../developer-api/account-state.js"
import { memoryDreamD4Enabled, memoryDreamD4RatePerHour, memoryDreamD4TokensPerRun, resolveDeveloperLimits } from "../developer-api/config.js"
import { modelBudgetExhausted } from "../developer-api/model-budget.js"
import type { Engine } from "../engine.js"
import { autoDistillEnabled } from "../ingest/auto-distill-switch.js"
import { tenantDistillPaused } from "../ingest/distill-pause.js"
import type { DreamJudge } from "./d4-judge.js"
import type { D4SkipReason } from "./runs-store.js"
import { DEFAULT_MEMORY_D4_MODE, type MemoryD4Mode } from "./settings.js"

/**
 * Cost gates of D4. They are checked before each group goes to the model; when one fails D4 stops, the rest is counted
 * in `d4.remaining` and the report states the reason.
 *
 * Quota and pause are shared with distillation: `llm_usage_events` (`stage='dream'`), `tenantDistillPaused`,
 * `autoDistillEnabled`. The hourly limit per tenant is separate: `MIRABASE_MEMORY_DREAM_D4_RATE_PER_HOUR` counts only
 * `dream` rows.
 */

export const D4_RUN_GROUP_LIMIT = 200
export const D4_OPEN_PROPOSAL_LIMIT = 200

export function d4StartGate(engine: Pick<Engine, "env">, judge: DreamJudge, mode: MemoryD4Mode): D4SkipReason | undefined {
  if (!memoryDreamD4Enabled(engine.env)) return "deployment_off"
  // A Space with D4 off (the default) reports the Space, not the deployment, so this is checked before the model
  // configuration.
  if (mode === "off") return "space_off"
  if (!judge.configured) return "model_not_configured"
  return autoDistillEnabled(engine.env) ? undefined : "distill_disabled"
}

export async function d4PausedGate(db: Queryable, tenant: string): Promise<D4SkipReason | undefined> {
  return await tenantDistillPaused(db, tenant) ? "distill_paused" : undefined
}

export type D4ModelGateInput = {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly tenant: string
  readonly spaceId: string
  readonly cell: string
  readonly runId: string
  /** Estimated tokens of this group's prompt. */
  readonly promptTokens: number
  readonly judged: number
}

/**
 * SQL for the estimated tokens this run has spent, read from the usage ledger. Usage is committed as soon as a reply
 * arrives, so spent tokens survive a rolled-back apply phase or a crash. `created_at` is bounded by the run's creation
 * to use `llm_usage_events_tenant_ix`.
 */
export function d4SpentTokensSql(tenant: string, runId: string): string {
  return `(SELECT COALESCE(sum(usage.estimated_tokens), 0)::bigint FROM llm_usage_events AS usage
            WHERE usage.tenant = ${tenant} AND usage.stage = 'dream' AND usage.job_id = ${runId}
              AND usage.created_at >= (SELECT run.created_at FROM memory_dream_runs AS run WHERE run.tenant = ${tenant} AND run.id = ${runId}))`
}

/**
 * SQL subquery for the number of `open` dream proposals in a cell. The three arguments must be constants from the call
 * site.
 */
function openProposalsSql(tenant: string, spaceId: string, cell: string): string {
  return `(SELECT count(*)::int FROM memory_dream_proposals
              WHERE tenant = ${tenant} AND space_id = ${spaceId} AND cell = ${cell} AND state = 'open')`
}

/**
 * Turning a shadow judgment into a proposal makes no model call but still adds to the review queue, so it passes the
 * same limit of 200.
 */
export async function d4OpenProposalsGate(db: Queryable, input: {
  readonly tenant: string
  readonly spaceId: string
  readonly cell: string
}): Promise<D4SkipReason | undefined> {
  const row = (await db.query<{ readonly open: number }>(
    `SELECT ${openProposalsSql("$1", "$2", "$3")} AS open`,
    [input.tenant, input.spaceId, input.cell],
  )).rows[0]
  return (row?.open ?? 0) >= D4_OPEN_PROPOSAL_LIMIT ? "too_many_open_proposals" : undefined
}

/**
 * Gates before a model call (pause, account, current Space settings, rate, tokens, group count, `open` proposals),
 * checked in one read-only query on the database clock. The monthly model quota of the free plan is read separately
 * (`model-budget.ts`) and also reports `distill_paused` when used up.
 *
 * An account disabled or rejected mid-run stops here too and reports `distill_paused`: to the caller it is the same
 * fact, and the public reason enum gains no value.
 */
export async function d4ModelGate(db: Queryable, input: D4ModelGateInput): Promise<D4SkipReason | undefined> {
  const row = (await db.query<{
    readonly paused: boolean
    readonly d4: string | null
    readonly mode: string | null
    readonly spent: string
    readonly recent: number
    readonly open: number
  }>(
    `SELECT (EXISTS (SELECT 1 FROM tenant_distill_settings WHERE tenant = $1 AND paused_until > now())
             OR ${developerAccountBlockedSql("$1")}) AS paused,
            (SELECT s.d4 FROM memory_dream_settings AS s WHERE s.tenant = $1 AND s.space_id = $2) AS d4,
            (SELECT s.mode FROM memory_dream_settings AS s WHERE s.tenant = $1 AND s.space_id = $2) AS mode,
            ${d4SpentTokensSql("$1", "$4")} AS spent,
            (SELECT count(*)::int FROM llm_usage_events
              WHERE tenant = $1 AND stage = 'dream' AND created_at > now() - interval '1 hour') AS recent,
            ${openProposalsSql("$1", "$2", "$3")} AS open`,
    [input.tenant, input.spaceId, input.cell, input.runId],
  )).rows[0]
  if (row?.paused === true) return "distill_paused"
  if ((row?.d4 ?? DEFAULT_MEMORY_D4_MODE) === "off" || row?.mode === "off") return "space_off"
  // The free plan's monthly model quota is used up: same reason as a pause.
  if (await modelBudgetExhausted(db, resolveDeveloperLimits(input.env), input.tenant)) return "distill_paused"
  if ((row?.recent ?? 0) >= memoryDreamD4RatePerHour(input.env)) return "rate_limited"
  if (Number(row?.spent ?? 0) + input.promptTokens > memoryDreamD4TokensPerRun(input.env)) return "token_budget"
  if (input.judged >= D4_RUN_GROUP_LIMIT) return "group_limit"
  if ((row?.open ?? 0) >= D4_OPEN_PROPOSAL_LIMIT) return "too_many_open_proposals"
  return undefined
}
