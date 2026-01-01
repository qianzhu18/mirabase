import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import type { ParserAdapters } from "@mirabase/document-parsing"
import { createNoopReranker } from "../adapters/rerank.js"
import type { Db } from "@mirabase/database"
import type { Engine } from "../engine.js"
import { createEngine } from "../engine.js"
import {
  backendPidOf,
  lockWaitingPids,
  openSharedSchema,
  trackSettled,
  waitUntil,
  type SharedSchema,
} from "../testing/concurrency.js"
import { createMirabaseProvisioningPort } from "../tenancy/provisioning.js"

function stubParsers(): ParserAdapters {
  return {
    parseText: (text) => Promise.resolve({ content: text, format: "text" }),
    parseUrl: (url) => Promise.resolve({ content: url, format: "markdown" }),
    parseImage: () => Promise.resolve({ content: "image", format: "text" }),
    parsePdf: () => Promise.resolve({ content: "pdf", format: "text" }),
    parseAudio: () => Promise.reject(new Error("audio unavailable")),
    parseRecord: () => Promise.resolve({ content: "record", format: "text" }),
    parseEvent: (name) => Promise.resolve({ title: name, content: name, format: "text" }),
  }
}

// An EXCLUSIVE table lock lets both sides finish their reads but blocks the INSERT. The partial unique constraint on
// the active default Space picks one winner and the loser reads the same Space back through ON CONFLICT, so this case
// covers both cross-process idempotency and uniqueness.
const defaultSpaceInput = {
  tenantId: "tenant-provision-race",
  principalId: "prn_provision_race",
  name: "个人空间",
} as const

let schema: SharedSchema
let l0Dir: string
let engineA: Engine
let engineB: Engine
let locker: Db
let poller: Db

async function createConcurrentEngine(): Promise<Engine> {
  const engine = await createEngine(
    { dataDir: schema.dataDir, l0Dir, env: {} },
    {
      parsers: stubParsers(),
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
      snapshotter: {
        fetchPageHtml: () => Promise.resolve("<html></html>"),
        downloadImage: () => Promise.resolve(undefined),
      },
    },
  )
  schema.track(engine.db)
  return engine
}

beforeEach(async () => {
  schema = await openSharedSchema()
  l0Dir = mkdtempSync(join(tmpdir(), "mirabase-provisioning-race-l0-"))
  engineA = await createConcurrentEngine()
  engineB = await createConcurrentEngine()
  locker = await schema.openUnscoped()
  poller = await schema.open()
})

afterEach(async () => {
  await schema.dispose()
  rmSync(l0Dir, { recursive: true, force: true })
})

test("the loser of a concurrent first provisioning of one external identity does not silently accept the winner's tenant", async () => {
  const input = {
    issuer: "https://auth.example.test",
    subject: "same-external-identity",
    tenantId: "tenant-a",
  }
  const pids = [await backendPidOf(engineA.db), await backendPidOf(engineB.db)]

  // EXCLUSIVE does not block the preceding SELECT (ACCESS SHARE), only the INSERT (ROW EXCLUSIVE). Both requests
  // therefore read that the identity is missing and then stop on the first write.
  await locker.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await locker.exec("LOCK TABLE principals IN EXCLUSIVE MODE")

  const first = trackSettled(createMirabaseProvisioningPort(engineA).ensurePrincipal(input))
  const second = trackSettled(
    createMirabaseProvisioningPort(engineB).ensurePrincipal({ ...input, tenantId: "tenant-b" }),
  )
  try {
    await waitUntil(
      "两条主体开通都完成身份预查并等待写锁",
      async () => (await lockWaitingPids(poller, pids)).length === pids.length,
    )
  } finally {
    try {
      await locker.exec("COMMIT")
    } finally {
      await Promise.allSettled([first.promise, second.promise])
    }
  }

  const outcomes = await Promise.allSettled([first.promise, second.promise])
  const fulfilled = outcomes.filter((outcome) => outcome.status === "fulfilled")
  const rejected = outcomes.filter((outcome) => outcome.status === "rejected")

  expect(fulfilled).toHaveLength(1)
  expect(fulfilled[0]?.value.outcome).toBe("created")
  expect(rejected).toHaveLength(1)
  expect(rejected[0]?.reason).toMatchObject({ status: 409, code: "account_identity_conflict" })
})

test("two devices signing in for the first time at once create a single default Space", async () => {
  const principal = await createMirabaseProvisioningPort(engineA).ensurePrincipal({
    issuer: "https://auth.example.test",
    subject: "default-space-race",
    tenantId: defaultSpaceInput.tenantId,
  })
  const input = { ...defaultSpaceInput, principalId: principal.principalId }
  const pids = [await backendPidOf(engineA.db), await backendPidOf(engineB.db)]
  await locker.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await locker.exec("LOCK TABLE collections IN EXCLUSIVE MODE")

  const a = trackSettled(createMirabaseProvisioningPort(engineA).ensureDefaultLibrary(input))
  const b = trackSettled(createMirabaseProvisioningPort(engineB).ensureDefaultLibrary(input))
  await waitUntil("两条默认空间创建都进入锁等待", async () =>
    (await lockWaitingPids(poller, pids)).length === pids.length)

  await locker.exec("COMMIT")
  const results = await Promise.allSettled([a.promise, b.promise])
  expect(results.filter((result) => result.status === "rejected")).toEqual([])

  const libraries = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : [])
  expect(libraries[0]?.libraryId).toBe(libraries[1]?.libraryId)
  expect(libraries.map((library) => library.outcome).sort()).toEqual(["created", "existing"])

  const rows = await poller.query<{ readonly count: number }>(
    `SELECT count(*)::int AS count FROM collections
      WHERE tenant = $1 AND deleted = FALSE
        AND owner_principal_id = $2
        AND is_default = TRUE
        AND state = 'active'`,
    [input.tenantId, input.principalId],
  )
  expect(rows.rows[0]?.count).toBe(1)
})
