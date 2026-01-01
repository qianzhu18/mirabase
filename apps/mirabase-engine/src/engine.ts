import { CAPABILITY_SWITCH_ENVS } from "./memory/capability-switches.js"
import {
  MEMORY_FORGET_UNUSED_DAYS_ENV, MEMORY_FORGET_UNUSED_ENV, MEMORY_FORGETTING_ENV, MEMORY_STALE_GRACE_ENV,
  MEMORY_TOMBSTONE_RETENTION_ENV,
} from "./memory/forgetting-policy.js"
import { evalTuningConfigKeys, resolveEvalTuning } from "./tuning/eval-tuning.js"
import { sideStageLlmEnv, answerStageLlmEnv } from "./adapters/llm-protocol.js"
import { classifierWithBudget, createCallBudget, extractorWithBudget, insightWithBudget, resolveLlmBackgroundRpm, type CallBudget } from "./adapters/llm-call-budget.js"
import type { AnswerProvider, EventClassifier, FactExtractor, InsightProvider } from "./adapters/llm.js"
import {
  createAnswerProviderFromEnv,
  createEventClassifierFromEnv,
  createFactExtractorFromEnv,
  createInsightProviderFromEnv,
  createNoopFactExtractor,
} from "./adapters/llm.js"
import { createDreamJudgeFromEnv } from "./adapters/dream-judge.js"
import { createTopicNamerFromEnv, NOOP_TOPIC_NAMER, type TopicNamer } from "./adapters/topic-namer.js"
import { KNOWLEDGE_TOPICS_ENV_KEYS, knowledgeTopicsEnabled } from "./developer-api/knowledge-topics-config.js"
import { createContextPlannerFromEnv } from "./adapters/context-planner.js"
import { NOOP_CONTEXT_PLANNER, type ContextPlanner } from "./recall/context-router/planner.js"
import { CONTEXT_ENTRY_SHARE_LIFT_ENV, contextEntryShareLiftEnabled } from "./recall/context-router/entry-share-lift.js"
import { CONTEXT_KNOWLEDGE_ENV, contextKnowledgeEnabled } from "./recall/context-router/knowledge-facts.js"
import { CONTEXT_FEEDBACK_WEIGHTS_ENV, contextFeedbackWeightsEnabled } from "./recall/context-router/feedback-weights.js"
import type { Embedder } from "./adapters/embedding.js"
import { createEmbedderFromEnv } from "./adapters/embedding.js"
import type { EmbedderReadiness } from "./adapters/embedding-probe.js"
import { EMBEDDER_UNPROBED } from "./adapters/embedding-probe.js"
import type { ParserAdapters } from "@mirabase/document-parsing"
import { createParserAdaptersFromEnv } from "./adapters/parsers.js"
import { loadProviderPlugins } from "./adapters/registry/plugins.js"
import { retrievalProfileCatalog } from "./recall/retrieval-profiles.js"
import { LEXICAL_INDEX_ENV, lexicalIndexEnabled } from "./recall/lexical-index-switch.js"
import type { Reranker } from "./adapters/rerank.js"
import { createRerankerFromEnv } from "./adapters/rerank.js"
import type { SnapshotFetcher } from "./adapters/snapshot.js"
import { createSnapshotFetcherFromEnv } from "./adapters/snapshot.js"
import type { RequestMeter } from "./costs/request-meter.js"
import { ANSWER_BUDGET_ENV, ANSWER_DEADLINE_ENV, CONTEXT_DEFAULT_RENDER_ENV, DEVELOPER_ANSWER_PROMPT_ENV, DEVELOPER_LIMIT_ENV_KEYS, developerApiEnabled, memoryDreamD4Enabled, MEMORY_DREAM_D4_ENV, MEMORY_DREAM_D4_RATE_ENV, MEMORY_DREAM_D4_TOKENS_ENV } from "./developer-api/config.js"
import type { Db } from "./db/db.js"
import { planPolicy } from "./hosted-seam/plan-policy.js"
import { openDb } from "./db/db.js"
import { assertSafeTenant, bindDbToScope } from "@mirabase/database"
import type { ExternalObjectStore } from "./entries/external-objects.js"
import { L0Store } from "./entries/l0.js"
import { autoDistillEnabled } from "./ingest/auto-distill-switch.js"
import { FootprintStore } from "./authority/footprint-store.js"
import { createPgProjectionStore } from "./search-projection/pg-projection-store.js"
import { createQdrantCandidateIndex } from "./search-projection/qdrant/candidate-index.js"
import { DISABLED_DENSE_CANDIDATE_INDEX, DISABLED_ENTRY_CENTROID_CANDIDATE_INDEX } from "./search-projection/dense-search-disabled.js"
import type { EntryCentroidCandidateIndex } from "./search-projection/qdrant/centroid-candidate-index.js"
import { createQdrantEntryCentroidIndex } from "./search-projection/qdrant/centroid-candidate-index.js"
import type { EntryCentroidIndex } from "./search-projection/qdrant/centroid-store.js"
import { createQdrantEntryCentroidStore } from "./search-projection/qdrant/centroid-store.js"
import type { QdrantRuntime } from "./search-projection/qdrant/config.js"
import { createQdrantRuntime } from "./search-projection/qdrant/config.js"
import { createQdrantProjectionStore } from "./search-projection/qdrant/projection-store.js"
import {
  createPgCandidateIndex,
  createPgEntryCentroidCandidateIndex,
  PG_DENSE_SEARCH_ENV,
  pgDenseSearchEnabled,
  resolvePgDenseMaxPoints,
} from "./search-projection/pg-candidate-index.js"
import type { DenseCandidateIndex, SearchIndex } from "./search-projection/search-index.js"
import type { ProviderCallRecorder } from "./observability/provider-calls.js"
import { NOOP_DREAM_JUDGE, type DreamJudge } from "./dreaming/d4-judge.js"
import { createAccountMemoryFingerprint, type AccountMemoryFingerprint } from "./memory-store/fingerprint.js"
import { createChangeFeed, type ChangeFeed } from "./change-feed/feed.js"
import { createWebhookRuntime, type WebhookRuntime } from "./webhooks/runtime.js"

