import { expect, test } from "vitest"

import {
  assertNoAuthContextHeaderOverrides,
  assertNoAuthContextOverrides,
  resolveAuthContext,
} from "./context.js"
import {
  CapabilitySchema,
  DirectoryPrincipalSchema,
  PrincipalIdSchema,
  TenantIdSchema,
  type AuthRequestInput,
  type AuthServices,
  type DirectoryPrincipal,
  type VerifiedExternalIdentity,
  type VerifiedMcpDelegation,
} from "./model.js"

const ALICE_IDENTITY = {
  issuer: "https://project.supabase.co/auth/v1",
  subject: "2c48537e-b79c-48b3-a0fe-53375b783f08",
} satisfies VerifiedExternalIdentity

const MEMBER_PRINCIPAL = {
  principal_id: PrincipalIdSchema.parse("principal-alice"),
  tenant_id: TenantIdSchema.parse("tenant-acme"),
  roles: ["member"],
  entitlements: ["plan:pro"],
  capabilities: ["knowledge:read", "memory:candidate"],
} satisfies DirectoryPrincipal

function servicesFor(principal: DirectoryPrincipal | undefined): AuthServices {
  return {
    verifier: {
      verifyAccessToken: async (token) => token === "opaque-alice-token"
        ? { ok: true, identity: ALICE_IDENTITY }
        : { ok: false },
    },
    directory: {
      findPrincipal: async (identity) => identity.subject === ALICE_IDENTITY.subject
        ? principal
        : undefined,
    },
  }
}

test("derives an auth context from a verified identity and the server directory", async () => {
  // Given: a verifier that recognizes one opaque token and a server-owned principal record.
  const services = servicesFor(MEMBER_PRINCIPAL)

  // When: the request boundary resolves the bearer credential.
  const context = await resolveAuthContext(
    { authorization: "Bearer opaque-alice-token" },
    services,
  )

  // Then: only the directory-backed authorization context crosses the boundary.
  expect(context).toEqual({
    principal_id: "principal-alice",
    tenant_id: "tenant-acme",
    roles: ["member"],
    entitlements: ["plan:pro"],
    capabilities: ["knowledge:read", "memory:candidate"],
  })
})

test("gives an Agent exactly the least-privilege default capabilities", async () => {
  // Given: an Agent principal whose directory record does not override capabilities.
  const principal: DirectoryPrincipal = {
    principal_id: MEMBER_PRINCIPAL.principal_id,
    tenant_id: MEMBER_PRINCIPAL.tenant_id,
    roles: ["agent"],
    entitlements: MEMBER_PRINCIPAL.entitlements,
  }

  // When: its verified identity is resolved.
  const context = await resolveAuthContext(
    { authorization: "Bearer opaque-alice-token" },
    servicesFor(principal),
  )

  // Then: no answer, write, memory, or management authority is implied.
  expect(context.capabilities).toEqual(["knowledge:read"])
})

test("preserves verified delegation for the same directory-backed subject without a persisted Agent role", async () => {
  const delegation: VerifiedMcpDelegation = {
    marker: "v1",
    grant_id: "62136bf9-9a6b-4d75-9654-aea00109cf2a",
    grant_version: 7,
    actions: ["read"],
    space_ids: ["space-primary"],
    jti: "delegated-jti-7",
    client_id: "evo-agent",
  }
  const services: AuthServices = {
    verifier: {
      verifyAccessToken: async () => ({ ok: true, identity: ALICE_IDENTITY, delegation }),
    },
    directory: { findPrincipal: async () => MEMBER_PRINCIPAL },
  }

  await expect(resolveAuthContext({ authorization: "Bearer delegated" }, services)).resolves.toMatchObject({
    roles: ["member"],
    delegation,
  })
})

const OVERRIDE_ATTEMPTS = [
  {
    name: "query tenant_id",
    request: { authorization: "Bearer opaque-alice-token", query: { tenant_id: "tenant-other" } },
    field: "query.tenant_id",
  },
  {
    name: "query user_id",
    request: { authorization: "Bearer opaque-alice-token", query: { user_id: "user-other" } },
    field: "query.user_id",
  },
  {
    name: "nested body principal_id",
    request: {
      authorization: "Bearer opaque-alice-token",
      body: { items: [{ principal_id: "principal-other" }] },
    },
    field: "body.items[0].principal_id",
  },
  {
    name: "body roles",
    request: { authorization: "Bearer opaque-alice-token", body: { roles: ["owner"] } },
    field: "body.roles",
  },
  {
    name: "body capabilities",
    request: {
      authorization: "Bearer opaque-alice-token",
      body: { options: { capabilities: ["knowledge:manage"] } },
    },
    field: "body.options.capabilities",
  },
] as const satisfies readonly {
  readonly name: string
  readonly request: AuthRequestInput
  readonly field: string
}[]

test.each(OVERRIDE_ATTEMPTS)("rejects the $name override before context resolution", async ({ request, field }) => {
  // Given: a valid credential paired with a client-controlled authorization field.
  const services = servicesFor(MEMBER_PRINCIPAL)

  // When: the request crosses the auth boundary.
  const resolution = resolveAuthContext(request, services)

  // Then: the attempt fails closed and identifies the rejected input path.
  await expect(resolution).rejects.toMatchObject({
    code: "identity_override",
    status: 403,
    field,
  })
})

test("rejects identity fields in a request-shaped object", () => {
  // Given: a route request model containing a client-supplied camel-case principal.
  const requestModel = { filters: { principalId: "principal-other" } }

  // When/Then: the reusable route guard rejects it at the request root.
  expect(() => assertNoAuthContextOverrides(requestModel)).toThrow(expect.objectContaining({
    code: "identity_override",
    field: "request.filters.principalId",
  }))
})

test("allows ordinary HTTP metadata through the identity-header guard", () => {
  expect(() => assertNoAuthContextHeaderOverrides({
    authorization: "Bearer opaque-alice-token",
    "x-request-id": "req-safe-header",
    "content-type": "application/json",
    "user-agent": "mirabase-sdk/0.6.7",
  })).not.toThrow()
})

test.each(["tenant-id", "x-tenant-id", "x-mirabase-principal-id"])(
  "rejects the %s identity-coordinate header",
  (name) => {
    expect(() => assertNoAuthContextHeaderOverrides({ [name]: "forged" })).toThrow(
      expect.objectContaining({ code: "identity_override", field: `header.${name}` }),
    )
  },
)

test("uses the same unauthorized result for an invalid token and an unmapped identity", async () => {
  // Given: one invalid credential and one valid credential absent from the directory.
  const services = servicesFor(undefined)

  // When: both credentials cross the boundary.
  const invalid = resolveAuthContext({ authorization: "Bearer invalid-token" }, services)
  const unmapped = resolveAuthContext({ authorization: "Bearer opaque-alice-token" }, services)

  // Then: callers cannot enumerate whether the external identity exists.
  await expect(invalid).rejects.toMatchObject({ code: "unauthorized", status: 401 })
  await expect(unmapped).rejects.toMatchObject({ code: "unauthorized", status: 401 })
})

test("rejects unknown capabilities at the directory parse boundary", () => {
  // Given: a misspelled capability from a server-side directory adapter.
  const record = { ...MEMBER_PRINCIPAL, capabilities: ["knowledge:delete"] }

  // When: the capability-bearing record is parsed.
  const parsed = DirectoryPrincipalSchema.safeParse(record)

  // Then: the fixed capability union fails closed.
  expect(parsed.success).toBe(false)
  expect(CapabilitySchema.safeParse("knowledge:delete").success).toBe(false)
})
