import { expect, test } from "vitest"
import { createHash } from "node:crypto"
import type { Engine } from "../../engine.js"
import { readVisibleTable } from "../../recall/table-read.js"
import { TableMetadataSchema } from "../../tables/model.js"
import { TableReadResponseSchema } from "../../tables/read.js"
import type { Queryable } from "@mirabase/database"
import { parseTextFile } from "../../adapters/parsers.js"
import { PrincipalIdSchema, TenantIdSchema, type AuthContext } from "../../access/auth/index.js"
import { readVisibleVersionContent } from "../../entries/entry-store.js"

const auth: AuthContext = { tenant_id: TenantIdSchema.parse("tenant-intake"), principal_id: PrincipalIdSchema.parse("principal-intake"), roles: [], entitlements: [], capabilities: ["knowledge:read"] }
// PostgreSQL boundary fixture; this tests projection only, not ACL or RLS enforcement.
function rows(row: Record<string, unknown>): Queryable {
  return { query: async <T>() => ({ rows: [row as T], rowCount: 1 }), exec: async () => [] }
}
test("overlapping subtitle speakers retain their complete time positions on the version read surface", async () => {
  const parsed = parseTextFile({ filename: "overlap.vtt", mime: "text/vtt", bytes: Buffer.from("WEBVTT\n\n00:01.999 --> 00:03.001\n<v 小王>第一句\n\n00:02.001 --> 00:04.002\n<v 小李>第二句") })
  const response = await readVisibleVersionContent(rows({ entry_id: "ent-intake", version_id: "ver-intake", content: parsed.content, content_format: "text", meta: parsed.meta }), auth, "ent-intake", "ver-intake")
  expect(response).toMatchObject({ content: "[0:01] 小王：第一句\n[0:02] 小李：第二句", content_kind: "subtitle", subtitle: { format: "vtt", cue_count: 2, duration_ms: 4002 }, audio_segments: { version_id: "ver-intake", segments: [{ start: 0, end: 25, start_ms: 1999, end_ms: 3001, speaker: "小王" }, { start: 26, end: 51, start_ms: 2001, end_ms: 4002, speaker: "小李" }] } })
})

test("table content exposes metadata but strips storage references and cell payloads", async () => {
  const parsed = parseTextFile({ filename: "sales.csv", mime: "text/csv", bytes: Buffer.from("地区,金额\n北京,10") })
  const meta = structuredClone(parsed.meta)!
  const table = meta["table"] as { sheets: Record<string, unknown>[] }
  table.sheets[0]!["grid_ref"] = "private/object/reference"
  table.sheets[0]!["grid_hash"] = "private-hash"
  const response = await readVisibleVersionContent(rows({ entry_id: "ent-intake", version_id: "ver-intake", content: parsed.content, content_format: "markdown", meta }), auth, "ent-intake", "ver-intake")
  expect(response).toMatchObject({ content_kind: "table", table: { format: "csv", sheets: [{ header_row: 1, row_count: 2 }] } })
  expect(JSON.stringify(response)).not.toMatch(/private|grid_ref|grid_hash|tableGrids/)
})


test("version grid reads include every sheet in declaration order and the anchor's A1 merge range", async () => {
  const parsed = parseTextFile({ filename: "sales.csv", mime: "text/csv", bytes: Buffer.from("地区,金额,备注\n北京,10,合并") })
  const base = TableMetadataSchema.parse(parsed.meta?.["table"]).sheets[0]!
  const bytes = Buffer.from(JSON.stringify({ sheet: "季度一", rows: [[1, [[1, "合并", "合并", "string"]]]] }))
  const summaries = [{ name: "季度二", index: 0, hidden: false }, { name: "季度一", index: 1, hidden: true }, { name: "空表", index: 2, hidden: false }]
  const table = { format: "xlsx", truncated: false, sheets: summaries.map(summary => ({ ...base, ...summary, merges: ["A1:C2"], grid_ref: `table-grids/${summary.index}.json`, grid_hash: createHash("sha256").update(bytes).digest("hex") })) }
  // Exercise the real metadata projection / hash-checked sidecar read with I/O boundary fixtures.
  // This remains an offline projection test, not PostgreSQL ACL enforcement evidence.
  const engine = { db: rows({ table }), l0: { getBytes: async (key: string) => { expect(key).toBe("table-grids/1.json"); return bytes } } } as unknown as Engine
  const result = await readVisibleTable(engine, auth, "ent-intake", "ver-intake", { sheet: "季度一", cell: "A1" })
  expect(result.sheets).toEqual(summaries)
  expect(result.rows[0]?.cells).toEqual([{ column: 1, a1: "A1", raw: "合并", display: "合并", type: "string", merge: "A1:C2" }])
  expect(TableReadResponseSchema.parse(result)).toEqual(result)
  expect(JSON.stringify(result)).not.toMatch(/grid_ref|grid_hash|table-grids/)
})
