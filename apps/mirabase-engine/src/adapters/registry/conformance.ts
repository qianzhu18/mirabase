import type { FilePayload } from "@mirabase/document-parsing"

import { OcrCapabilityResultSchema } from "../recognition-schemas/ocr.js"
import { RawAsrSchema } from "../recognition-schemas/asr.js"
import type {
  AnswerModelProvider,
  AsrProvider,
  ClassifyProvider,
  DistillProvider,
  EmbeddingProvider,
  OcrProvider,
  RerankProvider,
  WebSearchPortProvider,
} from "./ports.js"
import type { ProviderPort } from "./registry.js"

/**
 * Conformance tests: one set of checks every implementation must pass, built-in or third-party. They are independent of
 * any test framework: each returns a report, and any framework can assert `report.ok` (this repository's own cases are
 * in `conformance.test.ts`, run against every built-in implementation and a local stub service).
 *
 * The checks cover the contracts the engine depends on, not quality: correct dimensions, correct order, numeric scores,
 * stopping on cancellation, no request for empty input. Quality must be evaluated on a real corpus. Some checks send
 * real requests (embedding, rerank, generation), which costs money against a paid service; third-party authors usually
 * run them against a local service or a stub.
 */
export type ConformanceCheck = { readonly name: string; readonly ok: boolean; readonly detail?: string }
export type ConformanceReport = {
  readonly port: ProviderPort
  readonly provider: string
  readonly ok: boolean
  readonly checks: readonly ConformanceCheck[]
}

type Check = (record: (name: string, ok: boolean, detail?: string) => void) => Promise<void>

async function run(port: ProviderPort, provider: string, checks: readonly [string, Check][]): Promise<ConformanceReport> {
  const results: ConformanceCheck[] = []
  for (const [name, check] of checks) {
    const before = results.length
    try {
      await check((detail, ok, why) => results.push({ name: `${name}: ${detail}`, ok, ...(why === undefined ? {} : { detail: why }) }))
      if (results.length === before) results.push({ name, ok: true })
    } catch (error) {
      results.push({ name, ok: false, detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error) })
    }
  }
  return { port, provider, ok: results.every((check) => check.ok), checks: results }
}

/** A signal that is already aborted must cause a rejection, before any request is sent. */
async function rejectsWhenAborted(work: (signal: AbortSignal) => Promise<unknown>): Promise<boolean> {
  const controller = new AbortController()
  controller.abort(new DOMException("conformance", "AbortError"))
  try {
    await work(controller.signal)
    return false
  } catch {
    return true
  }
}

const SAMPLE_TEXTS = ["Mirabase keeps notes and files.", "The cat sleeps on the warm windowsill.", "季度报告在周五发布。"]

export type EmbeddingConformanceOptions = {
  /** Expected dimension; defaults to the `dimensions` the implementation reports, then 1024. */
  readonly dimensions?: number
}

/**
 * Embedding: `model` is a non-empty label (it identifies the vector space; changing it requires re-embedding
 * everything); one vector per text, matching in count and order; the dimension equals `dimensions`; vectors are finite
 * numbers with length 1 (the index compares by cosine and the engine computes centroids from them); the same text gives
 * the same result twice; empty input returns empty; cancellation stops the call.
 */
export function checkEmbeddingProvider(provider: EmbeddingProvider, options: EmbeddingConformanceOptions = {}): Promise<ConformanceReport> {
  const dimensions = options.dimensions ?? provider.dimensions ?? 1024
  return run("embedding", provider.model, [
    ["model label", async (record) => record("is a non-empty string", typeof provider.model === "string" && provider.model.trim() !== "")],
    ["document vectors", async (record) => {
      const vectors = await provider.embed(SAMPLE_TEXTS, "document")
      record("one vector per text", vectors.length === SAMPLE_TEXTS.length, `got ${String(vectors.length)}`)
      record(`each has ${String(dimensions)} dimensions`, vectors.every((vector) => vector.length === dimensions),
        `got ${[...new Set(vectors.map((vector) => vector.length))].join(", ")}`)
      record("values are finite numbers", vectors.every((vector) => vector.every((value) => typeof value === "number" && Number.isFinite(value))))
      record("vectors are L2-normalized", vectors.every((vector) => Math.abs(Math.hypot(...vector) - 1) < 1e-3))
    }],
    ["order and determinism", async (record) => {
      const forward = await provider.embed([SAMPLE_TEXTS[0] ?? "", SAMPLE_TEXTS[1] ?? ""], "document")
      const backward = await provider.embed([SAMPLE_TEXTS[1] ?? "", SAMPLE_TEXTS[0] ?? ""], "document")
      const same = (left: readonly number[] | undefined, right: readonly number[] | undefined): boolean =>
        left !== undefined && right !== undefined && left.length === right.length && left.every((value, index) => Math.abs(value - (right[index] ?? Number.NaN)) < 1e-4)
      record("vectors come back in input order", same(forward[0], backward[1]) && same(forward[1], backward[0]))
    }],
    ["query vectors", async (record) => {
      const [vector] = await provider.embed([SAMPLE_TEXTS[0] ?? ""], "query")
      record(`query vector has ${String(dimensions)} dimensions`, vector?.length === dimensions)
    }],
    ["empty input", async (record) => record("returns no vectors", (await provider.embed([], "document")).length === 0)],
    ["cancellation", async (record) => record("an aborted signal rejects", await rejectsWhenAborted((signal) => provider.embed(SAMPLE_TEXTS, "document", signal)))],
  ])
}

