# Benchmarks

These are earlier measurements that do not yet meet every rule in [docs/measuring.md](measuring.md). The rules each one misses are listed under it.

## LoCoMo (EverOS framework)

### Settings

| Field | Value |
| --- | --- |
| Questions | LoCoMo: 10 conversations, 1,540 questions |
| Framework | EverOS evaluation framework |
| Answering model | gpt-4.1-mini, for every system |
| Judge | gpt-4o-mini. Mirabase: 3 runs averaged. MemOS and Mem0: gpt-4o-mini averaged with two further judge models, as reported in the EverMemOS paper |
| Mirabase | Self-run, 2026-09, on an older API of the engine (v1), not the `/v2` API in this repository; retrieval `top_k` 20 with a hosted reranking model |
| MemOS, Mem0 | From the re-run in the EverMemOS paper (arXiv 2601.02163, v2, Table 1, GPT-4.1-mini block) |

### Results

| System | Accuracy |
| --- | --- |
| Mirabase | 82.21% |
| MemOS | 80.76% |
| Mem0 | 64.20% |

This is a selection of the systems in the paper's table. Mirabase category scores: single-hop 87.87%, multi-hop 74.82%, temporal 80.48%, open-domain 60.07%.

### Rules from docs/measuring.md this result misses

- No held-out split: LoCoMo is a single public set.
- The judges are not identical: the paper averages gpt-4o-mini with two further judge models.
- Latency and token counts are not reported here.
- The harness configuration and per-question outputs are not published in this repository.
- Mirabase was measured on the older v1 API; the `/v2` API in this repository has not run on this harness yet.

## LoCoMo token use (Claude Haiku 5.5 answering)

### Settings

| Field | Value |
| --- | --- |
| Questions | LoCoMo: 10 conversations, 1,540 questions (category 5, adversarial, removed) |
| Framework | EverOS evaluation framework, the same answer prompt template for both arms |
| Answering model | Claude Haiku 5.5 |
| Judge | Claude Haiku 5.5, 3 runs averaged |
| Mirabase arm | 2026-12-02, the `/v2` API of this repository at the version Mirabase Cloud was running that day. One `POST /v2/retrieval/context` per question with `tier: "deep"`, `render: "compact"`, `budget_tokens: 4000`; the returned `rendered.text` goes into the answer prompt |
| Full-history arm | 2026-11-13, the whole conversation in the same prompt template, same questions, answering model and judge |
| Tokens | Input tokens per question reported by the answering model's API, averaged over answer calls |
| Latency | Answer call median: 1.83 s (Mirabase arm), 2.26 s (full history). Context call median: 2.53 s, measured one question at a time on a local engine whose embedding and reranking models are hosted remotely |

### Results

| Arm | Accuracy | Input tokens per question |
| --- | --- | --- |
| Mirabase context (`deep`, budget 4,000) | 82.92% | 5,510 |
| Full conversation history | 86.10% | 31,299 |

Mirabase used 82.4% fewer input tokens and kept 96.3% of the full-history accuracy. Per question, paired over the same 1,540 questions, Mirabase was 3.18 points lower (95% interval −4.11 to −2.05, resampling the 10 conversations).

### Rules from docs/measuring.md this result misses

- No held-out split: LoCoMo is a single public set.
- Exclusions: LoCoMo has 1,986 questions; the 446 adversarial ones (category 5) were removed, as the EverOS framework does, because they test refusing unanswerable questions rather than recall.
- The two arms ran on different dates (2026-11-13 and 2026-12-02) with the same questions, models and prompt template.
- One run per arm; the judge is a small model.
- The harness configuration and per-question outputs are not published in this repository.

## Layered evaluation (files, knowledge, memory, context) and handoff

### Settings

| Field | Value |
| --- | --- |
| Date | 2026-12-02 (self-run) |
| Engine version | A build of this repository from that day, with the knowledge layer on for the knowledge-item measurement below |
| Framework | Our own layered evaluation (files, knowledge, memory, context) and handoff; its code is not in this repository yet |
| Questions | Two synthetic project corpora (tuning set and held-out set), 22 questions each |
| Answering model | Claude Haiku 5.5 (extraction, answers, and reader) |
| Judge | Claude Haiku 5.5 reads what each method returns and answers; answers are checked against gold answers, accepting paraphrases. Embeddings: a local word-hash stand-in; reranking: a word-overlap stand-in |
| Tokens | Total tokens over 22 questions per set (`cl100k` tokenizer); MCP tool definitions counted the same way |
| Latency | Client-measured median per call against an in-process engine: context pack 103 / 99 ms, search 64 / 59 ms, reading files 29 / 29 ms (tuning / held-out) |

### Context pack results

| Method | Tuning set (correct / total tokens over 22 questions) | Held-out set (correct / total tokens over 22 questions) | Source |
| --- | --- | --- | --- |
| Mirabase context pack, one call | 22 / 9,733 | 22 / 8,829 | self-run, 2026-12-02 |
| Default search (top 20 passages) | 19 / 21,372 | 18 / 18,856 | self-run, 2026-12-02 |
| Search cut to the same token budget as the pack | 19 / 7,176 | 18 / 6,101 | self-run, 2026-12-02 |
| Reading the relevant files whole (needs to know relevant files in advance; 52 calls instead of 22) | 21 / 6,921 | 22 / 6,717 | self-run, 2026-12-02 |

The context pack answered more questions than default search with less than half the tokens. Reading the relevant files whole used fewer tokens (6,921 on the tuning set and 6,717 on the held-out set) and matched the context pack on the held-out set (22 of 22), but it requires knowing in advance which files to open and made 52 calls instead of 22.

With the optional knowledge layer on (`MIRABASE_KNOWLEDGE_MAP=on` and `MIRABASE_MEMORY_EVIDENCE=on`, both off by default), a context pack that uses knowledge items cut pack tokens by 17% on the tuning set and 18% on the held-out set with no question lost (self-run, two runs, same model).

### MCP tool definition tokens

The `tools/list` response body a client receives, counted with the `cl100k` tokenizer: a default deployment of this repository (Docker Compose starter), a root key, protocol version 2025-06-18.

| Endpoint | Tools | Tokens | Source |
| --- | --- | --- | --- |
| `/mcp` (every toolset) | 33 | 8,714 | self-run, 2026-12-04 |
| `/mcp?toolsets=core,memory` | 19 | 5,034 | self-run, 2026-12-04 |
| `/mcp/lean` | 6 | 2,162 | self-run, 2026-12-04 |

The optional tools (dreaming, memory linking, the profile and the knowledge layer) add up to 7 more to `/mcp` when they are on.

### Caveats (and rules from docs/measuring.md it misses)

- Both project corpora are synthetic.
- Embeddings used a local word-hash stand-in and reranking used a word-overlap stand-in.
- The evaluation code is not yet in this repository.
- Latencies were measured against an in-process engine, not a deployed server.
