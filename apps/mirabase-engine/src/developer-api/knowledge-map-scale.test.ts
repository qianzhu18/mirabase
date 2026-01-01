import { appendFileSync } from "node:fs"

import { bindDbToScope, type Queryable } from "@mirabase/database"
import { afterAll, beforeAll, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { countContextTokens } from "../adapters/context-tokenizer.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// The knowledge reads on a 10,000-document Space: the latency of each read and the size of INDEX.md.
// Heavy, so it runs only with MIRABASE_KNOWLEDGE_SCALE=1. The Space is built by cloning one processed file, with its
// version, capture, document, path node, distilled fact, ledger and provenance rows, 10,000 times in SQL (one fact per
// file, 20 folders, one in ten files a byte-identical copy). Numbers are local: one machine, one test database.

const SCALE = Number(process.env["MIRABASE_KNOWLEDGE_SCALE_ENTRIES"] ?? "10000")
const RUN = process.env["MIRABASE_KNOWLEDGE_SCALE"] === "1"
const ENV = { ...FILE_ENV, MIRABASE_AUTO_SUMMARIZE: "off", MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0", MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0", MIRABASE_KNOWLEDGE_MAP: "on" }

const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    const event = promptEvent(prompt)
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts: [{
      id: "seed", kind: "decision", statement: "The seed timeout is 30 seconds", polarity: "positive", modality: "stated", explicitness: "explicit",
      sources: [{ rawEventId: event.id, quote: "The seed timeout is 30 seconds" }],
    }], episodeRelations: [] }) })
  },
}

let fixture: ApiKeyFixture
let admin: SeededApiKey

async function columnsOf(db: Queryable, table: string): Promise<readonly string[]> {
  return (await db.query<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 ORDER BY ordinal_position", [table],
  )).rows.map((row) => row.column_name)
}

/** Copies the rows of `table` matching `where`, once per `g` in 1..count, with the given column expressions. */
async function clone(db: Queryable, table: string, where: string, overrides: Readonly<Record<string, string>>, count: number): Promise<void> {
  const columns = await columnsOf(db, table)
  const select = columns.map((column) => overrides[column] ?? `src.${column}`).join(", ")
  await db.query(`INSERT INTO ${table} (${columns.join(", ")}) SELECT ${select} FROM ${table} AS src CROSS JOIN generate_series(1, ${String(count)}) AS g WHERE ${where}`)
}

