import { afterAll, beforeAll, expect, test } from "vitest"

import { bindDbToScope } from "@mirabase/database"

import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "../developer-api/api-key-test-support.js"
import { processUntilIdle } from "../ingest.js"
import { stageTenantExternalCleanup } from "../tenancy/tenant-deletion.js"
import { snapshotImageKey } from "./stage-snapshot.js"

// Web snapshots in local L0 mode on a deployment that serves the developer API (the open build's default). Page images
// used to go to `files/<sha256>`: shared by every tenant, not registered anywhere, so neither entry purge nor tenant
// deletion removed them (found in an isolation review). They are now stored under the tenant and registered
// as snapshot artifacts of the version, one copy per version. Object mode (hosted) inlines them as data: URIs and is not touched here.

const DEVELOPER_ENV = { MIRABASE_DEVELOPER_API: "on", MIRABASE_API_KEY: "test-operator-key" } as const
const IMAGE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
const PAGE = '<html><head><title>Page</title></head><body><p>Body text of the page.</p><img src="https://img.example/a.png"></body></html>'

let fixture: ApiKeyFixture
let alice: SeededApiKey
let bob: SeededApiKey

beforeAll(async () => {
  fixture = await createApiKeyFixture({
    appEnv: DEVELOPER_ENV,
    engineEnv: DEVELOPER_ENV,
    engineOverrides: {
      snapshotter: {
        fetchPageHtml: () => Promise.resolve(PAGE),
        downloadImage: () => Promise.resolve({ bytes: IMAGE, mime: "image/png" }),
      },
    },
  })
  alice = await fixture.seedKey({ principalId: "principal-alice" })
  bob = await fixture.seedKey({ principalId: "principal-bob", tenant: "tenant-beta" })
}, 120_000)

afterAll(async () => {
  await fixture.close()
})

async function send(token: string, method: string, path: string, body?: unknown): Promise<Response> {
  const app = fixture.openDeveloperAppWithEnv(DEVELOPER_ENV)
  return Promise.resolve(app.request(path, { method, headers: keyHeaders(token), ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
}

async function ingestUrl(token: string, url: string): Promise<{ readonly entryId: string; readonly versionId: string }> {
  const response = await send(token, "POST", "/v2/spaces/default/ingest", { kind: "url", url })
  expect(response.status).toBe(202)
  const entryId = ((await response.json()) as { entry_id: string }).entry_id
  await processUntilIdle(fixture.engine)
  const row = await fixture.admin.query<{ latest_version_id: string }>("SELECT latest_version_id FROM entries WHERE id = $1", [entryId])
  return { entryId, versionId: row.rows[0]?.latest_version_id ?? "" }
}

async function imageArtifacts(entryId: string): Promise<readonly { source_id: string; tenant: string; media_type: string }[]> {
  return (await fixture.admin.query<{ source_id: string; tenant: string; media_type: string }>(
    `SELECT source_id, tenant, media_type FROM artifacts
      WHERE entry_id = $1 AND source_table = 'snapshots' AND media_type = 'image/png' ORDER BY source_id`,
    [entryId],
  )).rows
}

async function purge(token: string, entryId: string): Promise<void> {
  expect((await send(token, "DELETE", `/v2/entries/${entryId}`)).status).toBeLessThan(300)
  expect((await send(token, "POST", `/v2/entries/${entryId}/purge`)).status).toBe(202)
  await processUntilIdle(fixture.engine)
}

test("page images are stored under the tenant and the version, registered with it, and never at files/<sha256>", async () => {
  const one = await ingestUrl(alice.token, "https://example.com/one")
  const key = snapshotImageKey("tenant-acme", one.versionId, IMAGE)
  expect(key).toMatch(/^snapshot-images\/[0-9a-f]{24}\/ver_[0-9a-f]+\/[0-9a-f]{32}$/u)
  expect(fixture.engine.l0.has(key)).toBe(true)
  expect(await imageArtifacts(one.entryId)).toEqual([{ source_id: key, tenant: "tenant-acme", media_type: "image/png" }])
  // The old shared location is not written any more.
  expect(fixture.engine.l0.has(`files/${key.slice(key.lastIndexOf("/") + 1)}`)).toBe(false)
  // Another tenant's copy of the same image is a different file.
  const other = await ingestUrl(bob.token, "https://example.com/bob")
  const bobKey = snapshotImageKey("tenant-beta", other.versionId, IMAGE)
  expect(bobKey.split("/")[1]).not.toBe(key.split("/")[1])
  expect(await imageArtifacts(other.entryId)).toEqual([{ source_id: bobKey, tenant: "tenant-beta", media_type: "image/png" }])
  expect(fixture.engine.l0.has(bobKey)).toBe(true)
})

test("purge removes the entry's images and leaves another entry's copy of the same image", async () => {
  const first = await ingestUrl(alice.token, "https://example.com/first")
  const second = await ingestUrl(alice.token, "https://example.com/second")
  const firstKey = snapshotImageKey("tenant-acme", first.versionId, IMAGE)
  const secondKey = snapshotImageKey("tenant-acme", second.versionId, IMAGE)
  expect((await imageArtifacts(second.entryId)).map((row) => row.source_id)).toEqual([secondKey])
  await purge(alice.token, first.entryId)
  expect(fixture.engine.l0.has(firstKey)).toBe(false)
  expect(fixture.engine.l0.has(secondKey)).toBe(true)
  await purge(alice.token, second.entryId)
  expect(fixture.engine.l0.has(secondKey)).toBe(false)
})

test("tenant deletion queues the tenant's snapshot images as L0 locators", async () => {
  const again = await ingestUrl(bob.token, "https://example.com/bob-again")
  const key = snapshotImageKey("tenant-beta", again.versionId, IMAGE)
  const sentinel = new Error("rollback")
  const staged: string[] = []
  await expect(bindDbToScope(fixture.engine.db, { kind: "all", reason: "snapshot-images-test" }).transaction(async (tx) => {
    await stageTenantExternalCleanup(tx, "tenant-beta", fixture.engine)
    const rows = await tx.query<{ locator: string }>(
      "SELECT locator FROM tenant_deletion_cleanup_outbox WHERE tenant = 'tenant-beta' AND kind = 'l0' AND locator = $1",
      [key],
    )
    staged.push(...rows.rows.map((row) => row.locator))
    throw sentinel
  })).rejects.toBe(sentinel)
  expect(staged).toEqual([key])
})
