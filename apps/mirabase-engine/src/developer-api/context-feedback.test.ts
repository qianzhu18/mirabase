import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { cloudHeaders } from "../cloud-api/test-fixture.js"
import { processUntilIdle } from "../ingest.js"
import { renderPrometheus } from "../observability/metrics.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { errorOf, FILE_ENV, fileClient, type FileClient } from "./file-test-support.js"

// `POST /v2/retrieval/context/{pack_id}/feedback`, through real routes, a real key and a real database.

const CONTEXT = "/v2/retrieval/context"

type Pack = {
  readonly pack_id: string
  readonly items: readonly { readonly citation_id: string; readonly source: string; readonly entry_id: string }[]
}

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let files: FileClient

beforeEach(async () => {
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
  files = fileClient(app, () => admin.token)
})

afterEach(async () => {
  await fixture.close()
})

function post(path: string, body: unknown, token = admin.token): Promise<Response> {
  return Promise.resolve(app.request(path, { method: "POST", headers: keyHeaders(token), body: JSON.stringify(body) }))
}

function feedback(packId: string, used: readonly string[], token?: string): Promise<Response> {
  return post(`${CONTEXT}/${packId}/feedback`, { used_citation_ids: used }, token)
}

async function pack(task = "预算方案"): Promise<Pack> {
  const response = await post(CONTEXT, { task, tier: "fast" })
  expect(response.status, await response.clone().text()).toBe(200)
  return await response.json() as Pack
}

async function twoItemPack(): Promise<Pack> {
  await files.write("/a.md", "预算方案甲的内容。\n")
  await files.write("/b.md", "预算方案乙的内容。\n")
  await processUntilIdle(fixture.engine)
  const built = await pack()
  expect(built.items.length).toBeGreaterThanOrEqual(2)
  return built
}

async function stored(packId: string): Promise<readonly string[] | undefined> {
  const rows = await fixture.admin.query<{ readonly used_citation_ids: readonly string[] }>(
    "SELECT used_citation_ids FROM context_pack_feedback WHERE pack_id = $1", [packId])
  return rows.rows[0]?.used_citation_ids
}

function usedMetric(source: string): number {
  const line = renderPrometheus().split("\n").find((text) => text.startsWith(`mirabase_context_items_used_total{source="${source}"}`))
  return line === undefined ? 0 : Number(line.split(" ").at(-1))
}

