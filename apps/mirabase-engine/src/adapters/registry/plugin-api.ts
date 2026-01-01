/**
 * The interface for provider plugins, in one module: what a plugin exports, what `register` receives, the eight port
 * interfaces an implementation must satisfy, and the conformance kit that checks one. Plugin authors who write
 * TypeScript can type their module against these declarations; `docs/providers.md` describes the contract and
 * `adapters/fixtures/example-embedding-plugin.mjs` is a complete plugin that `plugin-api.test.ts` loads the way a
 * deployment does.
 *
 * This file only re-exports. It is not yet a published package: the names here follow the engine's version, and a
 * separately versioned plugin package is on the roadmap.
 */

export type { MirabaseProviderPlugin, PortRegistration, ProviderRegistrationApi } from "./plugins.js"
export { PROVIDER_PLUGINS_ENV, registerProviderPlugin } from "./plugins.js"

export type { ProviderContext, ProviderFactory, ProviderPort } from "./registry.js"
export { BUILT_IN_PROVIDER_IDS, PROVIDER_ID_PATTERN, PROVIDER_PORTS, ProviderRegistrationError } from "./registry.js"

export type {
  AnswerModelProvider,
  AsrProvider,
  ClassifyProvider,
  DistillProvider,
  EmbeddingProvider,
  OcrProvider,
  RerankProvider,
  WebSearchPortProvider,
} from "./ports.js"
export type { EmbedKind } from "../embedding.js"
export type { RerankCandidate, RerankResult } from "../rerank.js"
export type { WebSearchResult } from "../../recall/websearch.js"

export type {
  ConformanceCheck,
  ConformanceReport,
  EmbeddingConformanceOptions,
  RecognitionConformanceOptions,
  RerankConformanceOptions,
} from "./conformance.js"
export {
  checkAnswerProvider,
  checkAsrProvider,
  checkEmbeddingProvider,
  checkJsonChatProvider,
  checkOcrProvider,
  checkRerankProvider,
  checkWebSearchProvider,
} from "./conformance.js"