export type Engine = {
  /** Server-keyed forgotten-memory matching; the key stays inside this closure. */
  readonly accountMemoryFingerprint: AccountMemoryFingerprint
  /** Change feed port. When the switch is off `db` is not wrapped and nothing is written. */
  readonly changeFeed: ChangeFeed
  /**
   * Webhook encryption, parsing and outbound port. Used only by the developer API; when the switch is off `secrets` is
   * undefined and nothing is sent.
   */
  readonly webhooks: WebhookRuntime
  readonly db: Db
  readonly l0: L0Store
  /**
   * External object store (originals uploaded directly). Optional: local and single-node deployments have no external
   * captures. Meeting an external capture without it is a 503 (`requireExternalObjects` in `external-objects.ts`), not
   * a silent skip.
   *
   * An explicit `undefined` is allowed because `asExternalObjectStore()` returns undefined for a deployment without an
   * object store.
   */
  readonly objects?: ExternalObjectStore | undefined
  readonly parsers: ParserAdapters
  readonly embedder: Embedder
  // Embedding dimension result of the startup probe. Defaults to unprobed: the probe makes a network request, so only
  // server.ts runs it and passes the result in as an override.
  readonly embedderReadiness: EmbedderReadiness
  readonly reranker: Reranker
  readonly answerer: AnswerProvider
  /**
   * Content classifier. Assembled on the engine because automatic classification after publish runs in a worker without
   * request context, and `engine.env` holds no credentials. Tests can inject a fake.
   */
  readonly classifier: EventClassifier
  /**
   * Whole-document summary generator for the `summarize` stage. Assembled on the engine for the same reason as
   * `classifier`.
   */
  readonly summarizer: InsightProvider
  /**
   * Memory distiller for the `distill` stage: the fact extractor also used by manual consolidation
   * (`runtime/knowledge-lifecycle.ts`), reading the same `LLM_*` settings as `classifier`. Assembled on the engine for
   * the same reason as `classifier`.
   */
  readonly distiller: FactExtractor
  /**
   * Model judge for dreaming stage D4, on the same `LLM_*` endpoint. The model-backed implementation is installed only
   * when the developer API, dreaming and D4 switches are all on; otherwise it is a no-op that opens no session and
   * sends no request.
   */
  readonly dreamJudge: DreamJudge
  /**
   * Topic naming of the knowledge layer (`knowledge/topics/`), on the same `LLM_*` endpoint. Model-backed only when the
   * developer API and `MIRABASE_KNOWLEDGE_TOPICS` are both on; otherwise a no-op that opens no session.
   */
  readonly topicNamer: TopicNamer
  /**
   * Planner of the context compiler (`recall/context-router/planner.ts`): the `standard` and `deep` tiers of
   * `/v2/retrieval/context` and `answer` ask the model once before retrieval. Model-backed only on the developer API;
   * elsewhere it is a no-op that sends no request.
   */
  readonly contextPlanner: ContextPlanner
  /**
   * Recorder for the ledger of external model calls (`observability/provider-calls.ts`, migration 0071). Optional: only
   * `server.ts` installs one that writes to the database. It is injected into every adapter assembled from env;
   * adapters assembled elsewhere get the same one through `providerTelemetry(engine)`.
   */
  readonly providerCalls?: ProviderCallRecorder | undefined
  /**
   * Developer API request counts by hour, route and key (`costs/request-meter.ts`, migration 0119). Optional: only
   * `server.ts` installs one that writes to the database.
   */
  readonly requestMeter?: RequestMeter | undefined
  readonly snapshotter: SnapshotFetcher
  readonly footprints: FootprintStore
  /**
   * Write port of the projection. Optional: a deployment without an external index writes no projection.
   */
  readonly searchIndex?: SearchIndex
  /**
   * Write port for entry/version centroids. Assembled only with the `qdrant` projection store; the `pg` store has no
   * centroid form. `applyProjectionJob` (`search-projection/worker.ts`) applies chunks and centroids in the same
   * "projection" job with one `projectionVersion`.
   */
  readonly entryCentroidIndex?: EntryCentroidIndex
  /**
   * Set when the projection stores come from `MIRABASE_SEARCH_PROJECTION_STORE=off` or `pg` (not from overrides): which
   * stores this deployment has by design. `off` has none and `pg` has no centroid store, so a physical purge or tenant
   * deletion skips them instead of failing with 503 `projection_store_unavailable`. Absent (`qdrant`, or
   * stores passed in), both stores are required and a missing one fails closed.
   */
  readonly projectionStoreKind?: "off" | "pg"
  /**
   * Read port for dense chunk candidates: Qdrant with `MIRABASE_SEARCH_PROJECTION_STORE=qdrant`, exact search with `pg`
   * and `MIRABASE_PG_DENSE_SEARCH=on`, and, on the developer API, the empty `DISABLED_DENSE_CANDIDATE_INDEX` for the
   * other, text-only configurations (`search-projection/dense-search-disabled.ts`). Absent otherwise: then
   * `vectorBranch` in `recall-candidates.ts` throws `DenseCandidateIndexUnavailableError`; `recall.ts` catches it,
   * degrades to full-text search only and counts `mirabase_recall_degraded_total`. It does not return a 5xx.
   */
  readonly candidateIndex?: DenseCandidateIndex
  /**
   * Read port for entry/version centroid candidates. Same assembly rule and degradation as `candidateIndex`. Shared by
   * `entryVectorBranch` in `recall-candidates.ts` and the supersede detection in `ingest/stage-relate.ts`; both
   * re-check the candidates against the database.
   */
  readonly entryCentroidCandidateIndex?: EntryCentroidCandidateIndex
  /**
   * Where the engine stores the originals it writes itself (content, url, record, event).
   *
   * An explicit mode, not "use the object store if one is configured": with a mistyped credential, captures would
   * silently land on the container's local disk and be lost on rebuild. Choosing `object` without an object store fails
   * at startup.
   *
   * Files uploaded directly by users (kind `object`) are not affected.
   */
  readonly captureOriginStore: CaptureOriginStore
  readonly tenant: string
  // Only the settings read at retrieval time (see `engineConfigEnv`). Kept so that per-call settings come from the
  // injected env and not from process.env.
  readonly env: EnvMap
}

