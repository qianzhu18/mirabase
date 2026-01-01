import type { Hono } from "hono"
import { applyContentSandbox } from "../security/security-headers.js"

import type { DeveloperAccountApproval, DeveloperApiLimits, DeveloperSignupMode, McpV2Config } from "../developer-api/config.js"
import type { Engine } from "../engine.js"
import type { AuthServices } from "../access/auth/index.js"
import type { ObjectStore } from "../object-store/index.js"
import { enableDbPoolWaitMetric } from "../observability/db-pool-metrics.js"
import { enableRuntimeGauges } from "../observability/runtime-metrics.js"
import { contextMetrics } from "../recall/context-router/metrics.js"
import type { HostedExtension, HostedRouteContext } from "./hosted-extension.js"
import { defaultNoStore } from "./cache-default.js"
import { developerPublicBaseUrl } from "../requests/developer-public-url.js"
import { developerDefaultSpace } from "./developer-default-space.js"
import { assertMetadataScopeRoute } from "./key-metadata-scope.js"
import { developerBodyReadTimeout, developerRequestLimit, type DeveloperLimiter } from "./developer-limits.js"
import { developerErrorRemediation } from "./developer-remediation.js"
import { createTenantPlanCache } from "../developer-api/plans.js"
import { registerDeveloperMcpRoutes } from "./mcp/developer-register.js"
import { developerMcpPaths, type DeveloperMcpPath } from "./mcp/developer-register.js"
import { registerAuditReadRoutes } from "./resources/audit-routes.js"
import { registerDeveloperRequestLogRoutes } from "./resources/developer-request-log-routes.js"
import { requestClientOf, requestLogMiddleware } from "./request-logs/middleware.js"
import { noteRequestClient } from "../observability/provider-calls.js"
import { requestLogSinkFor, requestLogTenantDailyRows } from "../request-logs/sink.js"
import { registerDeveloperSnapshotRoutes } from "./resources/developer-snapshot-routes.js"
import { registerDeveloperWebhookRoutes } from "./resources/developer-webhook-routes.js"
import { registerDeveloperBranchRoutes } from "./resources/developer-branch-routes.js"
import { registerDeveloperChangeRoutes } from "./resources/developer-change-routes.js"
import { registerDeveloperDiscoveryRoutes } from "./resources/developer-discovery-routes.js"
import { registerDeveloperDreamingRoutes } from "./resources/developer-dreaming-routes.js"
import { registerDeveloperEntryRoutes } from "./resources/developer-entry-routes.js"
import { registerDeveloperFileRoutes } from "./resources/developer-file-routes.js"
import { registerDeveloperIdentityRoutes } from "./resources/developer-identity-routes.js"
import { registerDeveloperIngestRoutes } from "./resources/developer-ingest-routes.js"
import { registerDeveloperMemoryGraphRoutes } from "./resources/developer-memory-graph-routes.js"
import { registerDeveloperMemoryRoutes } from "./resources/developer-memory-routes.js"
import { registerDeveloperProfileRoutes } from "./resources/developer-profile-routes.js"
import { registerDeveloperProposalRoutes } from "./resources/developer-proposal-routes.js"
import { registerDeveloperTaskRoutes } from "./resources/developer-task-routes.js"
import { registerDeveloperRetrievalRoutes } from "./resources/developer-retrieval-routes.js"
import { registerDeveloperKnowledgeRoutes } from "./resources/developer-knowledge-routes.js"
import { registerDeveloperKnowledgeEntityRoutes } from "./resources/developer-knowledge-entity-routes.js"
import { registerDeveloperDossierRoutes } from "./resources/developer-dossier-routes.js"
import { registerDeveloperSpaceRoutes } from "./resources/developer-space-routes.js"
import { registerDeveloperTransferRoutes } from "./resources/developer-transfer-routes.js"
import { registerDeveloperTreeRoutes } from "./resources/developer-tree-routes.js"
import { registerDeveloperUploadRoutes } from "./resources/developer-upload-routes.js"
import { pathScopedAuth, type CloudHonoEnv } from "./http.js"
import { cloudTenantScope } from "./tenant-middleware.js"
import type { CostMonitoringConfig } from "../costs/config.js"
import type { KnowledgeReposConfig } from "../developer-api/knowledge-repos-config.js"
import { registerKnowledgeRepoRoutes } from "./mcp/knowledge-repo-routes.js"

