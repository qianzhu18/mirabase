// The one module the engine asks for evaluation tuning decisions. The write path and recall ask the questions below by
// name and never read a tuning variable or a feature flag themselves.
//
// This build has no evaluation tuning of its own: with nothing installed every answer is the default one and no tuning
// variable is read. A build that has such tuning calls `installEvalTuning` in its entry points (server, operator tools,
// test setup) before anything asks. Asking locks the choice: an install after the first question fails, because some
// decision has already been taken from the default.

type EnvMap = Readonly<Record<string, string | undefined>>

/**
 * The tuning in force, as its provider resolved it. Opaque to the engine: recall receives it from its caller, hands it
 * back to the provider and copies it into the recall trace. Only the provider knows the fields besides `version`.
 */
export type EvalTuning = { readonly version: string }

/** Thrown at start-up by a provider whose tuning may not run in this deployment. */
export class EvalTuningNotAllowedError extends Error {
  override readonly name = "EvalTuningNotAllowedError"
}

/** Entry fields the decisions are taken on. */
export type EvalWriteTarget = {
  readonly source_type: string
  readonly tier: string
  readonly memory_confirmed: boolean
}

/** How distillation of one entry differs under the tuning. All `false` without it. */
export type EvalDistillSwitches = {
  /** Distil in windows instead of one prompt for the whole text; does not wait for classification. */
  readonly windowed: boolean
  /** Typed extraction, which also registers entities. */
  readonly typed: boolean
  /** Order attribute revisions across the tenant. */
  readonly versionLinks: boolean
}

/** How recall differs under the tuning its caller passed. Both `false` without one. */
export type EvalRecallSwitches = {
  /** The wider candidate funnel. */
  readonly funnel: boolean
  /** The extra branch of most recent chunks and its boost. */
  readonly recency: boolean
}

/** What a build with evaluation tuning installs: the variables it reads and its answer to every question below. */
export type EvalTuningProvider = {
  /** Variables copied into `engine.env`, where the worker reads them. */
  readonly configKeys: readonly string[]
  /** Validates the tuning variables at start-up; throws on a value that may not run. */
  readonly resolveEvalTuning: (env: EnvMap) => EvalTuning | undefined
  /** The tuning in force, or `undefined` for none. */
  readonly activeEvalTuning: (env: EnvMap) => EvalTuning | undefined
  /** The tuning in force for the write path of one entry, or `undefined`. */
  readonly evalWriteTuning: (env: EnvMap, target: EvalWriteTarget) => EvalTuning | undefined
  readonly evalDistillSwitches: (env: EnvMap, target: EvalWriteTarget) => EvalDistillSwitches
  /** Whether publishing this entry skips scheduling classification. */
  readonly evalSkipsClassification: (env: EnvMap, target: EvalWriteTarget | undefined) => boolean
  /** Whether settling attribute revisions also links versions across the tenant. */
  readonly evalLinksAttributeVersions: (env: EnvMap) => boolean
  readonly evalRecallSwitches: (tuning: EvalTuning | undefined) => EvalRecallSwitches
}

const NO_DISTILL_SWITCHES: EvalDistillSwitches = { windowed: false, typed: false, versionLinks: false }

const NO_EVAL_TUNING: EvalTuningProvider = {
  configKeys: [],
  resolveEvalTuning: () => undefined,
  activeEvalTuning: () => undefined,
  evalWriteTuning: () => undefined,
  evalDistillSwitches: () => NO_DISTILL_SWITCHES,
  evalSkipsClassification: () => false,
  evalLinksAttributeVersions: () => false,
  evalRecallSwitches: () => ({ funnel: false, recency: false }),
}

let installed: EvalTuningProvider | undefined
let asked = false

export function installEvalTuning(provider: EvalTuningProvider): void {
  if (installed === provider) return
  if (installed !== undefined) throw new Error("another evaluation tuning provider is already installed")
  if (asked) throw new Error("an evaluation tuning decision was taken before the provider was installed")
  installed = provider
}

function provider(): EvalTuningProvider {
  asked = true
  return installed ?? NO_EVAL_TUNING
}

/** Variables copied into `engine.env` for evaluation tuning. None without a provider. */
export function evalTuningConfigKeys(): readonly string[] {
  return provider().configKeys
}

/** Start-up validation of the tuning variables. Nothing to validate without a provider. */
export function resolveEvalTuning(env: EnvMap): EvalTuning | undefined {
  return provider().resolveEvalTuning(env)
}

export function activeEvalTuning(env: EnvMap): EvalTuning | undefined {
  return provider().activeEvalTuning(env)
}

export function evalWriteTuning(env: EnvMap, target: EvalWriteTarget): EvalTuning | undefined {
  return provider().evalWriteTuning(env, target)
}

export function evalDistillSwitches(env: EnvMap, target: EvalWriteTarget): EvalDistillSwitches {
  return provider().evalDistillSwitches(env, target)
}

export function evalSkipsClassification(env: EnvMap, target: EvalWriteTarget | undefined): boolean {
  return provider().evalSkipsClassification(env, target)
}

export function evalLinksAttributeVersions(env: EnvMap): boolean {
  return provider().evalLinksAttributeVersions(env)
}

export function evalRecallSwitches(tuning: EvalTuning | undefined): EvalRecallSwitches {
  return provider().evalRecallSwitches(tuning)
}
