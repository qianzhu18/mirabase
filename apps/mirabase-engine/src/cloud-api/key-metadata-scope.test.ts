import { Hono } from "hono"
import { expect, test } from "vitest"

import { EngineError } from "../engine-error.js"
import { PrincipalIdSchema, TenantIdSchema, type AuthContext, type AuthServices } from "../access/auth/index.js"
import { assertNotSpaceBoundKey } from "./delegation-bounds.js"
import { authenticateCloudRequest, type CloudHonoEnv } from "./http.js"
import { assertMetadataScopeRoute, scopedWriteLabels } from "./key-metadata-scope.js"
import { authContentNarrowed } from "../access/space-access.js"

// Pure-function checks for keys with a metadata scope. Route behavior is covered in
// `developer-api/key-metadata-scope.test.ts`.

const PRINCIPAL = {
  principal_id: PrincipalIdSchema.parse("principal-alice"),
  tenant_id: TenantIdSchema.parse("tenant-acme"),
  roles: ["tenant_admin"],
  entitlements: [],
  capabilities: ["knowledge:read", "knowledge:write"],
} satisfies Partial<AuthContext>
const PLAIN: AuthContext = { ...PRINCIPAL, api_key: { key_id: "key_1" } }
const SCOPED: AuthContext = { ...PRINCIPAL, api_key: { key_id: "key_2", metadata_scope: [["customer=acme", "customer=shared"], ["team=ops"]] } }

function codeOf(run: () => unknown): string | undefined {
  try {
    run()
    return undefined
  } catch (error) {
    return error instanceof EngineError ? error.code : `unexpected: ${String(error)}`
  }
}

test("a scoped key passes only allowlisted routes, HEAD counts as GET, and an unscoped key is unrestricted", () => {
  for (const [method, path] of [["GET", "/v2/entries"], ["HEAD", "/v2/entries/ent_1/content"], ["POST", "/v2/retrieval/search"], ["POST", "/mcp"]] as const) {
    expect(codeOf(() => { assertMetadataScopeRoute(SCOPED, method, path) }), `${method} ${path}`).toBeUndefined()
  }
  for (const [method, path] of [
    ["POST", "/v2/api-keys"], ["GET", "/v2/audit/events"], ["DELETE", "/v2/entries/ent_1"], ["POST", "/v2/entries"],
    ["GET", "/v2/entries/ent_1/content/extra"], ["GET", "/v2/spaces/s/tree"], ["POST", "/v2/memories"], ["GET", "/v2/entries/"],
  ] as const) {
    expect(codeOf(() => { assertMetadataScopeRoute(SCOPED, method, path) }), `${method} ${path}`).toBe("scoped_key_route_unavailable")
    expect(codeOf(() => { assertMetadataScopeRoute(PLAIN, method, path) }), `${method} ${path}`).toBeUndefined()
  }
})

test("a route that resolves the identity itself also checks the allowlist", async () => {
  const app = new Hono<CloudHonoEnv>()
  // Simulates a middleware that set `pathScoped` without checking the allowlist for this request: the identity is
  // attached directly.
  app.use(async (context, next) => {
    context.set("pathScoped", true)
    context.set("cloudAuth", context.req.header("x-test-key") === "scoped" ? SCOPED : PLAIN)
    await next()
  })
  app.all("*", async (context) => {
    const auth = await authenticateCloudRequest(context, {} as AuthServices)
    return context.json({ path_scoped: auth.path_scoped })
  })
  app.onError((error, context) => context.json({ code: error instanceof EngineError ? error.code : "unexpected" }, 403))
  const call = async (path: string, key: string): Promise<unknown> => (await app.request(path, { headers: { "x-test-key": key } })).json()
  expect(await call("/v2/audit/events", "scoped")).toEqual({ code: "scoped_key_route_unavailable" })
  expect(await call("/v2/whoami", "scoped")).toEqual({ path_scoped: true })
  expect(await call("/v2/audit/events", "plain")).toEqual({ path_scoped: true })
})

test("account-level and tenant-level operations treat a scoped key as a narrowed credential", () => {
  expect(authContentNarrowed(SCOPED)).toBe(true)
  expect(authContentNarrowed(PLAIN)).toBe(false)
  expect(authContentNarrowed({ ...PRINCIPAL, api_key: { key_id: "key_3", allowed_space_ids: ["col_a"] } })).toBe(true)
  expect(codeOf(() => { assertNotSpaceBoundKey(SCOPED, "rotate an API key") })).toBe("forbidden")
  expect(codeOf(() => { assertNotSpaceBoundKey(PLAIN, "rotate an API key") })).toBeUndefined()
})

test("written labels take the first value of each group, a key that is only a prefix of another is a different key, and another value on a scope key is a 403", () => {
  expect(scopedWriteLabels(PLAIN, ["topic=x"])).toEqual(["topic=x"])
  expect(scopedWriteLabels(SCOPED, ["topic=x", "customer_id=7"])).toEqual(["customer=acme", "customer_id=7", "team=ops", "topic=x"])
  expect(scopedWriteLabels(SCOPED, ["customer=acme"])).toEqual(["customer=acme", "team=ops"])
  for (const labels of [["customer=shared"], ["customer=globex"], ["customer=acme", "customer=shared"], ["team=dev"], ["customer=acme=x"], ["customer=ACME"]]) {
    expect(codeOf(() => scopedWriteLabels(SCOPED, labels)), labels.join(",")).toBe("outside_metadata_scope")
  }
})
