import { afterEach, beforeEach, describe, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { processUntilIdle } from "../ingest.js"
import { distillationReply, promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { errorOf, FILE_ENV, type Json } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// `GET /v2/memories?as_of=` and `GET /v2/memories/{id}?as_of=`: the memories as they stood at a moment. Real routes,
// keys, database and worker; the distillation model is scripted. Moments are read from the database clock between
// writes.

const INGEST = `/v2/spaces/${TREE_SPACE}/ingest`
const OTHER_SPACE = "col-as-of-other"
const FIRST = "周六上午我把旧机房的备份磁带搬去了北郊仓库"
const SECOND = "下周一要核对恢复手册的第三步"
const NOTE = `${FIRST}。\n${SECOND}。`
const DID = `做过：${FIRST}`
const TODO = `要做：${SECOND}`
const PARIS = "User lives in Paris"
const BERLIN = "User lives in Berlin"

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
  MIRABASE_MEMORY_EVIDENCE: "on",
}

const CITIES: readonly (readonly [quote: string, city: string])[] = [["I live in Paris", "Paris"], ["I moved to Berlin", "Berlin"]]

/** City sentences become typed single-valued facts (so a newer value replaces the older); other text one fact a sentence. */
const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    const event = promptEvent(prompt)
    const cities = CITIES.flatMap(([quote, city]) => !event.text.includes(quote) ? [] : [{
      id: `lives-${city}`, kind: "profile", statement: `User lives in ${city}`,
      predicate: { name: "lives_in", subject: "user", object: city, category: "city", cardinality: "single" },
      polarity: "positive", modality: "stated", explicitness: "explicit",
      sources: [{ rawEventId: event.id, quote }],
    }])
    if (cities.length > 0) return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts: cities, episodeRelations: [] }) })
    return Promise.resolve({ kind: "generated", json: distillationReply(prompt.replace(/"text":"[^"\\]*\\n/u, "\"text\":\"")) })
  },
}

type Memory = {
  readonly id: string
  readonly status: string
  readonly text: string
  readonly entry_id?: string
  readonly valid_to?: string
  readonly replaced_by?: { readonly id: string; readonly text: string }
}
type Page = { readonly data: readonly Memory[]; readonly as_of?: string }

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey

