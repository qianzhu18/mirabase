import { resolveRecallPolicy } from "@mirabase/retrieval-policy"
import { afterEach, describe, expect, test } from "vitest"

import { collectCloudCandidates } from "../recall/retrieval-candidates.js"
import { processUntilIdle } from "../ingest.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient, type FileClient } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Read path of `MIRABASE_MEMORY_EVIDENCE`: `/v2` search and context with a fake reranker that scores by text.
// Each case runs with the flag on and off on the same data; the order when off is the order without the flag.
// There is no dense index (`FakeSearchIndex` does not retrieve), so candidates come from the lexical and recency
// branches.

const OTHER_SPACE = "col-default-other"
const SEARCH = "/v2/retrieval/search"
const CONTEXT = "/v2/retrieval/context"
const EVIDENCE_ENV = { ...FILE_ENV, MIRABASE_MEMORY_EVIDENCE: "on" }

type Opened = {
  readonly fixture: ApiKeyFixture
  readonly app: ApiKeyFixture["app"]
  readonly admin: SeededApiKey
  readonly files: FileClient
  readonly otherFiles: FileClient
}

let opened: Opened | undefined
let score: (text: string) => number

afterEach(async () => {
  await opened?.fixture.close()
  opened = undefined
})

async function open(evidence: boolean): Promise<Opened> {
  const env = evidence ? EVIDENCE_ENV : FILE_ENV
  const fixture = await createApiKeyFixture({
    engineEnv: env, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    engineOverrides: {
      reranker: {
        model: "memory-evidence-read",
        async rerank(_query, candidates) {
          // The real reranker returns results by descending score; the selection stage does not sort again.
          return candidates.map((candidate) => ({ index: candidate.index, score: score(candidate.text) }))
            .toSorted((left, right) => right.score - left.score)
        },
      },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  await fixture.admin.query(`INSERT INTO collections (id, tenant, name, owner_principal_id) VALUES ($1, 'tenant-acme', 'other', 'principal-alice')`, [OTHER_SPACE])
  const admin = await fixture.seedKey({ principalId: "principal-alice" })
  const app = fixture.appWithEnv(env)
  opened = {
    fixture, app, admin,
    files: fileClient(app, () => admin.token),
    otherFiles: fileClient(app, () => admin.token, `/v2/spaces/${OTHER_SPACE}/files`),
  }
  return opened
}

function post(at: Opened, route: string, body: unknown, token = at.admin.token): Promise<Response> {
  return Promise.resolve(at.app.request(route, { method: "POST", headers: keyHeaders(token), body: JSON.stringify(body) }))
}

async function searchIds(at: Opened, body: Readonly<Record<string, unknown>>, token?: string): Promise<readonly string[]> {
  const response = await post(at, SEARCH, body, token)
  expect(response.status, await response.clone().text()).toBe(200)
  return (await response.json() as { data: readonly { entry_id: string }[] }).data.map((hit) => hit.entry_id)
}

async function contextIds(at: Opened, body: Readonly<Record<string, unknown>>): Promise<readonly string[]> {
  const response = await post(at, CONTEXT, body)
  expect(response.status, await response.clone().text()).toBe(200)
  const items = (await response.json() as { items: readonly { entry_id?: string }[] }).items
  return [...new Set(items.flatMap((item) => item.entry_id === undefined ? [] : [item.entry_id]))]
}

/**
 * Returns noon yesterday in UTC. The deployment time zone defaults to UTC, so the "yesterday" window is the UTC day.
 */
function yesterdayNoon(): string {
  const now = new Date()
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1, 12)).toISOString()
}

async function setWrittenAt(at: Opened, entryId: string, when: string): Promise<void> {
  await at.fixture.admin.query("UPDATE entries SET created_at = $2 WHERE id = $1", [entryId, when])
}

async function setOccurredAt(at: Opened, entryId: string, when: string): Promise<void> {
  await at.fixture.admin.query("UPDATE entries SET occurred_at = $2 WHERE id = $1", [entryId, when])
}

const scoreBy = (table: Readonly<Record<string, number>>) => (text: string): number =>
  Object.entries(table).find(([marker]) => text.includes(marker))?.[1] ?? 0.3

describe("time window in the query", () => {
  async function seed(at: Opened): Promise<{ readonly inside: string; readonly outside: string }> {
    const inside = await at.files.write("/review/a.md", "蓝莓协议评审甲：预算保持不变\n")
    const outside = await at.files.write("/review/b.md", "蓝莓协议评审乙：预算上调一成\n")
    await processUntilIdle(at.fixture.engine)
    // Files have no event time, only a write time.
    await setWrittenAt(at, inside.entry.id, yesterdayNoon())
    await setWrittenAt(at, outside.entry.id, "2026-01-05T08:00:00.000Z")
    score = scoreBy({ 评审甲: 0.5, 评审乙: 0.6 })
    return { inside: inside.entry.id, outside: outside.entry.id }
  }

  test("off: hits are ordered by rerank score and the window gives no boost", async () => {
    const at = await open(false)
    const { inside, outside } = await seed(at)
    expect(await searchIds(at, { query: "昨天的蓝莓协议评审" })).toEqual([outside, inside])
  })

  test("on: hits inside the window are boosted to the front and hits outside remain; without an event time the write time decides", async () => {
    const at = await open(true)
    const { inside, outside } = await seed(at)
    expect(await searchIds(at, { query: "昨天的蓝莓协议评审" })).toEqual([inside, outside])
    // A query without a time expression is unaffected.
    expect(await searchIds(at, { query: "蓝莓协议评审" })).toEqual([outside, inside])
  })

  test("on: `reference_time` sets which day is \"yesterday\" and `timezone` sets when that day starts and ends", async () => {
    const at = await open(true)
    const { inside, outside } = await seed(at)
    // The inside entry is written at 2026-01-03 20:00Z: January 3 in UTC and noon on January 3 in Los Angeles.
    await setWrittenAt(at, inside, "2026-01-03T20:00:00.000Z")
    await setWrittenAt(at, outside, "2025-12-20T08:00:00.000Z")
    const query = "昨天的蓝莓协议评审"
    // Reference time January 4 (UTC): yesterday is January 3, so it is inside the window.
    expect(await searchIds(at, { query, reference_time: "2026-01-04T09:00:00Z" })).toEqual([inside, outside])
    // Reference time January 5 01:00Z: yesterday in UTC is January 4, so it is outside the window.
    expect(await searchIds(at, { query, reference_time: "2026-01-05T01:00:00Z" })).toEqual([outside, inside])
    // At the same instant it is the evening of January 4 in Los Angeles: yesterday is January 3 (08:00Z to 08:00Z the
    // next day), so it is inside the window.
    expect(await searchIds(at, { query, reference_time: "2026-01-05T01:00:00Z", timezone: "America/Los_Angeles" })).toEqual([inside, outside])
    // context takes the same two fields.
    expect((await contextIds(at, { task: query, tier: "standard", reference_time: "2026-01-04T09:00:00Z" }))[0]).toBe(inside)
    // An unknown time zone is a 422 that names the field.
    const bad = await post(at, SEARCH, { query, timezone: "Mars/Olympus" })
    expect(bad.status).toBe(422)
    expect(((await bad.json()) as { error: { field?: string } }).error.field).toBe("timezone")
  })

  test("on: the result is not emptied when nothing is inside the window", async () => {
    const at = await open(true)
    const { inside, outside } = await seed(at)
    await setWrittenAt(at, inside, "2026-01-06T08:00:00.000Z")
    expect(await searchIds(at, { query: "昨天的蓝莓协议评审" })).toEqual([outside, inside])
  })

  test("candidates: with one hit per branch, the window pass brings in-window entries into fusion; without `evidence` the pass does not run", async () => {
    const at = await open(true)
    const strong = await at.files.write("/review/strong.md", "蓝莓协议评审预算：全部通过\n")
    const inside = await at.files.write("/review/draft.md", "蓝莓协议草稿\n")
    await processUntilIdle(at.fixture.engine)
    await setWrittenAt(at, strong.entry.id, "2026-01-05T08:00:00.000Z")
    await setWrittenAt(at, inside.entry.id, yesterdayNoon())
    const noon = Date.parse(yesterdayNoon())
    const collect = async (evidence?: Parameters<typeof collectCloudCandidates>[0]["evidence"]) => (await collectCloudCandidates({
      engine: at.fixture.engine, traceId: "trc_window", query: "蓝莓协议评审预算",
      policy: { ...resolveRecallPolicy({ profile: "knowledge" }, {}), candidatesPerBranch: 1 },
      filter: { tenant: "tenant-acme", tiers: ["knowledge"], libraries: { ids: [TREE_SPACE], includeUncollected: false } },
      ...(evidence === undefined ? {} : { evidence }),
    })).hits.map((hit) => hit.entryId)
    expect(await collect()).toEqual([strong.entry.id])
    expect(await collect({})).toEqual([strong.entry.id])
    const window = { entryTimeFrom: new Date(noon - 3_600_000).toISOString(), entryTimeTo: new Date(noon + 3_600_000).toISOString() }
    expect((await collect({ window })).toSorted()).toEqual([strong.entry.id, inside.entry.id].toSorted())
  })

  test("context: semantic tiers apply the time window and `fast` is unchanged", async () => {
    const off = await open(false)
    const seededOff = await seed(off)
    const baseline = await contextIds(off, { task: "昨天的蓝莓协议评审" })
    expect(baseline).toEqual([seededOff.outside, seededOff.inside])
    await off.fixture.close()
    opened = undefined

    const on = await open(true)
    const seededOn = await seed(on)
    expect(await contextIds(on, { task: "昨天的蓝莓协议评审" })).toEqual([seededOn.inside, seededOn.outside])
    const fast = await contextIds(on, { task: "昨天的蓝莓协议评审", tier: "fast" })
    expect(fast.toSorted()).toEqual([seededOn.inside, seededOn.outside].toSorted())
  })
})

describe("questions about the current state", () => {
  const QUESTION = "我现在住在哪个城市"

  test("the latest event time in a topic is boosted: the new address ranks above the old one", async () => {
    for (const evidence of [false, true]) {
      const at = await open(evidence)
      const paris = await at.files.write("/home/paris.md", "我住在巴黎这个城市\n")
      const berlin = await at.files.write("/home/berlin.md", "我住在柏林这个城市\n")
      await processUntilIdle(at.fixture.engine)
      await setOccurredAt(at, paris.entry.id, "2026-01-10T00:00:00.000Z")
      await setOccurredAt(at, berlin.entry.id, "2026-06-10T00:00:00.000Z")
      score = scoreBy({ 巴黎: 0.62, 柏林: 0.6 })
      expect(await searchIds(at, { query: QUESTION }), `evidence=${String(evidence)}`)
        .toEqual(evidence ? [berlin.entry.id, paris.entry.id] : [paris.entry.id, berlin.entry.id])
      await at.fixture.close()
      opened = undefined
    }
  })

  async function seedMove(at: Opened): Promise<{ readonly paris: string; readonly munich: string }> {
    const paris = await at.files.write("/home/paris.md", "我住在巴黎这个城市\n")
    await processUntilIdle(at.fixture.engine)
    await setWrittenAt(at, paris.entry.id, "2026-01-10T00:00:00.000Z")
    // Shares no word with the question, so the lexical branch misses it and only the recency branch can bring it into
    // the rerank pool.
    const munich = await at.files.write("/home/munich.md", "上个月搬去了慕尼黑\n")
    await processUntilIdle(at.fixture.engine)
    score = scoreBy({ 巴黎: 0.4, 慕尼黑: 0.9 })
    return { paris: paris.entry.id, munich: munich.entry.id }
  }

  test("off: the latest entry with no lexical match is not in the results", async () => {
    const at = await open(false)
    const { paris } = await seedMove(at)
    expect(await searchIds(at, { query: QUESTION })).toEqual([paris])
  })

  test("on: the latest entry enters the rerank pool and stays only if the reranker finds it relevant; it is not added unless the question asks about now", async () => {
    const at = await open(true)
    const { paris, munich } = await seedMove(at)
    expect(await searchIds(at, { query: QUESTION })).toEqual([munich, paris])
    expect(await searchIds(at, { query: "住在哪个城市" })).toEqual([paris])
    // The reranker scores it below the floor: entering the pool does not guarantee a place in the results.
    score = scoreBy({ 巴黎: 0.4, 慕尼黑: 0 })
    expect(await searchIds(at, { query: QUESTION })).toEqual([paris])
  })

  test("on: without the reranker, recency-only candidates are not in the results", async () => {
    const at = await open(true)
    const { paris } = await seedMove(at)
    score = () => { throw new Error("rerank down") }
    expect(await searchIds(at, { query: QUESTION })).toEqual([paris])
  })

  test("on: recency candidates stay within the Space scope and the key scope", async () => {
    const at = await open(true)
    const { paris, munich } = await seedMove(at)
    const elsewhere = await at.otherFiles.write("/home/tokyo.md", "刚刚搬去了东京\n")
    await processUntilIdle(at.fixture.engine)
    score = scoreBy({ 巴黎: 0.4, 慕尼黑: 0.9, 东京: 0.95 })
    expect(await searchIds(at, { query: QUESTION, space_ids: [TREE_SPACE] })).toEqual([munich, paris])
    const narrow = await at.fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [TREE_SPACE] })
    expect(await searchIds(at, { query: QUESTION }, narrow.token)).toEqual([munich, paris])
    // It appears only when visible.
    expect(await searchIds(at, { query: QUESTION })).toEqual([elsewhere.entry.id, munich, paris])
  })
})
