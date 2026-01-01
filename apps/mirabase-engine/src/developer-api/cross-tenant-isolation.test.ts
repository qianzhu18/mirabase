import { randomBytes } from "node:crypto"

import { afterAll, beforeAll, expect, test } from "vitest"

import { processUntilIdle } from "../ingest.js"
import { flushRequestLogs } from "../request-logs/sink.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import type { WebhookRuntime } from "../webhooks/runtime.js"
import { createWebhookSecretBox } from "../webhooks/secret.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"

/**
 * Cross-tenant sweep over the whole `/v2` route table.
 *
 * Two tenants get the same kind of data through the API (a file, a second Space, a memory, a webhook, a snapshot, a
 * branch, an export job, an upload, a retrieval trace and a context pack). Then every route in the runtime route table,
 * read and write, is called with tenant A's unrestricted admin key and tenant B's ids and paths substituted for every
 * path parameter. The route list is read from the app at run time, so a new route is swept without editing this file;
 * a new path parameter name fails the test until it is mapped below.
 *
 * Asserted for every route:
 * - no response (status, headers, body) contains a marker of tenant B that was not in the request itself: B's ids,
 *   tenant and principal names, file path and the text written into B's file and memory;
 * - a route that names B's objects never answers 2xx;
 * - the answer for B's real ids equals the answer for ids of the same shape that exist nowhere (status and error
 *   code), so a caller cannot tell "exists in another tenant" from "does not exist";
 * - after the sweep, B's data is unchanged when read with B's own key.
 *
 * The same requests with B's own key reach a large share of the routes, which shows the substitutions point at live
 * objects and the sweep is not refused for an unrelated reason.
 */

const ENV = {
  MIRABASE_DEVELOPER_API: "on",
  MIRABASE_API_KEY: "isolation-ops-key",
  MIRABASE_MEMORY_DREAMING: "on",
  MIRABASE_MEMORY_LINKING: "on",
  MIRABASE_MEMORY_PROFILE: "on",
  MIRABASE_KNOWLEDGE_MAP: "on",
  MIRABASE_EXPERIENCE: "on",
  // The sweep sends several requests per route from one key; the per-key rate is not what is under test.
  MIRABASE_DEVELOPER_READ_RPM: "100000",
  MIRABASE_DEVELOPER_WRITE_RPM: "100000",
  MIRABASE_DEVELOPER_SLOT_WAIT_MS: "1",
} as const

type Json = Record<string, unknown>

type TenantWorld = {
  readonly label: string
  readonly tenant: string
  readonly principal: string
  readonly key: SeededApiKey
  readonly space: string
  readonly path: string
  readonly marker: string
  /** Path parameter name to a live id of this tenant. */
  readonly params: Map<string, string>
}

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let alpha: TenantWorld
let beta: TenantWorld

function send(method: string, url: string, token: string, body?: unknown): Promise<Response> {
  return Promise.resolve(app.request(url, {
    method,
    headers: keyHeaders(token),
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  }))
}

/** Seeding steps that did not succeed, reported by the first test. */
const seedFailures: string[] = []

async function okJson(response: Response, label: string): Promise<Json | undefined> {
  if (response.status >= 300) {
    seedFailures.push(`${label}: ${String(response.status)} ${(await response.text()).slice(0, 300)}`)
    return undefined
  }
  const text = await response.text()
  try { return JSON.parse(text) as Json } catch { throw new Error(`${label}: not JSON: ${text.slice(0, 200)}`) }
}

function idOf(body: Json | undefined, ...keys: string[]): string | undefined {
  let current: unknown = body
  for (const key of keys) {
    if (typeof current !== "object" || current === null) return undefined
    current = (current as Json)[key]
  }
  return typeof current === "string" ? current : undefined
}

