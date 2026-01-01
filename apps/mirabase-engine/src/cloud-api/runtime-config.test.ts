import { expect, test } from "vitest"

import type { QueryResult, Queryable } from "@mirabase/database"
import { CloudConfigurationError, resolveCloudRuntime } from "./runtime-config.js"

/** Resolving the configuration issues no SQL; the directory only stores the handle. */
const db: Queryable = {
  query: async <Row = unknown>(): Promise<QueryResult<Row>> => ({ rows: [] }),
  exec: async (): Promise<readonly QueryResult[]> => [],
}

const SECRET = "object-store-secret-access-key-value"

const FULL_ENV = {
  MIRABASE_CLOUD_AUTH_ISSUER: "https://project.supabase.co/auth/v1",
  MIRABASE_CLOUD_AUTH_AUDIENCE: "authenticated",
  MIRABASE_OBJECT_STORE_DRIVER: "s3",
  MIRABASE_OBJECT_STORE_ENDPOINT: "https://s3.ap-southeast-1.amazonaws.com",
  MIRABASE_OBJECT_STORE_BUCKET: "mirabase-l0",
  MIRABASE_OBJECT_STORE_REGION: "ap-southeast-1",
  MIRABASE_OBJECT_STORE_ACCESS_KEY_ID: "object-store-access-key-id",
  MIRABASE_OBJECT_STORE_SECRET_ACCESS_KEY: SECRET,
  MIRABASE_OBJECT_STORE_KEY_SECRET: "object-store-key-derivation-secret",
  MIRABASE_API_KEY: "legacy-secret-value",
} as const

test("leaves the cloud face off when nothing declares it, even with generic AWS credentials present", () => {
  // A machine serving only the legacy surface, with AWS credentials for other tools in the environment.
  const env = {
    AWS_ACCESS_KEY_ID: "unrelated",
    AWS_SECRET_ACCESS_KEY: "unrelated",
    AWS_REGION: "us-east-1",
  }

  const runtime = resolveCloudRuntime(env, db)

  // Still legacy only. Only `MIRABASE_CLOUD_AUTH_*` switches the cloud surface on; `AWS_*` names are generic, and
  // treating them as a signal would refuse to start unrelated deployments.
  expect(runtime).toBeUndefined()
})

test("refuses to start when the issuer is set without an audience", () => {
  const env = { MIRABASE_CLOUD_AUTH_ISSUER: FULL_ENV.MIRABASE_CLOUD_AUTH_ISSUER }

  // A half-configured service would fail only at the first upload, after an accepted receipt was already returned, so
  // startup fails and names the missing variable.
  expect(() => resolveCloudRuntime(env, db)).toThrow(CloudConfigurationError)
  expect(() => resolveCloudRuntime(env, db)).toThrow(/MIRABASE_CLOUD_AUTH_AUDIENCE/)
})

test("refuses to start when the audience is set without an issuer", () => {
  const env = { MIRABASE_CLOUD_AUTH_AUDIENCE: "authenticated" }

  expect(() => resolveCloudRuntime(env, db)).toThrow(/MIRABASE_CLOUD_AUTH_ISSUER/)
})

test("refuses to start when cloud auth is on but no object store is configured", () => {
  const env = {
    MIRABASE_CLOUD_AUTH_ISSUER: FULL_ENV.MIRABASE_CLOUD_AUTH_ISSUER,
    MIRABASE_CLOUD_AUTH_AUDIENCE: FULL_ENV.MIRABASE_CLOUD_AUTH_AUDIENCE,
    MIRABASE_API_KEY: FULL_ENV.MIRABASE_API_KEY,
  }

  // Cloud uploads go directly to the object store, so without a bucket there is nowhere to put accepted bytes. Each of
  // the three required variables is named. The endpoint and static credentials are optional (the SDK default credential
  // chain and regional endpoint are used), so they are not required.
  expect(() => resolveCloudRuntime(env, db)).toThrow(/MIRABASE_OBJECT_STORE_BUCKET/)
  expect(() => resolveCloudRuntime(env, db)).toThrow(/MIRABASE_OBJECT_STORE_REGION/)
  expect(() => resolveCloudRuntime(env, db)).toThrow(/MIRABASE_OBJECT_STORE_KEY_SECRET/)
})

