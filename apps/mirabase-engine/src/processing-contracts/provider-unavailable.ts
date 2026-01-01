/**
 * The upstream gave no result this time: 5xx, timeout or connection failure.
 *
 * Unlike a rate limit (`ProviderRateLimitError` consumes no attempt) and unlike a permanent failure, it consumes an
 * attempt as usual, but the main chain (parse, index, publish) no longer retries at 2^n seconds, which would spend all
 * retries inside one short outage. `jobs/transitions.ts` sets the interval from the attempts, as for the
 * `DeferredRetryError` of side stages.
 */
export class ProviderUnavailableError extends Error {
  override readonly name = "ProviderUnavailableError"
}

// The recognition command (host CLI) writes upstream failures to stderr and the parser puts them into the error string.
// Without an error type, these explicit forms are matched: DashScope's `request failed (503)` / `(network)` and a host
// command timeout.
const TRANSIENT_RECOGNITION_FAILURE = /request failed \((?:5\d\d|network)\)|Command timed out after \d+ms/u

export function isTransientProviderFailure(error: unknown): boolean {
  if (error instanceof ProviderUnavailableError) return true
  return error instanceof Error && TRANSIENT_RECOGNITION_FAILURE.test(error.message)
}
