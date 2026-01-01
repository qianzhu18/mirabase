import { createEmbedderFromEnv, isEmbedderConfigured, type Embedder } from "../adapters/embedding.js"
import { probeEmbedderDimension } from "../adapters/embedding-probe.js"
import { jsonChatOnce } from "../adapters/llm.js"
import { endpointsFromEnv, type LlmEndpoint } from "../adapters/llm-protocol.js"
import { createRerankerFromEnv } from "../adapters/rerank.js"
import { safeErrorText } from "../observability/redaction.js"

/**
 * What each model slot of this engine is configured with, checked from inside the engine's own environment and
 * network: one embedding call and one short chat call. `scripts/setup-models.sh`, `scripts/self-host.sh doctor` and
 * the starter run it in the engine container (`ops/models-check-cli.ts`), because `/ready` does not call model
 * providers: a wrong key leaves it green and shows only when the first file fails to index.
 *
 * The reranker and the two recognition commands are reported as configured or not, without a call: they need a
 * document, an image or a recording to say anything.
 */

type EnvMap = Readonly<Record<string, string | undefined>>

export type ModelSlot = "embeddings" | "answers" | "reranker" | "ocr" | "transcription"
/** `ok` and `failed` come from a live call; `on` is configured but not called; `standin` and `offline` work without a provider. */
export type ModelStatus = "ok" | "failed" | "on" | "standin" | "offline" | "off"
export type ModelRow = { readonly slot: ModelSlot; readonly status: ModelStatus; readonly detail: string }

export type ModelsCheckDeps = {
  readonly embedder?: (env: EnvMap) => Embedder
  readonly chat?: (endpoint: LlmEndpoint, signal: AbortSignal) => Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>
  readonly timeoutMs?: number
}

/** The stand-in model of the starter (`examples/stub-model`): it answers, but it is not a language model. */
export const STAND_IN_MODEL = "stub-answer"
const DEFAULT_TIMEOUT_MS = 60_000

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return "an invalid URL"
  }
}

async function embeddingsRow(env: EnvMap, deps: ModelsCheckDeps): Promise<ModelRow> {
  let embedder: Embedder
  try {
    embedder = (deps.embedder ?? createEmbedderFromEnv)(env)
  } catch (error) {
    return { slot: "embeddings", status: "failed", detail: safeErrorText(error) }
  }
  if (!isEmbedderConfigured(embedder)) {
    return { slot: "embeddings", status: "off", detail: "not configured: writes are refused. Set MIRABASE_EMBEDDING (docs/configuration.md, Models)" }
  }
  if (embedder.model.startsWith("hash-v1")) {
    return { slot: "embeddings", status: "offline", detail: "MIRABASE_EMBEDDING=hash: search ranks by shared words, not by meaning" }
  }
  const started = performance.now()
  const readiness = await probeEmbedderDimension(embedder, deps.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  if (readiness.status === "ok") {
    return { slot: "embeddings", status: "ok", detail: `${readiness.model}, ${String(readiness.dim)} dimensions, ${String(Math.round(performance.now() - started))} ms` }
  }
  if (readiness.status === "dimension_mismatch") {
    return {
      slot: "embeddings", status: "failed",
      detail: `${readiness.model} returns ${String(readiness.actual)} dimensions, MIRABASE_EMBED_DIM expects ${String(readiness.expected)}`,
    }
  }
  return { slot: "embeddings", status: "failed", detail: `${embedder.model}: ${readiness.status === "unreachable" ? readiness.reason : "no answer"}` }
}

async function answersRow(env: EnvMap, deps: ModelsCheckDeps): Promise<ModelRow> {
  let endpoint: LlmEndpoint | undefined
  try {
    endpoint = endpointsFromEnv(env, "answer")[0]
  } catch (error) {
    return { slot: "answers", status: "failed", detail: safeErrorText(error) }
  }
  if (endpoint === undefined) {
    return { slot: "answers", status: "off", detail: "no LLM: answers return 503 answer_not_configured and no memories or summaries are made. Set LLM_BASE_URL, LLM_MODEL and LLM_API_KEY" }
  }
  if (endpoint.model === STAND_IN_MODEL) {
    return { slot: "answers", status: "standin", detail: "the stand-in model: it quotes a matching sentence; citations and versions are real, the wording is not" }
  }
  const where = `${endpoint.model} at ${hostOf(endpoint.baseUrl)} (${endpoint.protocol})`
  const chat = deps.chat ?? ((target, signal) => jsonChatOnce(target, "Reply with the JSON object {\"ok\": true} and nothing else.", "ping", signal, undefined, "other"))
  try {
    const result = await chat(endpoint, AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS))
    return result.ok
      ? { slot: "answers", status: "ok", detail: `${where}; also distils memories and writes summaries` }
      : { slot: "answers", status: "failed", detail: `${where}: ${result.reason}` }
  } catch (error) {
    return { slot: "answers", status: "failed", detail: `${where}: ${safeErrorText(error)}` }
  }
}

function rerankerRow(env: EnvMap): ModelRow {
  try {
    const model = createRerankerFromEnv(env).model
    return model === "none"
      ? { slot: "reranker", status: "off", detail: "none: results are ordered by the fused text and vector scores" }
      : { slot: "reranker", status: "on", detail: `${model} (not called by this check)` }
  } catch (error) {
    return { slot: "reranker", status: "failed", detail: safeErrorText(error) }
  }
}

function recognitionRow(env: EnvMap, slot: "ocr" | "transcription", choice: string, command: string, off: string): ModelRow {
  const mode = env[choice]?.trim().toLowerCase() ?? ""
  if (mode === "none") return { slot, status: "off", detail: `${choice}=none` }
  if (mode !== "" && mode !== "command") return { slot, status: "on", detail: `${choice}=${mode} (not called by this check)` }
  return (env[command]?.trim() ?? "") === ""
    ? { slot, status: "off", detail: off }
    : { slot, status: "on", detail: `${command} is set (not called by this check)` }
}

export async function checkModels(env: EnvMap, deps: ModelsCheckDeps = {}): Promise<readonly ModelRow[]> {
  const [embeddings, answers] = await Promise.all([embeddingsRow(env, deps), answersRow(env, deps)])
  return [
    embeddings,
    answers,
    rerankerRow(env),
    recognitionRow(env, "ocr", "MIRABASE_OCR", "MIRABASE_OCR_CMD", "none: images and scanned PDFs are stored, their text is not extracted"),
    recognitionRow(env, "transcription", "MIRABASE_ASR", "MIRABASE_WHISPER_CMD", "none: audio and video are stored, their speech is not transcribed"),
  ]
}

/** One line per slot, aligned; no value of any secret is in a row. */
export function formatModelRows(rows: readonly ModelRow[]): string {
  return rows.map((row) => `${row.slot.padEnd(14)}${row.status.padEnd(9)}${row.detail}`).join("\n")
}
