/**
 * Only known machine codes are propagated. Arbitrary provider strings, which may contain content or keys, never enter
 * the reason.
 */
// Confirmed aliases of the native and the OpenAI-compatible interface:
// https://help.aliyun.com/zh/model-studio/error-code-start
// `data_inspection_failed` also covers output moderation, and a retry with temperature > 0 may pass. The LLM side
// stages still end on the first such failure: only the summary or classification is missing, the published text is
// unaffected, and side-stage-backfill can enqueue them again.
export const CONTENT_INSPECTION_ERROR_CODES: ReadonlySet<string> = new Set(["DataInspectionFailed", "data_inspection_failed"])
export const CONFIGURATION_ERROR_CODES: ReadonlySet<string> = new Set([
  "Arrearage", "InvalidApiKey", "InvalidAPIKey", "InvalidParameter", "InvalidParameterValue",
  "ModelNotFound", "InvalidModel", "invalid_api_key", "model_not_found", "invalid_request_error",
  "invalid_parameter_error", "AccessDenied", "access_denied", "model_not_supported",
])

export function safeProviderErrorCode(value: unknown): string | undefined {
  return typeof value === "string" && (CONTENT_INSPECTION_ERROR_CODES.has(value) || CONFIGURATION_ERROR_CODES.has(value))
    ? value : undefined
}
