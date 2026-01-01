import { z } from "zod"

import type { CapabilitySlot } from "../processing-contracts.js"

// `classify`, `summarize`, `distill` and `cue` are side stages after publish. They do not advance the content status,
// and their failure does not affect retrieval of the entry (see `applyTerminalFailure` in jobs/transitions.ts).
// `distill` produces memory facts per entry that only route retrieval; `cue` writes the "applies when" cues of a memory
// whose writer gave none (core migration 3).
export const JOB_STAGES = [
  "parse", "index", "publish", "projection", "relate", "cleanup", "purge", "snapshot", "classify", "summarize", "distill",
  "cue",
] as const
export const JobStageSchema = z.enum(JOB_STAGES)
export type JobStage = z.infer<typeof JobStageSchema>

export const WorkerIdSchema = z.string().uuid().brand<"WorkerId">()
export type WorkerId = z.infer<typeof WorkerIdSchema>

export const LeaseTokenSchema = z.string().uuid().brand<"LeaseToken">()
export type LeaseToken = z.infer<typeof LeaseTokenSchema>

export type JobLease = {
  readonly id: string
  /**
   * Tenant of the claimed job. It must come from the job row itself: the worker loop runs outside any request, so the
   * process has no current tenant.
   */
  readonly tenant: string
  /**
   * W3C trace id and request id of the request that enqueued the job (migration 0023).
   *
   * They must also come from the job row: that request returned long before the claim. They are the only link from a
   * failed job back to its request. They may be absent, for older rows and for jobs enqueued at startup.
   */
  readonly traceId?: string
  readonly requestId?: string
  /**
   * Cost attribution (migration 0119): the key, principal and route template of the enqueueing request. Also read from
   * the job row; may be absent.
   */
  readonly apiKeyId?: string
  readonly principalId?: string
  readonly route?: string
  readonly entryId: string
  readonly versionId: string
  readonly stage: JobStage
  readonly attempts: number
  readonly claimSequence: number
  readonly leaseToken: LeaseToken
  readonly workerId: WorkerId
}

export class JobLeaseLostError extends Error {
  override readonly name = "JobLeaseLostError"

  constructor(readonly jobId: string) {
    super(`job ${jobId} lease is no longer active`)
  }
}

export class JobCancellationError extends Error {
  override readonly name = "JobCancellationError"

  constructor(readonly jobId: string) {
    super(`job ${jobId} cancellation was requested`)
  }
}

export class JobNotConfiguredError extends Error {
  override readonly name = "JobNotConfiguredError"

  constructor(readonly slot: CapabilitySlot) {
    super(`job capability ${slot} is not configured`)
  }
}
