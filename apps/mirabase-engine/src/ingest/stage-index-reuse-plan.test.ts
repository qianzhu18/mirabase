import { performance } from "node:perf_hooks"

import { runInTenantScope, type Db } from "@mirabase/database"
import { Client } from "pg"
import { afterEach, beforeEach, expect, test } from "vitest"

import { openDb } from "../db/db.js"
import { TEST_PG_URL } from "../testing/pg-test-config.js"
import { REUSE_SAME_ENTRY_SQL, REUSE_TWIN_CHUNKS_SQL, REUSE_TWIN_VERSIONS_SQL } from "./stage-index.js"

// Checks that on a table mostly filled by another tenant the three reuse statements read `chunks` only through index
// conditions (`Index Cond`, directly or one level below a bitmap scan).
//
// The scale timing (300,000 chunks) is off by default; enable it with `MIRABASE_REUSE_SCALE_CHUNKS=300000`.

/**
 * The earlier single-statement form, kept only as a control: it proves the check below detects a missing index
 * condition.
 */
const ONE_OR_STATEMENT_SQL = `SELECT c.text, d.title, array_to_json(e.vec_f32)::text AS vector_json
       FROM chunks c
       JOIN documents d ON d.id = c.document_id
       JOIN embeddings e ON e.chunk_id = c.id AND e.model = $3 AND e.vec_f32 IS NOT NULL
      WHERE c.text = ANY($4::text[])
        AND (
          (c.entry_id = $1 AND c.version_id <> $2)
          OR c.version_id IN (
            SELECT twin.id FROM versions AS twin
              JOIN entries AS twin_entry ON twin_entry.id = twin.entry_id AND twin_entry.tenant = $5
             WHERE twin.original_sha256 = (SELECT own.original_sha256 FROM versions AS own WHERE own.id = $2)
               AND twin.id <> $2 AND twin.status = 'published'
             LIMIT 3
          )
        )
        AND NOT EXISTS (SELECT 1 FROM reprocess_requests rr WHERE rr.target_version_id = $2)`

const MODEL = "text-embedding-v4"
const TEXTS = ["shared text 1_0", "shared text 1_1", "no such text"]

type PlanNode = {
  readonly "Node Type": string
  readonly "Relation Name"?: string
  readonly "Index Name"?: string
  readonly "Index Cond"?: string
  readonly Plans?: readonly PlanNode[]
}

/**
 * Lists every plan node that reads `chunks` and whether it has an index condition. For a bitmap scan the condition is
 * one level below.
 */
function chunkAccesses(node: PlanNode, out: { readonly node: string; readonly indexed: boolean }[] = []): { readonly node: string; readonly indexed: boolean }[] {
  if (node["Relation Name"] === "chunks") {
    const indexed = node["Index Cond"] !== undefined
      || (node["Node Type"] === "Bitmap Heap Scan" && (node.Plans ?? []).some(function hasCond(child: PlanNode): boolean {
        return child["Index Cond"] !== undefined || (child.Plans ?? []).some(hasCond)
      }))
    out.push({ node: `${node["Node Type"]}${node["Index Name"] === undefined ? "" : ` using ${node["Index Name"]}`}`, indexed })
  }
  for (const child of node.Plans ?? []) chunkAccesses(child, out)
  return out
}

let db: Db
beforeEach(async () => { db = await openDb() })
afterEach(async () => { await db.close() })

async function asSeeder(sql: string): Promise<void> {
  const schema = (await db.query<{ readonly s: string }>("SELECT current_schema() AS s")).rows[0]!.s
  const seeder = new Client({ connectionString: TEST_PG_URL })
  await seeder.connect()
  try {
    await seeder.query(`SET search_path TO "${schema}", public, extensions`)
    await seeder.query("SET session_replication_role = replica")
    await seeder.query(sql)
  } finally {
    await seeder.end()
  }
}

/**
 * `entries` entries of 10 chunks each (64-dimension vectors). Entries 1 and 2 belong to t_x, the rest to t_big.
 * Versions 1, 2, 3 and the new version `v_new` (entry `e_new`, t_x) have identical original bytes; v_3 is in t_big.
 */
