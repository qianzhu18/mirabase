import { warnDiarizationConfiguration } from "./bootstrap/asr.js"
import { resolve } from "node:path"
import { serve } from "@hono/node-server"
import { guardRawPath } from "./security/raw-path-guard.js"
import { refuseOversizedBodiesEarly } from "./security/early-body-limit.js"
import { answerMalformedRequests } from "./security/malformed-request.js"
import { FILE_PUT_MAX_BYTES } from "./cloud-api/file-write.js"

import { createEmbedderFromEnv } from "./adapters/embedding.js"
import { embedderReadinessProblem, probeEmbedderDimension } from "./adapters/embedding-probe.js"
import type { Hono } from "hono"

import type { AppContext, EnvMap, ReadinessProbe } from "./app-shell.js"
import type { CloudApiOptions } from "./cloud-api/options.js"
import type { Engine } from "./engine.js"
import {
  asExternalObjectStore,
  createObjectStoreFromEnv,
} from "./object-store/index.js"
import { resolveCloudRuntime } from "./cloud-api/runtime-config.js"
import { JOB_NOTIFY_URL_ENV, describePgTarget, resolveJobNotifyPgConfig, resolveRuntimePgConfig } from "./db/db-config.js"
import { closeWithinBudget } from "./db/close-within-budget.js"
import { connectPgNotificationConnection } from "./db/db-pg.js"
import { createEngine } from "./engine.js"
import { backfillSemanticKernel } from "./consolidation/semantic-kernel.js"
import { reembedStaleEmbeddings } from "./ingest.js"
import { reclaimExpiredJobs, reconcileNotConfiguredVersions } from "./jobs/fencing.js"
import { requeueStuckDeletions } from "./lifecycle/deletion-reconcile.js"
import { installTimestampedLogging } from "./ops/log-timestamps.js"
import { coreMigrationHead } from "./migrations/registry.js"
import { log } from "./observability/logger.js"
import { denseSearchDisabled } from "./search-projection/dense-search-disabled.js"
import { startCostAlertDispatch } from "./bootstrap/cost-alerts.js"
import { attachModelBudgetGate } from "./bootstrap/model-budget.js"
import { queueOperatorNotifier, startQueueMetrics } from "./bootstrap/queue-operations.js"
import { resolveRuntimeMetricsConfig, startRuntimeMetrics } from "./observability/runtime-metrics.js"
import { resolveQueueMetricsConfig } from "./jobs/queue-metrics.js"
import { resolveRequestMetricsConfig, startRequestMetrics } from "./observability/request-latency.js"
import { sweepExpiredCostAlerts } from "./costs/alert-dispatch.js"
import { createRequestMeter, sweepExpiredRequestUsage } from "./costs/request-meter.js"
import { checkReadiness, createReadinessDatabaseCache, type ReadinessReport } from "./bootstrap/readiness.js"
import { resolveLaneWorkerCounts, resolveTenantRunningCap, resolveWorkerCount, resolveWorkerDrainMs, startWorkerPool } from "./jobs/worker-pool.js"
import { extractionLimitsFromEnv, extractionPool } from "./adapters/extraction.js"
import { closeUpstreamConnections, resolveUpstreamConnectionConfig } from "./adapters/upstream-connections.js"
import {
  processExpiredUploadsForWorker,
  resolveOrphanUploadCleanupConfig,
} from "./cloud-api/resources/upload-orphan-cleanup.js"
import {
  resolveIdempotencySweepConfig,
  sweepExpiredIdempotencyForWorker,
} from "./requests/idempotency-sweep.js"
import {
  PROJECTION_PENDING_AGE_REFRESH_MS,
  PROJECTION_RECONCILE_INTERVAL_SECONDS_ENV,
  refreshPendingAgeGauge,
  resolveProjectionReconcileConfig,
  runProjectionReconcileSweep,
} from "./search-projection/reconcile-schedule.js"
import {
  requeueStuckProjectionWork,
  resolveProjectionPendingRequeueConfig,
} from "./search-projection/pending-requeue.js"
import { startChangeFeedWakeups } from "./change-feed/listener.js"
import { JOB_READY_CHANNEL, startJobReadyListener } from "./jobs/wakeup-channel.js"
import { wakeIdleWorkers } from "./jobs/wakeup.js"
import { backfillLegacyLineage, resolveLegacyLineageBackfill } from "./processing/lineage-backfill.js"
import {
  mergeProcessorSecrets,
  readProcessorSecrets,
  resolveStorageLayout,
} from "./bootstrap/runtime-boundary.js"
import { describeEngineRoles, resolveEngineRoles } from "./bootstrap/runtime-role.js"
import { httpServerOptions } from "./bootstrap/server-timeouts.js"
import {
  createProviderCallEventRecorder,
  PROVIDER_CALL_RETENTION_DAYS,
  sweepExpiredProviderCallEvents,
} from "./lifecycle/provider-call-events.js"
import { sweepExpiredAnswerQuestions } from "./lifecycle/answer-question-log.js"
import { sweepDeveloperRetention } from "./lifecycle/change-event-retention.js"
import { planPolicy } from "./hosted-seam/plan-policy.js"
import { hostedPorts } from "./hosted-seam/ports.js"
import { treeJobWorkerOptions } from "./cloud-api/tree-jobs/index.js"
import { prepareQdrantCollectionsAtStartup } from "./search-projection/qdrant/startup.js"
import { assertCloudStartupConfig } from "./cloud-api/startup-config.js"
import { checkSecretStrength } from "./bootstrap/secret-strength.js"
import { webhookWorkerOptions } from "./cloud-api/webhooks/index.js"
import { dreamingWorkerOptions } from "./dreaming/index.js"
import { knowledgeWorkerOptions } from "./knowledge/index.js"
import { memoryLifecycleWorkerOptions } from "./cloud-api/memory-lifecycle-sweep.js"
import { closeRequestLogSinks } from "./request-logs/sink.js"
import { createProcessShutdown } from "./bootstrap/process-shutdown.js"
import { createHttpDrain, resolveHttpDrainMs, shutdownDrainStep } from "./bootstrap/http-drain.js"
import { resolveListenPort } from "./bootstrap/listen-port.js"
import { configureSharedLimits, createSharedLimitStore, resolveSharedLimitsEnabled } from "./cloud-api/shared-limits.js"
import { developerApiEnabled, developerBillingEnabled, resolveDeveloperLimits } from "./developer-api/config.js"
import { resolveWorkerLanes } from "./jobs/worker-connections.js"