beforeEach(async () => {
  fixture = await createApiKeyFixture({
    engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { distiller },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  await fixture.admin.query(
    "INSERT INTO collections (id, tenant, name, owner_principal_id) VALUES ($1, $2, 'Other', 'principal-alice')",
    [OTHER_SPACE, TREE_TENANT],
  )
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(ENV)
}, 120_000)

afterEach(async () => { await fixture.close() })

function send(method: string, path: string, body?: unknown, token = admin.token): Promise<Response> {
  return Promise.resolve(app.request(path, {
    method, headers: keyHeaders(token), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
}

async function json<T = Json>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status)
  return await response.json() as T
}

async function expectError(response: Response, status: number, code: string): Promise<void> {
  const text = await response.clone().text()
  expect(response.status, text).toBe(status)
  expect((await errorOf(response))["code"]).toBe(code)
}

async function moment(): Promise<string> {
  const row = (await fixture.admin.query<{ readonly at: string }>(
    `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`,
  )).rows[0]
  if (row === undefined) throw new Error("no clock")
  return row.at
}

async function settle(): Promise<void> {
  for (let round = 0; round < 5; round += 1) {
    await processUntilIdle(fixture.engine)
    const waiting = await fixture.admin.query(
      "UPDATE jobs SET run_after = now() WHERE stage = 'distill' AND status = 'queued' AND run_after > now() RETURNING id",
    )
    if (waiting.rows.length === 0) break
  }
}

async function ingest(text = NOTE, options: { readonly metadata?: Json; readonly token?: string } = {}): Promise<string> {
  const receipt = await json<{ entry_id: string }>(await send("POST", INGEST, {
    kind: "text", text, ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
  }, options.token), 202)
  await settle()
  return receipt.entry_id
}

async function say(content: string, token = admin.token): Promise<string> {
  const receipt = await json<{ entry_id: string }>(await send("POST", INGEST, {
    kind: "conversation", session_id: `as-of-${String(content.length)}`,
    messages: [{ role: "user", content: `${content} these days.`, timestamp: Date.parse("2026-03-01T09:00:00Z") }],
  }, token), 202)
  await settle()
  return receipt.entry_id
}

async function factId(statement: string): Promise<string> {
  const id = (await fixture.admin.query<{ id: string }>("SELECT id FROM facts WHERE statement = $1 ORDER BY id LIMIT 1", [statement])).rows[0]?.id
  if (id === undefined) throw new Error(`no fact: ${statement}`)
  return id
}

const memoryPath = (id: string, asOf?: string): string =>
  `/v2/memories/${encodeURIComponent(id)}${asOf === undefined ? "" : `?as_of=${encodeURIComponent(asOf)}`}`

async function listAt(asOf: string, query = "", token = admin.token): Promise<Page> {
  return json<Page>(await send("GET", `/v2/memories?as_of=${encodeURIComponent(asOf)}${query}`, undefined, token))
}

async function textsAt(asOf: string, query = "", token = admin.token): Promise<readonly string[]> {
  return (await listAt(asOf, query, token)).data.map((memory) => memory.text).sort()
}

describe("what was held at a moment", () => {
  test("a memory recorded later is absent, and a memory entry written later too", async () => {
    const before = await moment()
    await ingest()
    const t1 = await moment()
    const written = await json<{ id: string }>(await send("POST", "/v2/memories", { scope: "project", space_id: TREE_SPACE, kind: "decision", text: "发布走蓝绿" }), 201)
    await settle()
    const t2 = await moment()

    expect(await textsAt(before)).toEqual([])
    expect(await textsAt(t1)).toEqual([DID, TODO].sort())
    expect(await textsAt(t2)).toEqual([DID, TODO, "发布走蓝绿"].sort())
    expect((await listAt(t1)).as_of).toBe(new Date(t1).toISOString())
    await expectError(await send("GET", memoryPath(written.id, t1)), 404, "not_found")
    const read = await send("GET", memoryPath(written.id, t2))
    expect((await json<Memory>(read)).text).toBe("发布走蓝绿")
    expect(read.headers.get("mirabase-as-of")).toBe(new Date(t2).toISOString())
    await expectError(await send("GET", memoryPath(await factId(DID), before)), 404, "not_found")
  })

  test("a fact corrected since reads as confirmed before the correction, and the correction is absent then", async () => {
    await ingest()
    const id = await factId(DID)
    const t1 = await moment()
    await json(await send("POST", `${memoryPath(id)}/correct`, { text: "磁带其实搬去了南郊仓库" }))
    await settle()
    const t2 = await moment()

    expect(await json<Memory>(await send("GET", memoryPath(id)))).toMatchObject({ status: "superseded" })
    const then = await json<Memory>(await send("GET", memoryPath(id, t1)))
    expect(then).toMatchObject({ id, status: "confirmed", text: DID })
    // The closing ended its validity; at the earlier moment that end was not known.
    expect(then.valid_to).toBeUndefined()
    expect(await textsAt(t1)).toEqual([DID, TODO].sort())
    // After the correction the old wording is superseded and the new one holds.
    expect(await textsAt(t2)).toEqual([TODO, "磁带其实搬去了南郊仓库"].sort())
    expect(await textsAt(t2, "&status=superseded")).toEqual([DID])
    expect(await textsAt(t1, "&status=superseded")).toEqual([])
  })

  test("a candidate rejected since reads as a candidate before the review", async () => {
    const writer = await fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "knowledge:write"] })
    await say("I live in Paris", writer.token)
    const id = await factId(PARIS)
    const t1 = await moment()
    await json(await send("POST", `${memoryPath(id)}/review`, { decision: "reject" }))
    const t2 = await moment()
    expect(await json<Memory>(await send("GET", memoryPath(id, t1)))).toMatchObject({ status: "candidate" })
    expect(await json<Memory>(await send("GET", memoryPath(id, t2)))).toMatchObject({ status: "rejected" })
    expect(await textsAt(t1)).toEqual([PARIS])
    expect(await textsAt(t2)).toEqual([])
  })

  test("a value replaced since is the current value before the newer one was recorded", async () => {
    await say("I live in Paris")
    const t1 = await moment()
    await say("I moved to Berlin")
    const t2 = await moment()
    const paris = await factId(PARIS)

    const now = await json<Memory>(await send("GET", memoryPath(paris)))
    expect(now.replaced_by?.text).toBe(BERLIN)
    const then = await json<Memory>(await send("GET", memoryPath(paris, t1)))
    expect(then).toMatchObject({ status: "confirmed", text: PARIS })
    expect(then.replaced_by).toBeUndefined()
    expect(then.valid_to).toBeUndefined()
    expect((await listAt(t1)).data.map((memory) => [memory.text, memory.replaced_by?.text])).toEqual([[PARIS, undefined]])
    // Once both are on record the replacement shows.
    const later = await listAt(t2)
    expect(later.data.find((memory) => memory.text === PARIS)?.replaced_by?.text).toBe(BERLIN)
    expect(JSON.stringify(await listAt(t1))).not.toContain("Berlin")

    // Retrieval at the moment: neither the later passage, nor the later memory, nor a pointer to it.
    const question = "Where do I live these days?"
    for (const body of [{ query: question }, { query: question, output: "memories" }, { query: question, include: ["memory"] }]) {
      const now = JSON.stringify(await json(await send("POST", "/v2/retrieval/search", body)))
      expect(now).toContain("Berlin")
      const then = JSON.stringify(await json(await send("POST", "/v2/retrieval/search", { ...body, as_of: t1 })))
      expect(then).toContain("Paris")
      expect(then).not.toContain("Berlin")
    }
    const pack = JSON.stringify(await json(await send("POST", "/v2/retrieval/context", { task: question, tier: "fast", as_of: t1 })))
    expect(pack).toContain("Paris")
    expect(pack).not.toContain("Berlin")
  })
})