export type CaptureOriginStore = "l0" | "object"

const CAPTURE_ORIGIN_STORES: readonly CaptureOriginStore[] = ["l0", "object"]

/**
 * Parses `MIRABASE_CAPTURE_ORIGIN_STORE`. Defaults to `l0`, the existing behavior, so an upgrade does not reroute the
 * write path. An invalid value throws and lists the valid ones.
 */
export function resolveCaptureOriginStore(env: EnvMap): CaptureOriginStore {
  const raw = env["MIRABASE_CAPTURE_ORIGIN_STORE"]?.trim()
  if (raw === undefined || raw === "") return "l0"
  const found = CAPTURE_ORIGIN_STORES.find((value) => value === raw)
  if (found === undefined) {
    throw new Error(
      `MIRABASE_CAPTURE_ORIGIN_STORE=${raw} is invalid; expected ${CAPTURE_ORIGIN_STORES.join(" / ")} (default l0)`,
    )
  }
  return found
}

/**
 * Which backend the projection write path uses: `off` (default), `pg` or `qdrant`. `on` is a legacy alias for `pg`. An
 * invalid value throws and lists the valid ones.
 */
export type SearchProjectionStore = "off" | "pg" | "qdrant"

export function resolveSearchProjectionStore(env: EnvMap): SearchProjectionStore {
  const raw = env["MIRABASE_SEARCH_PROJECTION_STORE"]?.trim()
  if (raw === undefined || raw === "" || raw === "off") return "off"
  if (raw === "on" || raw === "pg") return "pg"
  if (raw === "qdrant") return "qdrant"
  throw new Error(
    `MIRABASE_SEARCH_PROJECTION_STORE=${raw} is invalid; expected off, pg or qdrant (on is a legacy alias of pg; unset means off)`,
  )
}

/**
 * The read ports follow the same switch as the write path: with `MIRABASE_SEARCH_PROJECTION_STORE=qdrant`,
 * `candidateIndex` and `entryCentroidCandidateIndex` are assembled together with `searchIndex` and
 * `entryCentroidIndex`; with `off` or `pg` both are, on the developer API, the empty ports of `dense-search-disabled.ts`,
 * so recall is full-text search only by configuration, without the error log and degraded count of a missing port; with
 * the developer API off they stay `undefined` and recall counts the degradation. The one exception is opt-in:
 * `MIRABASE_PG_DENSE_SEARCH=on` with the `pg` store wires `candidateIndex` to exact search over the built-in
 * projection table and `entryCentroidCandidateIndex` to exact search over `doc_embeddings` (`pg-candidate-index.ts`).
 *
 * The factory functions throw when `qdrant` is chosen without a runtime and never fall back to another implementation:
 * that state is a bug in `createEngine`, not a supported configuration.
 */
