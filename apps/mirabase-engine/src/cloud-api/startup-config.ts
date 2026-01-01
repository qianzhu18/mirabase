import { DEVELOPER_API_ENV, resolveDeveloperApiConfig } from "../developer-api/config.js"
import { resolveIdempotencySweepConfig } from "../requests/idempotency-sweep.js"
import { orphanUploadCleanupConfigProblems } from "./resources/upload-orphan-cleanup.js"
import { cloudConfigurationProblems, declaresCloudOidc, type CloudRuntimeEnv } from "./runtime-config.js"

/**
 * Reports all startup configuration problems at once, so an operator does not need one restart per missing variable.
 *
 * Before the engine is built, the same checks are each run once and collected: the developer API switch and its
 * variables, the cloud surface (object store, partial OIDC, `MIRABASE_API_KEY`) and the two reclaim settings needed
 * only by the worker role. Each check is still the original function and runs again during assembly, so a single
 * problem throws the original error with the same type and wording; two or more throw `StartupConfigurationError`
 * listing each. Messages name variables only.
 */
export class StartupConfigurationError extends Error {
  override readonly name = "StartupConfigurationError"

  constructor(readonly problems: readonly Error[]) {
    super(`startup configuration has ${problems.length} problems; refusing to start:\n${problems.map((problem, index) => `  ${index + 1}. ${problem.message}`).join("\n")}`)
  }
}

function collect(problems: Error[], check: () => unknown): void {
  try {
    check()
  } catch (error) {
    if (!(error instanceof Error)) throw error
    problems.push(error)
  }
}

/**
 * Returns the cloud configuration problems of this process. Nothing is checked when the cloud surface is off (no OIDC
 * variables and developer API off). `processesJobs`: the process has the worker role, so the two reclaim settings used
 * only by workers are checked.
 */
export function cloudStartupConfigProblems(env: CloudRuntimeEnv, options: { readonly processesJobs: boolean }): readonly Error[] {
  const problems: Error[] = []
  let developerApi = false
  collect(problems, () => { developerApi = resolveDeveloperApiConfig(env) !== undefined })
  // When the switch itself is valid but a later variable is wrong, the developer API still counts as on, so the checks
  // below run as if it were on and report everything.
  if (!developerApi && env[DEVELOPER_API_ENV]?.trim() === "on") developerApi = true
  if (!developerApi && !declaresCloudOidc(env)) return problems
  problems.push(...cloudConfigurationProblems(env, developerApi))
  if (options.processesJobs) {
    problems.push(...orphanUploadCleanupConfigProblems(env))
    collect(problems, () => resolveIdempotencySweepConfig(env))
  }
  return problems
}

export function assertCloudStartupConfig(env: CloudRuntimeEnv, options: { readonly processesJobs: boolean }): void {
  const problems = cloudStartupConfigProblems(env, options)
  if (problems.length === 1) throw problems[0]
  if (problems.length > 1) throw new StartupConfigurationError(problems)
}
