import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import type { ParserAdapters } from "@mirabase/document-parsing"
import { createNoopReranker } from "../adapters/rerank.js"
import { createEntry } from "../entries/entry-create.js"
import type { Engine } from "../engine.js"
import { createEngine, withEngineTenant } from "../engine.js"
import { bindDbToScope } from "@mirabase/database"
import type { Db } from "@mirabase/database"
import { processUntilIdle } from "../ingest.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"

// When one process serves several tenants, the worker must use the tenant on the job row (the column added in migration
// 0022), not the process-level tenant the engine was created with. The wrong tenant does not leak data; it stalls: the
// job is claimed, the entry is not found, parse throws MATERIALIZED_SOURCE_MISSING and the version stays accepted.
//
// The fixture makes the process tenant differ from the tenants of both jobs: if any code still reads the tenant from
// the engine, at least one job does not reach published.

const TENANT_A = "tenant_alpha"
const TENANT_B = "tenant_beta"
// A third value that matches neither. If the process tenant takes part in any decision, both jobs fail.
const TENANT_PROCESS = "tenant_process"

function stubParsers(): ParserAdapters {
  return {
    parseText: (text) => Promise.resolve({ content: text, format: "text" }),
    parseUrl: (url) => Promise.resolve({ title: "网页", content: `来自 ${url} 的正文`, format: "markdown" }),
    parseImage: () => Promise.resolve({ content: "图片 OCR 文本", format: "text" }),
    parsePdf: () => Promise.resolve({ content: "PDF 文本", format: "text" }),
    parseAudio: () => Promise.reject(new Error("audio unavailable")),
    parseRecord: (fields) =>
      Promise.resolve({ content: Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join("\n"), format: "text" }),
    parseEvent: (name) => Promise.resolve({ title: name, content: name, format: "text" }),
  }
}

let l0Dir: string
let engine: Engine
/**
 * Cross-tenant handle for assertions. `engine.db` is bound to the process tenant, so querying the other two tenants'
 * rows through it returns nothing, which would make a worker that mixes tenants look like nothing happened.
 */
let admin: Db

async function openEngine(processTenant: string): Promise<Engine> {
  return createEngineWithAdmin(processTenant)
}

async function createEngineWithAdmin(processTenant: string): Promise<Engine> {
  const created = await createEngine(
    { l0Dir, env: {} },
    {
      parsers: stubParsers(),
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
      tenant: processTenant,
    },
  )
  admin = bindDbToScope(created.db, { kind: "all", reason: "worker-tenancy-test" })
  return created
}

/** Returns the tenant view of a request; in production `scopeEngine` in cloud-api builds the same from the JWT. */
function asTenant(base: Engine, tenant: string): Engine {
  // Uses `withEngineTenant`: `{ ...base, tenant }` changes only the application field while `db` stays bound to the
  // original tenant, so RLS is not switched.
  return withEngineTenant(base, tenant)
}

