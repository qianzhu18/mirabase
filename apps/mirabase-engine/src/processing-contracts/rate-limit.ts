import { log } from "../observability/logger.js"

// Rate limits (HTTP 429) need their own retry pace: ordinary transient errors recover in seconds, but quotas are
// settled per minute, so retries within seconds hit the same window and end the job as failed. This file only defines
// how long to wait. adapters/ decide what is a rate limit and jobs/transitions.ts writes the wait to run_after.

// Cloud embedding quotas are settled per minute. 65 seconds is one full window plus 5 seconds of margin, so the retry
// lands outside the window. The startup re-embed backoff in ingest.ts uses the same constant; do not introduce a second
// number.
export const RATE_LIMIT_BACKOFF_SECONDS = 65

// The recovery time reported by a provider is untrusted input: a misbehaving upstream reporting 86400 would pin the job
// for a day. The upper bound of 900 seconds is far above any per-minute quota window.
const RATE_LIMIT_MAX_SECONDS = 900

export class ProviderRateLimitError extends Error {
  override readonly name = "ProviderRateLimitError"

  // `retryAfterSeconds` is undefined when the upstream reports no recovery time, which is the common case and the
  // reason for the constant.
  constructor(message: string, readonly retryAfterSeconds: number | undefined) {
    super(message)
  }
}

// The upstream's time may only lengthen the wait, never shorten it.
//
// There are only MAX_JOB_ATTEMPTS retries. If the upstream is optimistic (a token bucket header says 1 second while the
// quota is settled per minute), trusting it fails the content within seconds. Waiting a minute longer is only slow;
// waiting too little loses content. The constant is therefore a lower bound.
export function resolveRateLimitBackoffSeconds(error: ProviderRateLimitError): number {
  const reported = error.retryAfterSeconds
  if (reported === undefined) return RATE_LIMIT_BACKOFF_SECONDS
  if (!Number.isFinite(reported)) {
    log.error("provider.retry_after_out_of_range", {
      reported_seconds: reported,
      fallback_seconds: RATE_LIMIT_BACKOFF_SECONDS,
      max_seconds: RATE_LIMIT_MAX_SECONDS,
    })
    return RATE_LIMIT_BACKOFF_SECONDS
  }
  // A value above the upper bound is clamped to the bound, not reset to the lower bound: when the upstream asks for an
  // hour, retrying after 65 seconds would be too early.
  if (reported > RATE_LIMIT_MAX_SECONDS) {
    log.error("provider.retry_after_out_of_range", {
      reported_seconds: reported,
      clamped_seconds: RATE_LIMIT_MAX_SECONDS,
      max_seconds: RATE_LIMIT_MAX_SECONDS,
    })
    return RATE_LIMIT_MAX_SECONDS
  }
  return Math.max(reported, RATE_LIMIT_BACKOFF_SECONDS)
}