beforeAll(async () => {
  if (!RUN) return
  fixture = await createApiKeyFixture({
    engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { distiller },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  const app = fixture.appWithEnv(ENV)
  const put = async (path: string, body: string): Promise<string> => {
    const response = await app.request(`/v2/spaces/${TREE_SPACE}/files?path=${encodeURIComponent(path)}`, { method: "PUT", headers: keyHeaders(admin.token, { "content-type": "text/markdown" }), body })
    expect(response.status).toBeLessThan(300)
    return (await response.json() as { entry: { id: string } }).entry.id
  }
  const seed = await put("/seed/seed.md", "# Seed\n\nThe seed timeout is 30 seconds.\n")
  for (let folder = 1; folder <= 20; folder++) await put(`/folder-${String(folder)}/keep.md`, `Folder ${String(folder)}.`)
  await processUntilIdle(fixture.engine)
  const db = bindDbToScope(fixture.engine.db, { kind: "all", reason: "knowledge-scale" })
  const row = (await db.query<{ version_id: string; node_id: string }>(
    "SELECT e.current_version_id AS version_id, n.id AS node_id FROM entries e JOIN path_nodes n ON n.entry_id = e.id WHERE e.id = $1", [seed],
  )).rows[0]
  if (row === undefined) throw new Error("seed not processed")
  const entry = "'ent_s' || g", version = "'ver_s' || g"
  // One in ten files repeats an earlier file's bytes (duplicate groups, folded sources).
  const sha = "md5(CASE WHEN g % 10 = 0 THEN (g - 1)::text ELSE g::text END)"
  const folder = `(SELECT p.id FROM path_nodes p WHERE p.tenant = src.tenant AND p.kind = 'dir' AND p.name = 'folder-' || (1 + g % 20)::text)`
  await db.transaction(async (tx) => {
    await tx.query("SET CONSTRAINTS ALL DEFERRED")
    const q: Queryable = tx
    await clone(q, "entries", `src.id = '${seed}'`, { id: entry, latest_version_id: version, current_version_id: version }, SCALE)
    await clone(q, "versions", `src.id = '${row.version_id}'`, { id: version, entry_id: entry, original_sha256: sha }, SCALE)
    await clone(q, "captures", `src.version_id = '${row.version_id}'`, { id: "'cap_s' || g", version_id: version }, SCALE)
    await clone(q, "documents", `src.version_id = '${row.version_id}'`, { id: "'doc_s' || g", version_id: version }, SCALE)
    await clone(q, "path_nodes", `src.id = '${row.node_id}'`, {
      id: "'pn_s' || g", entry_id: entry, name: "'f' || g || '.md'", name_key: "'f' || g || '.md'", parent_id: folder,
      ancestor_ids: `ARRAY[${folder}]`,
    }, SCALE)
    await clone(q, "facts", `src.id LIKE 'distill:${seed}:%'`, { id: `'distill:ent_s' || g || ':seed'`, statement: "'Fact number ' || (g % 2000)::text" }, SCALE)
    await clone(q, "entry_distillations", `src.entry_id = '${seed}'`, { entry_id: entry, version_id: version, fact_ids: `ARRAY['distill:ent_s' || g || ':seed']` }, SCALE)
    await clone(q, "memory_provenance", `src.entry_id = '${seed}' AND src.memory_kind = 'fact'`, { memory_id: `'distill:ent_s' || g || ':seed'`, entry_id: entry, version_id: version }, SCALE)
  })
  await db.query("ANALYZE")
}, 600_000)

afterAll(async () => {
  if (RUN) await fixture.close()
})

/** Regression ceiling for each read at this size, in milliseconds. The target of the design is far lower (map p95 250 ms). */
const CEILING_MS = Number(process.env["MIRABASE_KNOWLEDGE_SCALE_CEILING_MS"] ?? "3000")

test.runIf(RUN)(`latency of the reads and INDEX.md size on a ${String(SCALE)}-document Space (local)`, async () => {
  const app = fixture.appWithEnv(ENV)
  const get = (route: string): Promise<Response> => Promise.resolve(app.request(route, { headers: keyHeaders(admin.token) }))
  /** p50 and p95 of 20 timed requests after 3 warm-up requests. */
  const timed = async (route: string): Promise<{ readonly p50_ms: number; readonly p95_ms: number; readonly last: Response }> => {
    const timings: number[] = []
    let last: Response | undefined
    for (let run = 0; run < 23; run++) {
      const started = performance.now()
      const response = await get(route)
      const body = await response.clone().text()
      const elapsed = performance.now() - started
      expect(response.status, body.slice(0, 300)).toBe(200)
      last = response
      if (run >= 3) timings.push(elapsed)
    }
    const sorted = timings.toSorted((a, b) => a - b)
    if (last === undefined) throw new Error("no response")
    return { p50_ms: Math.round(sorted[Math.floor(sorted.length / 2)] ?? 0), p95_ms: Math.round(sorted[Math.ceil(sorted.length * 0.95) - 1] ?? 0), last }
  }
  const space = `/v2/spaces/${TREE_SPACE}`
  const mapRun = await timed(`${space}/knowledge`)
  const map = await mapRun.last.json() as { sources: { files: number; independent: number }; facts: { count: number }; capped?: string[] }
  const itemsRun = await timed(`${space}/knowledge/items?limit=50&budget_tokens=8000`)
  const items = await itemsRun.last.json() as { data: { id: string }[] }
  const getRun = await timed(`/v2/knowledge/items/${encodeURIComponent(items.data[0]?.id ?? "")}?view=evidence`)
  const tablesRun = await timed(`${space}/knowledge/items?type=table`)
  const attentionRun = await timed(`${space}/knowledge/items?type=attention&limit=50`)
  const indexRun = await timed(`${space}/files?path=${encodeURIComponent("/.mirabase/knowledge/INDEX.md")}`)
  const indexTokens = countContextTokens(await indexRun.last.text())
  const jit = (await fixture.admin.query<{ jit: string }>("SHOW jit")).rows[0]?.jit
  const timings = Object.fromEntries(Object.entries({ map: mapRun, items_facts: itemsRun, get_evidence: getRun, items_tables: tablesRun, items_attention: attentionRun, index: indexRun })
    .map(([name, run]) => [name, { p50_ms: run.p50_ms, p95_ms: run.p95_ms }]))
  const file = process.env["MIRABASE_KNOWLEDGE_REPORT"]
  if (file !== undefined && file !== "") appendFileSync(file, `${JSON.stringify({ name: "scale", value: { entries: SCALE, database_jit: jit, timings, index_tokens: indexTokens, map } })}\n`)
  console.info(`knowledge scale (${String(SCALE)} documents): ${JSON.stringify(timings)}, INDEX.md ${String(indexTokens)} tokens`)
  expect(map.sources.files).toBe(Math.min(SCALE + 21, 10_000))
  expect(indexTokens).toBeLessThanOrEqual(800)
  // A plan that degrades with the size of the Space (a join by sequential scan per row took 33 s here) fails this.
  for (const [name, run] of Object.entries(timings)) expect(run.p95_ms, name).toBeLessThanOrEqual(CEILING_MS)
}, 900_000)