export type RerankConformanceOptions = {
  /**
   * Whether the implementation returns scores. A scoring one (the engine's relevance floor relies on it) must score
   * every item; a non-scoring one (order only) must score none. Defaults to true.
   */
  readonly scored?: boolean
  /**
   * Whether the obviously relevant item must rank first. Enable it against a real model; a stub service may not
   * understand semantics.
   */
  readonly expectRelevantFirst?: boolean
}

/**
 * Rerank: returns at most `topN` and at most the number of candidates; `index` is the candidate's own `index` as passed
 * in (not the array position) and is unique; scores are either present and finite on every item or absent on all; no
 * candidates returns empty without sending a request; cancellation stops the call.
 */
export function checkRerankProvider(provider: RerankProvider, options: RerankConformanceOptions = {}): Promise<ConformanceReport> {
  const scored = options.scored ?? true
  // Indexes deliberately do not start at 0: the engine passes positions in its pool and the implementation must return
  // them unchanged.
  const candidates = [
    { index: 10, text: "Paris is the capital of France." },
    { index: 11, text: "Bananas are rich in potassium." },
    { index: 12, text: "The Eiffel Tower is in Paris, France." },
    { index: 13, text: "Rust has a borrow checker." },
  ]
  const query = "What is the capital of France?"
  return run("rerank", provider.model, [
    ["model label", async (record) => record("is a non-empty string", typeof provider.model === "string" && provider.model.trim() !== "")],
    ["results", async (record) => {
      const results = await provider.rerank(query, candidates, 3)
      const indexes = results.map((result) => result.index)
      record("at most topN results", results.length <= 3 && results.length >= 1, `got ${String(results.length)}`)
      record("indexes are the candidates' own", indexes.every((index) => candidates.some((candidate) => candidate.index === index)), indexes.join(","))
      record("no index twice", new Set(indexes).size === indexes.length)
      if (scored) {
        record("every result has a finite score", results.every((result) => typeof result.score === "number" && Number.isFinite(result.score)))
        record("best first", results.every((result, position) => position === 0 || (results[position - 1]?.score ?? 0) >= (result.score ?? 0)))
      } else {
        record("no result has a score", results.every((result) => result.score === undefined))
      }
      if (options.expectRelevantFirst === true) record("a relevant candidate ranks first", results[0]?.index === 10 || results[0]?.index === 12)
    }],
    ["topN larger than the pool", async (record) => {
      const results = await provider.rerank(query, candidates.slice(0, 2), 10)
      record("at most as many results as candidates", results.length <= 2)
    }],
    ["no candidates", async (record) => record("returns no results", (await provider.rerank(query, [], 5)).length === 0)],
    ["cancellation", async (record) => record("an aborted signal rejects", await rejectsWhenAborted((signal) => provider.rerank(query, candidates, 3, signal)))],
  ])
}

const JSON_PROMPT = "Return the JSON object {\"ok\": true} and nothing else."

/**
 * Distillation and classification (system prompt plus user input, returning JSON text): the result is one of
 * `generated` (with a string), `failed` (with a reason) or `not_configured`; the text of `generated` is a JSON object
 * (the engine parses and validates it again; this only checks that it is JSON); cancellation stops the call.
 */