async function seed(entries: number): Promise<void> {
  await asSeeder(`
      INSERT INTO collections (id, tenant, name) VALUES ('c_big', 't_big', 'big'), ('c_x', 't_x', 'x');
      INSERT INTO entries (id, tenant, collection_id, source_type, input_hash, tier, write_intent, current_version_id, latest_version_id)
        SELECT 'e_' || n, CASE WHEN n IN (1, 2) THEN 't_x' ELSE 't_big' END, CASE WHEN n IN (1, 2) THEN 'c_x' ELSE 'c_big' END,
               'file', 'h' || n, 'knowledge', 'append', 'v_' || n, 'v_' || n
          FROM generate_series(1, $1::int) n;
      INSERT INTO entries (id, tenant, collection_id, source_type, input_hash, tier, write_intent, current_version_id, latest_version_id)
        VALUES ('e_new', 't_x', 'c_x', 'file', 'h_new', 'knowledge', 'append', 'v_1', 'v_new');
      INSERT INTO versions (id, entry_id, status, original_sha256)
        SELECT 'v_' || n, 'e_' || n, 'published', CASE WHEN n IN (1, 2, 3) THEN 'same' ELSE md5(n::text) END
          FROM generate_series(1, $1::int) n;
      INSERT INTO versions (id, entry_id, status, original_sha256) VALUES ('v_new', 'e_new', 'accepted', 'same');
      INSERT INTO documents (id, version_id, title, content) SELECT 'd_' || n, 'v_' || n, 't' || n, 'body' FROM generate_series(1, $1::int) n;
      INSERT INTO chunks (id, entry_id, version_id, document_id, seq, text)
        SELECT 'ch_' || n || '_' || k, 'e_' || n, 'v_' || n, 'd_' || n, k,
               CASE WHEN n <= 3 THEN 'shared text 1_' || k ELSE repeat('lorem ipsum dolor sit amet ', 20) || n || '_' || k END
          FROM generate_series(1, $1::int) n, generate_series(0, 9) k;
      INSERT INTO embeddings (chunk_id, model, vec_f32)
        SELECT 'ch_' || n || '_' || k, '${MODEL}', array_fill(0.1::real, ARRAY[64]) FROM generate_series(1, $1::int) n, generate_series(0, 9) k;
      ANALYZE chunks; ANALYZE embeddings; ANALYZE entries; ANALYZE versions; ANALYZE documents;`.replaceAll("$1::int", String(entries)))
}

async function plan(sql: string, params: readonly unknown[]): Promise<PlanNode> {
  const result = await runInTenantScope("t_x", () => db.query<{ readonly "QUERY PLAN": readonly { readonly Plan: PlanNode }[] }>(`EXPLAIN (FORMAT JSON) ${sql}`, params))
  return result.rows[0]!["QUERY PLAN"][0]!.Plan
}

async function reuseCandidates(entryId: string, versionId: string): Promise<string[]> {
  return runInTenantScope("t_x", async () => {
    const same = (await db.query<{ readonly text: string }>(REUSE_SAME_ENTRY_SQL, [entryId, versionId, MODEL, TEXTS])).rows
    const twins = (await db.query<{ readonly id: string }>(REUSE_TWIN_VERSIONS_SQL, [versionId, "t_x"])).rows
    const twin = twins.length === 0 ? [] : (await db.query<{ readonly text: string }>(REUSE_TWIN_CHUNKS_SQL, [twins.map((row) => row.id), MODEL, TEXTS, versionId])).rows
    return [...same, ...twin].map((row) => row.text)
  })
}

