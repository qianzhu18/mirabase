import type { JobLease } from "../jobs/types.js"

// A claimed job. Always read the tenant from `job.tenant` (the column added by migration 0022), never from
// `engine.tenant`: the latter is a process-level constant fixed when the engine is built, and one hosted process serves
// many tenants. Reading the wrong one raises no permission error; the job fails to find its own entry, parse throws
// MATERIALIZED_SOURCE_MISSING and the version stays at accepted/processing while the write path still returns accepted
// receipts. The request-side tenant is a separate mechanism and must not be mixed in.
export type JobRow = JobLease & {
  readonly entry_id: string
  readonly version_id: string
}
