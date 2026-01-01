import { timingSafeEqual } from "node:crypto"
import { applySecurityHeaders } from "./security/security-headers.js"

import { Hono } from "hono"
import { cors } from "hono/cors"

import { AuthBoundaryError } from "./access/auth/index.js"
import { createDeveloperLimiter } from "./cloud-api/developer-limits.js"
import { registerDeveloperRoutes } from "./cloud-api/developer-routes.js"
import type { HostedExtension, HostedExtensionFactory } from "./cloud-api/hosted-extension.js"
import { LocalObjectStore } from "./object-store/local.js"
import { registerLocalObjectRoutes } from "./cloud-api/object-store/local-routes.js"
import type { CloudApiOptions } from "./cloud-api/options.js"
import { errorBody } from "./contract.js"
import { runInTenantScope } from "@mirabase/database"
import type { Engine } from "./engine.js"
import { EngineError } from "./entries/entries.js"
import {
  isTenantLifecycleWriteRejected,
  tenantLifecycleWriteRejected,
} from "./db/tenant-lifecycle-fence.js"
import { newId } from "./ids.js"
import type { ObservabilityVariables } from "./observability/http.js"
import { requestObservability } from "./observability/http.js"
import { log } from "./observability/logger.js"
import { serverTimingEnabled } from "./observability/request-phases.js"
import { hostedOnlyNotificationKindsNamed } from "./costs/operator-notifier.js"
import { hostedServiceVariablesOn } from "./hosted-seam/service-env.js"
import { renderPrometheus } from "./observability/metrics.js"
import { refreshRuntimeGauges } from "./observability/runtime-metrics.js"
import { checkReadiness, createReadinessDatabaseCache, type ReadinessReport } from "./bootstrap/readiness.js"
import { coreMigrationHead } from "./migrations/registry.js"
import { resolveEngineRoles } from "./bootstrap/runtime-role.js"
import {
  applyServiceContractHeaders,
  isSupportedContractVersion,
  serviceAuthority,
  serviceDiscovery,
  serviceIdentity,
} from "./ops/service-status.js"
import { contextDefaultRender, resolveDeveloperApiConfig } from "./developer-api/config.js"
import { resolveKnowledgeReposConfig } from "./developer-api/knowledge-repos-config.js"
import { registerDeveloperApi } from "./developer-api/index.js"
import { resolvePublicBaseUrl } from "./requests/developer-public-url.js"

export type EnvMap = Record<string, string | undefined>

export type AppContext = {
  Variables: ObservabilityVariables
}

