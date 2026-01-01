import type { Hono, MiddlewareHandler } from "hono"

import type { DeveloperApiConfig, DeveloperApiLimits } from "../developer-api/config.js"
import type { TenantPlanCache } from "../developer-api/plans.js"
import type { Engine } from "../engine.js"
import type { AuthServices } from "../access/auth/index.js"
import type { DeveloperFeatures } from "./developer-routes.js"
import type { CloudHonoEnv } from "./http.js"
import type { CloudApiOptions } from "./options.js"

/**
 * The hosted seam, HTTP half: what the hosted service adds to the developer API's HTTP
 * composition — the multi-tenant console (sign-in, sessions, sign-up, approval, onboarding), team management, the
 * operator's account routes, product analytics, and prepaid tokens with usage control. The open build passes no
 * factory (`developer-app.ts`); the hosted build passes `createHostedExtension` (via
 * `app.ts`). Each hook is called exactly where `registerDeveloperRoutes` and `createAppShell` registered the hosted
 * code before the seam, so the order of middleware and routes of the hosted build is unchanged.
 *
 * The deep half (charges in the write path, the model-call gate, retention sweeps, product events from route handlers)
 * is `hosted-seam/ports.ts`.
 */
export type HostedRouteContext = {
  readonly engine: Engine
  readonly authServices: AuthServices
  readonly lanes: { readonly servesReads: boolean; readonly servesWrites: boolean }
  readonly limits: DeveloperApiLimits
  readonly features: DeveloperFeatures
  readonly planCache: TenantPlanCache
}

export type HostedExtension = {
  /** CORS on every route: the console's origin on `/v2` when a console is configured, otherwise `closed` itself. */
  readonly cors: (closed: MiddlewareHandler) => MiddlewareHandler
  /** The console's origin, which the request log records as the `console` client. */
  readonly consoleOrigin: string | undefined
  /** Prepaid tokens are on (`MIRABASE_DEVELOPER_BILLING=on` with a console): billing routes, middleware and `/llms.txt` section. */
  readonly billing: boolean
  /** The console session gate on `/v2/*`, before tenant scoping (a request with `Authorization` passes through). */
  readonly sessionGate: () => MiddlewareHandler<CloudHonoEnv>
  /** Product analytics on `/v2/*` and `/mcp`, outside the request limiter. */
  readonly productAnalytics: () => MiddlewareHandler<CloudHonoEnv>
  /** Prepaid tokens on `/v2/*` and `/mcp`, outside the request limiter; only when `billing`. */
  readonly billingMiddleware: (planCache: TenantPlanCache) => MiddlewareHandler<CloudHonoEnv> | undefined
  /** The request-rate limits of a prepaid tenant (by balance tier); only when `billing`. */
  readonly prepaidRateLimits:
    | ((limits: DeveloperApiLimits, tenant: string, keyId: string | undefined) => Promise<DeveloperApiLimits>)
    | undefined
  /** Console sign-in, team, operator account and onboarding routes. */
  readonly registerAccountRoutes: (app: Hono<CloudHonoEnv>, context: HostedRouteContext) => void
  /** Billing and usage-control routes; registers nothing unless `billing`. */
  readonly registerBillingRoutes: (app: Hono<CloudHonoEnv>, context: HostedRouteContext) => void
  /** The public base URL of the hosted API (`/llms.txt` and every error's `doc_url`), unless one is configured. */
  readonly publicBaseUrl: string
  /**
   * The public error catalogue with one anchor per code. Every error's `doc_url` points at its code's row
   * (`<errorDocsUrl>#<code>`); without it, at `/llms.txt`.
   */
  readonly errorDocsUrl?: string | undefined
  /** The console `/llms.txt` sends people to for signing up and creating keys. */
  readonly consoleUrl: string
  /** MCP OAuth (design 02, `MIRABASE_MCP_OAUTH=on`, needs the console). Absent: `/mcp` takes API keys only, as before. */
  readonly mcpOAuth?: HostedMcpOAuth | undefined
}

/**
 * The MCP OAuth 2.1 authorization server (`cloud-api/mcp-oauth/`, hosted-only: consent happens in the console). The open
 * build has none of it, and `/mcp` there is exactly what it was.
 */
export type HostedMcpOAuth = {
  /** The auth services of one MCP path: `mbat_` access tokens issued for that path's resource, otherwise `base`. */
  readonly authFor: (base: AuthServices, path: string) => AuthServices
  /** On an MCP path: a 401 carries `WWW-Authenticate: Bearer resource_metadata=…` (RFC 9728). */
  readonly challenge: (path: string) => MiddlewareHandler<CloudHonoEnv>
  /** On `/v2/*`: an `mbat_` access token is 401 `token_audience_mismatch` (its audience is the MCP resource only). */
  readonly rejectOnRest: () => MiddlewareHandler<CloudHonoEnv>
  /** Discovery documents, `/oauth/*`, and the console's consent and connection routes under `/v2/oauth`. */
  readonly registerRoutes: (app: Hono<CloudHonoEnv>, context: HostedRouteContext) => void
}

export type HostedExtensionContext = {
  readonly engine: Engine
  readonly env: Readonly<Record<string, string | undefined>>
  readonly developerApi: DeveloperApiConfig
  readonly cloud: CloudApiOptions
}

/** Called once per app, when `createAppShell` composes the developer API. Throws on an invalid hosted configuration. */
export type HostedExtensionFactory = (context: HostedExtensionContext) => HostedExtension