/**
 * Developer API features with their own switches. When one is off, its routes and `/llms.txt` sections do not appear at
 * all.
 */
export type DeveloperFeatures = {
  /** Memory dreaming: `MIRABASE_MEMORY_DREAMING`. */
  readonly memoryDreaming: boolean
  /** Relations between memories and the bounded walk: `MIRABASE_MEMORY_LINKING`. Absent means off. */
  readonly memoryLinking?: boolean | undefined
  /** The profile view of a Space's memories: `MIRABASE_MEMORY_PROFILE`. Absent means off. */
  readonly memoryProfile?: boolean | undefined
  /** The knowledge layer (map, items, evidence, aggregate): `MIRABASE_KNOWLEDGE_MAP`. Absent means off. */
  readonly knowledgeMap?: boolean | undefined
  /** The experience layer, phase 0 (task records): `MIRABASE_EXPERIENCE`. Absent means off. */
  readonly experience?: boolean | undefined
  /**
   * `MIRABASE_DEVELOPER_CONTEXT_DEFAULT_RENDER=json`: a context request without `render` gets `json` during a notice
   * period. Here it only adds a section to `/llms.txt` so the guide matches what the deployment does.
   */
  readonly contextDefaultJson?: boolean | undefined
  /**
   * operator endpoints return 404.
   */
  readonly accountApproval: DeveloperAccountApproval | undefined
  /**
   * Evidence-based distillation and read path: `MIRABASE_MEMORY_EVIDENCE`. Here it only controls a section of
   * `/llms.txt`; the routes are the same.
   */
  readonly memoryEvidence: boolean
  /**
   * The root tenant accepted by the operator endpoints (present with approval or instant signup). Defaults to
   * `accountApproval`.
   */
  readonly operator?: DeveloperAccountApproval | undefined
  /** `MIRABASE_DEVELOPER_SIGNUP_MODE`; defaults to `approval`. */
  readonly signupMode?: DeveloperSignupMode
  /** Alert thresholds of cost monitoring (`MIRABASE_COST_ALERT_*`). Defaults apply when omitted. */
  readonly costMonitoring?: CostMonitoringConfig
  /**
   * Public knowledge repositories: `MIRABASE_KNOWLEDGE_REPOS`. `undefined` means off: `/mcp/@{owner}/{slug}` is not
   * registered and the operator report has no `knowledge_repos`.
   */
  readonly knowledgeRepos?: KnowledgeReposConfig | undefined
  /**
   * Prepaid tokens: `MIRABASE_DEVELOPER_BILLING=on` (`developer-api/billing/` in the hosted build). Absent means off:
   * `/v2/billing` is not registered, no billing middleware is mounted, rate limits and quotas are unchanged, and
   * `/llms.txt` has no billing section. Routes and middleware are installed by the hosted extension
   * (`hosted-extension.ts`).
   */
  readonly billing?: true | undefined
  /**
   * MCP v2: switches for toolsets, OAuth and resources (`McpV2Config` in `developer-api/config.ts`). Absent means all
   * off.
   */
  readonly mcp?: McpV2Config | undefined
}

/**
 * Accounts pending approval must still read the documentation, and login uses cookies: these two are not refused with
 * 403 just because the request carries a key.
 */
function deniesPendingAccounts(path: string): boolean {
  return path !== "/v2/openapi.yaml" && !path.startsWith("/v2/auth/")
}

