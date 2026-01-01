# Configuration

The settings most deployments change. The engine is configured with environment variables. [environment-variables.md](environment-variables.md) lists every variable with its default, generated from the source; `.env.example` has the same list in `.env` form. This page covers the ones most deployments set.

## Where to put settings

| Stack | Put settings in | Then run |
|---|---|---|
| The starter (`compose.quickstart.yml`, port 4010) | `.env` next to `compose.quickstart.yml` | `docker compose -f compose.quickstart.yml up -d --wait` |
| The one-machine Compose stack (`docker-compose.yml`, port 4010) | `.self-host/engine.env` | `docker compose up -d --wait` |
| The source stack (`pnpm dev:stack`, port 4379) | `.env.dev` at the repository root | `pnpm dev:stack` |
| Your own deployment | An env file (`docker run --env-file`), your process manager, or a Kubernetes Secret and the chart's `config` | Restart the engine processes |

- Both Compose stacks pass every variable in their file to the engine. `./scripts/setup-models.sh` writes the model settings there for you ([Models](#models)).
- The source stack writes its own complete configuration to `.dev-stack/engine.env` on every start and does not read `.env`.
- The engine itself does not load any file: when you run it yourself, pass the variables through your process manager, `docker run --env-file`, or `set -a; . ./.env; set +a`.
- In the starter and the one-machine Compose stack the engine runs in a container, where `127.0.0.1` is the container itself. A model server on your machine is `http://host.docker.internal:<port>` from there. The source stack runs the engine on the host, so `127.0.0.1` works.

> **`MIRABASE_API_KEY` on the server is not a tenant API key.** In the engine's environment it is the operator secret that protects `/metrics`; `/v2` and `/mcp` do not accept it. Clients use the same variable name for a tenant API key: the root key printed when a tenant is opened, or a narrower key issued with `POST /v2/api-keys`. Do not give the operator secret to clients, and do not put a tenant key in the server's environment.

## Required for the developer API

| Variable | Purpose |
|---|---|
| `MIRABASE_DEVELOPER_API=on` | Enables `/v2` and `/mcp`. The open-source server requires it; the operations endpoints (`/health`, `/ready`, `/metrics`, `/.well-known/mirabase`) are always served. |
| `MIRABASE_API_KEY` | In the engine's environment: the operator secret that protects `/metrics`. Not a tenant API key (see the note above). |
| `MIRABASE_DATABASE_URL` | Runtime connection to PostgreSQL, as a role without superuser or `BYPASSRLS`. |
| `MIRABASE_MIGRATION_DATABASE_URL` | Owner connection used by `migrate` only; API and worker processes do not need it. |
| `MIRABASE_DEVELOPER_BOOTSTRAP_DATABASE_URL` | Owner connection used by `developer-bootstrap-cli` only, to create a tenant and its root key. |
| `MIRABASE_JOB_NOTIFY_DATABASE_URL` | Optional: a direct (not pooled) connection for `LISTEN/NOTIFY` wake-ups; without it workers poll. |
| `MIRABASE_OBJECT_STORE_*` | `_DRIVER=s3` for an S3-compatible store (`_ENDPOINT`, `_REGION`, `_BUCKET`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_FORCE_PATH_STYLE`), or `_DRIVER=local` with `_LOCAL_DIR` for a directory on one machine (the starter). Both need `_KEY_SECRET` (keep it stable: it derives object names). |
| `MIRABASE_SEARCH_PROJECTION_STORE`, `MIRABASE_QDRANT_*`, `MIRABASE_PG_DENSE_*` | `qdrant` with `MIRABASE_QDRANT_URL` for indexed dense retrieval (`_API_KEY`, `_COLLECTION` and `_CENTROID_COLLECTION` are required when `NODE_ENV=production`; elsewhere the collection names have defaults). `pg` with `MIRABASE_PG_DENSE_SEARCH=on` for exact dense retrieval inside the engine, up to `MIRABASE_PG_DENSE_MAX_POINTS` chunks per search scope (the starter); without that switch `pg` retrieval is lexical only. `off` for lexical-only retrieval without a vector index. |
| `MIRABASE_ORPHAN_UPLOAD_CLEANUP_INTERVAL_SECONDS`, `MIRABASE_ORPHAN_UPLOAD_CLEANUP_BATCH_SIZE`, `MIRABASE_IDEMPOTENCY_SWEEP_BATCH_SIZE` | Required in processes that run workers (the default role does). |
| `MIRABASE_ACCOUNT_MEMORY_KEY_SECRET` | Fingerprints forgotten and corrected memories, so that distillation does not bring them back. Required when `NODE_ENV=production`; without it, forgetting or correcting a distilled memory returns `503`. `pnpm dev:stack` and `scripts/self-host.sh` generate one. |
| `MIRABASE_CAPTURE_ORIGIN_STORE` | Where the originals of texts, URLs and conversations go: `l0` (local disk under `MIRABASE_STORAGE_ROOT`, the default) or `object` (the object store). Use `object` in containers, whose disks are not kept; with `l0`, include that directory in your [backups](self-hosting.md#backups). |

`scripts/dev/stack.sh` shows a complete working set.

## Public address

`MIRABASE_PUBLIC_BASE_URL` is the URL clients use to reach this deployment's API, such as `https://kb.example.com`. `/llms.txt` names it, and every error's `remediation.doc_url` points at it. The engine never takes it from the request. Without it, those links are relative (`/llms.txt`). With the `local` object-store driver it is required: signed upload and download URLs point back at the engine at this address (the starter sets `http://127.0.0.1:4010`). Set it when you serve the API on a domain, for example behind the one-machine Compose stack's TLS proxy; the Helm chart sets it from `publicBaseUrl`, and the AWS template from `PublicBaseUrl` or the load balancer's address.

## Models

Mirabase uses up to five kinds of model. Two matter for most deployments; the starter and the one-machine Compose stack run the first one for you.

| Model | What it does | With nothing configured | Simplest way to turn it on |
|---|---|---|---|
| Embeddings | Search by meaning | **Works.** The starter and the one-machine stack run Qwen3-Embedding-0.6B on this machine's CPU (Apache-2.0, 1024 dimensions, 100+ languages including Chinese and English). No key. | Nothing to do. |
| LLM | Answers with citations, memories distilled from files and conversations, summaries | The starter answers with a stand-in model that quotes a sentence. The one-machine stack returns `503 answer_not_configured` and makes no memories. Files, versions and search work either way. | One provider key or a local Ollama, then `./scripts/setup-models.sh`. |
| OCR | Text in images and scanned PDFs | Those files are stored; their text is not extracted. PDFs and Office files with a text layer need no model. | Turned on by the same command when the provider has a vision model. |
| Transcription | Speech in audio and video | Those files are stored; their speech is not transcribed. | Turned on by the same command when the provider has a transcription API. |
| Reranker | Reorders the top results with a cross-encoder | Results are ordered by fused text and vector scores, which is the default everywhere. | Optional: see [Reranking](#reranking). |

### One command

```bash
export OPENAI_API_KEY=...          # or another provider below; skip this line for a local Ollama
./scripts/setup-models.sh          # the starter or the one-machine stack, whichever runs here
```

It looks for a provider key in your shell and for an Ollama on this machine, shows what it will configure and asks before writing; with no terminal attached it changes nothing unless you pass `--yes` or `--provider`. Then it writes the settings to the file in [the table above](#where-to-put-settings) (mode 0600; the key is never printed), restarts the engine and calls each model once from inside the engine:

```text
embeddings    ok       local:qwen3-embedding-0.6b, 1024 dimensions, 44 ms
answers       ok       gpt-5-mini at api.openai.com (openai); also distils memories and writes summaries
reranker      off      none: results are ordered by the fused text and vector scores
ocr           on       MIRABASE_OCR_CMD is set (not called by this check)
transcription on       MIRABASE_WHISPER_CMD is set (not called by this check)
```

`failed` shows the provider's reason (a wrong model name or key is a 404 or 401 on that line). `./scripts/setup-models.sh --check` runs the check alone; `./scripts/self-host.sh doctor` includes it. For scripts and agents: `--yes` asks nothing and takes the first provider found, `--provider` names one, and every choice has a flag (`--help` lists them).

| What it finds | Answers, memories, summaries | OCR | Transcription |
|---|---|---|---|
| `OPENAI_API_KEY` | `gpt-5-mini` | the same model | `whisper-1` |
| `ANTHROPIC_API_KEY` | `claude-haiku-4-5` | the same model | no |
| `GEMINI_API_KEY` or `GOOGLE_API_KEY` | `gemini-2.5-flash` | the same model | no |
| `DASHSCOPE_API_KEY` (Singapore region) | `qwen-plus` | DashScope's OCR model | DashScope's transcription model |
| `OPENROUTER_API_KEY` | `openai/gpt-5-mini` | the same model | no |
| `MISTRAL_API_KEY` | `mistral-small-latest` | the same model | no |
| `GROQ_API_KEY` | `llama-3.3-70b-versatile` | no | `whisper-large-v3-turbo` |
| `DEEPSEEK_API_KEY` | `deepseek-chat` | no | no |
| Ollama on `127.0.0.1:11434` (or at `OLLAMA_HOST`; on Linux see [Model servers on this machine](self-hosting.md#docker-compose-one-machine)) | the first chat model it lists | no | no |
| Anything OpenAI-compatible | `--provider custom --llm-base-url URL --llm-model NAME --llm-api-key-env VAR` | no | no |

Model names change; `--llm-model NAME` picks another, and the check tells you at once whether the provider accepts it. The defaults are each provider's small general model: every file you write costs one or two calls for its summary and memories, and every answer one call. A real model in the starter also gets the 10 and 30 second delays described below instead of 0 and 0.

### By hand

**LLM** (answers, memory distillation, summaries). Put these lines where [the table above](#where-to-put-settings) says and run the command next to it:

```dotenv
LLM_BASE_URL=https://api.example.com/v1
LLM_MODEL=your-model
LLM_API_KEY=...
LLM_PROTOCOL=openai                   # or anthropic, gemini
```

`LLM_FALLBACK_*` configures a second endpoint used when the first fails. [Generation models by role](providers.md#generation-models-by-role) gives answers, distillation and summaries their own models.

**Embeddings.** The bundled model is these lines (the one-machine stack has them in `.self-host/engine.env`; the starter sets them in `compose.quickstart.yml`):

```dotenv
MIRABASE_EMBEDDING=local
MIRABASE_EMBED_URL=http://embeddings:8080/v1
MIRABASE_EMBED_MODEL=qwen3-embedding-0.6b
```

The `embeddings` service runs it with llama.cpp. The first start downloads the model once (610 MiB, checked against a pinned SHA-256) into the `models` volume; it uses about 1.5 GiB of memory and embeds a few thousand tokens per second on a current laptop CPU. It comes from Hugging Face; when Hugging Face fails, or stays under 100 KiB/s for a minute, the download continues from ModelScope. If neither is reachable where you are, `MIRABASE_EMBED_MODEL_URL` in `.env` names another copy of the same file; the checksum is checked either way. On the one-machine stack, after you change these lines by hand, apply them with `./scripts/self-host.sh up` rather than `docker compose up`: it also tells the download step which embedder is configured. On a machine without the memory for it, `MIRABASE_EMBEDDING=hash` is the offline choice: nothing is downloaded, and search ranks by shared words rather than by meaning (the source stack, `pnpm dev:stack`, starts this way).

Any other OpenAI-compatible `/embeddings` endpoint works, hosted or local (`./scripts/setup-models.sh --embedding openai` or `dashscope` writes the first two below):

```dotenv
MIRABASE_EMBEDDING=local
MIRABASE_EMBED_URL=http://host.docker.internal:8000/v1   # a server on your machine, seen from the engine's container
MIRABASE_EMBED_MODEL=your-embedding-model
MIRABASE_EMBED_API_KEY=...            # if the endpoint needs one
```

> **Choose the embedding model before you load real data.** Vectors from two models cannot be compared, so after a change the workers re-embed everything in the background, and search by meaning misses old files until they finish. A model with **another vector size** (not 1024) also needs `MIRABASE_EMBED_DIM` and, on the one-machine stack, new names in `MIRABASE_QDRANT_COLLECTION` and `MIRABASE_QDRANT_CENTROID_COLLECTION`: the engine refuses to start against a collection of the old size. [Changing the embedding model](providers.md#embedding) has the steps.

The engine probes the endpoint at startup; if the vectors do not have the configured size, it keeps serving reads but rejects writes with `503` until the configuration is fixed.

**When memories appear.** Memories are distilled from a file or a conversation in the background, after it is searchable.
The summary and distillation start `MIRABASE_AUTO_SUMMARIZE_DELAY_SECONDS` and `MIRABASE_AUTO_DISTILL_DELAY_SECONDS`
after the write; both are counted from the write.
Writes that arrive while a step waits are folded into one model call. The source stack, the one-machine Compose stack
(`scripts/self-host.sh`) and the hosted service use 10 and 30 seconds, so a conversation's memories appear about
half a minute after it is stored, plus the model's time. The starter uses 0 and 0, because its stand-in model costs
nothing. Without these variables the engine waits 90 and 120 seconds (about two minutes), which suits
an editor that saves every few seconds. A write's status (`GET /v2/versions/{version_id}/status`, or
`processing.wait` in the SDKs) reaches `processed` once distillation has ended.

**When a memory applies.** A memory written without `applies_when` gets its cues from the same model after it is
published (`MIRABASE_AUTO_CUES`, on by default; it starts `MIRABASE_AUTO_CUES_DELAY_SECONDS` after the publish, 15 by
default). Cues the writer gives are kept as they are, and no model is asked. A write's status does not wait for this
step.

Every model and tool sits behind a typed port with built-in adapters (OpenAI-compatible, TEI and others); anything else can be added as a plugin module. See [Providers and plugins](providers.md).

### Reranking

`MIRABASE_RERANK=openai` or `tei` with `MIRABASE_RERANK_URL` for a self-hosted or OpenAI-compatible reranker; `jina` or `dashscope` for those hosted APIs; `none` to turn it off. Without a reranker, results are ordered by fused lexical and dense scores.

### OCR and transcription

Images and audio are recognized by commands that the engine runs in its own environment (inside the container, when you use the image): `MIRABASE_OCR_CMD` and `MIRABASE_WHISPER_CMD`, with `{input}` replaced by the file path. The image ships two, and `setup-models.sh` picks between them. `openai-cli.js` refuses a plain `http://` base URL to a host outside this machine and its private network when it has an API key to send: use `https://` there.

| Command | Works with | Settings |
|---|---|---|
| `node /app/dist/recognition/openai-cli.js ocr {input}` | Any OpenAI-compatible chat endpoint whose model reads images | `MIRABASE_OCR_BASE_URL`, `MIRABASE_OCR_MODEL`, `MIRABASE_OCR_API_KEY`; each defaults to the `LLM_*` value |
| `node /app/dist/recognition/openai-cli.js asr {input}` | Any OpenAI-compatible `/audio/transcriptions` endpoint | `MIRABASE_ASR_BASE_URL`, `MIRABASE_ASR_API_KEY` (default: the `LLM_*` values), `MIRABASE_ASR_MODEL` (default `whisper-1`) |
| `node /app/dist/recognition/dashscope-cli.js ocr {input}` and `asr {input}` | DashScope, Singapore region | `DASHSCOPE_API_KEY` |

The image has ffmpeg and poppler, which these commands use to decode images, split long audio and render PDF pages. Your own command works too: it prints JSON on standard output in the shapes defined in `apps/mirabase-engine/src/adapters/recognition-schemas/`, exits 75 when the provider rate-limits and 65 when the file can never be recognized.

## Processes

| Variable | Purpose |
|---|---|
| `MIRABASE_ROLE` | `all` (default), or a comma-separated subset of `ingest` (write routes), `retriever` (read routes) and `worker` (background jobs). `ingest,retriever` runs the HTTP API without workers. |
| `MIRABASE_WORKERS` | Worker loops for text and indexing jobs, per process (1–16, default 4). Two more groups handle images and audio (`MIRABASE_MEDIA_WORKERS`) and memory and summaries (`MIRABASE_ENRICH_WORKERS`); each defaults to 2, or to 1 when the pool cannot hold 2. The database pool (`MIRABASE_DB_POOL_SIZE`, default 10) must hold the loops of all three groups plus 4; startup fails otherwise. With the default pool of 10 and 4 workers, the media and memory groups start at 1 each; set `MIRABASE_DB_POOL_SIZE` to 12 or more for 2. |
| `MIRABASE_HOST`, `MIRABASE_PORT` | Listen address (default `127.0.0.1:4010`) |
| `MIRABASE_LOG_LEVEL` | `info` by default; logs are JSON and redact secrets |

## Limits

The engine protects itself with per-key request rates, concurrency slots and per-tenant quotas. You set them with the `MIRABASE_DEVELOPER_*` variables; [Environment variables](environment-variables.md) lists each one with its default. The ones you are most likely to change:

| Variable | Default | Limits |
|---|---|---|
| `MIRABASE_DEVELOPER_READ_RPM`, `MIRABASE_DEVELOPER_WRITE_RPM` | 1200, 120 | Requests per minute per key |
| `MIRABASE_DEVELOPER_TENANT_STORAGE_BYTES` | no limit | Stored bytes per tenant |
| `MIRABASE_DEVELOPER_SPACE_STORAGE_BYTES` | no limit | Stored bytes per Space |
| `MIRABASE_DEVELOPER_TENANT_WRITES_PER_MONTH` | no limit | Writes per tenant per calendar month |
| `MIRABASE_DEVELOPER_SPACE_WRITES_PER_MONTH` | no limit | Writes per Space per calendar month |
| `MIRABASE_DEVELOPER_TENANT_SPACES` | 10,000 | Spaces per tenant |

Rate limits are counted per process by default. With `MIRABASE_DEVELOPER_SHARED_LIMITS=on` (the Helm chart's and the AWS template's default), API replicas share them through the database and fall back to per-process counting on a database error.
The four storage and monthly-write quotas have no limit unless you set one (a positive integer; `0` also means no limit), whether the variable is unset or set to `0`; every deployment file in this repository (the starter, `scripts/self-host.sh`, the Helm chart and the AWS template) also sets them to `0` explicitly. Usage is still counted (`GET /v2/usage` reports it), a figure without a limit has no `limit` field, and `GET /v2/limits` leaves that limit out. The other defaults are safety limits for the deployment itself. Every other limit must be a positive integer, and a malformed value stops startup instead of falling back to the default.
