import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { openDb } from "../../db/db.js"
import { resolveAuthContext } from "./context.js"
import { createPgPrincipalDirectory } from "./pg-directory.js"
import { VerifiedExternalIdentitySchema, type VerifiedExternalIdentity } from "./model.js"

const ACME = VerifiedExternalIdentitySchema.parse({
  issuer: "https://acme.idp.example.test",
  subject: "shared-subject",
})
const PARTNER = VerifiedExternalIdentitySchema.parse({
  issuer: "https://partner.idp.example.test",
  subject: "shared-subject",
})

let db: Db

async function seedPrincipal(input: {
  readonly id: string
  readonly tenant: string
  readonly roles: readonly string[]
  readonly entitlements: readonly string[]
  readonly capabilities: readonly string[]
  readonly identity: VerifiedExternalIdentity
}): Promise<void> {
  await db.query(
    `INSERT INTO principals (id, tenant, roles, entitlements, capabilities)
     VALUES ($1, $2, $3, $4, $5)`,
    [input.id, input.tenant, [...input.roles], [...input.entitlements], [...input.capabilities]],
  )
  await db.query(
    "INSERT INTO principal_identities (issuer, subject, principal_id) VALUES ($1, $2, $3)",
    [input.identity.issuer, input.identity.subject, input.id],
  )
}

beforeEach(async () => {
  db = await openDb()
})

afterEach(async () => {
  await db.close()
})

test("resolves a registered external identity to its principal, tenant and authorization labels", async () => {
  await seedPrincipal({
    id: "principal-alice",
    tenant: "tenant-acme",
    roles: ["member", "agent"],
    entitlements: ["plan:pro"],
    capabilities: ["knowledge:read", "knowledge:write"],
    identity: ACME,
  })
  const directory = createPgPrincipalDirectory(db)

  const found = await directory.findPrincipal(ACME)

  // All three label sets come back verbatim, with exactly the stored capabilities.
  expect(found).toEqual({
    principal_id: "principal-alice",
    tenant_id: "tenant-acme",
    roles: ["member", "agent"],
    entitlements: ["plan:pro"],
    capabilities: ["knowledge:read", "knowledge:write"],
  })
})

test("returns undefined for an unregistered identity instead of inventing a tenant", async () => {
  const directory = createPgPrincipalDirectory(db)

  const found = await directory.findPrincipal(ACME)

  // A missing identity is not found: no default tenant or capability is invented.
  expect(found).toBeUndefined()
})

test("keeps two issuers apart when they hand out the same subject", async () => {
  // Two IdPs issue "shared-subject" to different people.
  await seedPrincipal({
    id: "principal-acme",
    tenant: "tenant-acme",
    roles: ["member"],
    entitlements: [],
    capabilities: ["knowledge:manage"],
    identity: ACME,
  })
  await seedPrincipal({
    id: "principal-partner",
    tenant: "tenant-partner",
    roles: ["member"],
    entitlements: [],
    capabilities: ["knowledge:read"],
    identity: PARTNER,
  })
  const directory = createPgPrincipalDirectory(db)

  const acme = await directory.findPrincipal(ACME)
  const partner = await directory.findPrincipal(PARTNER)

  // The subject alone is not an identity; a lookup by subject only would cross tenants.
  expect(acme).toMatchObject({ tenant_id: "tenant-acme", capabilities: ["knowledge:manage"] })
  expect(partner).toMatchObject({ tenant_id: "tenant-partner", capabilities: ["knowledge:read"] })
})

test("grants an agent-role principal exactly what the directory row says, not the role default", async () => {
  // A principal whose roles include agent and whose capabilities are explicitly empty. `resolveAuthContext` fills agent
  // defaults when the directory gives no capabilities, but the PG directory always states them.
  await seedPrincipal({
    id: "principal-agent",
    tenant: "tenant-acme",
    roles: ["agent"],
    entitlements: [],
    capabilities: [],
    identity: ACME,
  })
  const directory = createPgPrincipalDirectory(db)

  // The verifier accepts everything; only the directory is under test.
  const context = await resolveAuthContext(
    { authorization: "Bearer token" },
    {
      verifier: { verifyAccessToken: async () => ({ ok: true, identity: ACME }) },
      directory,
    },
  )

  // Empty stays empty: the directory row decides the capabilities.
  expect(context.roles).toEqual(["agent"])
  expect(context.capabilities).toEqual([])
})
