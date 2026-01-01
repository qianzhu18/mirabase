type EnvMap = Readonly<Record<string, string | undefined>>

/**
 * How much of a long text one distillation may send to the model (developer API only; of the 2026-11-26
 * release-candidate review).
 *
 * A text longer than one prompt is distilled in windows of about 6,000 characters (`entry-distill-windows.ts`), one
 * model call each: a 2,000,000-character file was 338 calls. Each Entry now distills at most this many windows,
 * from the start of its text; the rest stays stored and searchable, is not distilled, and the Entry's processing
 * status says so (`distill_coverage`, `cloud-api/distill-coverage.ts`).
 *
 * `MIRABASE_DEVELOPER_DISTILL_WINDOWS`, default 300, is the deployment's limit. The build's plan policy may give an
 * account's plan a smaller one (`PlanPolicy.distillLimits`, `hosted-seam/plan-policy.ts`); the open build has one plan.
 *
 * A distillation also sends at most `DISTILL_WINDOW_CALLS_PER_LEASE` windows per run and then gives its slot back
 * (`planDistill` in `stage-distill.ts`): one large file no longer holds a global distillation slot for half an hour.
 * Other deployment modes are not affected.
 */
export const DEFAULT_DISTILL_WINDOWS = 300
export const DISTILL_WINDOW_CALLS_PER_LEASE = 8

function positiveInteger(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim()
  if (trimmed === undefined || trimmed === "") return fallback
  const value = Number(trimmed)
  return Number.isInteger(value) && value > 0 ? value : fallback
}

/** Windows one distillation of an Entry may send on this deployment. */
export function distillWindowLimit(env: EnvMap): number {
  return positiveInteger(env["MIRABASE_DEVELOPER_DISTILL_WINDOWS"], DEFAULT_DISTILL_WINDOWS)
}
