import { Client } from "pg"
import { afterEach, beforeEach, expect, test } from "vitest"

import { TEST_PG_URL } from "../testing/pg-test-config.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { enrichmentQueueLimit, ENRICHMENT_QUEUE_FACTOR } from "../cloud-api/usage-counters.js"
import { resolveDeveloperLimits } from "./config.js"
import { errorOf, FILE_ENV, fileClient, type FileClient, type Json } from "./file-test-support.js"
import { TREE_TENANT } from "./tree-test-support.js"

// The per-account limit on queued jobs (`tenant_queued_jobs`, default 10,000) counts only jobs on the way to searchable
// (parse, recognize, embed, publish, project). Enrichment jobs after publish (classify, summarize, relate, distill)
// often run hours later; counting them would make a large import block every later upload with 429 `ingest_backlog`.
// They have a separate, much wider limit (five times), so the table stays bounded.

let fixture: ApiKeyFixture
let admin: SeededApiKey

function open(env: Readonly<Record<string, string>> = {}): FileClient {
  return fileClient(fixture.appWithEnv({ ...FILE_ENV, ...env }), () => admin.token)
}

beforeEach(async () => {
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
})

afterEach(async () => {
  await fixture.close()
})

/**
 * Inserts queued jobs directly (triggers off, only to create data): the `stages` jobs for each of `files` files, due 1
 * to 20 hours from now.
 */
async function seedQueued(files: number, stages: readonly string[], fairClass: number, prefix: string): Promise<void> {
  const schema = (await fixture.admin.query<{ readonly s: string }>("SELECT current_schema() AS s")).rows[0]!.s
  const seeder = new Client({ connectionString: TEST_PG_URL })
  await seeder.connect()
  try {
    await seeder.query(`SET search_path TO "${schema}", public, extensions`)
    await seeder.query("SET session_replication_role = replica")
    await seeder.query(
      `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, status, fair_rank, fair_class, fair_flow, run_after)
       SELECT $1 || '_' || stage || '_' || n, $2, $1 || '_e_' || n, $1 || '_v_' || n, stage, 'queued', n, $3, 'seeded',
              now() + make_interval(hours => 1 + n % 20)
         FROM generate_series(1, $4::int) n, unnest($5::text[]) AS stage`,
      [prefix, TREE_TENANT, fairClass, files, [...stages]],
    )
  } finally {
    await seeder.end()
  }
}

async function expectBacklog(response: Response): Promise<Json> {
  const text = await response.clone().text()
  expect(response.status, text).toBe(429)
  const error = await errorOf(response)
  expect(error["code"]).toBe("ingest_backlog")
  return error
}

test("an import of 5,000 files queues 15,000 enrichment jobs due hours later, and new uploads are still accepted", async () => {
  await seedQueued(5_000, ["classify", "summarize", "distill"], 1, "bulk")
  const response = await open().put("/fresh/new.md", "# new\n\nwritten after a big import.\n")
  expect(response.status, await response.clone().text()).toBe(201)
})

test("jobs on the way to searchable are still capped by tenant_queued_jobs: at the limit the response is 429 and the envelope gives this class's queued count and limit", async () => {
  const files = open({ MIRABASE_DEVELOPER_TENANT_QUEUED_JOBS: "20" })
  await seedQueued(20, ["parse"], 0, "fast")
  const error = await expectBacklog(await files.put("/fresh/a.md", "# a\n"))
  expect(error["queue"]).toMatchObject({ queued: 20, limit: 20 })
  // The recognition class (parsing images, audio and video) counts toward this limit as well.
  await fixture.admin.query("UPDATE jobs SET fair_class = 2 WHERE id LIKE 'fast_%'")
  await expectBacklog(await files.put("/fresh/a.md", "# a\n"))
})

test("enrichment jobs have their own limit (five times tenant_queued_jobs): the table stays bounded, and when full the response is 429 naming the class", async () => {
  expect(ENRICHMENT_QUEUE_FACTOR).toBe(5)
  const files = open({ MIRABASE_DEVELOPER_TENANT_QUEUED_JOBS: "20" })
  await seedQueued(99, ["classify"], 1, "side")
  // 99 enrichment jobs and no fast-path jobs against a limit of 100: still accepted.
  expect((await files.put("/fresh/a.md", "# a\n")).status).toBe(201)
  await seedQueued(5, ["summarize"], 1, "more")
  const error = await expectBacklog(await files.put("/fresh/b.md", "# b\n"))
  expect(error["queue"]).toMatchObject({ limit: 100 })
  expect((error["queue"] as Json)["queued"]).toBeGreaterThanOrEqual(100)
  expect(String(error["message"])).toContain("enrichment jobs")
  expect(enrichmentQueueLimit(resolveDeveloperLimits(FILE_ENV))).toBe(50_000)
})
