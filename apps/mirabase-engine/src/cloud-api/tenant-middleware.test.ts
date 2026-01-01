import { describe, expect, test } from "vitest"

import { currentTenantScope, runInTenantScope } from "@mirabase/database"
import { currentContext } from "../observability/context.js"
import { requestObservability } from "../observability/http.js"
import { captureLogs, log } from "../observability/logger.js"
import { PrincipalIdSchema, TenantIdSchema, type AuthServices } from "../access/auth/index.js"
import { cloudTenantScope } from "./tenant-middleware.js"

const PROCESS_TENANT = "tenant_local"

function authServices(): AuthServices {
  return {
    verifier: {
      verifyAccessToken: async (token) => ({
        ok: true,
        identity: { issuer: "https://issuer.example.test", subject: token },
      }),
    },
    directory: {
      findPrincipal: async (identity) => ({
        principal_id: PrincipalIdSchema.parse(`principal-${identity.subject}`),
        tenant_id: TenantIdSchema.parse(`tenant-${identity.subject}`),
        roles: ["member"],
        entitlements: [],
        capabilities: ["knowledge:read"],
      }),
    },
  }
}

/** The two middleware only need this small Hono Context surface. */
function fakeContext(authorization?: string): never {
  const variables = new Map<string, unknown>()
  return {
    req: {
      header: (name: string) => name.toLowerCase() === "authorization" ? authorization : undefined,
      queries: () => ({}),
      method: "GET",
      routePath: "/probe",
    },
    res: { status: 200 },
    set: (key: string, value: unknown) => variables.set(key, value),
    get: (key: string) => variables.get(key),
    header: () => {},
  } as never
}

function dbScopeTenant(): string | undefined {
  const scope = currentTenantScope()
  return scope?.kind === "tenant" ? scope.tenant : undefined
}

async function requestProbe(
  token: string | undefined,
  downstream: () => Promise<void>,
): Promise<void> {
  const context = fakeContext(token === undefined ? undefined : `Bearer ${token}`)
  await requestObservability(PROCESS_TENANT)(context, async () => {
    await runInTenantScope(PROCESS_TENANT, async () => {
      await cloudTenantScope(authServices())(context, downstream)
    })
  })
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe("cloudTenantScope observability attribution", () => {
  test("authenticated and anonymous requests use the narrowed or process tenant respectively", async () => {
    const logs = captureLogs()
    try {
      await requestProbe("alice", async () => {
        log.info("test.tenant_probe", { marker: "authenticated", db_scope_tenant: dbScopeTenant() })
      })
      await requestProbe(undefined, async () => {
        log.info("test.tenant_probe", { marker: "anonymous", db_scope_tenant: dbScopeTenant() })
      })

      const probes = logs.lines().filter((line) => line.event === "test.tenant_probe")
      expect(probes).toEqual([
        expect.objectContaining({ marker: "authenticated", tenant: "tenant-alice", db_scope_tenant: "tenant-alice" }),
        expect.objectContaining({ marker: "anonymous", tenant: PROCESS_TENANT, db_scope_tenant: PROCESS_TENANT }),
      ])
      expect(currentContext()).toBeUndefined()
      expect(currentTenantScope()).toBeUndefined()
    } finally {
      logs.restore()
    }
  })

  test("concurrent authenticated requests cannot leak tenant attribution into each other", async () => {
    const aliceStarted = deferred()
    const releaseAlice = deferred()
    const logs = captureLogs()
    try {
      const alice = requestProbe("alice", async () => {
        log.info("test.concurrent_probe", { marker: "alice-before", db_scope_tenant: dbScopeTenant() })
        aliceStarted.resolve()
        await releaseAlice.promise
        log.info("test.concurrent_probe", { marker: "alice-after", db_scope_tenant: dbScopeTenant() })
      })
      await aliceStarted.promise
      await requestProbe("bob", async () => {
        log.info("test.concurrent_probe", { marker: "bob", db_scope_tenant: dbScopeTenant() })
      })
      releaseAlice.resolve()
      await alice

      const probes = logs.lines().filter((line) => line.event === "test.concurrent_probe")
      expect(probes.find((line) => line.marker === "alice-before")).toMatchObject({
        tenant: "tenant-alice",
        db_scope_tenant: "tenant-alice",
      })
      expect(probes.find((line) => line.marker === "alice-after")).toMatchObject({
        tenant: "tenant-alice",
        db_scope_tenant: "tenant-alice",
      })
      expect(probes.find((line) => line.marker === "bob")).toMatchObject({
        tenant: "tenant-bob",
        db_scope_tenant: "tenant-bob",
      })
      expect(currentContext()).toBeUndefined()
      expect(currentTenantScope()).toBeUndefined()
    } finally {
      releaseAlice.resolve()
      logs.restore()
    }
  })
})
