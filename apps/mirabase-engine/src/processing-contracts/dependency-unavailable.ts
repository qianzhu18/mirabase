/**
 * A dependency the engine itself runs on (the vector index, the object store) did not answer this time: connection
 * failure, timeout, 5xx, 429 or a truncated stream.
 *
 * It is not the job's fault and says nothing about the content, so `jobs/transitions.ts` treats it like a rate limit:
 * the job is put back without spending an attempt and claimed again after a growing delay
 * (`DEPENDENCY_OUTAGE_RETRY_DELAYS_SECONDS`), bounded by the claim count. Before this, such a failure took the ordinary
 * path: three attempts at 2 and 4 seconds, so an outage of about six seconds dead-lettered the projection or failed the
 * version, and only the next reconciliation round or a person repaired it.
 *
 * What does not count: a 4xx that will not change on retry (bad request, access denied, not found), a missing
 * configuration (`SearchIndexUnavailableError`, `ObjectStoreUnavailableError`) and a response the adapter could not
 * read. Those keep the ordinary attempts.
 *
 * The classes are recognised by name and fields instead of `instanceof`: this module is imported by `jobs/`, which must
 * not depend on the adapters. `jobs/dependency-outage-retry.test.ts` throws the real classes through it, so a renamed
 * class or field fails there.
 */
const RETRYABLE_STATUS = (status: number): boolean => status >= 500 || status === 429 || status === 408

/** How deep `cause` is followed. The adapters wrap once; three levels leave room for a caller's own wrapper. */
const MAX_CAUSE_DEPTH = 3

type ErrorShape = {
  readonly name?: unknown
  readonly code?: unknown
  readonly status?: unknown
  readonly cause?: unknown
  readonly $metadata?: { readonly httpStatusCode?: unknown }
}

function shapeOf(value: unknown): ErrorShape | undefined {
  return typeof value === "object" && value !== null ? value as ErrorShape : undefined
}

function vectorIndexOutage(error: ErrorShape): boolean {
  if (error.name === "QdrantUnavailableError") return true
  return error.name === "QdrantRequestError" && typeof error.status === "number" && RETRYABLE_STATUS(error.status)
}

function objectStoreOutage(error: ErrorShape): boolean {
  // A stream that ended early: the object is intact, the transfer was not.
  if (error.code === "object_stream_integrity_mismatch") return true
  if (error.code !== "object_store_request_failed") return false
  // The provider's own error is the cause. With a status it is the provider's verdict; without one the request never
  // got an answer (network, timeout) or the answer was unusable, and both are worth another try later.
  const status = shapeOf(error.cause)?.$metadata?.httpStatusCode
  return typeof status === "number" ? RETRYABLE_STATUS(status) : true
}

export function isTransientDependencyFailure(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH; depth += 1) {
    const shape = shapeOf(current)
    if (shape === undefined) return false
    if (vectorIndexOutage(shape) || objectStoreOutage(shape)) return true
    current = shape.cause
  }
  return false
}

/**
 * Seconds until the next claim, by how often the job has been claimed (first failure first). The last value repeats.
 * With `MAX_RATE_LIMITED_CLAIMS` = 30 the job keeps trying for a little over two hours before the ordinary failure
 * path takes over.
 */
export const DEPENDENCY_OUTAGE_RETRY_DELAYS_SECONDS = [15, 30, 60, 120, 300] as const

export function dependencyOutageRetryDelaySeconds(claimSequence: number): number {
  const index = Math.max(0, Math.min(Math.trunc(claimSequence) - 1, DEPENDENCY_OUTAGE_RETRY_DELAYS_SECONDS.length - 1))
  return DEPENDENCY_OUTAGE_RETRY_DELAYS_SECONDS[index] ?? 300
}
