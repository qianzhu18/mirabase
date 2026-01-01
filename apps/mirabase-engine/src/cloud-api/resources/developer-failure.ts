import { readUrlFailure } from "../../adapters/url-failure.js"

/**
 * Failure reasons stored by the engine are written for itself and the App: a `code:` prefix gives the code, otherwise
 * the text is internal wording, often Chinese. `/v2` callers branch on `error.code` and show `error.message` as is, so
 * this layer maps known failures to stable codes and English messages. The stored text is not changed: the App matches
 * the "url parsing failed" prefix, and `/v1` output is unchanged.
 *
 * Message rule: the fixed English message of the code, never the stored text. Stored reasons are internal wording
 * and may
 * carry a parser library's own error. The one exception is `document_too_large`, whose engine-written reason carries
 * the limit and the size: it is passed through without its `code:` prefix when it has the engine's plain shape.
 */
export type DeveloperFailure = { readonly code: string; readonly message: string }

const STANDARD_MESSAGES: Readonly<Record<string, string>> = {
  cancelled: "Processing was cancelled.",
  document_too_large: "This content is larger than the processing limit. Split it and ingest the parts.",
  // Extraction exceeded its time budget and was stopped (`adapters/extraction-pool.ts`). A rerun gives the same result,
  // so the failure is permanent.
  extraction_timeout: "Reading this file took longer than its time budget, so it was stopped. The file is stored; convert it to PDF or plain text, or split it, and ingest it again.",
  no_chunks: "No searchable text could be extracted from this content.",
  // The account's monthly model quota cannot cover this step (`processing-contracts/quota-exceeded.ts`). The stored
  // message is already English; this one is a fallback.
  quota_exceeded: "This account's monthly model quota cannot cover this step, so it was not run. The file is stored; reprocess it next month or after the limit is raised.",
  unsupported_input: "This file could not be read. It may be damaged, encrypted, or in a format that is not supported.",
  upload_integrity_mismatch: "The uploaded bytes do not match the declared checksum_sha256. Upload the file again.",
  upload_type_mismatch: "The uploaded bytes do not match the declared content type. Check the file and upload it again.",
}

const FALLBACK_MESSAGE = "Processing failed."

/**
 * A processing step is not set up on this deployment (`not_configured`, stored as `not_configured:<slot>`): the message
 * names the missing step, says the file is stored, and says what to do once it is enabled.
 */
const NOT_CONFIGURED_MESSAGES: Readonly<Record<string, string>> = {
  ocr: "Text recognition for images is not set up on this deployment. The file is stored and readable; reprocess it after recognition is enabled to make it searchable.",
  asr: "Speech recognition is not set up on this deployment. The file is stored and readable; reprocess it after recognition is enabled to make it searchable.",
}
const NOT_CONFIGURED_FALLBACK = "A processing step this content needs is not set up on this deployment. The file is stored and readable; reprocess it once that step is enabled."

function notConfigured(message: string): DeveloperFailure {
  const slot = /not_configured:([a-z_]+)/u.exec(message)?.[1]
  return { code: "not_configured", message: (slot === undefined ? undefined : NOT_CONFIGURED_MESSAGES[slot]) ?? NOT_CONFIGURED_FALLBACK }
}
/**
 * The engine's own `document_too_large` reasons ("file exceeds the 1048576-byte parse limit", "document has 9
 * characters, limit is 8; split it into smaller documents"): words, numbers, commas and semicolons, with a number in
 * it. A reason with anything else (a colon, quotes, a path, parentheses: a library's error) gets the fixed message.
 */
const DETAIL_CODES: ReadonlySet<string> = new Set(["document_too_large"])
const PLAIN_DETAIL = /^[A-Za-z][A-Za-z0-9 ,;.-]{0,198}$/u
const HAS_NUMBER = /\d/u

function detailOf(code: string, message: string): string | undefined {
  if (!DETAIL_CODES.has(code)) return undefined
  const detail = message.startsWith(`${code}:`) ? message.slice(code.length + 1).trim() : message
  if (!PLAIN_DETAIL.test(detail) || !HAS_NUMBER.test(detail)) return undefined
  const sentence = detail.charAt(0).toUpperCase() + detail.slice(1)
  return sentence.endsWith(".") ? sentence : `${sentence}.`
}
/** This message has no `code:` prefix (it contains spaces) and would otherwise become the generic `job_failed`. */
const UNSUPPORTED_FILE_TYPE = /^unsupported file type\b/u

function urlFailure(message: string): DeveloperFailure | undefined {
  const failure = readUrlFailure(message)
  if (failure === undefined) return undefined
  const host = failure.host === "" ? "the page" : failure.host
  if (failure.kind === "content") {
    return {
      code: "url_no_readable_content",
      message: `Fetched ${host}, but found no article text on the page. Ingest the text itself with kind "text" instead.`,
    }
  }
  return {
    code: "url_fetch_failed",
    message: `Could not fetch ${host}. The page may be offline, block automated requests, or not be publicly reachable.`,
  }
}

export function developerFailure(code: string, stored: string | undefined): DeveloperFailure {
  const message = stored?.trim() ?? ""
  const url = urlFailure(message)
  if (url !== undefined) return url
  if (code === "not_configured" || code.startsWith("not_configured:") || message.startsWith("not_configured:")) return notConfigured(`${code} ${message}`)
  const resolved = code === "job_failed" && UNSUPPORTED_FILE_TYPE.test(message) ? "unsupported_input" : code
  return { code: resolved, message: detailOf(resolved, message) ?? STANDARD_MESSAGES[resolved] ?? FALLBACK_MESSAGE }
}