function createProjectionStore(
  choice: SearchProjectionStore,
  db: Db,
  qdrant: QdrantRuntime | undefined,
): SearchIndex | undefined {
  switch (choice) {
    case "off":
      return undefined
    case "pg":
      return createPgProjectionStore(db)
    case "qdrant":
      if (qdrant === undefined) throw new TypeError("the qdrant projection backend is selected but there is no Qdrant runtime")
      return createQdrantProjectionStore({ ...qdrant, db })
    default: {
      const unreachable: never = choice
      return unreachable
    }
  }
}

/**
 * Returns `undefined` for `pg` and `off`; see `Engine.entryCentroidIndex`.
 */
function createEntryCentroidIndex(
  choice: SearchProjectionStore,
  db: Db,
  qdrant: QdrantRuntime | undefined,
): EntryCentroidIndex | undefined {
  if (choice !== "qdrant") return undefined
  if (qdrant === undefined) throw new TypeError("the qdrant projection backend is selected but there is no Qdrant runtime")
  return createQdrantEntryCentroidStore({
    transport: qdrant.transport, collection: qdrant.centroidCollection, db, developerFilters: qdrant.developerFilters,
    dimensions: qdrant.dimensions,
  })
}

function createCandidateIndex(
  choice: SearchProjectionStore,
  db: Db,
  qdrant: QdrantRuntime | undefined,
  env: EnvMap,
): DenseCandidateIndex | undefined {
  // The switch is validated whatever the store, so a typo fails at startup rather than reading as "off".
  const pgDense = pgDenseSearchEnabled(env)
  const pgDenseMaxPoints = resolvePgDenseMaxPoints(env)
  if (pgDense && choice !== "pg") {
    throw new Error(
      `${PG_DENSE_SEARCH_ENV}=on reads the built-in projection table and needs MIRABASE_SEARCH_PROJECTION_STORE=pg (it is ${choice})`,
    )
  }
  // Opt-in exact search over the built-in projection (`pg-candidate-index.ts`): PostgreSQL only, bounded scale.
  if (pgDense) return createPgCandidateIndex({ db, maxPoints: pgDenseMaxPoints })
  // `off`, and `pg` without the switch: on the developer API a documented text-only configuration, not an outage
  // (`dense-search-disabled.ts`). With the developer API off the port stays absent and recall counts `not_configured`.
  if (choice !== "qdrant") return developerApiEnabled(env) ? DISABLED_DENSE_CANDIDATE_INDEX : undefined
  if (qdrant === undefined) throw new TypeError("the qdrant projection backend is selected but there is no Qdrant runtime")
  return createQdrantCandidateIndex({ ...qdrant, db })
}

function createEntryCentroidCandidateIndex(
  choice: SearchProjectionStore,
  db: Db,
  qdrant: QdrantRuntime | undefined,
  env: EnvMap,
): EntryCentroidCandidateIndex | undefined {
  // Same opt-in as `createCandidateIndex`, which has already validated the combination.
  if (choice === "pg" && pgDenseSearchEnabled(env)) {
    return createPgEntryCentroidCandidateIndex({ db, maxPoints: resolvePgDenseMaxPoints(env) })
  }
  if (choice !== "qdrant") return developerApiEnabled(env) ? DISABLED_ENTRY_CENTROID_CANDIDATE_INDEX : undefined
  if (qdrant === undefined) throw new TypeError("the qdrant projection backend is selected but there is no Qdrant runtime")
  return createQdrantEntryCentroidIndex({ transport: qdrant.transport, collection: qdrant.centroidCollection, db })
}

export type EngineOverrides = Partial<Omit<Engine, "db" | "l0" | "footprints">>

/**
 * `bindDbToTenant` binds a `Db` to a tenant: every SQL statement sent through it runs in that tenant's scope, which is
 * what RLS (migration 0031) relies on.
 *
 * The unit of tenancy is the Engine: `Engine.tenant` also takes effect in the database, so a missing tenant condition
 * in a WHERE clause is not a cross-tenant read.
 *
 * An existing scope takes precedence, because it is more specific than the engine's default tenant:
 * - a worker runs a job in the scope of `job.tenant` (one engine process serves all tenants);
 * - a cloud request is narrowed to `auth.tenant_id` once the JWT is verified;
 * - migrations and background full-table scans declare "all tenants" explicitly.
 */
export function providerTelemetry(engine: Pick<Engine, "providerCalls">): { readonly recorder?: ProviderCallRecorder } {
  return engine.providerCalls === undefined ? {} : { recorder: engine.providerCalls }
}

