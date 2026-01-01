export type ValidationIssue = { readonly field?: string; readonly code: string; readonly message: string }

export class EngineError extends Error {
  readonly code: string
  readonly status: number
  readonly field: string | undefined
  /** Explicit transport retry contract for errors whose HTTP status alone is insufficient. */
  readonly retryable: boolean | undefined
  /**
   * The processing job the conflict refers to (`MirabaseErrorBody.job_id`). Set only on a 409 that means a job is
   * already running, currently only `POST /v1/entries/{entry_id}/reprocess`. The caller can pass it to
   * `GET /v1/jobs/{job_id}`.
   */
  readonly jobId: string | undefined
  /** On a `/v2` 412 `precondition_failed`: the entry's latest version now, for the caller to re-read. */
  readonly currentVersionId: string | undefined
  /**
   * All problems found when request body validation fails (set by `parseCloudInput`). `errorBody` does not read it, so
   * `/v1` responses are unchanged; the `/v2` middleware writes it to `errors` in the envelope.
   */
  issues: readonly ValidationIssue[] | undefined

  constructor(
    code: string,
    status: number,
    message: string,
    field?: string,
    retryable?: boolean,
    jobId?: string,
    currentVersionId?: string,
  ) {
    super(message)
    this.code = code
    this.status = status
    this.field = field
    this.retryable = retryable
    this.jobId = jobId
    this.currentVersionId = currentVersionId
  }
}
