import { bindDbToScope } from "@mirabase/database"
import { afterEach, beforeEach, expect, test } from "vitest"

import { processUntilIdle } from "../ingest.js"
import { bootstrapDeveloperTenant } from "../ops/developer-bootstrap.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"

// The `pending_processing` field of retrieval must count main chain jobs of every fair class, including recognition
// (`fair_class = 2`) for images, audio and video. MCP tool descriptions tell the model that no `pending_processing`
// means nothing is missing, so a file waiting for OCR or ASR must be reported.

const TENANT = "tenant-pending-media"
type Json = Record<string, unknown>
let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let token: string

async function json(path: string, init: RequestInit = {}): Promise<Json> {
  const response = await app.request(path, { ...init, headers: keyHeaders(token, init.headers as Record<string, string> | undefined) })
  expect(response.status, await response.clone().text()).toBeLessThan(300)
  return await response.json() as Json
}

beforeEach(async () => {
  fixture = await createApiKeyFixture({ engineEnv: FILE_ENV })
  app = fixture.appWithEnv(FILE_ENV)
  const receipt = await bootstrapDeveloperTenant(
    bindDbToScope(fixture.engine.db, { kind: "tenant", tenant: TENANT }),
    { tenantId: TENANT, spaceName: "Default", keyName: "root" },
  )
  token = receipt.key.token
})

afterEach(async () => {
  await fixture.close()
})

/** A 1×1 PNG. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64")

test("an image waiting for recognition: retrieval reports pending_processing matching the Space counts until processing finishes", async () => {
  const written = await json("/v2/spaces/default/files?path=%2Fscans%2Freceipt.png", {
    method: "PUT", headers: { "content-type": "image/png" }, body: PNG,
  })
  const entryId = (written["entry"] as Json)["id"] as string
  const admin = bindDbToScope(fixture.engine.db, { kind: "all", reason: "pending-processing-media" })
  const jobs = (await admin.query<{ readonly stage: string; readonly status: string; readonly fair_class: number }>(
    "SELECT stage, status, fair_class FROM jobs WHERE entry_id = $1", [entryId],
  )).rows
  // The parse job is in the recognition class.
  expect(jobs).toContainEqual({ stage: "parse", status: "queued", fair_class: 2 })
  expect(await json("/v2/spaces/default/processing")).toMatchObject({ counts: { queued: 1 } })
  const searched = await json("/v2/retrieval/search", { method: "POST", body: JSON.stringify({ query: "receipt" }) })
  expect(searched).toMatchObject({ pending_processing: { entries: 1 } })

  await processUntilIdle(fixture.engine)
  const settled = await json("/v2/retrieval/search", { method: "POST", body: JSON.stringify({ query: "receipt" }) })
  expect(settled).not.toHaveProperty("pending_processing")
})