/**
 * The tenant a process binds its `db` to when `MIRABASE_TENANT` is unset. On a multi-tenant server no content belongs
 * to it, which is the point: a statement that declared no scope falls back to this binding and sees nothing. A real
 * tenant with this name would be what every such statement reads and writes, so no tenant may be opened under it
 * (`ops/developer-tenant.ts`).
 */
export const PROCESS_FALLBACK_TENANT = "tenant_local"

export function bindDbToTenant(db: Db, tenant: string): Db {
  return bindDbToScope(db, { kind: "tenant", tenant: assertSafeTenant(tenant) })
}

/**
 * Returns a view of the engine for another tenant. Do not use `{ ...engine, tenant }`: `db` would stay bound to the old
 * tenant, so the application and RLS would disagree and reads would miss rows just written.
 *
 * Scope rules of the view's `db`: no scope declared → the view's tenant. Made inside `runAcrossAllTenants` (a scan
 * handing a row to a per-tenant helper) → the view's tenant while that scope is the current one. A tenant declared
 * (`runInTenantScope`, a request), or an all-tenants scope declared after the view was made (a deliberate cross-tenant
 * read) → the declared scope, unchanged.
 */
export function withEngineTenant(engine: Engine, tenant: string): Engine {
  // A tenant view made inside an all-tenants scope narrows that scope instead of yielding to it: a helper that a
  // cross-tenant scan hands this view to runs under row-level security for that tenant, not with it switched off.
  const db = bindDbToScope(engine.db, { kind: "tenant", tenant: assertSafeTenant(tenant) }, { narrowsAllTenants: true })
  // `footprints` captures `db` at construction, so it must be rebuilt; otherwise it writes as the old tenant and fails
  // the RLS WITH CHECK. Every member that holds a `db` must be replaced here: the four projection and candidate ports
  // too, or inside a cross-tenant scan they would run with row-level security off, and outside any scope
  // as the process's default tenant.
  return {
    ...engine, tenant, db, footprints: new FootprintStore(db),
    ...(engine.searchIndex?.withDb === undefined ? {} : { searchIndex: engine.searchIndex.withDb(db) }),
    ...(engine.entryCentroidIndex?.withDb === undefined ? {} : { entryCentroidIndex: engine.entryCentroidIndex.withDb(db) }),
    ...(engine.candidateIndex?.withDb === undefined ? {} : { candidateIndex: engine.candidateIndex.withDb(db) }),
    ...(engine.entryCentroidCandidateIndex?.withDb === undefined ? {} : { entryCentroidCandidateIndex: engine.entryCentroidCandidateIndex.withDb(db) }),
  }
}

type EnvMap = Record<string, string | undefined>

