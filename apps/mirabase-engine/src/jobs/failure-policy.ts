import type { JobStage } from "./types.js"
import { CONFIGURATION_ERROR_CODES, CONTENT_INSPECTION_ERROR_CODES } from "../processing/provider-error-code.js"

/** Returns whether a failure of this stage leaves the published content unaffected. */
export function isPostPublishStage(stage: JobStage): boolean {
  return stage === "summarize" || stage === "classify" || stage === "relate" || stage === "cue"
}

// Only unambiguous request-content errors are terminal. Auth, configuration, timeout, conflict and rate-limit errors
// are not.
const CONTENT_ERROR_STATUSES = new Set([413, 415])
const HTTP_STATUS = /\b(?:status\s*(?:[:=]\s*)?|HTTP(?:\/[\d.]+)?\s+)(\d{3})\b/iu
const PROVIDER_CODE = /\bcode=([A-Za-z][A-Za-z0-9_.-]*)(?![A-Za-z0-9_.-])/u

export function isPostPublishRequestError(stage: JobStage, error: Error): boolean {
  if (!isPostPublishStage(stage)) return false
  // Providers such as the vector index carry a structured status; older LLM results pass it in `reason`.
  const status = "status" in error && typeof error.status === "number"
    ? error.status
    : Number(HTTP_STATUS.exec(error.message)?.[1])
  const code = "code" in error && typeof error.code === "string"
    ? error.code : PROVIDER_CODE.exec(error.message)?.[1]
  if (code !== undefined && CONFIGURATION_ERROR_CODES.has(code)) return false
  return CONTENT_ERROR_STATUSES.has(status)
    || ([400, 403, 422].includes(status) && code !== undefined && CONTENT_INSPECTION_ERROR_CODES.has(code))
}