async function seedTenant(label: string, tenant: string, principal: string, space: string): Promise<TenantWorld> {
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = $1", [principal])
  const key = await fixture.seedKey({ principalId: principal, tenant })
  const marker = `${label}-marker-${randomBytes(6).toString("hex")}`
  const path = `/notes/${label}-plan.md`
  const params = new Map<string, string>([["space_id", space], ["principal_id", principal], ["key_id", key.id], ["tenant_id", tenant]])
  const put = (url: string, body: unknown, method = "POST") => send(method, url, key.token, body)

  const file = await okJson(await Promise.resolve(app.request(`/v2/spaces/${space}/files?path=${encodeURIComponent(path)}`, {
    method: "PUT", headers: keyHeaders(key.token, { "content-type": "text/markdown" }),
    body: `# ${marker}\n\nThe ${label} launch plan is codenamed ${marker}.\n`,
  })), "file")
  const entryId = idOf(file, "entry", "id")
  const versionId = idOf(file, "version_id")
  if (entryId === undefined || versionId === undefined) throw new Error(`${label}: file write failed`)
  params.set("entry_id", entryId)
  params.set("version_id", versionId)

  const memory = await okJson(await put("/v2/memories", { scope: "project", space_id: space, kind: "decision", text: `${marker} decision` }), "memory")
  const memoryId = idOf(memory, "id")
  if (memoryId !== undefined) params.set("memory_id", memoryId)
  await processUntilIdle(fixture.engine)

  const second = await okJson(await put("/v2/spaces", { name: `${label} second` }), "space")
  const secondId = idOf(second, "id")
  if (secondId !== undefined) params.set("second_space_id", secondId)

  const hook = await okJson(await put(`/v2/spaces/${space}/webhooks`, { url: `https://${label}.example.com/in` }), "webhook")
  if (idOf(hook, "id") !== undefined) params.set("webhook_id", idOf(hook, "id") as string)
  const snapshot = await okJson(await put(`/v2/spaces/${space}/snapshots`, { name: `${label}-snapshot` }), "snapshot")
  if (idOf(snapshot, "id") !== undefined) params.set("snapshot_id", idOf(snapshot, "id") as string)
  const branch = await okJson(await put(`/v2/spaces/${space}/branches`, { name: `${label}-branch` }), "branch")
  if (idOf(branch, "id") !== undefined) params.set("branch_id", idOf(branch, "id") as string)
  const exported = await okJson(await put(`/v2/spaces/${space}/exports`, {}), "export")
  const jobId = idOf(exported, "id") ?? idOf(exported, "job", "id") ?? idOf(exported, "job_id")
  if (jobId !== undefined) params.set("job_id", jobId)
  const upload = await okJson(await put(`/v2/spaces/${space}/uploads`, {
    path: `/uploads/${label}.bin`, size: 20_000_000, media_type: "application/octet-stream",
  }), "upload")
  const uploadId = idOf(upload, "id") ?? idOf(upload, "upload_id")
  if (uploadId !== undefined) params.set("upload_id", uploadId)
  const searched = await okJson(await put("/v2/retrieval/search", { query: `${label} launch plan`, space_ids: [space], explain: true }), "search")
  const traceId = idOf(searched, "trace_id") ?? idOf(searched, "retrieval_trace_id")
  if (traceId !== undefined) params.set("trace_id", traceId)
  const pack = await okJson(await put("/v2/retrieval/context", { query: `${label} launch plan`, space_ids: [space] }), "context")
  const packId = idOf(pack, "pack_id") ?? idOf(pack, "id")
  if (packId !== undefined) params.set("pack_id", packId)
  await processUntilIdle(fixture.engine)

  await flushRequestLogs()
  const logs = await okJson(await send("GET", "/v2/request-logs", key.token), "request logs")
  const logId = idOf((logs?.["data"] as readonly Json[] | undefined)?.[0], "id")
  if (logId !== undefined) params.set("log_id", logId)
  const content = await fixture.admin.query<{ readonly sha256: string }>(
    "SELECT encode(sha256(convert_to($1, 'UTF8')), 'hex') AS sha256", [marker])
  params.set("sha256", content.rows[0]?.sha256 ?? "0".repeat(64))
  return { label, tenant, principal, key, space, path, marker, params }
}

