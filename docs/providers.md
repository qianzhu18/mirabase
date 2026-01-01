# Providers and plugins

Mirabase talks to every external model or tool through a typed **port**. Each port has a **registry**, and one
environment variable picks the implementation. The built-in adapters cover a few hosted model services and anything
that speaks an OpenAI-compatible or Text Embeddings Inference (TEI) protocol, including servers you run yourself. Anything else is a **plugin**: an ES
module you load with `MIRABASE_PROVIDER_PLUGINS`.


Code: `apps/mirabase-engine/src/adapters/registry/` (`ports.ts`, `registry.ts`, `plugins.ts`, `conformance.ts`).

## The ports

| Port | Interface | Selected by | Built in |
|---|---|---|---|
| embedding | `Embedder` | `MIRABASE_EMBEDDING` | `dashscope`, `local` / `openai` (OpenAI-compatible `/embeddings`), `tei`, `hash` (offline, ranks by shared words rather than by meaning: local development and tests) |
| rerank | `Reranker` | `MIRABASE_RERANK` | `jina`, `dashscope`, `openai` (compatible `/rerank`), `tei`, `none` |
| answer | `AnswerProvider` | `MIRABASE_LLM_ANSWER` | `endpoint`: `LLM_ANSWER_*`, else `LLM_*` |
| distill | `FactExtractor` | `MIRABASE_LLM_DISTILL` | `endpoint`: `LLM_DISTILL_*`, else `LLM_*` |
| classify | `EventClassifier` | `MIRABASE_LLM_CLASSIFY` | `endpoint`: `LLM_CLASSIFY_*`, else `LLM_*` (not used by the developer API, which never classifies) |
| ocr | `OcrRecognizer` | `MIRABASE_OCR` | `command` (`MIRABASE_OCR_CMD`; the image ships `dist/recognition/openai-cli.js ocr` for any OpenAI-compatible vision model and `dashscope-cli.js ocr`), `none` |
| asr | `AudioRecognizer` | `MIRABASE_ASR` | `command` (`MIRABASE_WHISPER_CMD`; the image ships `dist/recognition/openai-cli.js asr` for any OpenAI-compatible `/audio/transcriptions` endpoint and `dashscope-cli.js asr`), `none` |
| web_search | `WebSearchProvider` | `MIRABASE_WEB_SEARCH` | `tinyfish`, `none` (not used by the developer API) |

The vector index, object store and main database are ports too (`search-projection/search-index.ts`,
`cloud-api/object-store/`, `packages/database`), but they are not open to plugins yet.

## Configuring the built-in adapters

### Embedding

The Compose stacks of the open-source distribution configure this port for you: an `embeddings` service runs
Qwen3-Embedding-0.6B with llama.cpp, and the engine reaches it as `MIRABASE_EMBEDDING=local` with
`MIRABASE_EMBED_URL=http://embeddings:8080/v1` and `MIRABASE_EMBED_MODEL=qwen3-embedding-0.6b` (1024 dimensions,
`MIRABASE_EMBED_BATCH_LIMIT=8` and `MIRABASE_EMBED_MAX_INFLIGHT=2`, sized for a CPU). Anything below replaces it.

| Variable | Meaning |
|---|---|
| `MIRABASE_EMBEDDING` | `dashscope`, `local`, `openai`, `tei`, `hash`, a plugin id, or unset (`auto`: DashScope if `DASHSCOPE_API_KEY` is set, else `MIRABASE_EMBED_URL`) |
| `MIRABASE_EMBED_URL` | Base URL. `local`/`openai` post to `{url}/embeddings`; `tei` posts to `{url}/embed` |
| `MIRABASE_EMBED_MODEL`, `MIRABASE_EMBED_API_KEY` | Model name and key for `local`/`openai`/`tei` |
| `MIRABASE_EMBED_DIM` | Vector dimensions, 8 to 4096. Default 1024 |
| `MIRABASE_EMBED_SEND_DIMENSIONS` | `off` stops sending `dimensions` (servers that reject the field). Every vector is still checked |
| `MIRABASE_EMBED_BATCH_LIMIT` | Texts per request. Default 64 (`tei`: 32, DashScope: 10) |

