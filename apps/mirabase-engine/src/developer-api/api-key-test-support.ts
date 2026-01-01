import type { Queryable } from "@mirabase/database"
import { bindDbToScope } from "@mirabase/database"

import {
  API_KEY_ISSUER,
  createApiKeyVerifier,
  createCompositeTokenVerifier,
  createPgPrincipalDirectory,
  generateApiKeyToken,
  hashApiKeyToken,
  type AuthServices,
  type Capability,
} from "../access/auth/index.js"
import { createCloudTestAuthServices, createCloudTestFixture, type CloudTestFixture } from "../cloud-api/test-fixture.js"
import type { Engine } from "../engine.js"
import { newId } from "../ids.js"

export const ALL_CAPABILITIES: readonly Capability[] = [
  "knowledge:read", "knowledge:answer", "knowledge:write", "knowledge:manage", "memory:candidate", "memory:confirm",
]

export type SeedApiKey = {
  readonly principalId: string
  readonly tenant?: string
  readonly capabilities?: readonly Capability[]
  readonly allowedSpaceIds?: readonly string[]
  readonly expiresAtSql?: string
}

export type SeededApiKey = { readonly id: string; readonly token: string }

/**
 * Inserts the key row directly: issuing rules are covered by the tests of `issueApiKey`, and callers here need keys of
 * any shape.
 */
export async function seedApiKey(db: Queryable, input: SeedApiKey): Promise<SeededApiKey> {
  const id = newId("key")
  const token = generateApiKeyToken()
  const tenant = input.tenant ?? "tenant-acme"
  await db.query(
    `INSERT INTO api_keys (tenant, id, principal_id, name, prefix, secret_hash, capabilities,
                           allowed_space_ids, expires_at, created_by)
     VALUES ($1, $2, $3, 'test key', $4, $5, $6::text[], $7::text[], ${input.expiresAtSql ?? "NULL"}, $3)`,
    [tenant, id, input.principalId, token.slice(0, 12), hashApiKeyToken(token),
      input.capabilities ?? ALL_CAPABILITIES, input.allowedSpaceIds ?? null],
  )
  await db.query(
    "INSERT INTO principal_identities (issuer, subject, principal_id) VALUES ($1, $2, $3)",
    [API_KEY_ISSUER, id, input.principalId],
  )
  return { id, token }
}

export function keyHeaders(token: string, extra: Readonly<Record<string, string>> = {}): Readonly<Record<string, string>> {
  return { authorization: `Bearer ${token}`, "content-type": "application/json", ...extra }
}

/**
 * The key branch uses the real database and verifier, and the OIDC branch keeps the fixture's fake identity, so one app
 * can seed with `cloudHeaders` as a session and hit the same routes with a real key.
 */
function keyAwareAuth(engineOf: () => Engine): AuthServices {
  const session = createCloudTestAuthServices()
  const db: Queryable = {
    query: (sql, params) => engineOf().db.query(sql, params),
    exec: (sql) => engineOf().db.exec(sql),
  }
  const keys = createPgPrincipalDirectory(db)
  return {
    verifier: createCompositeTokenVerifier({ apiKeys: createApiKeyVerifier(db), oidc: session.verifier }),
    directory: {
      findPrincipal: (identity) => (identity.issuer === API_KEY_ISSUER ? keys : session.directory).findPrincipal(identity),
    },
  }
}

export type ApiKeyFixture = CloudTestFixture & {
  /** Cross-tenant handle for inserting fixture rows directly. */
  readonly admin: Queryable
  readonly seedKey: (input: SeedApiKey) => Promise<SeededApiKey>
}

export async function createApiKeyFixture(
  options: Parameters<typeof createCloudTestFixture>[0] = {},
): Promise<ApiKeyFixture> {
  let engine: Engine | undefined
  const fixture = await createCloudTestFixture({
    ...options,
    onEngine: (created) => {
      engine = created
      options.onEngine?.(created)
    },
    cloudAuth: keyAwareAuth(() => {
      if (engine === undefined) throw new Error("engine not ready")
      return engine
    }),
  })
  const admin = bindDbToScope(fixture.engine.db, { kind: "all", reason: "api-key-fixture" })
  return { ...fixture, admin, seedKey: (input) => seedApiKey(admin, input) }
}
