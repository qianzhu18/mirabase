import { afterEach, expect, test } from "vitest"

import { processUntilIdle } from "../ingest.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// With `MIRABASE_SEARCH_PROJECTION_STORE=pg` (the starter) or `off` (no vector index), a physical purge
// failed every time with 503 `projection_store_unavailable` ("physical purge requires both search and Entry centroid
// projection stores"): the Entry stayed in the trash forever and the README's "purges carry through" was false. The
// stores a deployment does not have by design are skipped; a store that should be there but is missing still fails
// closed (`internal/tenant-lifecycle-routes.test.ts`).

let fixture: ApiKeyFixture | undefined
let admin: SeededApiKey

afterEach(async () => {
  await fixture?.close()
  fixture = undefined
})

async function open(store: "pg" | "off"): Promise<(method: string, path: string, body?: unknown) => Promise<Response>> {
  const env = { ...FILE_ENV, MIRABASE_SEARCH_PROJECTION_STORE: store }
  fixture = await createApiKeyFixture({ engineEnv: env })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  const app = fixture.appWithEnv(env)
  return (method, path, body) => Promise.resolve(app.request(path, {
    method, headers: keyHeaders(admin.token), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
}

for (const store of ["pg", "off"] as const) {
  test(`MIRABASE_SEARCH_PROJECTION_STORE=${store}: purge completes, the Entry and its projection rows are gone`, async () => {
    const send = await open(store)
    expect(fixture?.engine.projectionStoreKind).toBe(store)
    const ingested = await send("POST", `/v2/spaces/${TREE_SPACE}/ingest`, { kind: "text", text: "The Quokka release ships on Monday." })
    expect(ingested.status, await ingested.clone().text()).toBe(202)
    const entryId = (await ingested.json() as { entry_id: string }).entry_id
    await processUntilIdle(fixture!.engine)
    if (store === "pg") {
      const points = await fixture!.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM search_projection_points WHERE entry_id = $1", [entryId])
      expect(points.rows[0]?.n).toBeGreaterThan(0)
    }
    const purged = await send("POST", `/v2/entries/${entryId}/purge`)
    expect(purged.status, await purged.clone().text()).toBe(202)
    await processUntilIdle(fixture!.engine)
    const jobs = await fixture!.admin.query<{ status: string; error: string | null }>(
      "SELECT status, error FROM jobs WHERE entry_id = $1 AND stage = 'purge'", [entryId],
    )
    expect(jobs.rows).toEqual([{ status: "done", error: null }])
    // The Entry row stays as a tombstone with nothing of the content left (`purge-relational.ts`).
    expect((await fixture!.admin.query("SELECT source_type, current_version_id FROM entries WHERE id = $1", [entryId])).rows)
      .toEqual([{ source_type: "purged", current_version_id: null }])
    expect((await fixture!.admin.query("SELECT 1 FROM chunks WHERE entry_id = $1", [entryId])).rows).toEqual([])
    expect((await fixture!.admin.query("SELECT 1 FROM search_projection_points WHERE entry_id = $1", [entryId])).rows).toEqual([])
    expect((await send("GET", `/v2/entries/${entryId}`)).status).toBe(404)
  })
}
