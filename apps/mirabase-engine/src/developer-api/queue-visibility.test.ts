import { bindDbToScope } from "@mirabase/database"
import { afterEach, beforeEach, expect, test } from "vitest"

import { bootstrapDeveloperTenant } from "../ops/developer-bootstrap.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"

// A narrowed key (limited to some Spaces or with a metadata scope) cannot see the account-level queue. For an
// integrator with one Space per end user, the account's queue length, operator pause and estimated completion reveal
// how busy other users are. Such a key sees only its own Space: an Entry's queue position counts only jobs of the same
// Space and reports no pause; the Space processing summary omits Entries of other Spaces ahead; batch write and import
// receipts carry only counts; 429 `ingest_backlog` says only that the limit is reached. Keys that are not narrowed are
// unchanged.

const TENANT = "tenant-queue-view"

type Json = Record<string, unknown>

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let root: string
let bound: string
let tagged: string
let home: string
let other: string

const ENV = { ...FILE_ENV, MIRABASE_DEVELOPER_TENANT_QUEUED_JOBS: "40" }

function send(token: string, path: string, init: RequestInit = {}): Promise<Response> {
  return Promise.resolve(app.request(path, { ...init, headers: keyHeaders(token, init.headers as Record<string, string> | undefined) }))
}

async function json(token: string, path: string, init: RequestInit = {}): Promise<Json> {
  const response = await send(token, path, init)
  expect(response.status, await response.clone().text()).toBeLessThan(300)
  return await response.json() as Json
}

async function write(token: string, space: string, path: string, text: string, metadata?: Json): Promise<string> {
  const query = `path=${encodeURIComponent(path)}${metadata === undefined ? "" : `&metadata=${encodeURIComponent(JSON.stringify(metadata))}`}`
  const body = await json(token, `/v2/spaces/${space}/files?${query}`, { method: "PUT", headers: { "content-type": "text/markdown" }, body: text })
  return (body["entry"] as Json)["id"] as string
}

async function pause(): Promise<void> {
  await bindDbToScope(fixture.engine.db, { kind: "all", reason: "queue-visibility" })
    .query("INSERT INTO job_queue_pauses (tenant, paused_by) VALUES ($1, 'operator') ON CONFLICT DO NOTHING", [TENANT])
}

beforeEach(async () => {
  fixture = await createApiKeyFixture({ engineEnv: ENV })
  app = fixture.appWithEnv(ENV)
  const receipt = await bootstrapDeveloperTenant(
    bindDbToScope(fixture.engine.db, { kind: "tenant", tenant: TENANT }),
    { tenantId: TENANT, spaceName: "Default", keyName: "root" },
  )
  root = receipt.key.token
  home = receipt.space_id
  other = (await json(root, "/v2/spaces", { method: "POST", body: JSON.stringify({ name: "End user" }) }))["id"] as string
  const issue = async (body: Json): Promise<string> => (await json(root, "/v2/api-keys", {
    method: "POST", body: JSON.stringify({ actor_id: receipt.principal_id, grant_capabilities: ["knowledge:read", "knowledge:write"], ...body }),
  }))["token"] as string
  bound = await issue({ name: "end-user", allowed_space_ids: [other] })
  tagged = await issue({ name: "tagged", metadata_scope: { customer: ["carol"] } })
  // Another Space of the account has a queued batch.
  for (let index = 0; index < 5; index += 1) await write(root, home, `/bulk/${String(index)}.md`, `# Bulk ${String(index)}\n\nbusy elsewhere.\n`)
})

afterEach(async () => {
  await fixture.close()
})

test("Entry queue position: a narrowed key counts only its own Space and does not see an operator pause; other keys are unchanged", async () => {
  const mine = await write(bound, other, "/mine.md", "# Mine\n\nend user file.\n")
  const rootView = await json(root, `/v2/entries/${mine}/processing`)
  const boundView = await json(bound, `/v2/entries/${mine}/processing`)
  expect((rootView["queue"] as Json)["position"]).toBeGreaterThan(0)
  expect(boundView["queue"]).toMatchObject({ position: 0, waiting_for: "capacity" })

  await pause()
  expect((await json(root, `/v2/entries/${mine}/processing`))["queue"]).toMatchObject({ waiting_for: "paused" })
  expect((await json(bound, `/v2/entries/${mine}/processing`))["queue"]).toMatchObject({ position: 0, waiting_for: "capacity" })

  // A key with a metadata scope does not count other customers' files in the same Space either.
  await write(root, home, "/someone-else.md", "# Other customer\n\nnot carol.\n", { customer: "dave" })
  // A key with a metadata scope can only ingest (the allowlist in `key-metadata-scope.ts`).
  const carol = (await json(tagged, `/v2/spaces/${home}/ingest`, { method: "POST", body: JSON.stringify({ kind: "text", text: "Carol's note." }) }))["entry_id"] as string
  expect((await json(root, `/v2/entries/${carol}/processing`))["queue"]).toMatchObject({ waiting_for: "paused" })
  expect((await json(tagged, `/v2/entries/${carol}/processing`))["queue"]).toMatchObject({ position: 0, waiting_for: "capacity" })
})

test("Space processing summary: a narrowed key gets no queue_position, which describes other Spaces", async () => {
  await write(bound, other, "/mine.md", "# Mine\n\nend user file.\n")
  expect((await json(root, `/v2/spaces/${other}/processing`))["queue_position"]).toBeGreaterThan(0)
  expect(await json(bound, `/v2/spaces/${other}/processing`)).not.toHaveProperty("queue_position")
})

test("batch write receipt: a narrowed key gets only counts, without the account estimate and pause", async () => {
  await pause()
  const batch = (token: string, path: string) => json(token, `/v2/spaces/${other}/files/batch`, {
    method: "POST", body: JSON.stringify({ items: [{ op: "put", path, content: `# ${path}\n\nbatch.\n` }] }),
  })
  expect((await batch(root, "/root.md"))["queue"]).toMatchObject({ queued_items: 1, paused: true })
  expect((await batch(bound, "/bound.md"))["queue"]).toEqual({ queued_items: 1 })
})

test("429 ingest_backlog: a narrowed key learns only that the limit is reached, with Retry-After fixed at 60 and no counts or pause in the message", async () => {
  await pause()
  for (let index = 0; index < 40; index += 1) await write(root, home, `/fill/${String(index)}.md`, `fill ${String(index)}`).catch(() => undefined)
  const attempt = (token: string, path: string) => send(token, `/v2/spaces/${other}/files?path=${encodeURIComponent(path)}`, {
    method: "PUT", headers: { "content-type": "text/markdown" }, body: "# full\n",
  })
  const rootRefused = await attempt(root, "/root-full.md")
  expect(rootRefused.status).toBe(429)
  const rootError = (await rootRefused.json() as Json)["error"] as Json
  expect(rootError["code"]).toBe("ingest_backlog")
  expect(rootError["queue"]).toMatchObject({ limit: 40, paused: true })
  expect((rootError["queue"] as Json)["queued"]).toBeGreaterThanOrEqual(40)
  expect(rootRefused.headers.get("retry-after")).toBe("600")

  const boundRefused = await attempt(bound, "/bound-full.md")
  expect(boundRefused.status).toBe(429)
  const boundError = (await boundRefused.json() as Json)["error"] as Json
  expect(boundError["queue"]).toEqual({ queued: 40, limit: 40, paused: false })
  expect(boundRefused.headers.get("retry-after")).toBe("60")
  for (const error of [rootError, boundError]) {
    expect(String(error["message"])).not.toMatch(/\d+ queued|paused/u)
  }
})
