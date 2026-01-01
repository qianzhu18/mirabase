import { afterEach, beforeEach, expect, test } from "vitest"

import { DeveloperContextResponseSchema, type DeveloperContextResponse } from "../cloud-api/resources/developer-retrieval-contract.js"
import { processUntilIdle } from "../ingest.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient, type FileClient } from "./file-test-support.js"

// A task sentence that mentions several things. Real routes, a real key and a real database; the reranker is a fake
// that looks at the query: a passage is relevant only to its own clause and scores very low against the whole sentence,
// which is how whole-sentence reranking pushes it below the floor.

const CONTEXT = "/v2/retrieval/context"
// The fake vector index has no semantics, so candidates come in lexically: each passage shares a few characters with
// its clause, enough to be a candidate but not a lexical hit (which would bypass the floor), so the rerank score alone
// decides. The unrelated passage overlaps too (the word for restaurant) and is also a candidate.
const DIET = "饮食禁忌：我对花生过敏，订餐时要避开花生制品。"
const HOME = "我上个月搬到杭州了，现在住在西湖区。"
const NOISE = "餐厅装修的预算评审安排在下周三下午。"
/** A passage containing the right-hand word is relevant only when the query contains the left-hand word. */
const RELEVANT: readonly (readonly [string, string])[] = [["饮食禁忌", "花生"], ["住的城市", "杭州"]]

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let files: FileClient
let queries: string[]
let scoring: boolean

beforeEach(async () => {
  queries = []
  scoring = true
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    engineOverrides: {
      reranker: {
        model: "context-clauses",
        async rerank(query, candidates) {
          queries.push(query)
          if (!scoring) return candidates.map((candidate) => ({ index: candidate.index }))
          // The whole sentence mentions all three, so each passage matches only a third and stays under the floor
          // (0.1). A single clause gives its matching passage a high score.
          const whole = RELEVANT.every(([asked]) => query.includes(asked))
          return candidates.map((candidate) => {
            const matched = RELEVANT.some(([asked, told]) => query.includes(asked) && candidate.text.includes(told))
            return { index: candidate.index, score: matched ? (whole ? 0.05 : 0.9) : 0.02 }
          })
        },
      },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
  files = fileClient(app, () => admin.token)
  await files.write("/profile/diet.md", DIET)
  await files.write("/profile/home.md", HOME)
  await files.write("/work/budget.md", NOISE)
  await processUntilIdle(fixture.engine)
})

afterEach(async () => {
  await fixture.close()
})

async function context(body: Readonly<Record<string, unknown>>): Promise<DeveloperContextResponse> {
  const response = await app.request(CONTEXT, { method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify(body) })
  expect(response.status, await response.clone().text()).toBe(200)
  return DeveloperContextResponseSchema.parse(await response.json())
}

const TASK = "帮我订一家餐厅，注意我的饮食禁忌，餐厅要在我现在住的城市"

/**
 * Only what task retrieval returns. Newly written files also arrive through the recent changes source, which nominates
 * without judging relevance and is not under test here.
 */
function knowledgePaths(result: DeveloperContextResponse): readonly (string | undefined)[] {
  return result.items.filter((item) => item.source === "knowledge").map((item) => item.path).sort()
}

test("one sentence with three things: the matching passage for each comes back and the unrelated one does not", async () => {
  const result = await context({ task: TASK })
  expect(knowledgePaths(result)).toEqual(["/profile/diet.md", "/profile/home.md"])
  // One pass for the whole sentence and one per clause.
  expect(queries.sort()).toEqual([TASK, "帮我订一家餐厅", "注意我的饮食禁忌", "餐厅要在我现在住的城市"].sort())
  // Items rescued by a clause no longer count as omitted for low relevance.
  expect(result.route.sources.find((report) => report.source === "knowledge")).toMatchObject({ picked: 2 })
})

test("a task with one thing is not searched further: the reranker still runs once", async () => {
  const result = await context({ task: "注意我的饮食禁忌" })
  expect(knowledgePaths(result)).toEqual(["/profile/diet.md"])
  expect(queries).toEqual(["注意我的饮食禁忌"])
})

test("the fast tier does not split clauses and calls no model", async () => {
  await context({ task: TASK, tier: "fast" })
  expect(queries).toEqual([])
})

test("passes without rerank scores are not merged: without relevance scores, clause results are not forced in", async () => {
  scoring = false
  const scored = await context({ task: TASK })
  // The whole-sentence pass is unchanged (backfilled by the original rule when there are no scores), and no clause
  // result is added.
  scoring = true
  queries = []
  const again = await context({ task: TASK })
  expect(knowledgePaths(again)).toEqual(["/profile/diet.md", "/profile/home.md"])
  expect(scored.partial).toBe(true)
})
