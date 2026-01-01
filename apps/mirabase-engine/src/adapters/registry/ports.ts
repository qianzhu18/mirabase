import type { AudioRecognizer, OcrRecognizer } from "@mirabase/document-parsing"

import type { WebSearchProvider } from "../../recall/websearch.js"
import type { Embedder } from "../embedding.js"
import type { AnswerProvider, EventClassifier, FactExtractor } from "../llm.js"
import type { Reranker } from "../rerank.js"
import { meteredAnswerProvider, meteredEmbedder, meteredEventClassifier, meteredFactExtractor, meteredReranker, meteredWebSearch } from "./metered.js"
import { ProviderRegistry } from "./registry.js"

/**
 * Types of the eight ports and their registries. The types are the interfaces the engine uses internally: a plugin
 * implementation has exactly the shape of a built-in one, and the engine has no plugin-only branch.
 *
 * | Port | Interface | Selection variable | Built-in |
 * |---|---|---|---|
 * | embedding | `Embedder` | `MIRABASE_EMBEDDING` | dashscope, local / openai (OpenAI-compatible), tei, hash |
 * | rerank | `Reranker` | `MIRABASE_RERANK` | jina, dashscope, openai (compatible `/rerank`), tei, none |
 * | answer | `AnswerProvider` | `MIRABASE_LLM_ANSWER` | endpoint (`LLM_ANSWER_*`, falling back to `LLM_*`) |
 * | distill | `FactExtractor` | `MIRABASE_LLM_DISTILL` | endpoint (`LLM_DISTILL_*`, falling back to `LLM_*`) |
 * | classify | `EventClassifier` | `MIRABASE_LLM_CLASSIFY` | endpoint (`LLM_CLASSIFY_*`, falling back to `LLM_*`) |
 * | ocr | `OcrRecognizer` | `MIRABASE_OCR` | command (`MIRABASE_OCR_CMD`) |
 * | asr | `AudioRecognizer` | `MIRABASE_ASR` | command (`MIRABASE_WHISPER_CMD`) |
 * | web_search | `WebSearchProvider` | `MIRABASE_WEB_SEARCH` | tinyfish |
 *
 * The contract every implementation must satisfy is in `docs/providers.md`, and `conformance.ts` checks it item by
 * item.
 */
export type EmbeddingProvider = Embedder
export type RerankProvider = Reranker
export type AnswerModelProvider = AnswerProvider
/** System prompt plus user input, returning JSON text. Distillation and classification both have this shape. */
export type DistillProvider = FactExtractor
export type ClassifyProvider = EventClassifier
export type OcrProvider = OcrRecognizer
export type AsrProvider = AudioRecognizer
export type WebSearchPortProvider = WebSearchProvider

// Every plugin call goes through the free plan's monthly model quota and into the ledger (`metered.ts`). OCR and
// transcription are metered where they are called, in `adapters/parsers.ts`.
export const providerRegistries = {
  embedding: new ProviderRegistry<EmbeddingProvider>("embedding", meteredEmbedder),
  rerank: new ProviderRegistry<RerankProvider>("rerank", meteredReranker),
  answer: new ProviderRegistry<AnswerModelProvider>("answer", meteredAnswerProvider),
  distill: new ProviderRegistry<DistillProvider>("distill", meteredFactExtractor),
  classify: new ProviderRegistry<ClassifyProvider>("classify", meteredEventClassifier),
  ocr: new ProviderRegistry<OcrProvider>("ocr"),
  asr: new ProviderRegistry<AsrProvider>("asr"),
  web_search: new ProviderRegistry<WebSearchPortProvider>("web_search", meteredWebSearch),
} as const

export type ProviderRegistries = typeof providerRegistries