/**
 * Which live id each path parameter takes. Parameters naming objects that this setup does not create (dreams,
 * proposals, invitations, accounts, forget requests) take an id of the right prefix, which still has to be refused.
 */
const PARAM_SOURCES: Readonly<Record<string, (world: TenantWorld) => string>> = {
  space_id: (world) => world.space,
  entry_id: (world) => world.params.get("entry_id") as string,
  version_id: (world) => world.params.get("version_id") as string,
  memory_id: (world) => world.params.get("memory_id") ?? "fct_missing",
  principal_id: (world) => world.principal,
  key_id: (world) => world.key.id,
  tenant_id: (world) => world.tenant,
  webhook_id: (world) => world.params.get("webhook_id") ?? "whk_missing",
  snapshot_id: (world) => world.params.get("snapshot_id") ?? "snp_missing",
  branch_id: (world) => world.params.get("branch_id") ?? "brn_missing",
  job_id: (world) => world.params.get("job_id") ?? "job_missing",
  upload_id: (world) => world.params.get("upload_id") ?? "upl_missing",
  trace_id: (world) => world.params.get("trace_id") ?? "trc_missing",
  pack_id: (world) => world.params.get("pack_id") ?? "ctx_missing",
  log_id: (world) => world.params.get("log_id") ?? "req_missing",
  sha256: (world) => world.params.get("sha256") as string,
  // A knowledge item id that names this tenant's Entry (the first sheet of its file).
  item_id: (world) => `table:${world.params.get("entry_id") as string}:0`,
  dream_id: () => "drm_missing0000000000",
  // The setup stores documents only, which register no entities: an id of the entity shape.
  entity_id: () => "ent_00000000000000000000000000000000",
  proposal_id: () => "chp_missing0000000000",
  invitation_id: () => "inv_missing0000000000",
  account_id: (world) => world.principal,
  request_id: () => "fgr_missing0000000000",
  plan: () => "free",
}

/** An id with the same prefix and length as `id` that exists nowhere. */
function sameShape(id: string): string {
  if (/^[0-9a-f]{64}$/.test(id)) return randomBytes(32).toString("hex")
  const cut = Math.max(id.lastIndexOf("_"), id.lastIndexOf("-")) + 1
  const tail = id.slice(cut)
  const alphabet = /^[0-9a-f]+$/.test(tail) ? "0123456789abcdef" : "abcdefghijklmnopqrstuvwxyz0123456789"
  let fresh = ""
  for (const byte of randomBytes(Math.max(tail.length, 8))) fresh += alphabet[byte % alphabet.length]
  return `${id.slice(0, cut)}${fresh.slice(0, Math.max(tail.length, 8))}`
}

/** Routes this sweep leaves out, each with the reason. Everything else in the table is swept. */
const NOT_SWEPT: Readonly<Record<string, string>> = {
  "GET /health": "no credentials, no tenant data",
  "GET /ready": "no credentials, no tenant data",
  "GET /metrics": "operator bearer only",
  "GET /.well-known/mirabase": "discovery document, no tenant data",
  "GET /llms.txt": "discovery document, no tenant data",
  "GET /v2/openapi.yaml": "discovery document, no tenant data",
  // MCP tools are each one `/v2` request (`mcp-toolsets.test.ts`), which this sweep already covers.
  "GET /mcp": "MCP transport; tools forward to swept /v2 routes",
  "POST /mcp": "MCP transport; tools forward to swept /v2 routes",
  "GET /mcp/full": "MCP transport; tools forward to swept /v2 routes",
  "POST /mcp/full": "MCP transport; tools forward to swept /v2 routes",
  "GET /mcp/lean": "MCP transport; tools forward to swept /v2 routes",
  "POST /mcp/lean": "MCP transport; tools forward to swept /v2 routes",
  // Changes A's own account rather than reading or naming B's data.
  "POST /v2/team/closure": "closes A's own account; session only",
  "POST /v2/auth/logout": "console session only",
}