test("a statement rewritten under the same id after the moment is not presented as the memory of then", async () => {
  await say("I live in Paris")
  const id = await factId(PARIS)
  const t1 = await moment()
  // As a later distillation does when the model reuses an id for new content: the statement changes in place, with a
  // new quote and therefore a new provenance row; `created_at` of the fact stays.
  await fixture.admin.query("UPDATE facts SET statement = 'User lives in Lisbon' WHERE id = $1", [id])
  await fixture.admin.query(
    `INSERT INTO memory_provenance (tenant, memory_kind, memory_id, entry_id, quote_hash, version_id, state, reason)
     SELECT tenant, memory_kind, memory_id, entry_id, repeat('a', 64), version_id, 'live', 'written'
       FROM memory_provenance WHERE memory_id = $1 LIMIT 1`,
    [id],
  )
  expect((await json<Memory>(await send("GET", memoryPath(id)))).text).toBe("User lives in Lisbon")
  await expectError(await send("GET", memoryPath(id, t1)), 404, "not_found")
  expect(JSON.stringify(await listAt(t1))).not.toContain("Lisbon")
  expect(await textsAt(await moment())).toEqual(["User lives in Lisbon"])
})

describe("what must never come back", () => {
  test("a forgotten memory is absent at every moment, by list and by id, and so is its source's other wording once purged", async () => {
    const entryId = await ingest()
    const id = await factId(DID)
    const t1 = await moment()
    await json(await send("DELETE", memoryPath(id)))
    const t2 = await moment()
    for (const at of [t1, t2]) {
      expect(await textsAt(at)).toEqual([TODO])
      expect(await textsAt(at, "&status=superseded")).toEqual([])
      expect(await textsAt(at, "&status=rejected")).toEqual([])
      await expectError(await send("GET", memoryPath(id, at)), 404, "not_found")
    }
    // The same sentence ingested again stays suppressed, at any moment.
    await ingest()
    expect(await textsAt(await moment())).not.toContain(DID)
    expect(JSON.stringify(await listAt(t1))).not.toContain(FIRST)

    await json(await send("DELETE", `/v2/entries/${entryId}`))
    await json(await send("POST", `/v2/entries/${entryId}/purge`), 202)
    expect((await listAt(t1, `&entry_id=${entryId}`)).data).toEqual([])
    await settle()
    expect((await listAt(t1, `&entry_id=${entryId}`)).data).toEqual([])
  })

  test("memories of a source in the trash are unreadable at every moment; restored, they are absent only for the time it was there", async () => {
    const entryId = await ingest()
    const id = await factId(DID)
    const t1 = await moment()
    await json(await send("DELETE", `/v2/entries/${entryId}`))
    await settle()
    const t2 = await moment()
    for (const at of [t1, t2]) {
      expect(await textsAt(at)).toEqual([])
      await expectError(await send("GET", memoryPath(id, at)), 404, "not_found")
    }
    await json(await send("POST", `/v2/entries/${entryId}/restore`))
    await settle()
    const t3 = await moment()
    expect(await textsAt(t1)).toEqual([DID, TODO].sort())
    expect(await textsAt(t2)).toEqual([])
    expect(await textsAt(t3)).toEqual([DID, TODO].sort())
    expect((await json<Memory>(await send("GET", memoryPath(id, t1)))).text).toBe(DID)
    await expectError(await send("GET", memoryPath(id, t2)), 404, "not_found")
  })

  test("a memory withdrawn because its source was excluded from memory is not brought back by an earlier moment", async () => {
    const entryId = await ingest()
    const t1 = await moment()
    await json(await send("PATCH", `/v2/entries/${entryId}`, { memory_exclude: true }))
    await settle()
    expect(await textsAt(await moment())).toEqual([])
    // Retired memories are not readable today, so no moment returns them either.
    expect(await textsAt(t1)).toEqual([])
    // Nor a fact of that source that had been corrected before the exclusion and is still on record as superseded.
    await json(await send("PATCH", `/v2/entries/${entryId}`, { memory_exclude: false }))
    await settle()
    const t2 = await moment()
    await json(await send("POST", `${memoryPath(await factId(DID))}/correct`, { text: "磁带搬去了南郊" }))
    await settle()
    await json(await send("PATCH", `/v2/entries/${entryId}`, { memory_exclude: true }))
    await settle()
    expect(await textsAt(t2)).not.toContain(DID)
    for (const status of ["superseded", "rejected", "candidate", "confirmed"]) {
      expect(await textsAt(t1, `&status=${status}`)).toEqual([])
    }
  })
})