async function writeEntry(tenant: string, content: string): Promise<string> {
  const receipt = await createEntry(
    asTenant(engine, tenant),
    { input: { kind: "content", content }, source: { source_type: "note" } },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
  return receipt.entry_id
}

async function versionStatus(entryId: string): Promise<{ readonly status: string; readonly error: string | null }> {
  const result = await admin.query<{ readonly status: string; readonly error: string | null }>(
    `SELECT v.status, v.error
       FROM versions v JOIN entries e ON e.latest_version_id = v.id
      WHERE e.id = $1`,
    [entryId],
  )
  const row = result.rows[0]
  if (row === undefined) throw new Error(`no latest version for ${entryId}`)
  return row
}

beforeEach(() => {
  l0Dir = mkdtempSync(join(tmpdir(), "mirabase-test-tenancy-"))
})

afterEach(async () => {
  await engine.db.close()
  rmSync(l0Dir, { recursive: true, force: true })
})

test("jobs of two tenants in one process both reach published", async () => {
  // Given: the process tenant is a third value and the two entries belong to two other tenants.
  engine = await openEngine(TENANT_PROCESS)
  const entryA = await writeEntry(TENANT_A, "阿尔法租户的条目：深海热液喷口的管状蠕虫。")
  const entryB = await writeEntry(TENANT_B, "贝塔租户的条目：候鸟依靠地磁场导航。")

  // When: one worker round drains the queue.
  await processUntilIdle(engine)

  // Then: both reach published; the process tenant holds neither at accepted.
  expect(await versionStatus(entryA)).toEqual({ status: "published", error: null })
  expect(await versionStatus(entryB)).toEqual({ status: "published", error: null })

  // Both are really indexed: published is not an empty run.
  const chunks = await admin.query<{ readonly entry_id: string; readonly count: number }>(
    "SELECT entry_id, count(*)::int AS count FROM chunks WHERE entry_id = ANY($1::text[]) GROUP BY entry_id",
    [[entryA, entryB]],
  )
  expect(chunks.rows).toHaveLength(2)
})

test("stage outputs are stored under the job's tenant, not the process tenant", async () => {
  // Given: as above, the process tenant differs from the tenants of both jobs.
  engine = await openEngine(TENANT_PROCESS)
  const entryA = await writeEntry(TENANT_A, "阿尔法租户的溯源样本。")
  const entryB = await writeEntry(TENANT_B, "贝塔租户的溯源样本。")

  // When: one worker round drains the queue.
  await processUntilIdle(engine)

  // Then: in both provenance tables every row's tenant is the tenant of its entry. If the process tenant leaks in, a
  // third tenant name appears here.
  for (const [entryId, tenant] of [[entryA, TENANT_A], [entryB, TENANT_B]] as const) {
    const runs = await admin.query<{ readonly tenant: string }>(
      "SELECT DISTINCT tenant FROM processing_runs WHERE entry_id = $1",
      [entryId],
    )
    expect(runs.rows).toEqual([{ tenant }])
    const artifacts = await admin.query<{ readonly tenant: string }>(
      "SELECT DISTINCT tenant FROM artifacts WHERE entry_id = $1",
      [entryId],
    )
    expect(artifacts.rows).toEqual([{ tenant }])
  }
})

test("tenants do not mix: relate in one tenant does not supersede another tenant's entry", async () => {
  // Given: the process tenant deliberately equals TENANT_A, so a leak has somewhere to land. The two texts are
  // identical; with the hash embedder their centroid cosine is 1.0, far above the 0.97 near-duplicate threshold. With a
  // wrong tenant filter in relate, publishing B would mark A superseded and remove it from recall.
  engine = await openEngine(TENANT_A)
  const shared = "两个租户各自写下的同一句话：潮汐锁定让同一面永远朝向恒星。"
  const entryA = await writeEntry(TENANT_A, shared)
  const entryB = await writeEntry(TENANT_B, shared)

  // When: one worker round drains the queue.
  await processUntilIdle(engine)

  // Then: both are published and neither is superseded by the other.
  expect(await versionStatus(entryA)).toEqual({ status: "published", error: null })
  expect(await versionStatus(entryB)).toEqual({ status: "published", error: null })
  const superseded = await admin.query<{ readonly id: string; readonly superseded_by: string | null }>(
    "SELECT id, superseded_by FROM entries WHERE id = ANY($1::text[]) ORDER BY id",
    [[entryA, entryB].sort()],
  )
  expect(superseded.rows.every((row) => row.superseded_by === null)).toBe(true)

  // Derived data stays with its tenant: B's index is not written to A's version.
  const ownership = await admin.query<{ readonly tenant: string; readonly entry_id: string }>(
    `SELECT e.tenant, c.entry_id
       FROM chunks c JOIN entries e ON e.id = c.entry_id
      WHERE c.entry_id = ANY($1::text[])
      GROUP BY e.tenant, c.entry_id`,
    [[entryA, entryB]],
  )
  expect(new Map(ownership.rows.map((row) => [row.entry_id, row.tenant]))).toEqual(
    new Map([[entryA, TENANT_A], [entryB, TENANT_B]]),
  )
})