// Compares lengths first, then in constant time: `!==` short-circuits on the first differing byte and leaks the key
// prefix to a timing probe.
export function safeCompare(supplied: string, expected: string): boolean {
  const a = Buffer.from(supplied)
  const b = Buffer.from(expected)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/**
 * Probe behind `/ready`, wired by server.ts with the real dependencies (object store handle, embedding probe result,
 * worker pool state).
 *
 * Without it `/ready` checks only the database and says so in the response (`probe: "database-only"`). A readiness
 * endpoint that reports unchecked items as ok is more dangerous than none.
 */
export type ReadinessProbe = () => Promise<
  Pick<ReadinessReport, "ready" | "roles" | "checks">
  & Partial<Pick<ReadinessReport, "service" | "migration" | "authority">>
>
/**
 * The HTTP composition shared by every build: operations routes (`/health`, `/ready`, `/metrics`,
 * `/.well-known/mirabase`), the shared middleware, and the developer API (`/v2`, `MIRABASE_DEVELOPER_API=on`).
 *
 * `appLine` lets a build add routes outside the developer API (the `/v1` compatibility and cloud routes, `/internal`
 * and an optional adapter), each at a fixed point, so the order of middleware and routes does not depend on which
 * build is running. Without it (`developer-app.ts`, the open build) only the developer API can be served, and starting
 * with `MIRABASE_DEVELOPER_API` off is a configuration error.
 *
 * `hostedFactory` adds what only the hosted service runs (console, team, operator accounts, product analytics, prepaid
 * tokens; `cloud-api/hosted-extension.ts`). The open build passes none, and configuring one of those features there is
 * a start-up error rather than a silent no-op.
 */
export function createAppShell(
  engine: Engine,
  env: EnvMap,
  cloudOptions: CloudApiOptions | undefined,
  readinessProbe: ReadinessProbe | undefined,
  appLineFactory: AppLineFactory | undefined,
  hostedFactory?: HostedExtensionFactory,
): Hono<AppContext> {
  const app = new Hono<AppContext>()
  const apiKey = env["MIRABASE_API_KEY"]?.trim()
  const appLine = appLineFactory?.(engine, env)
  // Roles must be resolved before the cloud surface is registered: it is mounted ahead of the legacy key middleware
  // below and is also bound by role.
  const roles = resolveEngineRoles(env)
  const servesReads = roles.has("retriever")
  const servesWrites = roles.has("ingest")
  appLine?.resolveCompetitionAdapter({ servesReads, servesWrites })
  // Deployment mode `cloud_developer` serves only the operations surface and `/v2`. The `/v1` compatibility surface,
  // the `/v1` cloud surface and `/internal` are not registered.
  const developerApi = resolveDeveloperApiConfig(env)
  if (developerApi === undefined && appLine === undefined) {
    throw new Error("this build serves only the developer API: set MIRABASE_DEVELOPER_API=on")
  }
  if (developerApi !== undefined) appLine?.assertDeveloperApiAllowed()
  const developerCloud = developerApi === undefined ? undefined : cloudOptions
  const developerAuth = developerCloud?.cloudAuth
  if (developerApi !== undefined && developerAuth === undefined) {
    throw new Error("MIRABASE_DEVELOPER_API requires the cloud runtime from resolveCloudRuntime")
  }
  // Hosted-build features (`cloud-api/hosted-extension.ts`), created only on the developer API. The open build has none
  // and fails at startup if they are configured (`assertNoHostedConfiguration`).
  const hosted: HostedExtension | undefined = developerApi === undefined || developerCloud === undefined
    ? undefined
    : hostedFactory?.({ engine, env, developerApi, cloud: developerCloud })
  if (developerApi !== undefined && hostedFactory === undefined) assertNoHostedConfiguration(env, developerApi.limits)
  // Base URL for `/llms.txt` and each error's `doc_url`: `MIRABASE_PUBLIC_BASE_URL` if set, otherwise the hosted
  // default; the open build falls back to relative URLs. The request Host is never used
  // (`requests/developer-public-url.ts`).
  const publicBaseUrl = developerApi === undefined ? undefined : resolvePublicBaseUrl(env, hosted?.publicBaseUrl)
  const v1CloudOptions = developerApi === undefined ? cloudOptions : undefined
  const requiredMigration = coreMigrationHead()

  // Request correlation must be the first middleware so that every response, including the cross-origin 403 below,
  // carries a request id.
  //
  // The engine does not serve browsers: only the gateway does. No CORS headers are returned, so a cross-origin script
  // cannot read a response body. Hono's default `cors()` is `origin: "*"`, which would let any web page read the whole
  // library.
  app.use("*", requestObservability(engine.tenant, engine.requestMeter, { serverTiming: serverTimingEnabled(engine.env) }))
  app.use("*", async (context, next) => {
    applyServiceContractHeaders(context.res.headers)
    if (!isSupportedContractVersion(context.req.header("mirabase-contract-version"))) {
      return context.json(
        errorBody(
          "unsupported_contract_version",
          400,
          "requested Mirabase contract version is not supported",
          context.get("requestId"),
          "Mirabase-Contract-Version",
        ),
        400,
      )
    }
    await next()
    // A route may replace the Response object, so stamp the final response too.
    applyServiceContractHeaders(context.res.headers)
    // HSTS and nosniff on every response.
    applySecurityHeaders(context.res.headers)
    return undefined
  })
  // Tenant scope: decides which tenant every SQL statement of this request runs as (the input to RLS).
  //
  // Kept separate from the observability middleware above on purpose: there the tenant is a log label, here it is the
  // authorization boundary.
  //
  // This sets the process tenant. On the cloud surface the auth middleware in `registerCloudApi` narrows it again once
  // the JWT is verified (the inner scope overrides the outer one).
  app.use("*", async (_context, next) => runInTenantScope(engine.tenant, next))
  const closedCors = cors({ origin: () => null })
  app.use("*", hosted === undefined ? closedCors : hosted.cors(closedCors))
  // Withholding CORS headers only blocks reads: simple requests are still sent. Hono's `c.req.json()` ignores
  // content-type, so a `text/plain` POST skips preflight and reaches the write handlers (multipart uploads too).
  //
  // A write request with an Origin header comes from a browser cross-site context; native clients and the gateway do
  // not send it.
  //
  // Blocked only when no key is configured. With a key, the key is the defense (a page cannot forge Authorization), and
  // the browser extension is a legitimate caller that sends Origin.
  const blockCrossOriginWrites = apiKey === undefined || apiKey === ""
  app.use("*", async (context, next) => {
    const method = context.req.method.toUpperCase()
    const origin = context.req.header("origin")
    if (blockCrossOriginWrites && origin !== undefined && origin !== "" && method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      return context.json(
        errorBody("forbidden", 403, "cross-origin writes are not accepted by the engine", context.get("requestId")),
        403,
      )
    }
    await next()
    return undefined
  })
  // Deployment modes are mutually exclusive: a process serves either the multi-tenant cloud surface or the `/v1`
  // compatibility surface, and colliding routes are never registered together.
  //
  // The collisions are the CRUD routes under /v1/entries and /v1/sources, and /v1/retrieval/recall and
  // /v1/retrieval/answer, which share a path but differ in auth and envelope (see deployment-mode.test.ts).
  // `/v1/entries/:id` and `/v1/entries/:entry_id` are the same URL space; only the parameter name differs.
  //
  // Routes are not dispatched by credential, because one URL would then carry two request and response shapes, and not
  // shadowed by registration order, because a refactor could change that silently.
  //
  // Compatibility routes that do not collide (/v1/health, /v1/collections, /v1/sync/*) are registered in both modes.
  const cloudMode = v1CloudOptions !== undefined
  appLine?.registerPreAuthSurfaces(app, { v1CloudOptions, servesReads, servesWrites })

  if (developerApi === undefined) appLine?.registerLegacyKeyGate(app, apiKey)

  app.onError((error, context) => {
    const requestId = context.get("requestId") ?? newId("req")
    if (isTenantLifecycleWriteRejected(error)) error = tenantLifecycleWriteRejected()
    if (error instanceof AuthBoundaryError) {
      return context.json(
        errorBody(error.code, error.status, error.message, requestId, error.field),
        error.status,
      )
    }
    if (error instanceof EngineError) {
      return context.json(
        errorBody(error.code, error.status, error.message, requestId, error.field, error.retryable, error.jobId, error.currentVersionId),
        error.status as 404,
      )
    }
    // The raw error.message can expose database error text, local paths and upstream URLs. Details stay in the server
    // log; the response carries only the request_id.
    //
    // The request_id is passed explicitly instead of relying on AsyncLocalStorage: whether onError runs inside the
    // middleware's async scope is a Hono implementation detail.
    log.error(
      "http.unhandled_error",
      { request_id: requestId, route: `${context.req.method} ${context.req.routePath ?? "unmatched"}` },
      error,
    )
    return context.json(errorBody("internal_error", 500, "internal error", requestId), 500)
  })

  // Prometheus scrape endpoint. It always requires the deployment key (MIRABASE_API_KEY): queue depth, tenant counts
  // and per-route rates are not public. A process without the key does not serve it at all (404) rather than serve
  // it to anyone who can reach the port; the developer API already refuses to start without the key, so this only
  // changes a keyless local process, where setting the key turns the endpoint on.
  app.use("/metrics", async (context, next) => {
    if (apiKey === undefined || apiKey === "") {
      return context.json(
        errorBody("not_found", 404, "/metrics is served only when MIRABASE_API_KEY is set", context.get("requestId")),
        404,
      )
    }
    const header = context.req.header("authorization") ?? ""
    if (!safeCompare(header, `Bearer ${apiKey}`)) {
      return context.json(errorBody("unauthorized", 401, "invalid bearer token", context.get("requestId")), 401)
    }
    await next()
    return undefined
  })
  app.get("/metrics", (context) => {
    refreshRuntimeGauges()
    return context.text(renderPrometheus(), 200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" })
  })

  if (developerApi === undefined) appLine?.registerLegacyHealth(app)

  // Liveness probe. It deliberately touches neither the database nor the configuration: an orchestrator restarts the
  // container when liveness fails, and a database blip must not restart the whole cluster.
  //
  // On the developer API the liveness probe is `no-store` so external monitors reach the origin, and the discovery
  // document is `public, max-age=300` like `/llms.txt`. With the developer API off the headers are unchanged.
  const discoveryHeaders = developerApi === undefined ? undefined : { "cache-control": "public, max-age=300" }
  const healthHeaders = developerApi === undefined ? undefined : { "cache-control": "no-store" }
  app.get("/health", (context) => context.json({ ok: true, service: serviceIdentity(roles) }, 200, healthHeaders))

  app.get("/.well-known/mirabase", (context) =>
    context.json(serviceDiscovery(env, roles, requiredMigration, developerApi !== undefined), 200, discoveryHeaders),
  )

  // Readiness probe. Separate from `/health` because removal from the load balancer is cheap and reversible while a
  // container restart is not.
  //
  // Registered unconditionally like `/health` and `/metrics`: a processing-only node has no business routes, but the
  // orchestrator still needs to know whether it can claim jobs.
  //
  // It needs no credential, so it is kept cheap and quiet for a caller that is not the operator: the database check is
  // reused for a second (`createReadinessDatabaseCache`; the wired probe has its own), and the open build gives the
  // reason of a failed check (`detail`, which can name the embedding model and its dimensions) only to a request that
  // carries the operator secret. The status code, `ready` and each check's `ok` are what probes read and stay as they
  // are. The hosted service does not publish `/ready` at all and keeps the full body.
  const readinessDatabaseCache = createReadinessDatabaseCache()
  const readinessDetailNeedsOperator = developerApi !== undefined && hostedFactory === undefined
  app.get("/ready", async (context) => {
    const report = readinessProbe === undefined
      ? {
          ...(await checkReadiness({
            db: engine.db,
            databaseCache: readinessDatabaseCache,
            roles,
            cloudConfigured: false,
            objectStoreAvailable: false,
            embedder: { status: "unprobed" },
            workerPoolRunning: false,
            requiredMigration,
            environment: env,
          })),
          probe: "database-only" as const,
        }
      : { ...(await readinessProbe()), probe: "full" as const }
    const enriched = {
      ...report,
      service: report.service ?? serviceIdentity(roles),
      migration: report.migration ?? {
        current: requiredMigration,
        required: requiredMigration,
        ready: true,
      },
      authority: report.authority ?? serviceAuthority(env),
    }
    const isOperator = apiKey !== undefined && apiKey !== ""
      && safeCompare(context.req.header("authorization") ?? "", `Bearer ${apiKey}`)
    const body = readinessDetailNeedsOperator && !isOperator
      ? { ...enriched, checks: enriched.checks.map(({ name, ok }) => ({ name, ok })) }
      : enriched
    return context.json(body, enriched.ready ? 200 : 503)
  })

  if (developerApi !== undefined && developerCloud !== undefined && developerAuth !== undefined) {
    // The local object store has no storage service to send clients to: its signed URLs come back to this process.
    if (developerCloud.objectStore instanceof LocalObjectStore) registerLocalObjectRoutes(app, developerCloud.objectStore)
    registerDeveloperRoutes(
      app, engine, developerAuth, { servesReads, servesWrites }, createDeveloperLimiter(developerApi.limits), developerApi.limits,
      developerCloud.objectStore, hosted,
      {
        memoryDreaming: developerApi.memoryDreaming, memoryLinking: developerApi.memoryLinking, memoryProfile: developerApi.memoryProfile,
        ...(developerApi.knowledgeMap ? { knowledgeMap: true } : {}),
        experience: developerApi.experience,
        ...(contextDefaultRender(env) === "json" ? { contextDefaultJson: true } : {}),
        accountApproval: developerApi.accountApproval, memoryEvidence: developerApi.memoryEvidence,
        operator: developerApi.operator, signupMode: developerApi.signupMode,
        costMonitoring: developerApi.costMonitoring,
        knowledgeRepos: resolveKnowledgeReposConfig(env),
        ...(hosted?.billing === true ? { billing: true } : {}),
        mcp: developerApi.mcp,
      },
      publicBaseUrl,
    )
    registerDeveloperApi(app)
    return app
  }

  appLine?.registerCompatRoutes(app, { servesReads, servesWrites, cloudMode })

  return app
}

export type AppLineLanes = { readonly servesReads: boolean; readonly servesWrites: boolean }

/**
 * The routes a build adds outside the developer API, as seen by the shared HTTP composition (`app-shell.ts`). Each
 * method is called at a fixed point, so the order of middleware and routes does not depend on which build is running.
 * The developer-only build (`developer-app.ts`) passes none.
 */
export type AppLine = {
  /** Resolves the optional adapter's configuration; true when it is on. Throws on an invalid configuration. */
  resolveCompetitionAdapter(lanes: AppLineLanes): boolean
  /** Called when the developer API is on: throws when these routes have something on that cannot run next to it. */
  assertDeveloperApiAllowed(): void
  /** Routes that authenticate on their own and must sit before the legacy key gate: the optional adapter, `/internal`, and the `/v1` cloud face. */
  registerPreAuthSurfaces(
    app: Hono<AppContext>,
    options: AppLineLanes & { readonly v1CloudOptions: CloudApiOptions | undefined },
  ): void
  /** The `MIRABASE_API_KEY` gate on `/v1/*` for the compatibility routes. */
  registerLegacyKeyGate(app: Hono<AppContext>, apiKey: string | undefined): void
  /** `GET /v1/health`. */
  registerLegacyHealth(app: Hono<AppContext>): void
  /** The `/v1` compatibility routes, split by read and write lane. */
  registerCompatRoutes(app: Hono<AppContext>, options: AppLineLanes & { readonly cloudMode: boolean }): void
}

export type AppLineFactory = (engine: Engine, env: EnvMap) => AppLine

/**
 * The open build (no hosted extension) has no console, sign-up, team management or prepaid tokens. Configuring one of
 * them there is a mistake that would otherwise go unnoticed (the variables would simply be ignored), so it stops the
 * start instead.
 */
function assertNoHostedConfiguration(env: EnvMap, limits: { readonly prepaidBilling?: boolean }): void {
  const hostedOnly = hostedServiceVariablesOn(env)
  if (limits.prepaidBilling === true && !hostedOnly.includes("MIRABASE_DEVELOPER_BILLING")) hostedOnly.push("MIRABASE_DEVELOPER_BILLING")
  if (hostedOnly.length > 0) {
    throw new Error(`${hostedOnly.join(", ")}: the console, prepaid tokens and MCP OAuth are part of the hosted service and are not in this build`)
  }
  const digestKinds = hostedOnlyNotificationKindsNamed(env)
  if (digestKinds.length > 0) {
    throw new Error(`MIRABASE_OPERATOR_NOTIFY_KINDS names ${digestKinds.join(", ")}: it is sent by the hosted service only and is not in this build`)
  }
}