/**
 * Registers the `/v2` routes of the `cloud_developer` deployment mode. Reconciliation fails as soon as a route marked
 * planned is registered, so a route and its `live` mark in the spec must land in the same commit.
 *
 * Read and write lanes follow the same rule as `registerCloudApi`: a retrieval node mounts only reads, an ingest node
 * only writes, and a pure processing node no `/v2` route at all.
 */
export function registerDeveloperRoutes(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  lanes: { readonly servesReads: boolean; readonly servesWrites: boolean },
  limiter: DeveloperLimiter,
  limits: DeveloperApiLimits,
  objectStore: ObjectStore,
  hosted: HostedExtension | undefined,
  features: DeveloperFeatures,
  publicBaseUrl: string | undefined,
): void {
  if (!lanes.servesReads && !lanes.servesWrites) return
  const planCache = createTenantPlanCache(engine.db)
  const hostedRoutes: HostedRouteContext = { engine, authServices, lanes, limits, features, planCache }
  const prepaidLimits = hosted?.prepaidRateLimits
  // `/mcp` and `/v2` share one middleware chain: `/mcp` is another entry for the same identities and must not bypass
  // rate limits or the body read timeout.
  // Request log rows are capped per tenant per day; a bad value fails at assembly time.
  const requestLogs = requestLogSinkFor(engine.db, { tenantDailyRows: requestLogTenantDailyRows(engine.env) })
  // Adds `no-store` to responses without `cache-control` (`cache-default.ts`). Mounted on the whole developer API host,
  // since a CDN may cache a 404 for a path with an extension such as `/foo.css`. CORS preflights are answered by an
  // outer layer and do not pass through here.
  app.use("*", defaultNoStore())
  // MCP v2: with toolsets on there are two more paths, on the same middleware chain as `/mcp`. With OAuth on (hosted),
  // each path accepts tokens for its own protected resource; with it off, every path uses the same `authServices`.
  const mcpPaths = developerMcpPaths({ toolsets: features.mcp?.toolsets === true })
  const mcpOAuth = hosted?.mcpOAuth
  const authForMcp = (path: DeveloperMcpPath): AuthServices => mcpOAuth === undefined ? authServices : mcpOAuth.authFor(authServices, path)
  for (const surface of ["/v2/*", ...mcpPaths] as const) {
    // The deployment's address (the `doc_url` of errors) is set at the outermost layer; every layer below and the
    // remediation added in routes read it (`developer-public-url.ts`).
    app.use(surface, developerPublicBaseUrl(publicBaseUrl, hosted?.errorDocsUrl))
    // The request log is outermost: it records the status and error code the caller finally receives
    // (`request-logs/middleware.ts`).
    app.use(surface, requestLogMiddleware(requestLogs, hosted?.consoleOrigin))
    // Non-JSON responses such as file content carry a sandbox CSP.
    app.use(surface, async (context, next) => {
      await next()
      applyContentSandbox(context.res.headers)
    })
    // Errors from every layer below pass through it.
    app.use(surface, developerErrorRemediation())
    // MCP OAuth (hosted, when enabled): a 401 on `/mcp*` carries the address of the protected resource metadata; `/v2`
    // rejects `mbat_` tokens.
    if (mcpOAuth !== undefined) app.use(surface, surface === "/v2/*" ? mcpOAuth.rejectOnRest() : mcpOAuth.challenge(surface))
    // A cookie session sets its own tenant scope, so it runs before the layer below; requests with `Authorization` are
    // left alone.
    // The console uses only `/v2` and `/mcp` accepts only keys, so the session gate covers only `/v2`.
    // Console sessions exist in the hosted build (`hosted-extension.ts`); the open build has none and ignores cookies.
    if (surface === "/v2/*" && hosted !== undefined) app.use(surface, hosted.sessionGate())
    // Must run before the routes; see `registerCloudApi`. The operator endpoints of this deployment mode do not use
    // this layer, so only these two surfaces are covered.
    app.use(surface, cloudTenantScope(surface === "/v2/*" ? authServices : authForMcp(surface), deniesPendingAccounts))
    // Right after the identity: developer API reads are narrowed to the member's read root. The identity is replaced by
    // a marked copy, not mutated; when a route resolves the identity itself, `authenticateCloudRequest` applies the
    // mark from `pathScoped`. App routes do not pass through here and their identities lack this key.
    app.use(surface, async (context, next) => {
      context.set("pathScoped", true)
      // Attribution of what this request writes (versions, retrieval traces, audit rows): the client, beside the key
      // that the identity layer above noted. The console session, when there is one, is already resolved here.
      noteRequestClient(requestClientOf(context, hosted?.consoleOrigin))
      const auth = context.get("cloudAuth")
      if (auth !== undefined) {
        // A key with a metadata scope may only use allowlisted routes (`key-metadata-scope.ts`); checked before any
        // route reads the body.
        assertMetadataScopeRoute(auth, context.req.method, context.req.path)
        context.set("cloudAuth", pathScopedAuth(auth))
      }
      await next()
    })
    // Product analytics: evaluated after the response is final, so it is mounted outside rate limiting and sees the
    // 429s of rate limits and quotas.
    if (hosted !== undefined) app.use(surface, hosted.productAnalytics())
    // Prepaid tokens (mounted only when enabled): the grant is credited before the first request, and retrieval is
    // charged per request after success. Mounted outside rate limiting, whose tier depends on the balance.
    const billingMiddleware = hosted?.billingMiddleware(planCache)
    if (billingMiddleware !== undefined) app.use(surface, billingMiddleware)
    // Runs after tenant scoping: rate limiting needs the identity it resolves.
    app.use(surface, developerRequestLimit(limiter, { limits, cache: planCache, ...(prepaidLimits === undefined ? {} : { prepaidLimits }) }))
    app.use(surface, developerBodyReadTimeout(limits))
  }
  // Resolves `default` and `ext:<external_id>`; other Space ids pass through without a database query.
  app.use("/v2/spaces/*", developerDefaultSpace(engine))
  for (const path of mcpPaths) {
    app.use(path, async (context, next) => {
      context.set("developerMcp", true)
      await next()
    })
  }
  // Console login, team, operator account endpoints and onboarding (hosted build). The open build registers none.
  hosted?.registerAccountRoutes(app, hostedRoutes)
  // MCP OAuth discovery documents, authorization server and the console consent endpoints (hosted, when enabled).
  mcpOAuth?.registerRoutes(app, hostedRoutes)
  // MCP is a transport and is not split by lane; narrowing happens per tool, for the same reason as in
  // `registerCloudApi`.
  registerDeveloperMcpRoutes(app, authServices, lanes, engine.db, {
    memoryDreaming: features.memoryDreaming,
    ...(features.memoryLinking === true ? { memoryLinking: true } : {}),
    ...(features.memoryProfile === true ? { memoryProfile: true } : {}),
    ...(features.knowledgeMap === true ? { knowledgeMap: true } : {}),
    ...(features.mcp?.toolsets === true ? { toolsets: true } : {}),
    ...(features.mcp?.resources === true ? { resources: true } : {}),
    ...(features.mcp?.clientSessions === true ? { clientSessions: true } : {}),
    ...(features.mcp?.defaultToolsets === undefined ? {} : { defaultToolsets: features.mcp.defaultToolsets }),
  }, authForMcp)
  // Read-only MCP of public knowledge repositories. It does not use the `/mcp` middleware chain above: it accepts no
  // caller credentials and applies its own limits and analytics.
  if (features.knowledgeRepos !== undefined) registerKnowledgeRepoRoutes(app, engine, authServices, lanes, features.knowledgeRepos)
  // Connection pool wait time: registered on demand like the context metrics, so the App's `/metrics` gains no line.
  enableDbPoolWaitMetric()
  enableRuntimeGauges()
  if (lanes.servesReads) {
    // Metrics are registered on demand; calling this makes them appear on `/metrics` from startup.
    contextMetrics()
    // With instant sign-up new accounts never wait, even where the approval switch is still on for accounts that were
    // already pending: `/llms.txt` must not tell agents to wait.
    registerDeveloperDiscoveryRoutes(app, {
      ...features,
      accountApproval: features.signupMode === "instant" ? undefined : features.accountApproval,
    }, { baseUrl: publicBaseUrl, consoleUrl: hosted?.consoleUrl })
    registerAuditReadRoutes(app, engine, authServices)
    registerDeveloperRequestLogRoutes(app, engine, authServices)
    registerDeveloperChangeRoutes(app, engine, authServices)
    registerDeveloperRetrievalRoutes(app, engine, authServices, features)
  }
  registerDeveloperIdentityRoutes(app, engine, authServices, lanes, limits)
  registerDeveloperSpaceRoutes(app, engine, authServices, lanes, limiter, limits)
  registerDeveloperTreeRoutes(app, engine, authServices, lanes, limiter, limits)
  registerDeveloperFileRoutes(app, engine, authServices, lanes, limiter, limits, objectStore)
  registerDeveloperBranchRoutes(app, engine, authServices, lanes, limiter, limits)
  registerDeveloperSnapshotRoutes(app, engine, authServices, lanes, limiter, limits)
  registerDeveloperWebhookRoutes(app, engine, authServices, lanes, limiter)
  registerDeveloperEntryRoutes(app, engine, authServices, lanes, { limiter, limits }, objectStore, features)
  registerDeveloperMemoryRoutes(app, engine, authServices, lanes, { limiter, limits }, features)
  registerDeveloperProposalRoutes(app, engine, authServices, lanes, { limiter, limits })
  registerDeveloperTransferRoutes(app, engine, authServices, lanes, { limiter, limits, objectStore })
  // Operations marked `x-mirabase-feature: memory-dreaming` in the spec are registered only when dreaming is on
  // (reconciled as `cloud_developer_dreaming`).
  if (features.memoryDreaming) registerDeveloperDreamingRoutes(app, engine, authServices, lanes, limiter)
  // Operations marked `x-mirabase-feature: memory-linking` / `memory-profile` are registered only with their switch on
  // (reconciled as `cloud_developer_linking` and `cloud_developer_profile`). Both are reads.
  if (features.memoryLinking === true && lanes.servesReads) registerDeveloperMemoryGraphRoutes(app, engine, authServices, features)
  if (features.memoryProfile === true && lanes.servesReads) registerDeveloperProfileRoutes(app, engine, authServices)
  // Operations marked `x-mirabase-feature: knowledge-map` are registered only with `MIRABASE_KNOWLEDGE_MAP` on
  // (reconciled as `cloud_developer_knowledge`). All four are reads, the aggregate included.
  if (features.knowledgeMap === true && lanes.servesReads) {
    registerDeveloperKnowledgeRoutes(app, engine, authServices)
    // Entities of the knowledge layer: two reads, `knowledge-entities.ts`.
    registerDeveloperKnowledgeEntityRoutes(app, engine, authServices)
    // The source dossier (`source-dossier.ts`) rides the same switch: `GET /v2/entries/{id}/dossier` and
    // `GET /v2/spaces/{id}/files/dossier`.
    registerDeveloperDossierRoutes(app, engine, authServices)
  }
  // Operations marked `x-mirabase-feature: experience` (task records) are registered only with `MIRABASE_EXPERIENCE=on`
  // (reconciled as `cloud_developer_experience`). A write.
  if (features.experience === true && lanes.servesWrites) registerDeveloperTaskRoutes(app, engine, authServices, limiter, limits)
  // Operations marked `x-mirabase-feature: billing` in the spec are registered only when prepaid tokens are on
  // (reconciled as `cloud_developer_billing`); hosted build.
  hosted?.registerBillingRoutes(app, hostedRoutes)
  if (lanes.servesWrites) {
    registerDeveloperUploadRoutes(app, engine, authServices, objectStore, limiter, limits)
    registerDeveloperIngestRoutes(app, engine, authServices, limiter, limits)
  }
}
