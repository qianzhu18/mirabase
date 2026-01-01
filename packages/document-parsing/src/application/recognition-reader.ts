import type { OcrLine, RawAsr } from '../domain/recognition.js'
import type { OutputValidator, RecognitionValidators } from '../ports/recognition-validation.js'

const NOT_STRUCTURED = "the host command did not answer with structured output (MIRABASE_OUTPUT_FORMAT=json); no position data this time"

export type StructuredOutcome<T> =
  | { readonly kind: "structured"; readonly value: T }
  /** Plain-text fallback. `text` is stdout trimmed; `reason` goes into `meta.downgrades`. */
  | { readonly kind: "text"; readonly text: string; readonly reason: string; readonly incomplete?: true; readonly contentFiltered?: true }

function readStructured<T>(stdout: string, schema: OutputValidator<T>): StructuredOutcome<T> {
  const text = stdout.trim()
  if (!text.startsWith("{")) return { kind: "text", text, reason: NOT_STRUCTURED }
  let decoded: unknown
  try {
    decoded = JSON.parse(text)
  } catch (error) {
    // Starts with `{` but does not parse. It may be a faithfully recognized screenshot of JSON, so it is stored as
    // plain text without an error and the reason is recorded as a downgrade.
    return {
      kind: "text",
      text,
      reason: `the host command output looks like structured JSON but does not parse (${error instanceof Error ? error.message : String(error)}); treated as plain text`,
    }
  }
  const parsed = schema.safeParse(decoded)
  if (parsed.success) return { kind: "structured", value: parsed.data }
  const reason = `the host command's structured output violates the contract (${parsed.error.issues[0]?.message ?? "validation failed"})`
  // When it parses and has a known shape (a `lines` / `segments` array) but one item violates the contract, the text of
  // those lines or segments is stored, never the raw JSON.
  const joined = joinedTextFields(decoded)
  if (joined !== undefined) return { kind: "text", text: joined, reason: `${reason}; kept the text of each line and dropped the position data` }
  return { kind: "text", text, reason: `${reason}; treated as plain text` }
}

/**
 * Arrays that hold text in recognition output: `lines` for OCR, `segments` for transcripts; each item's text is in
 * `text`.
 */
const TEXT_ARRAYS = ["lines", "segments"] as const

function joinedTextFields(decoded: unknown): string | undefined {
  if (typeof decoded !== "object" || decoded === null) return undefined
  for (const key of TEXT_ARRAYS) {
    const items = (decoded as Record<string, unknown>)[key]
    if (!Array.isArray(items)) continue
    const texts: string[] = []
    for (const item of items) {
      const value = typeof item === "object" && item !== null ? (item as Record<string, unknown>)["text"] : undefined
      if (typeof value === "string" && value.trim() !== "") texts.push(value.trim())
    }
    return texts.join("\n")
  }
  return undefined
}

/**
 * Internal plain-text envelope for OCR only: the host command returns the full text explicitly when coordinates are
 * missing or broken (same constant as in the engine's `recognition/dashscope.ts`). Only the OCR path accepts it; ASR
 * and ordinary JSON text are unaffected.
 */
const OCR_TEXT_PROTOCOL = "mirabase.ocr-text.v1"
const OCR_MISSING_COORDINATES = "missing_or_invalid_coordinates"
const OCR_INCOMPLETE_RESULT = "incomplete_result"
const OCR_CONTENT_FILTER = "content_filter"
const OCR_TEXT_FIELDS = "protocol,reason,text"

/**
 * Returns undefined when the output is not this envelope. An envelope that declares the protocol but violates the
 * contract is rejected, never stored as JSON text.
 */
function readOcrTextEnvelope(stdout: string): StructuredOutcome<never> | undefined {
  const text = stdout.trim()
  if (!text.startsWith("{")) return undefined
  let decoded: unknown
  try {
    decoded = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) return undefined
  const envelope = decoded as Record<string, unknown>
  if (envelope["protocol"] !== OCR_TEXT_PROTOCOL) return undefined
  const body = envelope["text"]
  const contentFiltered = envelope["reason"] === OCR_CONTENT_FILTER
  const incomplete = contentFiltered || envelope["reason"] === OCR_INCOMPLETE_RESULT
  if (
    Object.keys(envelope).sort().join(",") !== OCR_TEXT_FIELDS
    || (!incomplete && envelope["reason"] !== OCR_MISSING_COORDINATES)
    || typeof body !== "string"
    || (!incomplete && body.trim() === "")
  ) {
    throw new Error(`the OCR host command's plain-text envelope violates the contract (${OCR_TEXT_PROTOCOL}); rejected`)
  }
  return {
    kind: "text",
    text: body.trim(),
    reason: incomplete
      ? `native text recognition result is incomplete (${contentFiltered ? OCR_CONTENT_FILTER : OCR_INCOMPLETE_RESULT}); kept the recognized text only`
      : `native text recognition returned text without usable position coordinates (${OCR_MISSING_COORDINATES}); kept the text only`,
    ...(incomplete ? { incomplete: true } : {}),
    ...(contentFiltered ? { contentFiltered: true } : {}),
  }
}

export function createRecognitionReader(validators: RecognitionValidators) {
function readOcrStdout(stdout: string): StructuredOutcome<readonly OcrLine[]> {
  const envelope = readOcrTextEnvelope(stdout)
  if (envelope !== undefined) return envelope
  const outcome = readStructured(stdout, validators.ocr)
  return outcome.kind === "structured" ? { kind: "structured", value: outcome.value.lines } : outcome
}

function readAsrStdout(stdout: string): StructuredOutcome<RawAsr> {
  return readStructured(stdout, validators.asr)
}

  return { readOcrStdout, readAsrStdout }
}