The model label (`openai:bge-m3`, `tei:...`) is the identity of the vector space: vectors from two labels are never
compared, and at startup the engine re-embeds every vector stored under another label. The label carries the dimension
when it is not 1024 (`openai:text-embedding-3-small@768`, `hash-v1@64`; a plugin's label gets the same suffix), so
changing `MIRABASE_EMBED_DIM` under the same model is a new vector space too: the next startup re-embeds the existing
content at the new size, and dense search finds it again once that and the projection are done (FTS finds it
meanwhile). At 1024 the label is unchanged, so existing deployments keep their vectors.

**Changing the dimension also means a new vector collection**: an existing collection with another size fails startup
with a message that says so (`MIRABASE_QDRANT_COLLECTION` and `MIRABASE_QDRANT_CENTROID_COLLECTION` name new ones),
and the startup probe reports a model whose vectors do not have the configured size. Re-embedding the whole corpus
embeds every chunk again, like a model change; chunks are sent in batches (`MIRABASE_EMBED_BATCH_LIMIT`), not one
request each. Supported sizes are 8 to 4096.

**How the re-embedding runs.** Every process that works on jobs starts it in the background when it starts, and
serves requests meanwhile.

- With the label unchanged (a restart at the same model and dimension) it finds nothing and costs nothing.
- After a change it goes through the whole corpus once, in batches. Each batch is stored under the new label as soon
  as it is embedded, so a restart continues where the last run stopped and never starts over.
- Worker processes do not coordinate it. Each one that starts while old vectors remain reads the same batches, so
  several workers started together embed the same chunks several times: the stored result is the same, the embedding
  calls are paid once per worker. After a model or dimension change, start one worker, wait for its log line
  `reembedded <n> stale chunks -> <label>`, then start the others.
- A batch that keeps failing ends the run with `startup.reembed_failed` in the log. Nothing is lost: the chunks
  already done stay done, the rest keep their old vectors (and are found by text search), and the next start of a
  worker continues.

Example combinations (the protocols are tested against local stand-ins, not against these exact models): TEI
serving `BAAI/bge-m3` (`MIRABASE_EMBEDDING=tei`, `MIRABASE_EMBED_DIM=1024`); an OpenAI-compatible server such as vLLM
or Ollama serving `nomic-embed-text` (`openai`, `768`, with `MIRABASE_EMBED_SEND_DIMENSIONS=off` if the server rejects
the field). Measure recall on your own corpus before switching.

### Rerank

| Variable | Meaning |
|---|---|
| `MIRABASE_RERANK` | `jina`, `dashscope`, `openai`, `tei`, `none`, a plugin id, or unset (`auto`: Jina if `JINA_API_KEY` is set, else none) |
| `MIRABASE_RERANK_URL` | Full endpoint URL. Required for `openai` and `tei`; overrides the default for `jina` and `dashscope` |
| `MIRABASE_RERANK_MODEL`, `MIRABASE_RERANK_API_KEY` | Model and key (`jina` uses `JINA_API_KEY`, `dashscope` `DASHSCOPE_API_KEY`) |
| `MIRABASE_RERANK_FALLBACK`, `_FALLBACK_URL`, `_FALLBACK_MODEL`, `_FALLBACK_API_KEY`, `MIRABASE_RERANK_FAILOVER_AFTER_MS` | A second reranker used when the first fails or is slower than the threshold (any of the above, or a plugin) |

The relevance floor (`MIRABASE_RERANK_MIN_SCORE`, default 0.1) was calibrated on Jina scores. Another model scores on
another scale: recalibrate it, or set `MIRABASE_RERANK_MIN_SCORE=off` to remove the floor.

### Generation models by role

Each role takes the same variables as `LLM_*` under its own prefix: `LLM_ANSWER_BASE_URL`, `LLM_ANSWER_MODEL`,
`LLM_ANSWER_API_KEY`, `LLM_ANSWER_PROTOCOL` (`openai`, `anthropic`, `gemini`), `LLM_ANSWER_TEMPERATURE`,
`LLM_ANSWER_REASONING_EFFORT`, `LLM_ANSWER_JSON_RESPONSE_FORMAT`, `LLM_ANSWER_ENABLE_THINKING`,
`LLM_ANSWER_THINKING_BUDGET`, `LLM_ANSWER_MAX_TOKENS`, and a fallback under `LLM_ANSWER_FALLBACK_*`. Same for `LLM_DISTILL_*` (memory distillation and the dreaming judge) and
`LLM_CLASSIFY_*`. A role without its own primary endpoint uses `LLM_*` and `LLM_FALLBACK_*`. A role fallback without a
role primary fails startup.

Give answers their own group even when they use the same model as distillation. With only `LLM_*` set, an answer is sent
with the distillation endpoint's settings: no thinking switch, so a model that reasons by default reasons before every
answer, and an output cap of 8192. The reasoning is not forwarded, so the caller sees nothing until it ends. A group for
answers changes that for answers alone:

```
LLM_ANSWER_BASE_URL=<same as LLM_BASE_URL>
LLM_ANSWER_MODEL=<same as LLM_MODEL, or a faster one>
LLM_ANSWER_API_KEY=<same as LLM_API_KEY>
LLM_ANSWER_PROTOCOL=openai
LLM_ANSWER_ENABLE_THINKING=on    # openai protocol only; for other endpoints use LLM_ANSWER_REASONING_EFFORT
LLM_ANSWER_THINKING_BUDGET=256   # most reasoning tokens before the answer (`thinking_budget`, DashScope compatible API)
LLM_ANSWER_MAX_TOKENS=2048       # reasoning counts toward it; an answer cut off at the cap is a 502 model_failed
```

Capping `LLM_ANSWER_THINKING_BUDGET` trades some accuracy for a shorter wait before the first answer text; turning
reasoning off (`LLM_ANSWER_ENABLE_THINKING=off`, without a budget) is faster still. How much accuracy each costs depends
on the model and the questions: measure both on your own questions before you choose. A model that does not take `thinking_budget` ignores or rejects
the field: leave it unset there.

Each served answer writes one log line, `llm.answer_served`, with `first_text_ms`, `total_ms`, `input_tokens`,
`output_tokens` and, when the provider reports it, `cached_input_tokens`: enough to see whether the time goes into
reasoning (first text late), into a long output, or into the input.

Two things about the side stages (summary and distillation; classification too where it runs) that are easy to assume otherwise:

- `MIRABASE_SIDE_LLM_MAX_TOKENS` reaches every endpoint those stages use. `MIRABASE_SIDE_LLM_ENABLE_THINKING` reaches
  the ones that speak the `openai` protocol, which is the protocol the field belongs to; an `anthropic` or `gemini`
  endpoint is left as it is, so a deployment may mix protocols and still set the switch. Setting
  `LLM_DISTILL_ENABLE_THINKING` (or another endpoint's own variable) on an endpoint of another protocol still fails
  startup.
- Changing the distillation model does not redo distillation. Results are cached per piece of content, and the cache
  key does not include the model or its endpoint, so content distilled before the change keeps the memories the old
  model wrote; only new and reprocessed content goes to the new one.

## Writing a plugin

A plugin is an ES module whose default export (or export named `plugin`) is `{ name, register(api) }`. `register`
calls `api.<port>.register(id, factory)` once per implementation. The factory receives `{ env, recorder }` and returns
an object of the port's interface; it runs once when the engine starts and may throw to stop startup with its message.

Every call to a plugin is metered like a built-in adapter's: before the call the engine reserves its estimated usage
against the tenant's model budget when the deployment applies one (for example a monthly token quota), and a call over the budget is
not made (`429 quota_exceeded`; web search returns no results instead). A plugin may record its call through
`recorder.record` with the upstream's real usage; if it does not, the engine records one estimated row for it
(provider `other`). The reservation is the engine's: the recorder handed to a plugin has no `admit`. OCR and
transcription plugins are metered where the engine calls them, with the same estimates as the built-in commands
(pages, and the recording's duration). An embedding plugin's label gets the dimension appended when it is not 1024,
like the built-in embedders.

```js
// /opt/mirabase/plugins/acme.mjs
export default {
  name: "acme-models",
  register(api) {
    api.rerank.register("acme", ({ env }) => ({
      model: `acme:${env.ACME_RERANK_MODEL ?? "v1"}`,
      async rerank(query, candidates, topN, signal) {
        signal?.throwIfAborted()
        const response = await fetch(env.ACME_RERANK_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ query, documents: candidates.map((c) => c.text) }),
          signal: AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(30_000)]),
        })
        if (!response.ok) throw new Error(`acme rerank failed (${response.status})`)
        const { scores } = await response.json()
        return candidates.map((c, i) => ({ index: c.index, score: scores[i] }))
          .sort((a, b) => b.score - a.score).slice(0, topN)
      },
    }))
  },
}
```

Put the module where the engine can read it (in a container, mount it at that path), add these settings to the
engine's environment and restart the engine:

```dotenv
MIRABASE_PROVIDER_PLUGINS=/opt/mirabase/plugins/acme.mjs   # absolute paths, comma-separated
MIRABASE_RERANK=acme
ACME_RERANK_URL=http://rerank.internal:8080/score
```

Rules:

- Ids are 1 to 64 of `a-z 0-9 - _`, starting with a letter. Built-in ids (`jina`, `tei`, `none`, `auto`, ...) cannot
  be taken, and an id registered twice fails startup naming both plugins.
- A plugin runs inside the engine with the engine's permissions and sees what is sent to it. Load only code you wrote
  or reviewed. The hosted service loads no plugins.
- Types: `apps/mirabase-engine/src/adapters/registry/plugin-api.ts` gathers the plugin interface in one module (the
  plugin and registration types, the eight port interfaces and the conformance kit). The engine package does not
  export it yet, so a TypeScript plugin built outside a checkout copies the types or writes plain JavaScript.
- A complete plugin that needs no network is `apps/mirabase-engine/src/adapters/fixtures/example-embedding-plugin.mjs`;
  `apps/mirabase-engine/src/adapters/registry/plugin-api.test.ts` loads it the way a deployment does and runs the
  conformance kit on it.

### The contracts every implementation keeps

- **Embedding**: one L2-normalized vector of exactly `dimensions` finite numbers per input, in input order; `[]` for
  `[]` without a request; reject on an aborted signal. Throw `ProviderRateLimitError` on 429 and
  `ProviderUnavailableError` on 5xx or timeouts if you want the job layer's minute-scale retries.
- **Rerank**: at most `topN` results, each carrying the **candidate's own `index`** (not its array position), no index
  twice, best first. Either every result has a finite `score` (the relevance floor uses it) or none has one (order
  only). A reranker that fails throws; the engine then keeps the fused order and marks the response `partial`.
  With no reranker configured (the starter and `scripts/self-host.sh` defaults), every non-empty search response is
  `partial` too: its scores are fusion scores, not relevance, so do not use them as thresholds.
  Candidate text has already been authorized: a reranker never sees content the caller may not read.
- **Distill / classify**: `extractFacts(userPrompt, signal, systemPrompt?)` / `classifyEvents(userPrompt, signal)` return
  `{kind: "generated", json}`, `{kind: "failed", reason}` or `{kind: "not_configured"}` with `configured: false`.
- **Answer**: `generateAnswer(...)` returns `{kind: "generated", answer}`, `failed` or `not_configured`; stream text
  through `onDelta`.
- **OCR / ASR**: return `{stdout, stderr, status}` as the command contract does; `status: 0` with the JSON in
  `adapters/recognition-schemas/`, `75` for a rate limit.

### Conformance kit

`adapters/registry/conformance.ts` checks those contracts and returns a report; it does not depend on a test
framework. The engine package does not export it yet, so the import below works from a file next to it in a checkout
(`apps/mirabase-engine/src/adapters/registry/`); `myReranker` is the object your factory returns:

```ts
import assert from "node:assert/strict"
import { checkRerankProvider } from "./conformance.js"
const report = await checkRerankProvider(myReranker, { expectRelevantFirst: true })
assert.ok(report.ok, JSON.stringify(report.checks))
```

The kit exports `checkEmbeddingProvider`, `checkRerankProvider`, `checkJsonChatProvider`, `checkAnswerProvider`,
`checkOcrProvider`, `checkAsrProvider` and `checkWebSearchProvider`. Some checks send real requests: run them against a local server or a
stub, not a paid API. `conformance.test.ts` runs the kit against every built-in adapter behind a local stub server.

## Retrieval settings and profiles

The `search`, `context` and `answer` requests take optional `rerank`, `min_score`, `max_per_entry` and `profile`;
`search` also takes `tier` and `fields`; all three take `filter.where` (`in`, `not`, `exists`, numeric and date
ranges, `and`/`or`, at most 3 levels and 16 conditions). See the API reference and `/llms.txt`.

A **retrieval profile** is a named set of those settings declared by the deployment in
`MIRABASE_RETRIEVAL_PROFILES` (inline JSON or an absolute file path):

```json
{
  "version": "mirabase.retrieval-profiles/1",
  "profiles": {
    "precise": { "min_score": 0.3, "max_per_entry": 1 },
    "cheap": { "tier": "fast" },
    "wide": { "candidates_per_branch": 48, "rerank_pool": 48 }
  },
  "tenants": { "<tenant id>": { "profiles": { "strict": { "min_score": 0.6 } }, "default": "precise" } },
  "spaces": { "<space id>": { "default": "cheap" } }
}
```

Fields in a request override the profile's; where they conflict, the profile's setting is dropped (`rerank: false`
drops a profile's `min_score`). Without `profile`, the Spaces' common default applies, else the tenant's, else none.
Profiles change widths and selection only (the `RecallPolicy` fields); they cannot change authorization or the order
of the pipeline. Widths are capped at 100. A malformed file fails startup.

## Hooks

Pre-ingest and post-retrieval hooks are not available. Retrieval profiles and filters (above) cover thresholds,
per-entry caps and metadata rules without running your code.