describe("permissions are those of now", () => {
  test("a key narrowed to another Space, a key with a metadata scope and a key without knowledge:read see what they see now", async () => {
    await ingest(NOTE, { metadata: { customer: "acme" } })
    await ingest("给北极星客户的报价单今天寄出。\n下周回访北极星客户。", { metadata: { customer: "polaris" } })
    const t1 = await moment()
    const id = await factId(DID)

    const narrowed = await fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [OTHER_SPACE] })
    expect(await textsAt(t1, "", narrowed.token)).toEqual([])
    await expectError(await send("GET", memoryPath(id, t1), undefined, narrowed.token), 404, "not_found")

    const scoped = await json<{ token: string }>(await send("POST", "/v2/api-keys", {
      actor_id: "principal-alice", name: "polaris only", metadata_scope: { customer: "polaris" },
      grant_capabilities: ["knowledge:read"],
    }), 201)
    const seen = await textsAt(t1, "", scoped.token)
    expect(seen).toHaveLength(2)
    expect(seen.join("\n")).toContain("北极星")
    expect(seen.join("\n")).not.toContain(FIRST)
    await expectError(await send("GET", memoryPath(id, t1), undefined, scoped.token), 404, "not_found")

    const writeOnly = await fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:write"] })
    expect((await send("GET", `/v2/memories?as_of=${encodeURIComponent(t1)}`, undefined, writeOnly.token)).status).toBe(403)
    expect((await send("GET", memoryPath(id, t1), undefined, writeOnly.token)).status).toBe(403)
  })

  test("a memory whose source moved to a Space the key cannot read is gone from every moment", async () => {
    const entryId = await ingest()
    const t1 = await moment()
    const here = await fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [TREE_SPACE] })
    expect(await textsAt(t1, "", here.token)).toEqual([DID, TODO].sort())
    await fixture.admin.query("UPDATE entries SET collection_id = $1 WHERE id = $2", [OTHER_SPACE, entryId])
    expect(await textsAt(t1, "", here.token)).toEqual([])
  })
})

describe("what the request may ask", () => {
  test("account memories have no history; a moment out of range or malformed is refused", async () => {
    const t1 = await moment()
    await expectError(await send("GET", `/v2/memories?scope=account&as_of=${encodeURIComponent(t1)}`), 422, "validation_error")
    await expectError(await send("GET", memoryPath("mem_0123456789abcdef", t1)), 422, "validation_error")
    const old = new Date(Date.now() - 91 * 86_400_000).toISOString()
    await expectError(await send("GET", `/v2/memories?as_of=${encodeURIComponent(old)}`), 422, "as_of_out_of_range")
    await expectError(await send("GET", `/v2/memories?as_of=${encodeURIComponent(new Date(Date.now() + 3_600_000).toISOString())}`), 422, "as_of_out_of_range")
    await expectError(await send("GET", "/v2/memories?as_of=last-week"), 422, "validation_error")
  })

  test("a moment before the provenance ledger began is refused when the tenant had memories before it", async () => {
    await ingest()
    const id = await factId(DID)
    // As after the backfill of migration 0137: the fact is older than every row of the ledger.
    await fixture.admin.query("UPDATE facts SET created_at = now() - interval '10 days' WHERE id = $1", [id])
    const before = new Date(Date.now() - 5 * 86_400_000).toISOString()
    await expectError(await send("GET", `/v2/memories?as_of=${encodeURIComponent(before)}`), 422, "as_of_out_of_range")
    await expectError(await send("GET", memoryPath(id, before)), 422, "as_of_out_of_range")
    expect(await textsAt(await moment())).toEqual([DID, TODO].sort())
  })
})
