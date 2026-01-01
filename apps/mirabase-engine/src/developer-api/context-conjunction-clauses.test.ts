import { afterEach, beforeEach, expect, test } from "vitest"

import { DeveloperContextResponseSchema, type DeveloperContextResponse } from "../cloud-api/resources/developer-retrieval-contract.js"
import { processUntilIdle } from "../ingest.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient, type FileClient } from "./file-test-support.js"

// “当前外部客户报告单位和CSV列顺序是什么？” — two requests joined by “和”, no punctuation.
// Reranked as one sentence, the unit rule (A06) scored under the floor and only the CSV spec (A08) came back, so the
// answer said the unit was not specified. Real routes, key and database; the reranker is a fake that reads the query
// the way the real one did on production: the CSV spec matches the whole sentence, the unit rule only its own clause.

const CONTEXT = "/v2/retrieval/context"
const V1 = "# 巡检报告规则 V1\n决策编号：QH-DEC-001｜2026-10-01 生效｜正式批准\n内部巡检报告与外部客户报告的距离均以米为单位。"
const V2 = "# 巡检报告规则 V2\n决策编号：QH-DEC-002｜2026-11-10 生效\n自2026年11月10日起，外部客户报告的距离改用公里，按米数除以1000计算，固定保留两位小数。"
const CSV = "# CSV 导出规范\n规范编号：QH-CSV-001｜2026-11-12｜正式批准\n外部客户 CSV 的列名及顺序固定为：站点,距离,状态,备注。距离按现行正式批准的外部报告规则格式化。"
const NOISE = "# 青禾站巡检规范\n巡检每周两次，巡检员填写纸质记录后录入系统。"
const TASK = "当前外部客户报告单位和CSV列顺序是什么？"

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let files: FileClient
let queries: string[]

beforeEach(async () => {
  queries = []
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    engineOverrides: {
      reranker: {
        model: "context-conjunction-clauses",
        async rerank(query, candidates) {
          queries.push(query)
          const asksUnit = query.includes("报告单位")
          const asksColumns = query.includes("列顺序")
          return candidates.map((candidate) => {
            const isUnitRule = candidate.text.includes("公里") || candidate.text.includes("以米为单位")
            const isCsv = candidate.text.includes("列名及顺序")
            // The whole sentence: the CSV spec still matches well, the unit rules fall under the floor (0.1).
            const score = isCsv && asksColumns ? 0.9
              : isUnitRule && asksUnit ? (asksColumns ? 0.04 : candidate.text.includes("公里") ? 0.9 : 0.6)
                : 0.02
            return { index: candidate.index, score }
          })
        },
      },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
  files = fileClient(app, () => admin.token)
  await files.write("/A05_历史报告规则_V1.md", V1)
  await files.write("/A06_正式规则变更_V2.md", V2)
  await files.write("/A08_CSV导出规范.md", CSV)
  await files.write("/A03_青禾站巡检规范.md", NOISE)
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

function knowledgePaths(result: DeveloperContextResponse): readonly (string | undefined)[] {
  return result.items.filter((item) => item.source === "knowledge").map((item) => item.path).sort()
}

test("two requests joined by 和: each clause brings its own evidence, the unrelated file stays out", async () => {
  const result = await context({ task: TASK })
  expect(knowledgePaths(result)).toEqual(["/A05_历史报告规则_V1.md", "/A06_正式规则变更_V2.md", "/A08_CSV导出规范.md"])
  // The whole sentence and the unit clause are reranked. The CSV clause has a single candidate here, which needs no
  // rerank (`recall-selection.ts`), so its pass adds nothing; the whole-sentence pass already holds the CSV spec.
  expect(queries).toContain(TASK)
  expect(queries).toContain("当前外部客户报告单位")
  // Not counted as omitted for low relevance any more.
  expect(result.route.sources.find((report) => report.source === "knowledge")).toMatchObject({ picked: 3 })
})

test("a single request is not split: one rerank", async () => {
  const result = await context({ task: "当前外部客户报告单位是什么？" })
  expect(knowledgePaths(result)).toEqual(["/A05_历史报告规则_V1.md", "/A06_正式规则变更_V2.md"])
  expect(queries).toEqual(["当前外部客户报告单位是什么？"])
})
