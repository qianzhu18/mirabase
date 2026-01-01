import { afterEach, beforeEach, expect, test } from "vitest"

import { createMemoryObjectStore } from "../object-store/index.js"
import { processUntilIdle } from "../ingest.js"
import { textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient } from "./file-test-support.js"

// The `stated_date` heading regex must not backtrack cubically: a stored Markdown file with a long run of spaces in a
// heading would block the whole process on every retrieval. This stores such a file, runs search and context, and sends
// an unrelated request at the same time that must not be delayed.

const ENV = { ...FILE_ENV, MIRABASE_AUTO_SUMMARIZE: "off", MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0" }
const SPACES = 39_000
let fixture: ApiKeyFixture
let admin: SeededApiKey

beforeEach(async () => {
  fixture = await createApiKeyFixture({
    objectStore: createMemoryObjectStore(), engineEnv: ENV, searchIndex: new FakeSearchIndex(),
    entryCentroidIndex: new FakeEntryCentroidIndex(), parsers: textParsers(),
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  const files = fileClient(fixture.appWithEnv(ENV), () => admin.token)
  // The first line of the document head (read by search) and a section heading in the text (which context scans
  // backwards for) are both long whitespace lines.
  await files.write("/poison.md", `# x${" ".repeat(1_990)}y\n\n## x${" ".repeat(SPACES)}y\n\nzebracluster runs the api for everyone\n`)
  await processUntilIdle(fixture.engine)
}, 120_000)
afterEach(async () => { await fixture.close() })

for (const [path, body] of [
  ["/v2/retrieval/search", { query: "zebracluster api" }],
  ["/v2/retrieval/context", { task: "zebracluster api" }],
] as const) {
  test(`${path}：一个带长空白标题的文件不拖住同进程的别的请求`, async () => {
    const app = fixture.appWithEnv(ENV)
    const started = performance.now()
    const retrieval = Promise.resolve(app.request(path, { method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify(body) }))
    const other = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
      const response = await app.request("/v2/whoami", { headers: keyHeaders(admin.token) })
      return { status: response.status, late: performance.now() - started - 50 }
    })()
    const [found, whoami] = await Promise.all([retrieval, other])
    expect(found.status, await found.clone().text()).toBe(200)
    expect(whoami.status).toBe(200)
    // Normal is a few milliseconds. The bound leaves room for load but is far below one cubic backtrack.
    expect(whoami.late).toBeLessThan(1_500)
  }, 120_000)
}