describe("feedback", () => {
  test("204; only citation ids are stored; feedback in several batches is a union, and retries neither count twice nor raise the adoption rate", async () => {
    const built = await twoItemPack()
    const [first, second] = built.items
    if (first === undefined || second === undefined) throw new Error("need two items")
    const before = usedMetric(first.source)

    const response = await feedback(built.pack_id, [first.citation_id])
    expect(response.status).toBe(204)
    expect(await response.text()).toBe("")
    expect(response.headers.get("ratelimit-limit")).not.toBeNull()
    expect(await stored(built.pack_id)).toEqual([first.citation_id])
    expect((await feedback(built.pack_id, [first.citation_id, first.citation_id])).status).toBe(204)
    expect(await stored(built.pack_id)).toEqual([first.citation_id])
    expect(usedMetric(first.source)).toBe(before + 1)

    expect((await feedback(built.pack_id, [second.citation_id, first.citation_id])).status).toBe(204)
    expect(await stored(built.pack_id)).toEqual([first.citation_id, second.citation_id])
    const row = await fixture.admin.query("SELECT tenant, principal_id FROM context_pack_feedback WHERE pack_id = $1", [built.pack_id])
    expect(row.rows).toEqual([{ tenant: "tenant-acme", principal_id: "principal-alice" }])
  })

  test("an id not in the pack is 422 with the field pointing at the index and nothing stored; a malformed request is 422", async () => {
    const built = await twoItemPack()
    const first = built.items[0]?.citation_id ?? "c1"
    const response = await feedback(built.pack_id, [first, "c999"])
    expect(response.status).toBe(422)
    expect(await errorOf(response)).toMatchObject({
      code: "unknown_citation", field: "used_citation_ids[1]", remediation: { action: "use_citations_from_pack" },
    })
    expect(await stored(built.pack_id)).toBeUndefined()
    for (const body of [{}, { used_citation_ids: [] }, { used_citation_ids: ["c0"] }, { used_citation_ids: [first], text: "x" }]) {
      expect((await post(`${CONTEXT}/${built.pack_id}/feedback`, body)).status).toBe(422)
    }
    expect((await post(`${CONTEXT}/${built.pack_id}/feedback`, {
      used_citation_ids: Array.from({ length: 257 }, (_, index) => `c${String(index + 1)}`),
    })).status).toBe(422)
  })

  test("a pack belongs to its principal: another principal and a non-context trace get the same 404 as a nonexistent pack", async () => {
    const built = await twoItemPack()
    const first = built.items[0]?.citation_id ?? "c1"
    const other = await fixture.seedKey({ principalId: "principal-carol" })
    const foreign = await feedback(built.pack_id, [first], other.token)
    const missing = await feedback("trc_missing", [first], other.token)
    expect(foreign.status).toBe(404)
    expect(missing.status).toBe(404)
    const shape = async (response: Response) => {
      const { request_id: _id, ...rest } = await errorOf(response)
      return rest
    }
    expect(await shape(foreign)).toEqual(await shape(missing))

    await fixture.admin.query(`INSERT INTO recall_traces (id, tenant, principal_id, question, mode, citations, retrieval)
      VALUES ('trc_answer', 'tenant-acme', 'principal-alice', '', 'answer', $1, '{}')`, [JSON.stringify([{ citation_id: "c1", source: "knowledge" }])])
    expect((await feedback("trc_answer", ["c1"])).status).toBe(404)
    expect(await stored(built.pack_id)).toBeUndefined()
  })

  test("a revoked key is 401; only knowledge:read is required", async () => {
    const built = await twoItemPack()
    const first = built.items[0]?.citation_id ?? "c1"
    const reader = await fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read"] })
    expect((await feedback(built.pack_id, [first], reader.token)).status).toBe(204)
    const writer = await fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:write"] })
    expect((await feedback(built.pack_id, [first], writer.token)).status).toBe(403)
    await fixture.admin.query("UPDATE api_keys SET revoked_at = now() WHERE id = $1", [reader.id])
    expect((await feedback(built.pack_id, [first], reader.token)).status).toBe(401)
  })

  test("uses the read bucket and spends no write tokens", async () => {
    const built = await twoItemPack()
    const response = await feedback(built.pack_id, [built.items[0]?.citation_id ?? "c1"])
    expect(response.headers.get("ratelimit-limit")).toBe("1200")
  })

  test("identity fields in the body are still 403", async () => {
    const built = await twoItemPack()
    expect((await post(`${CONTEXT}/${built.pack_id}/feedback`, { used_citation_ids: ["c1"], principal_id: "x" })).status).toBe(403)
  })

  test("no text is stored in this table", async () => {
    const built = await twoItemPack()
    await feedback(built.pack_id, [built.items[0]?.citation_id ?? "c1"])
    const row = await fixture.admin.query("SELECT * FROM context_pack_feedback WHERE pack_id = $1", [built.pack_id])
    expect(JSON.stringify(row.rows)).not.toContain("预算")
  })
})

describe("ordering with purge", () => {
  async function purgeSetup(): Promise<{ readonly built: Pack; readonly entryId: string; readonly citation: string }> {
    const built = await twoItemPack()
    const item = built.items[0]
    if (item === undefined) throw new Error("need an item")
    return { built, entryId: item.entry_id, citation: item.citation_id }
  }

  test("when purge removes the trace the feedback goes with it, and later feedback is 404", async () => {
    const { built, entryId, citation } = await purgeSetup()
    expect((await feedback(built.pack_id, [citation])).status).toBe(204)
    expect((await post(`/v2/entries/${entryId}/purge`, {})).status).toBe(202)
    await processUntilIdle(fixture.engine)
    expect(await stored(built.pack_id)).toBeUndefined()
    expect((await feedback(built.pack_id, [citation])).status).toBe(404)
  })
})

describe("metrics", () => {
  test("one pack is recorded once, items are counted by source, usage and budget are both present and over-budget is 0", async () => {
    const built = await twoItemPack()
    const text = renderPrometheus()
    expect(text).toContain('mirabase_context_packs_total{tier="fast",purpose=')
    expect(text).toContain('mirabase_context_items_served_total{source="knowledge"}')
    expect(text).toContain('mirabase_context_tokens_total{kind="budget"}')
    expect(text).toContain('mirabase_context_tokens_total{kind="used"}')
    expect(text).not.toMatch(/^mirabase_context_budget_overruns_total \d/mu)
    expect(built.pack_id).toMatch(/^trc/u)
  })

  test("with the switch off the route does not exist and a session identity cannot reach it", async () => {
    const off = await Promise.resolve(fixture.app.request(`${CONTEXT}/trc_x/feedback`, {
      method: "POST", headers: cloudHeaders("alice"), body: JSON.stringify({ used_citation_ids: ["c1"] }),
    }))
    expect(off.status).toBe(404)
  })
})
