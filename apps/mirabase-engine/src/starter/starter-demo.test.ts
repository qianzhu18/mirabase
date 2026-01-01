import { afterAll, beforeAll, expect, test } from "vitest"

import { createMemoryObjectStore } from "../object-store/index.js"
import { createApiKeyFixture, type ApiKeyFixture } from "../developer-api/api-key-test-support.js"
import { FILE_ENV } from "../developer-api/file-test-support.js"
import { runStarterDemo } from "./starter-demo.js"

// The demo against real routes and a real database, without a model: the first three steps run, the memory and answer
// steps say what to configure. With a model the same calls run; the starter's smoke test covers that path.

let fixture: ApiKeyFixture
let token: string

beforeAll(async () => {
  fixture = await createApiKeyFixture({ objectStore: createMemoryObjectStore(), engineEnv: FILE_ENV })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  token = (await fixture.seedKey({ principalId: "principal-alice" })).token
}, 120_000)

afterAll(async () => { await fixture.close() })

test("write, edit, versions and diff, then the steps that need a model say so", async () => {
  const app = fixture.appWithEnv(FILE_ENV)
  const lines: string[] = []
  const viaApp = (async (url: string | URL | Request, init?: RequestInit) => {
    const target = new URL(String(url))
    return app.request(`${target.pathname}${target.search}`, init)
  }) as typeof fetch
  const run = () => runStarterDemo({
    credentials: { api_url: "http://engine.test", api_key: token, tenant_id: "tenant-acme", space_id: "col_x", key_id: "key_x" },
    localUrl: "http://engine.test",
    modelConfigured: false,
    write: (line) => lines.push(line),
    fetch: viaApp,
  })
  await run()
  const text = lines.join("\n")
  expect(text).toMatch(/1\. Write \/demo\/launch\.md\n {3}version ver_/u)
  expect(text).toContain("-We ship the Quokka release on Friday.")
  expect(text).toContain("+We ship the Quokka release on Monday.")
  expect(text).toContain("skipped: no model is configured")
  expect(text).toContain("skipped: no answer model is configured")
  // A rerun finds the same Space by its external id and adds versions to the same file.
  lines.length = 0
  await run()
  expect(lines.join("\n")).toMatch(/3\. History of \/demo\/launch\.md: 4 versions/u)
})
