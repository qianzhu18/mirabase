import { EngineError } from "../engine-error.js"

/**
 * Thrown when waiting for a lock reaches its limit because another job holds it for the same kind of work (purges of
 * one tenant are serial, `lifecycle/purge-relational.ts`). The job itself did not fail; a retry will succeed after
 * queueing.
 *
 * - In a request it is a retryable 409 `operation_in_progress`.
 * - In a background job it does not consume an attempt (`jobs/transitions.ts`): the job is claimed again after
 *   `delaySeconds`. Otherwise dozens of queued purges in one tenant would each use up their attempts within seconds and
 *   end as failed with their originals left behind. The bound is the same as for rate limits, the claim count
 *   (`MAX_RATE_LIMITED_CLAIMS`); beyond it the ordinary failure path applies.
 */
export class ContendedRetryError extends EngineError {
  override readonly name = "ContendedRetryError"

  constructor(message: string, readonly delaySeconds: number) {
    super("operation_in_progress", 409, message, undefined, true)
  }
}
