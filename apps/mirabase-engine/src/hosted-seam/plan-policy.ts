import type { DeveloperApiLimits } from "../developer-api/config.js"
import type { DeveloperPlan } from "../developer-api/plans.js"
import { schemaBuild } from "../migrations/registry.js"
import type { FreeTierOptions } from "../migrations/schema-sql.js"

/**
 * The plan policy: what an account's plan changes about the limits it is served with. Part of the hosted seam
 * Kept in its own registry because it is needed wherever limits are read
 * (workers, command-line tools, tests), not only where the hosted HTTP composition is loaded.
 *
 * The open build has no plans to tell apart (`developer_accounts` does not exist, every tenant is `standard`), so its
 * policy is the identity: every account gets the deployment limits, there is no model quota, and the job claim has no
 * plan rule. A downstream build installs its own policy together with its schema edition, before anything reads
 * limits.
 *
 * Read at call time, never at module load. A process that runs a downstream schema edition without a policy fails at
 * the first read (`PlanPolicyMissingError`) instead of serving its accounts without their plan limits.
 */

type EnvMap = Readonly<Record<string, string | undefined>>

/**
 * Figures a policy resolves from its own environment variables at startup (`PlanPolicy.figures`). They travel on
 * `DeveloperApiLimits.planFigures`; only the policy that wrote them reads them.
 */
export type PlanFigures = Readonly<Record<string, number | undefined>>

/** The parsers of `developer-api/config.ts`, handed to `PlanPolicy.figures`: a bad value fails at startup. */
export type PlanFigureReader = {
  readonly positiveInteger: (name: string, fallback: number) => number
  /** A positive integer, or `off` for no limit (`undefined`). */
  readonly positiveIntegerOrOff: (name: string, fallback: number) => number | undefined
}

export type PlanModelQuotas = { readonly tokens: number; readonly spendMicroUsd: number }

/** Distillation model calls per hour and windows of one long text, for one account. */
export type DistillLimits = { readonly perHour: number; readonly windows: number }

/** What the deployment's settings give an account that no plan rule holds back. */
export type DistillDeployment = DistillLimits & {
  /** `MIRABASE_DISTILL_TENANT_RATE_PER_HOUR`: the per-tenant rate of deployments without plans. */
  readonly tenantPerHour: number
}

export type PlanPolicy = {
  /** Environment variables the policy reads through `engine.env` at request time; none is a credential. */
  readonly envKeys: readonly string[]
  /** The policy's own figures, read once when the limits are resolved. Open: none. */
  readonly figures: (read: PlanFigureReader) => PlanFigures | undefined
  /** The limits in effect for a plan. Open: the deployment limits as they are. */
  readonly limitsFor: (limits: DeveloperApiLimits, plan: DeveloperPlan) => DeveloperApiLimits
  /**
   * Retrieval and answer slots of a key whose plan is not known (routes outside the plan-aware middleware). Open: the
   * deployment's.
   */
  readonly unknownPlanConcurrency: (limits: DeveloperApiLimits) => Pick<DeveloperApiLimits, "retrievalConcurrency" | "answerConcurrency">
  /** The monthly model quotas of a plan. Open: `undefined`, no quota. */
  readonly modelQuotas: (limits: DeveloperApiLimits, plan: DeveloperPlan) => PlanModelQuotas | undefined
  /** The daily model spend ceiling that goes with `modelQuotas`, in millionths of a US dollar. Open: `undefined`. */
  readonly modelSpendPerDay: (limits: DeveloperApiLimits) => number | undefined
  /** The running-job limit bound to `$1` of `claimExclusionSql`. Open: `undefined`, the claim has no plan rule. */
  readonly claimRunningCap: (limits: DeveloperApiLimits) => number | undefined
  /**
   * Statement returning the tenants a job claim must leave out because of their plan (one column, `tenant`; `$1` is
   * `claimRunningCap`). Open: `undefined`, and the claim issues no such statement.
   */
  readonly claimExclusionSql: (options: FreeTierOptions) => string | undefined
  /** Distillation rate and window limit of an account served on `plan`. Open: the deployment's. */
  readonly distillLimits: (env: EnvMap, plan: DeveloperPlan, deployment: DistillDeployment) => DistillLimits
}

export const OPEN_PLAN_POLICY: PlanPolicy = {
  envKeys: [],
  figures: () => undefined,
  limitsFor: (limits) => limits,
  unknownPlanConcurrency: (limits) => limits,
  modelQuotas: () => undefined,
  modelSpendPerDay: () => undefined,
  claimRunningCap: () => undefined,
  claimExclusionSql: () => undefined,
  distillLimits: (_env, _plan, deployment) => ({ perHour: deployment.perHour, windows: deployment.windows }),
}

export class PlanPolicyMissingError extends Error {
  constructor(edition: string) {
    super(`the ${edition} schema edition is installed without its plan policy: install both in this entry point before anything reads limits`)
    this.name = "PlanPolicyMissingError"
  }
}

let installed: PlanPolicy | undefined

/** A downstream build calls this where it installs its schema edition. Installing a second, different policy is a wiring error. */
export function installPlanPolicy(policy: PlanPolicy): void {
  if (installed !== undefined && installed !== policy) throw new Error("another plan policy is already installed")
  installed = policy
}

/** The policy for a process: the installed one, the open one in the open edition, and a loud failure otherwise. */
export function planPolicyOf(policy: PlanPolicy | undefined, edition: string): PlanPolicy {
  if (policy !== undefined) return policy
  if (edition !== "open") throw new PlanPolicyMissingError(edition)
  return OPEN_PLAN_POLICY
}

export function planPolicy(): PlanPolicy {
  return installed ?? planPolicyOf(undefined, schemaBuild().edition)
}

/** Swaps the policy for one test of another build's behaviour; call the returned function to put the previous one back. */
export function usePlanPolicyForTest(policy: PlanPolicy): () => void {
  const previous = installed
  installed = policy
  return () => { installed = previous }
}