test("the three vector reuse statements read chunks only through indexes on 30,000 chunks mostly owned by another tenant, unlike the old single statement", async () => {
  await seed(3_000)
  const twinIds = (await runInTenantScope("t_x", () => db.query<{ readonly id: string }>(REUSE_TWIN_VERSIONS_SQL, ["v_new", "t_x"]))).rows.map((row) => row.id)
  // Versions with the same original count only within one tenant (v_3 is in t_big).
  expect(twinIds.sort()).toEqual(["v_1", "v_2"])
  const plans = {
    same: await plan(REUSE_SAME_ENTRY_SQL, ["e_1", "v_new", MODEL, TEXTS]),
    twins: await plan(REUSE_TWIN_CHUNKS_SQL, [twinIds, MODEL, TEXTS, "v_new"]),
    oneOr: await plan(ONE_OR_STATEMENT_SQL, ["e_new", "v_new", MODEL, TEXTS, "t_x"]),
  }
  const same = chunkAccesses(plans.same)
  const twins = chunkAccesses(plans.twins)
  const oneOr = chunkAccesses(plans.oneOr)
  expect(same.length).toBeGreaterThan(0)
  expect(same.every((access) => access.indexed), JSON.stringify(same)).toBe(true)
  expect(twins.length).toBeGreaterThan(0)
  expect(twins.every((access) => access.indexed), JSON.stringify(twins)).toBe(true)
  expect(oneOr.some((access) => !access.indexed), JSON.stringify(oneOr)).toBe(true)
  // The two same-tenant versions with the same original (v_1, v_2) contribute one copy each of the two matching chunks;
  // v_3 of t_big is excluded.
  expect((await reuseCandidates("e_new", "v_new")).sort()).toEqual(["shared text 1_0", "shared text 1_0", "shared text 1_1", "shared text 1_1"])
  expect(await reuseCandidates("e_1", "v_new")).toHaveLength(6)
  await asSeeder(`INSERT INTO reprocess_requests (id, tenant, entry_id, source_version_id, target_version_id, idempotency_key,
      request_hash, cache_key, source_hash, fingerprint_components, affected_stages)
    VALUES ('rr_1', 't_x', 'e_new', 'v_1', 'v_new', 'k', repeat('a', 64), repeat('b', 64), repeat('c', 64), '{}', '[]')`)
  expect(await reuseCandidates("e_1", "v_new")).toEqual([])
  expect(await reuseCandidates("e_new", "v_new")).toEqual([])
}, 120_000)

const scaleChunks = process.env["MIRABASE_REUSE_SCALE_CHUNKS"]

test.skipIf(scaleChunks === undefined)("scale timing: how long each form of the reuse candidate read takes with N chunks owned by another tenant", async () => {
  const chunks = Number(scaleChunks)
  if (!Number.isSafeInteger(chunks) || chunks < 10_000) throw new Error("MIRABASE_REUSE_SCALE_CHUNKS must be an integer >= 10000")
  const started = performance.now()
  await seed(Math.floor(chunks / 10))
  console.log(`[reuse-scale] seeded ${chunks} chunks in ${(performance.now() - started).toFixed(0)} ms`)
  const SAME_ENTRY_ONLY_SQL = `SELECT c.text, d.title, array_to_json(e.vec_f32)::text AS vector_json
       FROM chunks c
       JOIN documents d ON d.id = c.document_id
       JOIN embeddings e ON e.chunk_id = c.id AND e.model = $3 AND e.vec_f32 IS NOT NULL
      WHERE c.entry_id = $1 AND c.version_id <> $2 AND c.text = ANY($4::text[])
        AND NOT EXISTS (SELECT 1 FROM reprocess_requests rr WHERE rr.target_version_id = $2)`
  const time = async (label: string, run: () => Promise<unknown>): Promise<number> => {
    const samples: number[] = []
    for (let round = 0; round < 5; round += 1) {
      const at = performance.now()
      await run()
      samples.push(performance.now() - at)
    }
    const sorted = [...samples].sort((a, b) => a - b)
    console.log(`[reuse-scale] ${label}: ${samples.map((value) => value.toFixed(1)).join(" / ")} ms (median ${sorted[2]!.toFixed(1)})`)
    return sorted[2]!
  }
  const sameEntryOnly = await time("same entry only", () => runInTenantScope("t_x", () => db.query(SAME_ENTRY_ONLY_SQL, ["e_1", "v_new", MODEL, TEXTS])))
  const oneOrStatement = await time("one OR statement", () => runInTenantScope("t_x", () => db.query(ONE_OR_STATEMENT_SQL, ["e_1", "v_new", MODEL, TEXTS, "t_x"])))
  const now = await time("three indexed statements", () => reuseCandidates("e_1", "v_new"))
  expect(now).toBeLessThan(Math.max(50, sameEntryOnly * 5))
  expect(now).toBeLessThan(oneOrStatement)
}, 1_200_000)
