import { EngineError } from "../engine-error.js"

export const MODEL_QUOTAS = ["model_tokens", "model_spend_micro_usd"] as const
export type ModelQuota = (typeof MODEL_QUOTAS)[number]
/**
 * The window of the exhausted quota: the calendar month (both quotas), or the UTC day (the free plan's daily spend
 * ceiling, `freeModelSpendMicroUsdPerDay`, only for `model_spend_micro_usd`).
 */
export type ModelQuotaWindow = "month" | "day"

/**
 * This month's free-plan model quota, or today's spend ceiling, cannot fit the call. Thrown before the model call is sent (reservation, see
 * `model-budget.ts`).
 *
 * - In a request it is a 429 `quota_exceeded`, not retryable. The message starts with
 *   `tenant <quota> quota is exhausted`; the `/v2` envelope derives `quota` from it (`quotaKind` in
 *   `developer-remediation.ts`) and `remediation` is `review_usage`.
 * - In a background job it is a permanent failure (`isPermanentProcessorError` in `processing-contracts.ts`): no retry,
 *   and the stored reason starts with `quota_exceeded:`. After the next month starts or the plan is upgraded,
 *   `reprocess` runs it again.
 */
export class ModelQuotaExceededError extends EngineError {
  override readonly name = "ModelQuotaExceededError"

  constructor(readonly quota: ModelQuota, readonly resetsAt: string, detail?: string, readonly window: ModelQuotaWindow = "month") {
    super(
      "quota_exceeded",
      429,
      `tenant ${quota} quota is exhausted for ${window === "day" ? "today" : "this month"}${detail === undefined ? "" : `: ${detail}`}. It resets at ${resetsAt}.`,
      undefined,
      false,
    )
  }

  /**
   * Failure reason stored by a background job: the code first, then an English message passed to `/v2` as is
   * (`developer-failure.ts`).
   */
  get jobMessage(): string {
    const what = this.quota === "model_tokens" ? "model token quota" : "model spending budget"
    return `quota_exceeded: this account's ${this.window === "day" ? "daily" : "monthly"} ${what} on the free plan cannot cover this step, so it was not run. `
      + `The file is stored; reprocess it after ${this.resetsAt} or after the plan is upgraded.`
  }
}

export function isModelQuotaExceeded(error: unknown): error is ModelQuotaExceededError {
  return error instanceof ModelQuotaExceededError
}