/**
 * How often the retention sweep of the external call ledger runs. The answer question log (migration 0072) is swept on
 * the same timer.
 */
const PROVIDER_CALL_RETENTION_INTERVAL_MS = 60 * 60 * 1000

/** Builds the HTTP app for the process: `createApp` (full engine) or `createDeveloperApp` (developer API only). */
export type ServerAppFactory = (
  engine: Engine,
  env: EnvMap,
  cloudOptions?: CloudApiOptions,
  readinessProbe?: ReadinessProbe,
) => Hono<AppContext>

/**
 * Starts the engine process: configuration, database, workers, HTTP server and shutdown hooks. Moved verbatim from
 * the former top level of `server.ts`; the entry points `server.ts` and `developer-server.ts` differ only in the app
 * factory they pass.
 *
 * `weakSecrets`: what a short or repetitive `MIRABASE_API_KEY` or `MIRABASE_OBJECT_STORE_KEY_SECRET` does
 * (`bootstrap/secret-strength.ts`). The open build's entry refuses to start; every other entry logs a warning.
 */
export async function startEngineServer(
  createAppForServer: ServerAppFactory,
  options: { readonly weakSecrets?: "refuse" | "warn" } = {},
): Promise<void> {
  // Installed first so every later console line carries a timestamp. It covers only console output; structured logs go
  // through observability/logger with their own ISO timestamps and deliberately bypass console.
  installTimestampedLogging()

  const runtimeEnvironment = mergeProcessorSecrets(
    process.env,
    await readProcessorSecrets(process.stdin, process.env),
  )
  const port = resolveListenPort(runtimeEnvironment)
  const hostname = runtimeEnvironment["MIRABASE_HOST"] ?? "127.0.0.1"
  const storage = resolveStorageLayout(
    runtimeEnvironment,
    resolve(import.meta.dirname, "../../../data/mirabase"),
  )

  // Resolved before the engine is created so a configuration error fails at startup, before the database is opened.
  //
  // Roles decide which work this process does (ingest, process, retrieve). Unset means all of them; see
  // runtime-role.ts.
  const roles = resolveEngineRoles(runtimeEnvironment)
  const processesJobs = roles.has("worker")
  assertCloudStartupConfig(runtimeEnvironment, { processesJobs })
  checkSecretStrength(runtimeEnvironment, options.weakSecrets ?? "warn", (hint, variables) => {
    log.warn("startup.weak_secret", { variables: variables.join(","), hint })
  })
  if (processesJobs) warnDiarizationConfiguration(runtimeEnvironment)
  // An invalid `MIRABASE_WORKERS` fails even when this process starts no pool, so the error is not hidden until the
  // next role change.
  const workerCount = resolveWorkerCount(runtimeEnvironment)
  const tenantRunningCap = resolveTenantRunningCap(runtimeEnvironment, workerCount)
  // Plan rules of the claim (running limit, plan pause): only where the build's plan policy has them.
  const freePlanRunningCap = developerApiEnabled(runtimeEnvironment) ? planPolicy().claimRunningCap(resolveDeveloperLimits(runtimeEnvironment)) : undefined
  extractionLimitsFromEnv(process.env)
  // `undefined` means reconciliation is explicitly disabled.
  const projectionReconcileConfig = resolveProjectionReconcileConfig(runtimeEnvironment)
  const projectionPendingRequeueConfig = resolveProjectionPendingRequeueConfig(runtimeEnvironment)
  const queueMetricsConfig = resolveQueueMetricsConfig(runtimeEnvironment)
  const runtimeMetricsConfig = resolveRuntimeMetricsConfig(
    runtimeEnvironment,
    processesJobs && roles.size === 1 ? "worker" : processesJobs ? "all" : "api",
  )
  const requestMetricsConfig = resolveRequestMetricsConfig(runtimeEnvironment)
  const workerDrainMs = resolveWorkerDrainMs(runtimeEnvironment)
  const httpDrainMs = resolveHttpDrainMs(runtimeEnvironment)
  const legacyLineageBackfill = resolveLegacyLineageBackfill(runtimeEnvironment)
  // Developer API rate limits stored in the database (`cloud-api/shared-limits.ts`, migration 0130). Used only when the
  // developer API is on and this process serves requests; off by default.
  const sharedLimitsEnabled = resolveSharedLimitsEnabled(runtimeEnvironment)
    && developerApiEnabled(runtimeEnvironment) && (roles.has("ingest") || roles.has("retriever"))
  const httpDrain = createHttpDrain()
  // Keep-alive to the embedding, rerank, model and vector-index hosts (`adapters/upstream-connections.ts`): a bad value
  // stops the boot here rather than failing the first provider call.
  resolveUpstreamConnectionConfig(runtimeEnvironment)
  // Reads process.env, not runtimeEnvironment: `openDb` cannot receive an injected environment, and the banner must
  // describe the database it actually opens.
  const dbConfig = resolveRuntimePgConfig(process.env)
  // LISTEN belongs to workers only. It is resolved and validated before the engine starts so that an unusable direct
  // URL is found before jobs are claimed. Other replicas do not open the connection.
  const jobNotifyConfig = processesJobs ? resolveJobNotifyPgConfig(runtimeEnvironment) : undefined
  // If the pool is not larger than the worker count, workers hold every connection and the read path and backfills
  // starve: the engine is alive but answers nothing.
  //
  // Checked only when a pool is started, so replicas without the worker role are not forced to a larger pool.
  //
  // Unset counts for the two slow lanes are derived from the pool size (`jobs/worker-connections.ts`); invalid counts
  // fail at startup either way.
  const laneCounts = processesJobs
    ? resolveWorkerLanes(runtimeEnvironment, dbConfig.poolSize, workerCount)
    : resolveLaneWorkerCounts(runtimeEnvironment)

  // The embedding dimension can only be measured, so startup embeds one short text (see adapters/embedding-probe.ts).
  // The probe is an early warning; `assertEmbedDim` on every embedding is the real check, so startup continues if the
  // probe fails.
  //
  // The recorder for the external model call ledger (migration 0071) buffers until the engine exists and is then
  // attached to the database: the probe call must be recorded too.
  const providerCalls = createProviderCallEventRecorder(undefined)
  const requestMeter = createRequestMeter(undefined)
  const embedder = createEmbedderFromEnv(runtimeEnvironment, { recorder: providerCalls })
  const embedderReadiness = await probeEmbedderDimension(embedder)

  // No handle is passed: MIRABASE_DATABASE_URL decides the database. Opening it verifies that the schema matches this
  // code and fails if it is behind (migrations are a separate command, src/migrate.ts).
  //
  // The object store is created first because the engine needs it too: the parse stage fetches directly uploaded
  // originals by `object_ref`, and deletion removes their bytes. `resolveCloudRuntime` below receives the same
  // instance, so routes and workers share one handle.
  //
  // Without cloud configuration this is an UnavailableObjectStore, which answers 503 with what is missing if it is ever
  // called.
  const objectStore = createObjectStoreFromEnv(runtimeEnvironment)

  const engine = await createEngine(
    {
      l0Dir: storage.l0,
      env: runtimeEnvironment,
    },
    { embedder, embedderReadiness, objects: asExternalObjectStore(objectStore), providerCalls, requestMeter },
  )
  providerCalls.attach(engine.db)
  // Developer API free plan: reserves the monthly model quota before each billed model call.
  attachModelBudgetGate(providerCalls, engine.db, runtimeEnvironment)
  requestMeter.attach(engine.db)
  // Creates the collections at startup when the `qdrant` store is selected, so retrieval and relate jobs on a new
  // deployment do not hit a 404 before the first projection (`qdrant/startup.ts`).
  await prepareQdrantCollectionsAtStartup(engine)

  // Multi-tenant cloud surface. Installed only when fully configured; a partial configuration throws, because it would
  // otherwise fail on the first upload after the client already received 202. See cloud-api/runtime-config.ts.
  //
  // Must run after the engine is created (the identity directory shares its pool) and before workers start and the
  // server listens, so a configuration error fails before any request or job is taken.
  const cloud = resolveCloudRuntime(runtimeEnvironment, engine.db, objectStore)
  // A cloud worker refuses to start without the interval and batch settings for reclaiming expired uploads and
  // idempotency responses. Ingest-only and retriever-only replicas do not do this work.
  const orphanUploadCleanupConfig = processesJobs && cloud !== undefined
    ? resolveOrphanUploadCleanupConfig(runtimeEnvironment)
    : undefined
  const idempotencySweepConfig = processesJobs && cloud !== undefined
    ? resolveIdempotencySweepConfig(runtimeEnvironment)
    : undefined

  // Queue maintenance and background backfills belong to the worker role only. They are full-table scans; running one
  // per replica would repeat the same work N times.
  if (processesJobs) {
    await reclaimExpiredJobs(engine.db)
    // Requeues entries stuck in cleanup_pending with no job. Nothing else advances them: reclaim only scans running
    // jobs.
    await requeueStuckDeletions(engine)
    // Corrects versions left in 'processing' whose job is 'not_configured'.
    await reconcileNotConfiguredVersions(engine.db)
  }
  // Warms the extraction threads so the first file does not wait for parsers to load. A failure does not block startup;
  // the first parse starts them again.
  if (processesJobs) void extractionPool().warm().catch((error: unknown) => { log.warn("extraction.warm_failed", {}, error) })
  // Hourly billing sweep for prepaid tokens. Its secrets stay in the process environment and never enter engine.env.
  // `undefined` when disabled.
  const billingSweep = processesJobs ? hostedPorts()?.retention.billingSweepRunner(runtimeEnvironment, queueOperatorNotifier(runtimeEnvironment)) : undefined
  const worker = processesJobs
    ? startWorkerPool(engine, {
        count: workerCount,
        mediaCount: laneCounts.media,
        enrichCount: laneCounts.enrich,
        tenantRunningCap,
        ...(freePlanRunningCap === undefined ? {} : { freePlanRunningCap }),
        // Prepaid tokens on: a free account holding purchased tokens is on the paid tier for these rules.
        ...(freePlanRunningCap !== undefined && developerBillingEnabled(runtimeEnvironment) ? { freePlanPaidTier: true } : {}),
        // Queue watchdog (`jobs/watchdog.ts`): heartbeats, stuck jobs, and failed purges retried with backoff; the
        // operator is notified on final failure.
        queueWatchdog: { notifier: queueOperatorNotifier(runtimeEnvironment) },
        ...treeJobWorkerOptions(engine),
        ...webhookWorkerOptions(engine),
        ...dreamingWorkerOptions(engine),
        ...knowledgeWorkerOptions(engine),
        ...memoryLifecycleWorkerOptions(engine),
        providerCallRetentionIntervalMs: PROVIDER_CALL_RETENTION_INTERVAL_MS,
        sweepProviderCallRetention: async (signal) => {
          const deleted = await sweepExpiredProviderCallEvents(engine.db, { signal })
          if (deleted > 0) log.info("provider_calls.retention_swept", { deleted, retention_days: PROVIDER_CALL_RETENTION_DAYS })
          // Deleting on write covers only tenants that still ask questions; this sweep removes expired questions for
          // the rest.
          const pruned = await sweepExpiredAnswerQuestions(engine.db, { signal })
          if (pruned > 0) log.info("answer_question_log.retention_swept", { deleted: pruned })
          await sweepDeveloperRetention(engine, signal, billingSweep)
          const usage = await sweepExpiredRequestUsage(engine.db, { signal })
          if (usage > 0) log.info("request_usage.retention_swept", { deleted: usage })
          await sweepExpiredCostAlerts(engine.db)
        },
        ...(orphanUploadCleanupConfig === undefined
          ? {}
          : {
              orphanUploadCleanupIntervalMs: orphanUploadCleanupConfig.intervalMs,
              cleanupOrphanUploads: async (signal) => {
                await processExpiredUploadsForWorker(engine, objectStore, {
                  limit: orphanUploadCleanupConfig.batchSize,
                  signal,
                })
              },
              sweepExpiredIdempotency: async (signal) => {
                if (idempotencySweepConfig === undefined) return
                await sweepExpiredIdempotencyForWorker(engine.db, {
                  limit: idempotencySweepConfig.batchSize,
                  signal,
                })
              },
            }),
        // Reconciliation needs an external search index: without one `reconcileSearchProjection` throws
        // SearchIndexUnavailableError on every round.
        ...(projectionReconcileConfig === undefined || engine.searchIndex === undefined
          ? {}
          : {
              projectionReconcileIntervalMs: projectionReconcileConfig.intervalMs,
              reconcileProjection: async (signal) => {
                await runProjectionReconcileSweep(engine, {
                  intervalMs: projectionReconcileConfig.intervalMs,
                  signal,
                })
              },
              // The pending age has its own short timer: it is an alert signal, while reconciliation runs hourly and
              // needs the cluster lease, so a replica without the lease would keep reporting a stale value (see
              // `refreshPendingAgeGauge` in reconcile-schedule.ts).
              projectionPendingAgeIntervalMs: PROJECTION_PENDING_AGE_REFRESH_MS,
              // The same short timer gives intents that nothing is working on a new job
              // (`search-projection/pending-requeue.ts`); full reconciliation alone would leave them for hours.
              refreshProjectionPendingAge: async () => {
                await refreshPendingAgeGauge(engine.db)
                if (projectionPendingRequeueConfig !== undefined) {
                  await requeueStuckProjectionWork(engine, projectionPendingRequeueConfig)
                }
              },
            }),
      })
    : undefined

  // Cross-process wakeup: ingest sends NOTIFY on enqueue and this dedicated listener connection wakes idle workers. The
  // notification is only a hint; polling always remains (`sleepUntilWork` in worker-pool), and without
  // MIRABASE_JOB_NOTIFY_DATABASE_URL or after a disconnect only latency degrades.
  //
  // The URL must be a direct, session-mode connection: LISTEN does not work through a transaction pooler. The
  // application_name is fixed to mirabase-job-notify so it can be found in pg_stat_activity.
  const jobNotifyListener =
    jobNotifyConfig === undefined
      ? undefined
      : startJobReadyListener({
          connect: () => connectPgNotificationConnection(jobNotifyConfig),
          onJobReady: wakeIdleWorkers,
        })

  // Long polling and `Prefer: wait`: the dedicated connection is opened only when the switch is on and this process
  // serves requests. Without a direct URL there is only the 5-second recheck.
  const changeFeedListener = startChangeFeedWakeups(engine.changeFeed, runtimeEnvironment, roles.has("retriever") || roles.has("ingest"))

  const readinessDatabaseCache = createReadinessDatabaseCache()
  const readinessProbe = (): Promise<ReadinessReport> =>
    checkReadiness({
      db: engine.db,
      databaseCache: readinessDatabaseCache,
      roles,
      cloudConfigured: cloud !== undefined,
      // A replica with an UnavailableObjectStore must not take traffic: clients would get 202 while the bytes are not
      // stored.
      objectStoreAvailable: cloud !== undefined,
      embedder: embedderReadiness,
      workerPoolRunning: worker !== undefined,
      requiredMigration: coreMigrationHead(),
      environment: runtimeEnvironment,
      ...(httpDrainMs > 0 ? { draining: httpDrain.draining } : {}),
    })

  const sharedLimitStore = sharedLimitsEnabled ? createSharedLimitStore(engine.db) : undefined
  configureSharedLimits(sharedLimitStore)
  if (sharedLimitStore !== undefined) console.log(`  limits:   shared in the database (holder ${sharedLimitStore.holder})`)

  const server = serve({
    // Rejects `..`, backslashes and encoded separators in the request line before the URL is normalized.
    fetch: guardRawPath(createAppForServer(engine, runtimeEnvironment, cloud?.options, readinessProbe).fetch),
    hostname,
    port,
    // Must exceed the idle timeout of the load balancer in front, or requests fail with occasional 502s; see
    // server-timeouts.ts.
    serverOptions: httpServerOptions(),
  })
  refuseOversizedBodiesEarly(server, FILE_PUT_MAX_BYTES)
  answerMalformedRequests(server)

  console.log(`mirabase engine listening on ${hostname}:${port}`)
  console.log(`  data:     ${storage.root}`)
  // The connection string contains a password and must never be logged. Only the target database and pool size are
  // printed.
  console.log(`  db:       ${describePgTarget(dbConfig.url)} (pool ${dbConfig.poolSize})`)
  console.log(`  embedder: ${engine.embedder.model}`)
  console.log(`  reranker: ${engine.reranker.model}`)
  if (denseSearchDisabled(engine.candidateIndex)) {
    // A documented text-only configuration: said once here instead of an error on every search.
    const store = engine.projectionStoreKind ?? "off"
    console.log(`  dense:    off (MIRABASE_SEARCH_PROJECTION_STORE=${store}${store === "pg" ? " without MIRABASE_PG_DENSE_SEARCH=on" : ""}); search ranks by text only`)
    log.info("search_projection.dense_disabled", { store })
  }
  // The banner shows the roles: with split roles, a cluster without any worker fails silently with a queue that does
  // not move.
  console.log(`  role:     ${describeEngineRoles(roles)}`)
  console.log(`  workers:  ${processesJobs ? `${workerCount} fast + ${laneCounts.media} recognition + ${laneCounts.enrich} enrichment` : "0 (this process does not have the worker role)"}`)
  if (orphanUploadCleanupConfig !== undefined) {
    console.log(
      `  orphan uploads: every ${orphanUploadCleanupConfig.intervalMs / 1_000}s, batch ${orphanUploadCleanupConfig.batchSize}`,
    )
    console.log(
      `  idempotency TTL: every ${orphanUploadCleanupConfig.intervalMs / 1_000}s, batch ${idempotencySweepConfig?.batchSize ?? "disabled"}`,
    )
  }
  // The banner shows whether projection reconciliation runs: it is the only self-healing path when the external index
  // and the database diverge, and without it content silently goes missing from retrieval.
  if (processesJobs) {
    console.log(
      `  projection reconcile: ${
        engine.searchIndex === undefined
          ? "not applicable: no external search index is wired"
          : projectionReconcileConfig === undefined
            ? `off (${PROJECTION_RECONCILE_INTERVAL_SECONDS_ENV}=0)`
            : `every ${projectionReconcileConfig.intervalMs / 1_000}s`
      }`,
    )
  }
  // The banner shows how jobs enqueued by other processes are picked up: without the notify channel each waits a full
  // idle backoff (5 s).
  if (processesJobs) {
    console.log(
      `  wakeup:   ${
        jobNotifyConfig === undefined
          ? `polling (${JOB_NOTIFY_URL_ENV} is not set; a job queued by another process waits up to one idle backoff before it is claimed)`
          : `LISTEN ${JOB_READY_CHANNEL} @ ${describePgTarget(jobNotifyConfig.url)} (polling still runs; a lost notification only delays)`
      }`,
    )
  }
  // The banner shows the deployment mode, because the two modes register different routes. Only non-secret fields are
  // printed (issuer, audience, JWKS URL, driver name); credentials and keys are never logged.
  if (cloud === undefined) {
    console.log("  mode:     legacy (legacy surface; MIRABASE_CLOUD_AUTH_ISSUER is not set)")
  } else {
    console.log(
      cloud.banner.deployment === "cloud_developer"
        ? "  mode:     cloud_developer (Developer API; only the operations surface and /v2, no /v1 route is registered)"
        : "  mode:     cloud (multi-tenant surface; the legacy /v1/entries and /v1/sources families are not registered)",
    )
    if (cloud.banner.issuer === undefined) {
      console.log("  cloud:    key only (OIDC is not configured)")
    } else {
      console.log(`  cloud:    ${cloud.banner.issuer} (aud ${cloud.banner.audience})`)
      // Shows where the signing keys come from. With discovery the result is known only at the first verification, so
      // the banner names the path; the resolved jwks_uri is logged as cloud_auth.oidc_discovery_resolved.
      console.log(`  jwks:     ${cloud.banner.jwksUri ?? "OIDC discovery (openid-configuration)"}`)
    }
    console.log(`  objects:  ${cloud.banner.objectStoreDriver}`)
    if (engine.changeFeed.enabled) {
      console.log(`  changes:  ${changeFeedListener === undefined ? `recheck every 5 s (${JOB_NOTIFY_URL_ENV} is not set, or this process serves no requests)` : "LISTEN + recheck every 5 s"}`)
    }
  }

  const dimensionProblem = embedderReadinessProblem(embedderReadiness)
  if (dimensionProblem !== undefined) {
    console.error(`mirabase embedding: ${dimensionProblem}`)
    console.error("  the engine is running and keeps serving reads; writes get 503 until the configuration is fixed")
  } else if (embedderReadiness.status === "unreachable") {
    // Writes are not blocked: the upstream may simply not be up yet. On a real dimension mismatch the index stage fails
    // with the actual dimension, so nothing is stored wrongly.
    console.error(
      `mirabase embedding: the startup probe could not read the dimension of ${embedderReadiness.model} (${embedderReadiness.reason}). ` +
        "ingestion is allowed; if the dimension is wrong, the first index run fails with the actual dimension",
    )
  } else if (embedderReadiness.status === "ok") {
    console.log(`  embed dim: ${embedderReadiness.dim} (probed)`)
  }

  if (processesJobs) {
    // Re-embeds entries from an older vector space in the background without blocking startup. Until it finishes they
    // are found by full-text search only.
    void reembedStaleEmbeddings(engine)
      .then(async (count) => {
        if (count > 0) console.log(`  reembedded ${count} stale chunks -> ${engine.embedder.model}`)
        // Facts stored before migration 0016 have no semantic kernel projection. The backfill uses a keyset cursor and
        // is idempotent and resumable.
        const kernelCount = await backfillSemanticKernel(engine)
        if (kernelCount > 0) console.log(`  semantic kernel backfill: ${kernelCount} facts examined`)
      })
      .catch((error: unknown) => log.error("startup.reembed_failed", undefined, error))

    // Backfills lineage for existing entries in the background: snapshot and reprocess require complete lineage and
    // fail without it. The backfill is checkpointed, idempotent and resumable. A database written only by the current
    // pipeline can turn it off with `MIRABASE_LEGACY_LINEAGE_BACKFILL=off` (see `resolveLegacyLineageBackfill`).
    if (legacyLineageBackfill) {
      void backfillLegacyLineage(engine)
        .then((result) => {
          if (result.processed > 0) {
            console.log(
              `  lineage backfill: +${result.processed} (total ${result.totalProcessed}, completed=${result.completed})`,
            )
          }
        })
        .catch((error: unknown) => log.error("startup.lineage_backfill_failed", undefined, error))
    } else {
      console.log("  lineage backfill: off (MIRABASE_LEGACY_LINEAGE_BACKFILL=off)")
    }
  }

  // Cost alert delivery: started only when the developer API is on, a webhook or email is configured and this replica
  // processes jobs. Replicas deduplicate through the primary key of `cost_alert_notifications`.
  const costAlerts = processesJobs ? startCostAlertDispatch(engine, runtimeEnvironment) : undefined
  const billingAlerts = processesJobs ? hostedPorts()?.startWorkerServices(engine, runtimeEnvironment) : undefined
  const queueMetrics = startQueueMetrics(engine, queueMetricsConfig, { processesJobs })
  const runtimeMetrics = runtimeMetricsConfig === undefined ? undefined : startRuntimeMetrics(runtimeMetricsConfig)
  const requestMetrics = startRequestMetrics(requestMetricsConfig)

  // Shutdown returns connections cleanly so the database server does not wait for timeouts: `pool.end()` waits for
  // in-flight transactions to release, and uncommitted ones roll back.
  //
  // Waiting for workers must be bounded. `worker.stop()` waits for every loop to finish its current work, whose
  // timeouts are measured in minutes, while the host sends SIGKILL a few seconds after SIGTERM.
  //
  // Uncommitted fenced transactions are rolled back by the database and the job lease is reclaimed after it expires, so
  // the only cost is one lost attempt. The pool is closed when the budget ends.
  const SHUTDOWN_BUDGET_MS = 3_000

  async function closeCleanly(): Promise<void> {
    // One budget covers the whole sequence, including closing the pool: `pool.end()` waits for borrowed connections,
    // and a long-running statement would otherwise hold it until SIGKILL. When the budget ends, process.exit drops the
    // connections and the database rolls back. With nothing to close the race settles immediately.
    await closeWithinBudget(
      async () => {
        // Listeners stop first: each holds a dedicated connection outside the pool, and its reconnect loop would keep
        // dialing while the pool closes. A listener may itself be stuck in a handshake, so it is covered by the same
        // budget.
        await jobNotifyListener?.stop()
        await changeFeedListener?.stop()
        await worker?.stop()
        costAlerts?.stop()
        billingAlerts?.stop()
        await queueMetrics?.stop()
        // HTTP is drained: this process returns all its slots so other replicas do not wait for the leases to expire.
        await sharedLimitStore?.stop().catch((error: unknown) => log.warn("shared_limits.stop_failed", undefined, error))
        runtimeMetrics?.stop()
        await requestMetrics?.stop()
        // The last ledger batch is flushed after the workers stop, because a finishing job may still record calls.
        await providerCalls.close()
        await requestMeter.close()
        await closeRequestLogSinks()
        // After the workers have stopped: requests still in flight finish, idle upstream connections close.
        await closeUpstreamConnections()
      },
      () => engine.db.close(),
      SHUTDOWN_BUDGET_MS,
    )
  }

  // Workers drain first: they stop claiming at once, running jobs get up to `workerDrainMs`, and unfinished ones are
  // returned to the queue without consuming an attempt (`drain` in `jobs/worker-pool.ts`). Then the bounded close above
  // runs. HTTP keeps answering during the drain. A second signal skips the wait. A crash does not drain and exits with
  // 1 (`bootstrap/process-shutdown.ts`).
  const shutdown = createProcessShutdown({
    // HTTP and workers drain together: `/ready` turns 503, no new connections are accepted, and in-flight requests and
    // jobs finish within their own limits. With `MIRABASE_HTTP_DRAIN_SECONDS=0` (default) only the workers drain.
    drain: shutdownDrainStep({
      httpDrain,
      httpDrainMs,
      server,
      workerDrain: worker === undefined ? undefined : (signal) => worker.drain({ deadlineMs: workerDrainMs, signal }),
    }),
    close: closeCleanly,
    exit: (code) => process.exit(code),
  })
  process.on("SIGINT", () => shutdown("signal"))
  process.on("SIGTERM", () => shutdown("signal"))
  // Uncaught exceptions and unhandled rejections take Node's default path and exit immediately, bypassing the pool
  // close. The pool is closed here too, so the database server does not hold the sessions until a TCP timeout.
  process.on("uncaughtException", (error: unknown) => {
    log.error("process.uncaught_exception", undefined, error)
    shutdown("crash")
  })
  process.on("unhandledRejection", (reason: unknown) => {
    log.error("process.unhandled_rejection", undefined, reason)
    shutdown("crash")
  })
}
