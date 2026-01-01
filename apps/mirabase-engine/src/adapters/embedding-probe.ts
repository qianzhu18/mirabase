import { runWithProviderStage } from "../observability/provider-calls.js"
import { safeErrorText } from "../observability/redaction.js"
import type { Embedder } from "./embedding.js"
import {
  embedderDimensions,
  EmbeddingDimensionMismatchError,
  embeddingDimensionMismatchMessage,
  isEmbedderConfigured,
} from "./embedding.js"

/**
 * Startup probe: detects a misconfigured embedding model at boot instead of as degraded retrieval later.
 *
 * The dimension cannot be queried, only observed. Provider constructors are synchronous and local, and an
 * OpenAI-compatible server may ignore or reject `dimensions` in the request. The only reliable check is to embed one
 * short text and measure the vector.
 *
 * `EMBED_DIM` is the single source of truth and is not negotiable: it is the vector dimension of the vector index
 * collection, and changing it means rebuilding the collection and re-embedding everything. The model must match the
 * index.
 *
 * The probe is an early warning, not the safeguard. `assertEmbedDim` runs on every real embedding and cannot be
 * bypassed. So the probe's budget can be short, and an unreachable provider can be let through.
 */

// Short, deterministic and free of user data. One call per startup.
const PROBE_TEXT = "mirabase embedding dimension probe"

// Ten seconds covers a cloud round trip or a loaded local model.
//
// Deliberately not `EMBED_TIMEOUT_MS` (120 seconds): that budget is for real ingestion, and here it would hold the
// engine at startup for two minutes when the upstream is slow. An unreachable provider is let through; `assertEmbedDim`
// still guards writes.
export const EMBED_PROBE_TIMEOUT_MS = 10_000

// Sentinel for the race. A Symbol rather than a string, because it must be distinguishable from `number[][]` in the
// same `Promise.race`.
const PROBE_TIMED_OUT = Symbol("embedding probe timed out")

/**
 * Probe result.
 *
 * `unreachable` and `dimension_mismatch` must stay separate: the first is transient and retrying helps; the second is a
 * deterministic configuration error. They require opposite handling.
 */
export type EmbedderReadiness =
  | { readonly status: "unprobed" }
  | { readonly status: "ok"; readonly model: string; readonly dim: number }
  | { readonly status: "unreachable"; readonly model: string; readonly reason: string }
  | {
      readonly status: "dimension_mismatch"
      readonly model: string
      readonly actual: number
      readonly expected: number
    }

// Value when the probe has not run (in-process engines in tests, and callers other than server.ts). Deliberately not
// "ok": not probed is not healthy.
export const EMBEDDER_UNPROBED: EmbedderReadiness = { status: "unprobed" }

export async function probeEmbedderDimension(
  embedder: Embedder,
  timeoutMs: number = EMBED_PROBE_TIMEOUT_MS,
): Promise<EmbedderReadiness> {
  // An unconfigured embedder is already blocked by embedding-gate. Probing it would report a known missing
  // configuration as `unreachable`.
  if (!isEmbedderConfigured(embedder)) return EMBEDDER_UNPROBED

  // After a timeout this promise is still pending and will probably reject later. server.ts treats an unhandled
  // rejection as fatal, so the abandoned probe request must never become one.
  //
  // `Promise.race` below guarantees this: it attaches handlers to every input promise, so `attempt` is handled even
  // when the timeout wins. Do not rewrite it as a timer that drops `attempt`: the safety depends on the race.
  //
  // The probe is not a user query and belongs to no tenant, so its provider stage is `other`.
  const attempt = runWithProviderStage("other", () => embedder.embed([PROBE_TEXT], "query"))

  let timer: NodeJS.Timeout | undefined
  const expiry = new Promise<typeof PROBE_TIMED_OUT>((settle) => {
    timer = setTimeout(() => settle(PROBE_TIMED_OUT), timeoutMs)
    // The probe must not keep the process alive.
    timer.unref()
  })

  try {
    const raced = await Promise.race([attempt, expiry])
    if (raced === PROBE_TIMED_OUT) {
      return unreachable(embedder.model, `probe gave no answer within ${timeoutMs}ms`)
    }
    const vector = raced[0]
    if (vector === undefined) return unreachable(embedder.model, "provider returned no vector")
    // Built-in providers already check themselves in `assertEmbedDim` and never reach this. The check is for injected
    // custom embedders.
    const expected = embedderDimensions(embedder)
    if (vector.length !== expected) {
      return { status: "dimension_mismatch", model: embedder.model, actual: vector.length, expected }
    }
    return { status: "ok", model: embedder.model, dim: vector.length }
  } catch (error) {
    if (error instanceof EmbeddingDimensionMismatchError) {
      return {
        status: "dimension_mismatch",
        model: error.model,
        actual: error.actual,
        expected: error.expected,
      }
    }
    // `reason` goes into the startup log (container stderr). Provider responses may echo the request key, so only the
    // stable prefix before the colon, the error's own code and one level of cause are kept
    // (observability/redaction.ts).
    return unreachable(embedder.model, safeErrorText(error))
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Returns the user-facing message for a probe result that must block writes, or `undefined`.
 *
 * Only `dimension_mismatch` returns a message:
 *
 * - `dimension_mismatch`: a deterministic configuration error; writing would corrupt the index. Handled like a missing
 *   embedding configuration: the engine starts, reads are served, and every write gets 503 with the reason. Reads stay
 *   up because old data is needed to assess the impact.
 * - `unreachable`: transient, not blocked. If the dimension is really wrong, the index stage fails with the actual
 *   dimension and nothing is corrupted.
 * - `ok` / `unprobed`: allowed.
 *
 * The `reason` of `unreachable` is never included in any external message: it comes from an upstream error and belongs
 * only in server logs.
 */
export function embedderReadinessProblem(readiness: EmbedderReadiness): string | undefined {
  if (readiness.status !== "dimension_mismatch") return undefined
  return embeddingDimensionMismatchMessage(readiness.model, readiness.actual, readiness.expected)
}

function unreachable(model: string, reason: string): EmbedderReadiness {
  return { status: "unreachable", model, reason }
}
