import { afterAll, beforeAll, expect, test } from "vitest"

import { countContextTokens } from "../adapters/context-tokenizer.js"
import { processUntilIdle } from "../ingest.js"
import { COMPUTED_TABLE_MARKER } from "../tables/aggregate.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// The `/v2` context pack returns a small table whole (`wholeSheetSnippet` in `tables/locator.ts`): given only a few
// rows, a model sums just those rows.

type Item = { readonly entry_id: string; readonly text: string }

/**
 * When the question reads as a definite operation, the table also gets a server-computed result item
 * (`tables/aggregate.ts`, covered in `context-table-aggregate.test.ts`). This file tests how the table itself is
 * returned, so that item is separated out.
 */
const computedOf = (items: readonly Item[]): readonly Item[] => items.filter((item) => item.text.startsWith(COMPUTED_TABLE_MARKER))
const tablesOf = (items: readonly Item[]): readonly Item[] => items.filter((item) => !item.text.startsWith(COMPUTED_TABLE_MARKER))

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey

beforeAll(async () => {
  fixture = await createApiKeyFixture({ engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex() })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
})

afterAll(async () => { await fixture.close() })

async function put(path: string, body: string): Promise<string> {
  const response = await app.request(`/v2/spaces/${TREE_SPACE}/files?path=${encodeURIComponent(path)}`, {
    method: "PUT", headers: keyHeaders(admin.token, { "content-type": "text/csv" }), body,
  })
  expect(response.status, path).toBeLessThan(300)
  return ((await response.json()) as { entry: { id: string } }).entry.id
}

function orders(count: number, region: string): string {
  const rows = Array.from({ length: count }, (_, index) => `2026-10-${String((index % 30) + 1).padStart(2, "0")},${region},LH-${index % 3},${20 + (index % 70)}`)
  return ["date,region,sku,units", ...rows].join("\n")
}

async function context(task: string): Promise<readonly Item[]> {
  const response = await app.request("/v2/retrieval/context", {
    method: "POST", headers: keyHeaders(admin.token, { "content-type": "application/json" }),
    body: JSON.stringify({ task, space_ids: [TREE_SPACE], tier: "fast", budget_tokens: 4000 }),
  })
  expect(response.status).toBe(200)
  const body = (await response.json()) as { items: Item[]; route?: unknown }
  return body.items
}

/**
 * A table returned whole is comma-separated text starting with "N rows, complete table:"; a table narrowed to hits is a
 * Markdown table. Counts the data rows.
 */
const dataRows = (text: string): number => text.startsWith("") && /complete table:/u.test(text)
  ? text.split("\n").length - 2
  : text.split("\n").filter((line) => line.startsWith("|")).length - 2

test("a small table comes whole, once, however many of its chunks matched", async () => {
  const id = await put("/whole/orders-small.csv", orders(60, "Singapore"))
  await processUntilIdle(fixture.engine)
  const all = (await context("How many units were sold in Singapore in October")).filter((item) => item.entry_id === id)
  const items = tablesOf(all)
  expect(items).toHaveLength(1)
  expect(dataRows(items[0]!.text)).toBe(60)
  // A computed total is also present, ahead of the whole table.
  expect(computedOf(all)).toHaveLength(1)
  expect(all[0]!.text).toContain(`Result: ${String(Array.from({ length: 60 }, (_, index) => 20 + (index % 70)).reduce((sum, units) => sum + units, 0))}`)
})

test("a table bigger than the knowledge share comes whole when the other sources leave the room unused", async () => {
  // An order table with Chinese channel and region values: 60 rows are about 1,900 tokens, more than 85% of the base
  // knowledge share.
  const rows = Array.from({ length: 60 }, (_, index) => `2026-10-${String((index % 28) + 1).padStart(2, "0")},Merlion 渠道,新加坡,LH-01-雾白,${String(20 + (index % 70))}`)
  const id = await put("/whole/orders-cn.csv", ["date,channel,region,sku,units", ...rows].join("\n"))
  await processUntilIdle(fixture.engine)
  const items = tablesOf((await context("10 月新加坡一共卖了多少台")).filter((item) => item.entry_id === id))
  expect(items).toHaveLength(1)
  expect(dataRows(items[0]!.text)).toBe(60)
  expect(countContextTokens(items[0]!.text)).toBeGreaterThan(Math.floor(4000 * 0.5 * 0.85))
})

test("a question that looks up one value still gets only the rows that matched", async () => {
  const id = await put("/whole/orders-lookup.csv", orders(60, "Johor"))
  await processUntilIdle(fixture.engine)
  const items = (await context("units on 2026-10-05 in Johor")).filter((item) => item.entry_id === id)
  expect(items.length).toBeGreaterThan(0)
  expect(computedOf(items)).toHaveLength(0)
  for (const item of items) expect(dataRows(item.text)).toBeLessThanOrEqual(3)
  // Not an aggregate question: the narrowed rows keep the original form verbatim, with no note in front.
  for (const item of items) expect(item.text.startsWith("| 行 |")).toBe(true)
})

test("a table too large for the share is still narrowed, even for a total", async () => {
  const id = await put("/whole/orders-large.csv", orders(400, "Malaysia"))
  await processUntilIdle(fixture.engine)
  const all = (await context("How many units were sold in Malaysia in total")).filter((item) => item.entry_id === id)
  const items = tablesOf(all)
  expect(items.length).toBeGreaterThan(0)
  for (const item of items) expect(dataRows(item.text)).toBeLessThanOrEqual(3)
  // The table does not fit, but the server computes the total over all 400 rows; the narrowed rows state that they are
  // only a part.
  for (const item of items) expect(item.text).toMatch(/^Rows shown: [1-3] of 400 rows /u)
  expect(computedOf(all)).toHaveLength(1)
  expect(computedOf(all)[0]!.text).toContain("Rows: 400 of 400 rows matched the filter")
  expect(computedOf(all)[0]!.text).toContain(`Result: ${String(Array.from({ length: 400 }, (_, index) => 20 + (index % 70)).reduce((sum, units) => sum + units, 0))}`)
})

