# adapters

Everything the engine sends outside its own process: model providers (embedding, rerank, answer, distillation,
classification, OCR, speech recognition, web search), document parsers and the HTTP transports they use. Layer:
providers (see `docs/architecture.md`).

- **Entry points:** each port has a `create*FromEnv` that picks the implementation from the environment
  (`embedding.ts`, `rerank.ts`, `llm.ts`); parsers are reached through `extraction.ts`; plugins register through
  `registry/` (`registry/plugin-api.ts` is the public interface, `registry/conformance.ts` the conformance kit).
- **Invariants:** untrusted bytes are parsed only in the isolated worker threads of `extraction.ts`
  (`extraction-tasks.ts` lists the parsers; a test fails if other code calls a parser directly). A deployment that sets
  none of the provider variables gets the default behaviour. Every billable model call is reserved and recorded
  through the call recorder; plugins are metered the same way as built-in adapters.