test("refuses an object store driver it cannot actually serve", () => {
  const env = { ...FULL_ENV, MIRABASE_OBJECT_STORE_DRIVER: "gcs" }

  // No silent fallback to an implementation that runs but cannot upload.
  expect(() => resolveCloudRuntime(env, db)).toThrow(/MIRABASE_OBJECT_STORE_DRIVER/)
})

test("refuses the retired r2 driver name — the s3 adapter now serves R2/MinIO too", () => {
  const env = { ...FULL_ENV, MIRABASE_OBJECT_STORE_DRIVER: "r2" }

  // `r2` is no longer a supported driver name: it is neither accepted silently nor treated as `s3`.
  expect(() => resolveCloudRuntime(env, db)).toThrow(CloudConfigurationError)
  expect(() => resolveCloudRuntime(env, db)).toThrow(/MIRABASE_OBJECT_STORE_DRIVER/)
})

test("refuses the retired MIRABASE_R2_* names outright — they are not read as aliases", () => {
  // A configuration that uses only the legacy variable names.
  const { MIRABASE_OBJECT_STORE_ENDPOINT: _e, MIRABASE_OBJECT_STORE_BUCKET: _b,
    MIRABASE_OBJECT_STORE_ACCESS_KEY_ID: _a, MIRABASE_OBJECT_STORE_SECRET_ACCESS_KEY: _s,
    MIRABASE_OBJECT_STORE_REGION: _r, MIRABASE_OBJECT_STORE_DRIVER: _d, ...rest } = FULL_ENV
  const env = {
    ...rest,
    MIRABASE_OBJECT_STORE_DRIVER: "r2",
    MIRABASE_R2_ENDPOINT: "https://accountid.r2.cloudflarestorage.com",
    MIRABASE_R2_BUCKET: "mirabase-l0",
    MIRABASE_R2_ACCESS_KEY_ID: "r2-access-key-id",
    MIRABASE_R2_SECRET_ACCESS_KEY: SECRET,
  }

  // When/Then: fail closed with a migration-shaped message, not a silent read of the
  // legacy names as if they were the new ones.
  expect(() => resolveCloudRuntime(env, db)).toThrow(CloudConfigurationError)
  expect(() => resolveCloudRuntime(env, db)).toThrow(/MIRABASE_OBJECT_STORE_DRIVER/)
})

test("refuses region=auto for the s3 driver — auto is an R2-only alias, not a real AWS region", () => {
  const env = { ...FULL_ENV, MIRABASE_OBJECT_STORE_REGION: "auto" }
  expect(() => resolveCloudRuntime(env, db)).toThrow(CloudConfigurationError)
  expect(() => resolveCloudRuntime(env, db)).toThrow(/MIRABASE_OBJECT_STORE_REGION/)
})

test("accepts the first-party posture — no endpoint, no static keys, only bucket/region/key-secret", () => {
  // static keys in config, and no endpoint override (real AWS regional endpoint).
  const {
    MIRABASE_OBJECT_STORE_ENDPOINT: _e,
    MIRABASE_OBJECT_STORE_ACCESS_KEY_ID: _a,
    MIRABASE_OBJECT_STORE_SECRET_ACCESS_KEY: _s,
    ...env
  } = FULL_ENV

  // When/Then: this is a complete, valid configuration — not a config problem.
  const runtime = resolveCloudRuntime(env, db)
  expect(runtime).toBeDefined()
  expect(runtime?.options.objectStore).toBeDefined()
})

test("refuses to run the cloud face beside an unauthenticated evo face", () => {
  const { MIRABASE_API_KEY: _omitted, ...env } = FULL_ENV

  // Colliding routes are not registered in cloud mode, but the other evo routes remain, and routes such as
  // `/v1/sync/changes` see the whole tenant. In a multi-tenant process they must not be open without authentication.
  expect(() => resolveCloudRuntime(env, db)).toThrow(/MIRABASE_API_KEY/)
})

