import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, test } from "vitest"

import type { Engine } from "../engine.js"
import { createEngine, withEngineTenant } from "../engine.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { backfillSemanticKernel } from "./semantic-kernel.js"

// The startup backfill of the semantic kernel runs on the process engine. The process tenant and the content tenant are
// deliberately different here (as in `ingest/reembed-tenant-scope.test.ts`): the backfill must not scan facts only
// through the process tenant's view.

const PROCESS_TENANT = "tenant_process"
const CONTENT_TENANT = "tenant_acme"

let engine: Engine
let l0Dir: string

beforeEach(async () => {
  l0Dir = mkdtempSync(join(tmpdir(), "mirabase-semantic-kernel-tenant-"))
  engine = await createEngine(
    { l0Dir, env: { MIRABASE_TENANT: PROCESS_TENANT, MIRABASE_EMBEDDING: "hash", MIRABASE_RERANK: "none" } },
    { searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex() },
  )
})

afterEach(async () => {
  await engine.db.close()
  rmSync(l0Dir, { force: true, recursive: true })
})

test("the backfill adds claims for existing facts of a content tenant that is not the process tenant", async () => {
  const acme = withEngineTenant(engine, CONTENT_TENANT)
  await acme.db.query(
    `INSERT INTO entries (id, tenant, input_hash, write_intent) VALUES ('ent_acme', $1, 'hash-ent_acme', 'publish')`,
    [CONTENT_TENANT],
  )
  await acme.db.query(
    `INSERT INTO facts (id, tenant, kind, statement, sources)
     VALUES ('fact_acme', $1, 'summary', '乙租户的存量事实', $2::jsonb)`,
    [CONTENT_TENANT, JSON.stringify([{ rawEventId: "ent_acme", quote: "乙租户的原始引句" }])],
  )

  await expect(backfillSemanticKernel(engine, 1)).resolves.toBe(1)

  const claims = await acme.db.query<{ tenant: string }>(
    "SELECT tenant FROM claims WHERE source_fact_id = 'fact_acme' AND recorded_to IS NULL",
  )
  expect(claims.rows).toEqual([{ tenant: CONTENT_TENANT }])
  // The cursor is keyed by tenant: a second run does no work.
  await expect(backfillSemanticKernel(engine, 1)).resolves.toBe(0)
})
