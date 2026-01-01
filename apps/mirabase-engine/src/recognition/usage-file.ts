import { appendFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { DiarizationDiagnosticSchema, DiarizationReasonSchema, type DiarizationDiagnostic, type DiarizationReason } from "./diarization-contract.js"

import {
  PROVIDER_CALL_STAGES,
  PROVIDER_CALL_UNITS,
  PROVIDER_NAMES,
  type ProviderCall,
} from "../observability/provider-calls.js"

/**
 * The channel through which the recognition command (`dashscope-cli`, a separate subprocess) reports each HTTP call to
 * the engine.
 *
 * OCR and ASR requests are not sent from the engine process: the engine starts a host command that calls the provider,
 * retries in place and transcribes long audio chunk by chunk. The subprocess cannot reach the database and its stdout
 * is the recognition result, so the engine passes a temporary file path (`MIRABASE_PROVIDER_USAGE_FILE`) and the
 * command appends one JSON line per request. When the command ends (success, failure, timeout or cancellation) the
 * engine reads the file and records each line in the usage ledger within its own request context
 * (`adapters/parsers.ts`).
 *
 * Without the variable nothing is written. A failed write only loses one observation.
 */
export const PROVIDER_USAGE_FILE_ENV = "MIRABASE_PROVIDER_USAGE_FILE"

/**
 * Maximum lines read back per command: a 20-hour recording at 3 minutes per chunk is only 400 chunks (times 3 with
 * retries).
 */
const MAX_USAGE_LINES = 5_000
/** A larger file is not read: this protocol did not write it. */
const MAX_USAGE_FILE_BYTES = 2 * 1024 * 1024

type EnvMap = Readonly<Record<string, string | undefined>>

/**
 * Subprocess side: appends one line. The write is synchronous because the process may exit early at any time with the
 * rate-limit exit code.
 */
export function appendRecognitionUsage(env: EnvMap, call: ProviderCall): void {
  const path = env[PROVIDER_USAGE_FILE_ENV]?.trim()
  if (path === undefined || path === "") return
  try {
    appendFileSync(path, `${JSON.stringify(call)}\n`, { encoding: "utf8" })
  } catch {
    // A failed observation is not a failed recognition.
  }
}

/** Non-billable event on the same bounded child-to-Worker channel. */
export function appendRecognitionFallback(env: EnvMap, reason: DiarizationReason, diagnostic?: DiarizationDiagnostic): void {
  const path = env[PROVIDER_USAGE_FILE_ENV]?.trim()
  if (!path) return
  const safe = DiarizationDiagnosticSchema.safeParse(diagnostic)
  try { appendFileSync(path, `${JSON.stringify({ event: "asr.filetrans_fallback", reason_code: reason, ...(safe.success ? safe.data : {}) })}\n`, { encoding: "utf8" }) }
  catch { /* Observation must never prevent the synchronous fallback. */ }
}

export async function readRecognitionFallbacks(path: string): Promise<readonly DiarizationReason[]> {
  return (await readRecognitionFallbackEvents(path)).map(event => event.reason_code)
}

export async function readRecognitionFallbackEvents(path: string): Promise<readonly ({ readonly reason_code: DiarizationReason } & Partial<DiarizationDiagnostic>)[]> {
  try {
    const buffer = await readFile(path)
    if (buffer.byteLength > MAX_USAGE_FILE_BYTES) return []
    return buffer.toString("utf8").split("\n").slice(0, MAX_USAGE_LINES).flatMap((line) => {
      try {
        const value: unknown = JSON.parse(line)
        if (typeof value !== "object" || value === null || !("event" in value) || value.event !== "asr.filetrans_fallback") return []
        const parsed = DiarizationReasonSchema.safeParse("reason_code" in value ? value.reason_code : undefined)
        if (!parsed.success) return []
        const diagnostic = DiarizationDiagnosticSchema.safeParse(value)
        return [{ reason_code: parsed.data, ...(diagnostic.success ? diagnostic.data : {}) }]
      } catch { return [] }
    })
  } catch { return [] }
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function parseLine(line: string): ProviderCall | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return undefined
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  const stage = value["stage"]
  const provider = value["provider"]
  const model = value["model"]
  const outcome = value["outcome"]
  if (typeof stage !== "string" || !(PROVIDER_CALL_STAGES as readonly string[]).includes(stage)) return undefined
  if (typeof provider !== "string" || !(PROVIDER_NAMES as readonly string[]).includes(provider)) return undefined
  if (typeof model !== "string" || model === "" || model.length > 128) return undefined
  if (outcome !== "ok" && outcome !== "error") return undefined
  const unit = typeof value["unit"] === "string" && (PROVIDER_CALL_UNITS as readonly string[]).includes(value["unit"])
    ? value["unit"] as ProviderCall["unit"]
    : undefined
  const units = typeof value["units"] === "number" && Number.isFinite(value["units"]) && value["units"] >= 0
    ? value["units"]
    : undefined
  return {
    stage: stage as ProviderCall["stage"],
    provider: provider as ProviderCall["provider"],
    model,
    inputTokens: count(value["inputTokens"]),
    outputTokens: count(value["outputTokens"]),
    totalTokens: count(value["totalTokens"]),
    ...(unit === undefined || units === undefined ? {} : { unit, units }),
    estimated: value["estimated"] === true,
    outcome,
    ...(value["unbilled"] === true ? { unbilled: true as const } : {}),
    ...(typeof value["latencyMs"] === "number" && Number.isFinite(value["latencyMs"]) && value["latencyMs"] >= 0
      ? { latencyMs: value["latencyMs"] }
      : {}),
  }
}

/**
 * Engine side: reads back every call the command wrote. A missing, unreadable or oversized file yields no rows.
 * Malformed lines are skipped.
 */
export async function readRecognitionUsage(path: string): Promise<readonly ProviderCall[]> {
  let text: string
  try {
    const buffer = await readFile(path)
    if (buffer.byteLength > MAX_USAGE_FILE_BYTES) return []
    text = buffer.toString("utf8")
  } catch {
    return []
  }
  const calls: ProviderCall[] = []
  for (const line of text.split("\n")) {
    if (calls.length >= MAX_USAGE_LINES) break
    if (line.trim() === "") continue
    const call = parseLine(line)
    if (call !== undefined) calls.push(call)
  }
  return calls
}