test("refuses an issuer that is not a plain https origin", () => {
  // A plaintext issuer: JWKS and the discovery document are fetched from it and could be replaced by a man in the
  // middle.
  const env = { ...FULL_ENV, MIRABASE_CLOUD_AUTH_ISSUER: "http://project.supabase.co/auth/v1" }

  // Rejected as a configuration error, not a bare exception.
  expect(() => resolveCloudRuntime(env, db)).toThrow(CloudConfigurationError)
  expect(() => resolveCloudRuntime(env, db)).toThrow(/MIRABASE_CLOUD_AUTH_ISSUER/)
})

test("refuses to start when only the JWKS address is configured", () => {
  const env = { MIRABASE_CLOUD_AUTH_JWKS_URI: "https://keycloak.example.com/certs" }

  // Silently treating this as cloud disabled would leave operators debugging a variable that never takes effect.
  expect(() => resolveCloudRuntime(env, db)).toThrow(/MIRABASE_CLOUD_AUTH_ISSUER/)
})

test("names the JWKS variable, not the issuer, when the explicit address is malformed", () => {
  // The issuer is valid; the explicitly configured key URI is plaintext.
  const env = { ...FULL_ENV, MIRABASE_CLOUD_AUTH_JWKS_URI: "http://keycloak.example.com/certs" }

  // The error must name the right variable: both are https checks.
  expect(() => resolveCloudRuntime(env, db)).toThrow(CloudConfigurationError)
  expect(() => resolveCloudRuntime(env, db)).toThrow(/MIRABASE_CLOUD_AUTH_JWKS_URI/)
})

test("shows the explicit JWKS address in the banner and omits it when discovery is used", () => {
  // An internal IdP that exposes no discovery document, so the operator pins the key URI.
  const jwksUri = "https://keycloak.example.com/realms/mirabase/protocol/openid-connect/certs"

  const pinned = resolveCloudRuntime({ ...FULL_ENV, MIRABASE_CLOUD_AUTH_JWKS_URI: jwksUri }, db)
  const discovered = resolveCloudRuntime(FULL_ENV, db)

  // The key source is the quickest check for a miswired IdP, so it appears in the startup banner; absence means
  // discovery is used. The URI is not secret; no credential appears in the banner.
  expect(pinned?.banner.jwksUri).toBe(jwksUri)
  expect(discovered?.banner.jwksUri).toBeUndefined()
})

test("never puts a credential value into the configuration error it throws", () => {
  // The environment lacks the bucket but contains secrets.
  const { MIRABASE_OBJECT_STORE_BUCKET: _omitted, ...env } = FULL_ENV

  let message = ""
  try {
    resolveCloudRuntime(env, db)
  } catch (error) {
    message = error instanceof Error ? error.message : String(error)
  }

  // Only variable names appear, never values: startup failure logs are often pasted in full.
  expect(message).toContain("MIRABASE_OBJECT_STORE_BUCKET")
  expect(message).not.toContain(SECRET)
  expect(message).not.toContain(FULL_ENV.MIRABASE_API_KEY)
  expect(message).not.toContain(FULL_ENV.MIRABASE_OBJECT_STORE_ACCESS_KEY_ID)
})

test("assembles verifier, directory and object store once every variable is present", () => {

  const runtime = resolveCloudRuntime(FULL_ENV, db)

  // The banner contains only non-secret fields.
  expect(runtime).toBeDefined()
  expect(runtime?.options.cloudAuth.verifier).toBeDefined()
  expect(runtime?.options.cloudAuth.directory).toBeDefined()
  expect(runtime?.options.objectStore).toBeDefined()
  expect(runtime?.banner).toEqual({
    issuer: "https://project.supabase.co/auth/v1",
    audience: "authenticated",
    objectStoreDriver: "s3",
  })
})

