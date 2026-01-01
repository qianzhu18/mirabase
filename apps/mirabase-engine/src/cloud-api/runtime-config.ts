import type { Queryable } from "@mirabase/database"

import { DEVELOPER_API_ENV, resolveDeveloperApiConfig } from "../developer-api/config.js"
import {
  createApiKeyVerifier,
  createCompositeTokenVerifier,
  createOidcJwtVerifier,
  createPgPrincipalDirectory,
  OidcJwtConfigurationError,
  type IdentityTokenVerifier,
} from "../access/auth/index.js"
import type { CloudApiOptions } from "./options.js"
import {
  createObjectStoreFromEnv,
  objectStoreConfigProblem,
  objectStoreDriver,
  OBJECT_STORE_DRIVER_ENV,
  type ObjectStore,
} from "../object-store/index.js"

/**
 * Decides whether a production process mounts the cloud surface. It is mounted only when fully configured, never
 * partially.
 */

export const CLOUD_ISSUER_ENV = "MIRABASE_CLOUD_AUTH_ISSUER"
export const CLOUD_AUDIENCE_ENV = "MIRABASE_CLOUD_AUTH_AUDIENCE"
/**
 * Explicit JWKS URI, optional. Without it OIDC discovery is used (`${issuer}/.well-known/openid-configuration` →
 * `jwks_uri`). It exists because internal IdPs often expose no discovery document.
 */
export const CLOUD_JWKS_URI_ENV = "MIRABASE_CLOUD_AUTH_JWKS_URI"
export const LEGACY_API_KEY_ENV = "MIRABASE_API_KEY"

export type CloudRuntimeEnv = Readonly<Record<string, string | undefined>>

/** Lines for the startup banner. Non-secret fields only: issuer, audience, JWKS URI and driver name. */
export type CloudRuntimeBanner = {
  /** Present only in the `cloud_developer` deployment mode; absent means the `/v1` cloud surface. */
  readonly deployment?: "cloud_developer"
  /** A key-only `cloud_developer` deployment has no OIDC, so `issuer` and `audience` are absent. */
  readonly issuer?: string
  readonly audience?: string
  /** Present only when the URI is configured explicitly. Absent means keys are found through discovery. */
  readonly jwksUri?: string
  readonly objectStoreDriver: string
}

export type CloudRuntime = {
  readonly options: CloudApiOptions
  readonly banner: CloudRuntimeBanner
}

/**
 * The cloud configuration is incomplete. Messages contain variable names only, never values: startup failure logs are
 * often pasted in full.
 */
export class CloudConfigurationError extends Error {
  override readonly name = "CloudConfigurationError"

  constructor(reason: string) {
    super(`cloud surface configuration is incomplete; refusing to start: ${reason}`)
  }
}

/**
 * A key-only deployment has no IdP and accepts no credential other than keys on `/v2`, so the OIDC path rejects
 * everything. It is not modeled as a missing verifier: an absent value in the auth chain would eventually be read as
 * allow by some branch.
 */
const NO_OIDC_VERIFIER: IdentityTokenVerifier = {
  verifyAccessToken: async () => ({ ok: false }),
}

function trimmed(env: CloudRuntimeEnv, key: string): string | undefined {
  const value = env[key]?.trim()
  return value === undefined || value === "" ? undefined : value
}

/**
 * Assembles the cloud surface. Returns `undefined` when the machine serves only the legacy surface; this behavior must
 * be preserved.
 *
 * Only `MIRABASE_CLOUD_AUTH_*` switches it on. With the SDK default credential chain, generic names such as
 * `AWS_ACCESS_KEY_ID` may exist in the environment for unrelated tools, and treating them as a signal would refuse to
 * start unrelated deployments. The auth variables are specific to this repository, so setting one is an explicit
 * choice.
 *
 * Throws on partial configuration. A half-configured service would fail only at the first upload, after the `202
 * accepted` receipt was already sent.
 */
export function resolveCloudRuntime(
  env: CloudRuntimeEnv,
  db: Queryable,
  /**
   * An already built object store. `server.ts` creates it before the engine (workers also fetch originals by
   * object_ref), so it is passed in: two instances would hold separate client state and could diverge. When omitted,
   * one is built from env.
   */
  objectStore?: ObjectStore,
): CloudRuntime | undefined {
  const issuer = trimmed(env, CLOUD_ISSUER_ENV)
  const audience = trimmed(env, CLOUD_AUDIENCE_ENV)
  const jwksUri = trimmed(env, CLOUD_JWKS_URI_ENV)
  // The `cloud_developer` deployment mode is itself a cloud runtime but may omit the IdP: `MIRABASE_API_KEY` is
  // enforced by its own config resolution (it protects `/metrics`) and the object store is still required. Setting any
  // OIDC variable still makes partial configuration an error.
  const developerApi = resolveDeveloperApiConfig(env)
  if (!declaresCloudOidc(env) && developerApi === undefined) return undefined
  // Check in order and throw only the first problem, keeping the wording and order of single errors.
  // `startup-config.ts` collects the same list to report everything at startup.
  const problem = cloudConfigurationProblems(env, developerApi !== undefined)[0]
  if (problem !== undefined) throw problem

  const oidc = issuer === undefined || audience === undefined
    ? NO_OIDC_VERIFIER
    : buildVerifier(issuer, audience, jwksUri)
  // `server.ts` takes the verifier from here, so every assembly path shares this single
  // place. When the switch is off the composite layer is not added: `mb_live_` tokens are rejected by OIDC and no extra
  // SQL is issued.
  const verifier = developerApi === undefined ? oidc
    : createCompositeTokenVerifier({
      apiKeys: createApiKeyVerifier(db),
      oidc,
    })
  return {
    options: {
      cloudAuth: { verifier, directory: createPgPrincipalDirectory(db) },
      objectStore: objectStore ?? createObjectStoreFromEnv(env),
    },
    banner: {
      ...(developerApi === undefined ? {} : { deployment: developerApi.deployment }),
      ...(issuer === undefined ? {} : { issuer }),
      ...(audience === undefined ? {} : { audience }),
      ...(jwksUri === undefined ? {} : { jwksUri }),
      objectStoreDriver: objectStoreDriver(env),
    },
  }
}