// The Engine is passed to the worker pool, every job and every route, so its env is readable everywhere. It holds no
// credentials: adapters resolve their keys into closures in `createEngine`.
//
// The allowlist names each key and does not match the `MIRABASE_` prefix. A prefix allowlist fails open for new
// variables: several credentials carry the prefix (MIRABASE_API_KEY, MIRABASE_EMBED_API_KEY, MIRABASE_SECRET), and
// MIRABASE_STORAGE_ROOT leaks a path.
//
// A named allowlist fails closed: a new retrieval-time setting must be added here to be visible.
const CONFIG_KEYS = [
  // Worker parsing must use the same explicit flag as upload validation.
  "MIRABASE_LEGACY_OFFICE_ENABLED",
  "MIRABASE_UPLOAD_ALLOW_VIDEO_MEDIA_TYPE",
  // The upload check and the read of originals must use the same limit as the object store, or a large file is accepted
  // but cannot be read back.
  "MIRABASE_OBJECT_STORE_MAX_BYTES",
  "MIRABASE_DEVELOPER_API",
  // Dreaming switch. Depends on the previous one; `memoryDreamingEnabled` reads both.
  "MIRABASE_MEMORY_DREAMING",
  // Knowledge topics switch and naming rate (`developer-api/knowledge-topics-config.ts`); depend on the developer API.
  ...KNOWLEDGE_TOPICS_ENV_KEYS,
  // Read-only memory views (`developer-api/memory-graph-config.ts`): relations between memories, and the profile.
  "MIRABASE_MEMORY_LINKING",
  "MIRABASE_MEMORY_PROFILE",
  // Knowledge layer, phase 1 (`developer-api/knowledge-map-config.ts`): map, items, evidence, aggregate, INDEX.md.
  "MIRABASE_KNOWLEDGE_MAP",
  // Provider and model names in the source dossier (`developer-api/dossier-config.ts`); off by default.
  "MIRABASE_DOSSIER_PROVIDER_NAMES",
  // The experience layer, phase 0 (`developer-api/experience-config.ts`): task records and the `/.mirabase/tasks/` prefix.
  "MIRABASE_EXPERIENCE",
  "MIRABASE_MEMORY_EVIDENCE",
  // Forgetting policy of the memory lifecycle sweep (`memory/forgetting.ts`).
  MEMORY_FORGETTING_ENV,
  MEMORY_STALE_GRACE_ENV,
  MEMORY_TOMBSTONE_RETENTION_ENV,
  MEMORY_FORGET_UNUSED_ENV,
  MEMORY_FORGET_UNUSED_DAYS_ENV,
  // Memory capability switches (time anchors, fresh tail, standing context, directives, secret masking;
  // `memory/capability-switches.ts`).
  ...CAPABILITY_SWITCH_ENVS,
  // Read per request through `engine.env`: the answer prompt (`developerAnswerPrompt`) and what a context request
  // without `render` gets (`contextDefaultRender`). Without these lines a deployment's value would be dropped silently.
  DEVELOPER_ANSWER_PROMPT_ENV,
  ANSWER_DEADLINE_ENV,
  ANSWER_BUDGET_ENV,
  CONTEXT_DEFAULT_RENDER_ENV,
  // Tenant feedback weights for the context pack (`recall/context-router/feedback-weights.ts`, off by default).
  CONTEXT_FEEDBACK_WEIGHTS_ENV,
  // Retries packing the context pack without the per-entry share when it does not fit
  // (`recall/context-router/entry-share-lift.ts`, off by default).
  CONTEXT_ENTRY_SHARE_LIFT_ENV,
  // Knowledge items in the context pack (`recall/context-router/knowledge-facts.ts`); acts only with the knowledge map.
  CONTEXT_KNOWLEDGE_ENV,
  // `Deployment` dimension of the metrics: the operator queue view must report the same value the workers emit
  // (`jobs/queue-metrics.ts`).
  "MIRABASE_METRICS_DEPLOYMENT",
  "MIRABASE_DEVELOPER_REQUEST_LOG_RETENTION_DAYS",
  "MIRABASE_DEVELOPER_REQUEST_LOG_TENANT_DAILY_ROWS",
  "MIRABASE_DEVELOPER_TRACE_QUERY_RETENTION_DAYS",
  "MIRABASE_DEVELOPER_FORGOTTEN_RETENTION_DAYS",
  MEMORY_DREAM_D4_ENV,
  MEMORY_DREAM_D4_TOKENS_ENV,
  MEMORY_DREAM_D4_RATE_ENV,
  ...DEVELOPER_LIMIT_ENV_KEYS,
  // Prepaid token switch (`developer-api/billing/`), read through `resolveDeveloperLimits`. The payment provider
  // secrets are read only at startup and are not listed here.
  "MIRABASE_DEVELOPER_BILLING",
  // MCP OAuth switch; tenant deletion checks `mcpOAuthEnabled` to decide whether to clear its tables.
  "MIRABASE_MCP_OAUTH",
  "MIRABASE_RERANK_MIN_SCORE",
  "MIRABASE_RERANK_RETURN",
  // Speed switches: per-request phase timings in a `Server-Timing` header (`observability/request-phases.ts`).
  "MIRABASE_SERVER_TIMING",
  // `PUT files` in one transaction with the original stored in parallel (`cloud-api/file-write.ts`, off unless `on`).
  "MIRABASE_DEVELOPER_WRITE_SINGLE_PASS",
  // Recently changed files the context `changes` source nominates (`recall/context-router/sources.ts`).
  "MIRABASE_CONTEXT_RECENT_CHANGES",
  // Whether the answer uses only qualified items of the evidence ledger. On by default; "off" is the control arm for
  // ablation.
  "MIRABASE_ANSWER_LEDGER",
  "MIRABASE_ANSWER_TIMEZONE",
  // Maximum wait for an answer slot (`cloud-api/resources/answer-lease-wait.ts`, default 10 s on the `/v1` route and 20 s on
  // the developer API, 0 = no queueing). Must be
  // listed here: the answer route reads it through `engine.env`.
  "MIRABASE_ANSWER_LEASE_WAIT_MS",
  // Capacity settings of the recall funnel. Unset values fall back to the built-in widths (`resolveFunnelWidth` in
  // recall.ts).
  "MIRABASE_CANDIDATES_PER_BRANCH",
  "MIRABASE_RERANK_POOL",
  "MIRABASE_TOP_K",
  "MIRABASE_ANSWER_CONTEXTS",
  // Per-entry limit for diversification. Unset uses the profile's planned value.
  "MIRABASE_MAX_CHUNKS_PER_ENTRY",
  // Switch for representation profiles by source type; unset or invalid means off. When on, knowledge recall uses the
  // atomic fact index and episodes serve as navigation context.
  "MIRABASE_SOURCE_PROFILES",
  "MIRABASE_AUTO_CLASSIFY",
  "MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS",
  "MIRABASE_AUTO_SUMMARIZE",
  "MIRABASE_AUTO_SUMMARIZE_DELAY_SECONDS",
  "MIRABASE_SUMMARIZE_CONCURRENCY",
  // Switch and coalescing window for generating the "applies when" cues of memories whose writer gave none (default on,
  // 15 s); parsed in `ingest/stage-cue.ts`. The model is the one configured for distillation.
  "MIRABASE_AUTO_CUES",
  "MIRABASE_AUTO_CUES_DELAY_SECONDS",
  // Switch, coalescing window and cost limits for automatic distillation after publish (default on, 120 s, 2 concurrent
  // globally, 120 per tenant per hour); parsed in `ingest/stage-distill.ts`.
  "MIRABASE_AUTO_DISTILL",
  "MIRABASE_AUTO_DISTILL_DELAY_SECONDS",
  "MIRABASE_DISTILL_CONCURRENCY",
  "MIRABASE_DISTILL_TENANT_RATE_PER_HOUR",
  "MIRABASE_DISTILL_PAID_RATE_PER_HOUR",
  // Windows one developer-API distillation may send (`ingest/distill-window-limit.ts`).
  "MIRABASE_DEVELOPER_DISTILL_WINDOWS",
  "MIRABASE_DEVELOPER_FILE_MEMORY",
  "MIRABASE_LLM_BACKGROUND_RPM",
  "MIRABASE_DEVELOPER_ROOT_TENANT",
  // Server-side deadline for retrieval on the `/v1` surface (developer API off). Default 5 s; 0 disables it.
  "MIRABASE_LEGACY_RETRIEVAL_DEADLINE_MS",
  "MIRABASE_RETRIEVAL_PROFILES",
  // Switch for reading lexical candidates through the side-table index (migration 0128); off by default.
  LEXICAL_INDEX_ENV,
] as const