const OBJECT_STORE_ENV = {
  MIRABASE_OBJECT_STORE_DRIVER: FULL_ENV.MIRABASE_OBJECT_STORE_DRIVER,
  MIRABASE_OBJECT_STORE_ENDPOINT: FULL_ENV.MIRABASE_OBJECT_STORE_ENDPOINT,
  MIRABASE_OBJECT_STORE_BUCKET: FULL_ENV.MIRABASE_OBJECT_STORE_BUCKET,
  MIRABASE_OBJECT_STORE_REGION: FULL_ENV.MIRABASE_OBJECT_STORE_REGION,
  MIRABASE_OBJECT_STORE_ACCESS_KEY_ID: FULL_ENV.MIRABASE_OBJECT_STORE_ACCESS_KEY_ID,
  MIRABASE_OBJECT_STORE_SECRET_ACCESS_KEY: FULL_ENV.MIRABASE_OBJECT_STORE_SECRET_ACCESS_KEY,
  MIRABASE_OBJECT_STORE_KEY_SECRET: FULL_ENV.MIRABASE_OBJECT_STORE_KEY_SECRET,
} as const

const KEY_ONLY_ENV = {
  ...OBJECT_STORE_ENV,
  MIRABASE_DEVELOPER_API: "on",
  MIRABASE_API_KEY: FULL_ENV.MIRABASE_API_KEY,
} as const

test("the developer switch off leaves the decision to MIRABASE_CLOUD_AUTH_*", () => {
  const env = { ...KEY_ONLY_ENV, MIRABASE_DEVELOPER_API: "off" }

  // Same as unset: the machine serves only the legacy surface.
  expect(resolveCloudRuntime(env, db)).toBeUndefined()
})

test("a key-only developer deployment starts without an issuer and rejects every OIDC token", async () => {
  const runtime = resolveCloudRuntime(KEY_ONLY_ENV, db)

  // The runtime exists, the banner shows no IdP, and the OIDC path rejects every token.
  expect(runtime?.banner).toEqual({ deployment: "cloud_developer", objectStoreDriver: "s3" })
  await expect(runtime?.options.cloudAuth.verifier.verifyAccessToken("anything")).resolves.toEqual({ ok: false })
})

test("a key-only developer deployment still requires MIRABASE_API_KEY", () => {
  // The key that protects `/metrics` is missing.
  const env = { ...OBJECT_STORE_ENV, MIRABASE_DEVELOPER_API: "on" }

  expect(() => resolveCloudRuntime(env, db)).toThrow(/MIRABASE_API_KEY/)
})

test("a key-only developer deployment still requires the object store", () => {
  const env = { MIRABASE_DEVELOPER_API: "on", MIRABASE_API_KEY: FULL_ENV.MIRABASE_API_KEY }

  // The error names the switch, not the issuer.
  expect(() => resolveCloudRuntime(env, db)).toThrow(CloudConfigurationError)
  expect(() => resolveCloudRuntime(env, db)).toThrow(/MIRABASE_DEVELOPER_API/)
})

test("half-configured OIDC is still refused on the developer deployment", () => {
  const env = { ...KEY_ONLY_ENV, MIRABASE_CLOUD_AUTH_ISSUER: FULL_ENV.MIRABASE_CLOUD_AUTH_ISSUER }

  // Key-only mode does not excuse a half-configured OIDC.
  expect(() => resolveCloudRuntime(env, db)).toThrow(/MIRABASE_CLOUD_AUTH_AUDIENCE/)
})

test("a developer deployment can keep OIDC alongside keys", () => {
  const env = { ...FULL_ENV, MIRABASE_DEVELOPER_API: "on" }

  const runtime = resolveCloudRuntime(env, db)

  // The deployment mode and issuer appear in the banner; credentials do not.
  expect(runtime?.banner).toEqual({
    deployment: "cloud_developer",
    issuer: FULL_ENV.MIRABASE_CLOUD_AUTH_ISSUER,
    audience: FULL_ENV.MIRABASE_CLOUD_AUTH_AUDIENCE,
    objectStoreDriver: "s3",
  })
})
