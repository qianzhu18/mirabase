/**
 * A failure that must not be retried at a pace of seconds. It consumes an attempt as usual (bounded by
 * MAX_JOB_ATTEMPTS), but the next claim comes no earlier than `delaySeconds` later.
 *
 * It is not a `ProviderRateLimitError`: a rate limit consumes no attempt and allows up to 30 rounds, which suits
 * failures that are certain to clear when the quota window passes. Model 5xx responses, timeouts and empty replies may
 * not clear. It is not the default 2^n seconds either: model-side trouble does not recover in seconds, and retries
 * after 2 s and 4 s would be spent on the same outage.
 *
 * The thrower chooses the delay from its own attempts (`sideStageProviderFailure` in `ingest/side-stage-policy.ts`);
 * `jobs/transitions.ts` only writes it to `run_after`.
 */
export class DeferredRetryError extends Error {
  override readonly name = "DeferredRetryError"

  constructor(message: string, readonly delaySeconds: number) {
    super(message)
  }
}
