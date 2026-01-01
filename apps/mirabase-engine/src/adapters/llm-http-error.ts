import { safeProviderErrorCode } from "../processing/provider-error-code.js"

const MAX_ERROR_BYTES = 16_384

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

/**
 * Reads the error stream once, with a size bound, and returns only the code: never the body, the message or
 * credentials.
 */
export async function llmHttpFailureReason(response: Response, apiKey: string): Promise<string> {
  const reason = `llm status ${response.status}`
  if (response.body === null) return reason
  const reader = response.body.getReader()
  try {
    const decoder = new TextDecoder()
    let body = ""
    let bytes = 0
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > MAX_ERROR_BYTES) return reason
      body += decoder.decode(chunk.value, { stream: true })
    }
    body += decoder.decode()
    const parsed = record(JSON.parse(body))
    const code = safeProviderErrorCode(record(parsed?.["error"])?.["code"] ?? parsed?.["code"])
    return code === undefined || (apiKey !== "" && code.includes(apiKey)) ? reason : `${reason} code=${code}`
  } catch {
    // Malformed JSON or a failed read does not change the HTTP error semantics and must not propagate an exception that
    // carries the raw response.
    return reason
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