export function checkJsonChatProvider(provider: DistillProvider | ClassifyProvider, label = "json-chat"): Promise<ConformanceReport> {
  const call = (signal?: AbortSignal) => "extractFacts" in provider
    ? provider.extractFacts(JSON_PROMPT, signal)
    : provider.classifyEvents(JSON_PROMPT, signal)
  return run("extractFacts" in provider ? "distill" : "classify", label, [
    ["result", async (record) => {
      const result = await call()
      record("is generated, failed or not_configured", ["generated", "failed", "not_configured"].includes(result.kind), result.kind)
      if (result.kind === "generated") {
        let parsed: unknown
        try {
          parsed = JSON.parse(result.json)
        } catch {
          parsed = undefined
        }
        record("generated text is a JSON object", typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
      }
      if (result.kind === "failed") record("failure carries a reason", typeof result.reason === "string" && result.reason !== "")
      if (result.kind === "not_configured") record("not_configured matches configured: false", provider.configured === false)
    }],
    ["cancellation", async (record) => {
      // An implementation without a model sends nothing, so there is nothing to cancel.
      if (provider.configured === false) return record("not configured: skipped", true)
      record("an aborted signal rejects", await rejectsWhenAborted((signal) => call(signal)))
    }],
  ])
}

/**
 * Answer: the result is `generated` (with an answer), `failed` or `not_configured`; streaming deltas are strings; an
 * implementation with `configured: false` returns `not_configured`; cancellation stops the call. Whether the answer
 * cites `[c1]` depends on the prompt and is not checked here.
 */
export function checkAnswerProvider(provider: AnswerModelProvider, label = "answer"): Promise<ConformanceReport> {
  const contexts = [{ index: 1, label: "c1", title: "plan.md", text: "The launch moved to Friday 21 November." }]
  return run("answer", label, [
    ["result", async (record) => {
      const deltas: unknown[] = []
      const result = await provider.generateAnswer("When is the launch?", contexts, (chunk) => deltas.push(chunk))
      record("is generated, failed or not_configured", ["generated", "failed", "not_configured"].includes(result.kind), result.kind)
      if (result.kind === "generated") record("answer is a non-empty string", typeof result.answer === "string" && result.answer !== "")
      if (provider.configured === false) record("configured: false answers not_configured", result.kind === "not_configured")
      record("stream deltas are strings", deltas.every((delta) => typeof delta === "string"))
    }],
    ["cancellation", async (record) => {
      if (provider.configured === false) return record("not configured: skipped", true)
      record("an aborted signal rejects", await rejectsWhenAborted((signal) => provider.generateAnswer("When?", contexts, undefined, undefined, undefined, signal)))
    }],
  ])
}

export type RecognitionConformanceOptions = {
  /** Sample file to recognize (an image or a recording). */
  readonly sample: FilePayload
}

/**
 * OCR and transcription: the result has the shape of the command-line contract (`stdout`, `stderr`, `status`), and with
 * exit code 0 `stdout` is JSON the engine accepts (`adapters/recognition-schemas/`). Rate limiting must return exit
 * code 75 (the engine retries it as a rate limit); other failures return a non-zero code.
 */
export function checkOcrProvider(provider: OcrProvider, options: RecognitionConformanceOptions, label = "ocr"): Promise<ConformanceReport> {
  return run("ocr", label, [["result", async (record) => {
    const result = await provider.recognize(options.sample)
    record("has stdout, stderr and status", typeof result.stdout === "string" && typeof result.stderr === "string" && (typeof result.status === "number" || result.status === null))
    if (result.status === 0) {
      let parsed: unknown
      try { parsed = JSON.parse(result.stdout) } catch { parsed = undefined }
      record("stdout of a success is the OCR JSON", OcrCapabilityResultSchema.safeParse(parsed).success)
    }
  }]])
}

export function checkAsrProvider(provider: AsrProvider, options: RecognitionConformanceOptions, label = "asr"): Promise<ConformanceReport> {
  return run("asr", label, [["result", async (record) => {
    const result = await provider.transcribe(options.sample)
    record("has stdout, stderr and status", typeof result.stdout === "string" && typeof result.stderr === "string" && (typeof result.status === "number" || result.status === null))
    if (result.status === 0) {
      let parsed: unknown
      try { parsed = JSON.parse(result.stdout) } catch { parsed = undefined }
      record("stdout of a success is the ASR JSON", RawAsrSchema.safeParse(parsed).success)
    }
  }]])
}

/**
 * Web search: returns an array whose items have string `title`, `url` (http or https) and `content`; at most 20 items.
 */
export function checkWebSearchProvider(provider: WebSearchPortProvider, label = "web-search"): Promise<ConformanceReport> {
  return run("web_search", label, [["results", async (record) => {
    const results = await provider.search("mirabase")
    record("is an array of at most 20", Array.isArray(results) && results.length <= 20)
    record("each has title, url and content", results.every((result) => typeof result.title === "string" && typeof result.content === "string"
      && typeof result.url === "string" && /^https?:\/\//u.test(result.url)))
  }]])
}