/**
 * Setting any of the three OIDC variables declares the cloud surface; partial configuration is reported by the list
 * below.
 */
export function declaresCloudOidc(env: CloudRuntimeEnv): boolean {
  return trimmed(env, CLOUD_ISSUER_ENV) !== undefined || trimmed(env, CLOUD_AUDIENCE_ENV) !== undefined
    || trimmed(env, CLOUD_JWKS_URI_ENV) !== undefined
}

/**
 * Lists everything missing or wrong in the configuration once the cloud surface is on (OIDC declared or `developerApi`
 * true), in the order `resolveCloudRuntime` checks. `resolveCloudRuntime` throws only the first; the startup preflight
 * (`startup-config.ts`) reports them all with other problems.
 */
export function cloudConfigurationProblems(env: CloudRuntimeEnv, developerApi: boolean): readonly CloudConfigurationError[] {
  const issuer = trimmed(env, CLOUD_ISSUER_ENV)
  const audience = trimmed(env, CLOUD_AUDIENCE_ENV)
  const declaresOidc = declaresCloudOidc(env)
  const problems: CloudConfigurationError[] = []
  // A JWKS URI alone also declares OIDC: silently treating it as cloud disabled would leave operators debugging a
  // variable that never takes effect. If any of the three is set, the two required ones must be present.
  if (declaresOidc && issuer === undefined) {
    problems.push(new CloudConfigurationError(
      `${audience === undefined ? CLOUD_JWKS_URI_ENV : CLOUD_AUDIENCE_ENV} is set but ${CLOUD_ISSUER_ENV} is not`,
    ))
  }
  if (declaresOidc && audience === undefined) {
    problems.push(new CloudConfigurationError(`${CLOUD_ISSUER_ENV} is set but ${CLOUD_AUDIENCE_ENV} is not`))
  }

  // Cloud writes return a receipt first and send bytes directly to the object store; without a bucket the accepted
  // bytes have nowhere to go.
  const storeProblem = objectStoreConfigProblem(env)
  if (storeProblem !== undefined) {
    problems.push(new CloudConfigurationError(
      `${developerApi ? DEVELOPER_API_ENV : CLOUD_ISSUER_ENV} is set, but ${storeProblem}`
        + ` (driver variable ${OBJECT_STORE_DRIVER_ENV}; default s3)`,
    ))
  }

  // Colliding evo routes are not registered in cloud mode (deployment modes are mutually exclusive in app.ts), but the
  // others remain: `/v1/sync/changes` alone can return the text of a whole tenant, and they are guarded only by
  // `MIRABASE_API_KEY`. A cloud process is multi-tenant, so they must not be open to anyone who can reach the port. On
  // the developer API `resolveDeveloperApiConfig` already requires it, so it is not reported twice.
  if (!developerApi && trimmed(env, LEGACY_API_KEY_ENV) === undefined) {
    problems.push(new CloudConfigurationError(
      `${LEGACY_API_KEY_ENV} is required when the cloud surface is on: the same process still serves legacy routes`
        + " (such as /v1/sync/changes, which see the whole tenant); without it they are open without authentication",
    ))
  }
  return problems
}

/**
 * The verifier validation (https, no userinfo, query or hash) throws without context. Convert it to a configuration
 * error that names the variable.
 */
function buildVerifier(issuer: string, audience: string, jwksUri: string | undefined) {
  try {
    return createOidcJwtVerifier({
      issuer,
      audience,
      ...(jwksUri === undefined ? {} : { jwksUri }),
    })
  } catch (error) {
    if (error instanceof OidcJwtConfigurationError) {
      throw new CloudConfigurationError(
        error.problem === "jwks_uri"
          ? `${CLOUD_JWKS_URI_ENV} is not a valid JWKS URL`
            + " (must be an https URL without a fragment or credentials)"
          : `${CLOUD_ISSUER_ENV} / ${CLOUD_AUDIENCE_ENV} is not a valid verifier configuration`
            + " (the issuer must be an https URL without a query string, fragment or credentials)",
      )
    }
    throw error
  }
}