/** Bodies for routes whose refusal should come from authorization, not from validating an empty body. */
function bodyFor(route: string, target: TenantWorld): unknown {
  const space = target.space
  const entry = target.params.get("entry_id")
  const version = target.params.get("version_id")
  switch (route) {
    case "POST /v2/retrieval/search":
    case "POST /v2/retrieval/context":
    case "POST /v2/retrieval/answer":
      return { query: `${target.label} launch plan ${target.marker}`, space_ids: [space] }
    case "POST /v2/versions/batch-status":
      return { version_ids: [version] }
    case "POST /v2/spaces/:space_id/memory/graph":
      return { seeds: [target.params.get("memory_id")], depth: 1 }
    case "POST /v2/spaces/:space_id/knowledge/tables/:entry_id/aggregate":
      return { op: "count" }
    case "POST /v2/spaces/:space_id/tasks":
      // A valid trace naming B's file: refused for the Space before anything is resolved.
      return {
        trace: {
          prompt: "attacker", started_at: "2026-11-30T00:00:00Z", ended_at: "2026-11-30T00:01:00Z",
          tool_calls: [{ tool: "Read", kind: "read", path: target.path.replace(/^\//u, "") }],
        },
      }
    case "POST /v2/memories":
      return { scope: "project", space_id: space, kind: "decision", text: "attacker" }
    case "POST /v2/spaces/:space_id/tree/operations":
      return { operations: [{ op: "move", from: target.path, to: "/stolen.md" }] }
    case "POST /v2/spaces/:space_id/files/batch":
      return { items: [{ op: "read", path: target.path }] }
    case "POST /v2/spaces/:space_id/imports":
      return { source: { entry_id: entry } }
    case "POST /v2/api-keys":
      return { actor_id: target.principal, name: "stolen", grant_capabilities: ["knowledge:read"] }
    case "PUT /v2/spaces/:space_id/members/:principal_id":
      return { role: "viewer" }
    default:
      return {}
  }
}

function urlFor(route: string, target: TenantWorld, shape: "live" | "absent"): string {
  const path = route.slice(route.indexOf(" ") + 1).replace(/:([a-z0-9_]+)/g, (_match, name: string) => {
    const source = PARAM_SOURCES[name]
    if (source === undefined) throw new Error(`unmapped path parameter :${name} in ${route}: add it to PARAM_SOURCES`)
    const live = source(target)
    return encodeURIComponent(shape === "live" ? live : sameShape(live))
  })
  const query = new URLSearchParams()
  if (/\/files(\/|$)|\/branches\/.*\/objects/.test(path)) query.set("path", shape === "live" ? target.path : `/notes/${sameShape("x-aaaaaaaa")}.md`)
  return query.size === 0 ? path : `${path}?${query.toString()}`
}

function markersOf(world: TenantWorld): readonly string[] {
  const own = [world.tenant, world.principal, world.marker, world.path, world.key.id, world.key.token]
  const ids = [...world.params.entries()].filter(([name]) => !["tenant_id", "principal_id", "space_id", "key_id", "sha256"].includes(name)).map(([, id]) => id)
  return [...new Set([...own, world.space, ...ids])].filter((value) => value.length >= 6)
}

async function render(response: Response): Promise<string> {
  const headers = [...response.headers.entries()].map(([name, value]) => `${name}: ${value}`).join("\n")
  return `${String(response.status)}\n${headers}\n${await response.text()}`
}

async function errorCode(response: Response): Promise<string | undefined> {
  try {
    const body = await response.clone().json() as { readonly error?: { readonly code?: unknown } }
    return typeof body.error?.code === "string" ? body.error.code : undefined
  } catch { return undefined }
}

beforeAll(async () => {
  const webhooks: WebhookRuntime = {
    secrets: createWebhookSecretBox(Buffer.alloc(32, 9)),
    transport: { post: () => Promise.resolve({ status: 204 }) },
    resolveHost: () => Promise.resolve(["93.184.216.34"]),
  }
  fixture = await createApiKeyFixture({
    engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    engineOverrides: { webhooks },
  })
  app = fixture.appWithEnv(ENV)
  alpha = await seedTenant("alpha", "tenant-acme", "principal-alice", "col-default-alice")
  beta = await seedTenant("beta", "tenant-beta", "principal-bob", "col-default-bob")
  await processUntilIdle(fixture.engine)
  betaBefore = await betaFootprint()
})

afterAll(async () => { await fixture.close() })

/** Row counts of B's content tables; the sweep must not add or remove any. */
async function betaFootprint(): Promise<Record<string, number>> {
  const counts: Record<string, number> = {}
  for (const table of ["entries", "collections", "space_acl", "path_nodes", "facts", "webhooks", "space_snapshots", "branches", "api_keys", "principals"]) {
    const row = await fixture.admin.query<{ readonly n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE tenant = 'tenant-beta'`)
    counts[table] = row.rows[0]?.n ?? -1
  }
  return counts
}

let betaBefore: Record<string, number>

function sweptRoutes(): readonly string[] {
  return [...new Set(app.routes.filter((route) => route.method !== "ALL").map((route) => `${route.method} ${route.path}`))]
    .filter((route) => !Object.hasOwn(NOT_SWEPT, route))
    .sort((left, right) => (left.startsWith("GET ") || left.startsWith("HEAD ") ? 0 : 1) - (right.startsWith("GET ") || right.startsWith("HEAD ") ? 0 : 1) || left.localeCompare(right))
}

test("the setup created comparable data in both tenants", () => {
  if (seedFailures.length > 0) console.info(seedFailures.join("\n"))
  for (const world of [alpha, beta]) {
    for (const name of ["entry_id", "version_id", "memory_id", "second_space_id", "webhook_id", "snapshot_id", "branch_id", "job_id", "trace_id"]) {
      expect(world.params.get(name), `${world.label} ${name}`).toBeDefined()
    }
  }
})

type Build = { readonly label: string; readonly app: () => ApiKeyFixture["app"]; readonly minRoutes: number; readonly minReached: number; readonly minShown: number }

// The hosted build (console, team, billing, operator routes included) and the open build (`developer-app.ts`) on the
// same engine and data.
const BUILDS: readonly Build[] = [
  { label: "hosted build", app: () => fixture.appWithEnv(ENV), minRoutes: 150, minReached: 40, minShown: 25 },
  { label: "open build", app: () => fixture.openDeveloperAppWithEnv(ENV), minRoutes: 120, minReached: 35, minShown: 25 },
]

function routeTable(built: ApiKeyFixture["app"]): string {
  return [...new Set(built.routes.map((route) => `${route.method} ${route.path}`))].sort().join("\n")
}

test.each(BUILDS)("$label: every /v2 route, called with tenant A's key on tenant B's ids, returns nothing of B and does not reveal that B's ids exist", async (build) => {
  const seeded = app
  app = build.app()
  // In the open-source repository the fixtures' app factory is the developer app (`testing/test-app.ts`, none registered),
  // so the first row serves the open build's table: hold it to the open build's minimums there.
  const open = BUILDS[1]
  const effective = build === BUILDS[0] && open !== undefined && routeTable(app) === routeTable(open.app()) ? { ...build, ...open, label: build.label } : build
  try { await sweep(effective) } finally { app = seeded }
})

async function sweep(build: Build): Promise<void> {
  const routes = sweptRoutes()
  expect(routes.length).toBeGreaterThan(build.minRoutes)
  const markers = markersOf(beta)
  const leaks: string[] = []
  const reached: string[] = []
  const oracles: string[] = []
  const ownerReach: string[] = []
  const ownerMiss: string[] = []
  // Routes whose owner response would trip the leak check: shows the check would see a crossing.
  const ownerShows: string[] = []
  for (const route of routes) {
    const method = route.slice(0, route.indexOf(" "))
    const named = route.includes(":")
    const url = urlFor(route, beta, "live")
    const body = method === "GET" || method === "HEAD" ? undefined : bodyFor(route, beta)
    const request = `${url}\n${body === undefined ? "" : JSON.stringify(body)}`
    const response = await send(method, url, alpha.key.token, body)
    const status = response.status
    const code = await errorCode(response)
    const text = await render(response)
    for (const marker of markers) {
      if (text.includes(marker) && !request.includes(marker)) leaks.push(`${route} -> ${String(status)} contains ${marker}`)
    }
    if (named && status >= 200 && status < 300) reached.push(`${route} -> ${String(status)}`)
    if (named) {
      const absent = await send(method, urlFor(route, beta, "absent"), alpha.key.token, body)
      const absentCode = await errorCode(absent)
      await absent.arrayBuffer()
      if (absent.status !== status || absentCode !== code) {
        oracles.push(`${route}: B's id ${String(status)} ${String(code)}, absent id ${String(absent.status)} ${String(absentCode)}`)
      }
      // Control, reads only: the owner reaches the same object with its own key.
      if (method === "GET" || method === "HEAD") {
        const owner = await send(method, url, beta.key.token)
        const ownerText = await render(owner)
        if (markers.some((marker) => ownerText.includes(marker) && !request.includes(marker))) ownerShows.push(route)
        if (owner.status >= 200 && owner.status < 300) ownerReach.push(route)
        else ownerMiss.push(`${route} ${String(owner.status)}`)
      }
    }
  }
  expect(leaks).toEqual([])
  expect(reached).toEqual([])
  expect(oracles).toEqual([])
  // The sweep is not vacuous: B's own key reaches most of the read routes with the same substituted ids.
  if (ownerReach.length < build.minReached || ownerShows.length < build.minShown) {
    console.info(`${build.label}: owner reached ${String(ownerReach.length)} of ${String(routes.length)}, showed markers on ${String(ownerShows.length)}; missed:\n${ownerMiss.join("\n")}`)
  }
  expect(ownerReach.length).toBeGreaterThanOrEqual(build.minReached)
  expect(ownerShows.length).toBeGreaterThanOrEqual(build.minShown)
}

test("after the sweep tenant B's data is unchanged when B reads it", async () => {
  const content = await send("GET", `/v2/spaces/${beta.space}/files?path=${encodeURIComponent(beta.path)}`, beta.key.token)
  expect(content.status).toBe(200)
  expect(await content.text()).toContain(beta.marker)
  const spaces = await okJson(await send("GET", "/v2/spaces", beta.key.token), "spaces")
  const ids = ((spaces?.["data"] as readonly Json[] | undefined) ?? []).map((row) => row["id"])
  expect(ids).toEqual(expect.arrayContaining([beta.space, beta.params.get("second_space_id")]))
  const memory = await send("GET", `/v2/memories/${encodeURIComponent(beta.params.get("memory_id") as string)}`, beta.key.token)
  expect(memory.status).toBe(200)
  expect(await memory.text()).toContain(beta.marker)
  expect((await send("GET", `/v2/webhooks/${beta.params.get("webhook_id") as string}`, beta.key.token)).status).toBe(200)
  expect((await send("GET", `/v2/snapshots/${beta.params.get("snapshot_id") as string}`, beta.key.token)).status).toBe(200)
  expect((await send("GET", "/v2/whoami", beta.key.token)).status).toBe(200)
  // Nothing of A's was written into B's tenant.
  expect(await betaFootprint()).toEqual(betaBefore)
  const keys = await fixture.admin.query<{ readonly n: number }>(
    "SELECT count(*)::int AS n FROM api_keys WHERE tenant = 'tenant-beta' AND revoked_at IS NULL")
  expect(keys.rows[0]?.n).toBe(1)
})