export function engineConfigEnv(env: EnvMap): EnvMap {
  const config: EnvMap = {}
  // The variables of the evaluation tuning are named by its provider (`tuning/eval-tuning.ts`; none without one), and
  // the plan policy's are read through `engine.env` like the limits above (`hosted-seam/plan-policy.ts`).
  for (const key of [...CONFIG_KEYS, ...evalTuningConfigKeys(), ...planPolicy().envKeys]) {
    if (key in env) config[key] = env[key]
  }
  return config
}

export async function createEngine(
  options: {
    /**
     * Handle passed to the database driver. Not passed in production, where `MIRABASE_DATABASE_URL` decides the
     * database and passing it throws. Test infrastructure uses it as the stable key of an isolated schema. See
     * `DbDriver` in `db.ts`.
     */
    readonly dataDir?: string
    readonly l0Dir: string
    readonly env?: EnvMap
  },
  overrides: EngineOverrides = {},
): Promise<Engine> {
  const env = options.env ?? process.env
  const accountMemoryFingerprint = overrides.accountMemoryFingerprint ?? createAccountMemoryFingerprint(env)
  autoDistillEnabled(env)
  resolveEvalTuning(env)
  // Self-hosted provider plugins (`MIRABASE_PROVIDER_PLUGINS`) load before any adapter is assembled, so the plugin
  // table is complete when implementations are chosen by name. The retrieval profile configuration is validated here
  // too.
  await loadProviderPlugins(env)
  retrievalProfileCatalog(env)
  lexicalIndexEnabled(env)
  const tenant = overrides.tenant ?? env["MIRABASE_TENANT"]?.trim() ?? PROCESS_FALLBACK_TENANT
  // Validated before the database is opened: choosing the object store without one is a deployment error. Failing on
  // the first capture write would come after the client already received 202.
  const captureOriginStore = overrides.captureOriginStore ?? resolveCaptureOriginStore(env)
  const objects = overrides.objects
  if (captureOriginStore === "object" && objects === undefined) {
    throw new Error(
      "MIRABASE_CAPTURE_ORIGIN_STORE=object requires object storage (MIRABASE_OBJECT_STORE_*), which this process does not have",
    )
  }
  // The projection store is resolved before the database is opened: choosing `qdrant` without a connection string is a
  // deployment error. Write and read ports share this switch.
  const projectionStore = overrides.searchIndex === undefined ? resolveSearchProjectionStore(env) : "off"
  const qdrant = projectionStore === "qdrant" ? createQdrantRuntime(env) : undefined
  // The engine gets a `db` bound to its tenant (see `bindDbToTenant`). An unbound `db` appears only in migrations and
  // test infrastructure, which declare their scope explicitly.
  const changeFeed = createChangeFeed(env)
  const db = bindDbToTenant(changeFeed.instrument(await openDb(options.dataDir)), tenant)
  const snapshotter = overrides.snapshotter ?? createSnapshotFetcherFromEnv(env)
  // Projection write path, off by default: the deployment decides whether to pay for a second copy of the vectors or an
  // extra service. Once installed, publish enqueues projection jobs (see stage-publish).
  const searchIndex = overrides.searchIndex ?? createProjectionStore(projectionStore, db, qdrant)
  // The centroid write port and both read ports follow the same switch. Overrides take precedence, as for
  // `searchIndex`.
  const entryCentroidIndex = overrides.entryCentroidIndex ?? createEntryCentroidIndex(projectionStore, db, qdrant)
  const candidateIndex = overrides.candidateIndex ?? createCandidateIndex(projectionStore, db, qdrant, env)
  const entryCentroidCandidateIndex =
    overrides.entryCentroidCandidateIndex ?? createEntryCentroidCandidateIndex(projectionStore, db, qdrant, env)
  const providerCalls = overrides.providerCalls
  const telemetry = providerTelemetry({ providerCalls })
  // Background model calls (classify, summarize, distill) share one per-minute budget (`adapters/llm-call-budget.ts`),
  // applied only to adapters assembled from env. Side stages use `sideStageLlmEnv`, which can turn off thinking and cap
  // output; answering still uses `env`.
  const sideEnv = sideStageLlmEnv(env)
  const llmRpm = resolveLlmBackgroundRpm(env)
  const llmBudget = llmRpm === undefined ? undefined : createCallBudget(llmRpm)
  if (developerApiEnabled(env)) contextFeedbackWeightsEnabled(env)
  if (developerApiEnabled(env)) contextEntryShareLiftEnabled(env)
  if (developerApiEnabled(env)) contextKnowledgeEnabled(env)
  const budgeted = <T extends { readonly configured?: boolean }>(inner: T, wrap: (inner: T, budget: CallBudget) => T): T =>
    llmBudget === undefined || inner.configured === false ? inner : wrap(inner, llmBudget)
  return {
    accountMemoryFingerprint,
    changeFeed,
    webhooks: overrides.webhooks ?? createWebhookRuntime(env),
    db,
    l0: new L0Store(options.l0Dir),
    parsers:
      overrides.parsers ??
      createParserAdaptersFromEnv(env, {
        fetchHtml: (url, signal) => snapshotter.fetchPageHtml(url, signal),
        ...telemetry,
      }),
    embedder: overrides.embedder ?? createEmbedderFromEnv(env, telemetry),
    embedderReadiness: overrides.embedderReadiness ?? EMBEDDER_UNPROBED,
    reranker: overrides.reranker ?? createRerankerFromEnv(env, telemetry),
    // On the developer API the answer gets its own thinking bound and output cap when it inherits `LLM_*`
    // (`answerStageLlmEnv`); answers with the developer API off are unchanged.
    answerer: overrides.answerer ?? createAnswerProviderFromEnv(answerStageLlmEnv(env, { developer: developerApiEnabled(env) }), telemetry),
    classifier: overrides.classifier ?? budgeted(createEventClassifierFromEnv(sideEnv, telemetry), classifierWithBudget),
    summarizer: overrides.summarizer ?? budgeted(createInsightProviderFromEnv(sideEnv, { ...telemetry, stage: "summarize" }), insightWithBudget),
    // The distiller and the classifier are two prompts on the same `LLM_*` endpoint. A host that injects its own
    // classifier takes over model assembly, so the engine does not build a distiller from env behind it; such a host
    // must inject `distiller` as well.
    distiller: overrides.distiller
      ?? (overrides.classifier === undefined
        ? budgeted(createFactExtractorFromEnv(sideEnv, { ...telemetry, stage: "distill" }), extractorWithBudget)
        : createNoopFactExtractor()),
    dreamJudge: overrides.dreamJudge
      ?? (memoryDreamD4Enabled(env) ? createDreamJudgeFromEnv(env, telemetry) : NOOP_DREAM_JUDGE),
    topicNamer: overrides.topicNamer
      ?? (knowledgeTopicsEnabled(env) ? createTopicNamerFromEnv(env, telemetry) : NOOP_TOPIC_NAMER),
    contextPlanner: overrides.contextPlanner
      ?? (developerApiEnabled(env) ? createContextPlannerFromEnv(env, telemetry) : NOOP_CONTEXT_PLANNER),
    ...(providerCalls === undefined ? {} : { providerCalls }),
    ...(overrides.requestMeter === undefined ? {} : { requestMeter: overrides.requestMeter }),
    snapshotter,
    footprints: new FootprintStore(db),
    captureOriginStore,
    ...(searchIndex === undefined ? {} : { searchIndex }),
    ...(entryCentroidIndex === undefined ? {} : { entryCentroidIndex }),
    ...(overrides.searchIndex === undefined && overrides.entryCentroidIndex === undefined && (projectionStore === "off" || projectionStore === "pg")
      ? { projectionStoreKind: projectionStore } : {}),
    ...(candidateIndex === undefined ? {} : { candidateIndex }),
    ...(entryCentroidCandidateIndex === undefined ? {} : { entryCentroidCandidateIndex }),
    ...(objects === undefined ? {} : { objects }),
    tenant,
    // The filter is applied outside `??` so an override is filtered too: credentials cannot bypass it.
    env: engineConfigEnv(overrides.env ?? env),
  }
}
