import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { backendPidOf, lockWaitingPids, openSharedSchema, trackSettled, waitUntil, type SharedSchema } from "../testing/concurrency.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "./api-key-test-support.js"
import { errorOf, FILE_ENV, fileClient, type FileClient, type FileWriteBody, type Json } from "./file-test-support.js"
import { openProposalWorld, propose, proposalUrl, type ProposalWorld, type Receipt } from "./proposal-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// Proposal races. Lock order: Space, then Entry, then proposal row. A third connection holds the Space lock and pins
// both requests on `lockWriteSpaces`; `pg_stat_activity` confirms they are blocked before it releases. Either request
// may win and both outcomes are asserted, but the interleaving point is fixed: both have read the proposal and not yet
// taken the lock. No sleeping.

let schema: SharedSchema
let world: ProposalWorld
let second: ApiKeyFixture
let secondFiles: FileClient
let holder: Db
let poller: Db
let theirs: FileWriteBody
let receipt: Receipt

beforeEach(async () => {
  schema = await openSharedSchema()
  world = await openProposalWorld(schema.dataDir)
  second = await createApiKeyFixture({ engineEnv: FILE_ENV, dataDir: schema.dataDir, provision: false })
  secondFiles = fileClient(second.appWithEnv(FILE_ENV), () => world.owner.token)
  theirs = await world.files.write("/theirs.md", "human text")
  receipt = await propose(world, "/theirs.md", "agent text")
  holder = await schema.openUnscoped()
  poller = await schema.open()
}, 60_000)

afterEach(async () => {
  await Promise.allSettled([world.fixture.close(), second.close()])
  await schema.dispose()
})

async function holdSpaceLock(): Promise<void> {
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT id FROM collections WHERE tenant = $1 AND id = $2 FOR UPDATE", [TREE_TENANT, TREE_SPACE])
}

async function waitFor(fixtures: readonly ApiKeyFixture[], label: string): Promise<void> {
  const pids = await Promise.all(fixtures.map((fixture) => backendPidOf(fixture.engine.db)))
  await waitUntil(label, async () => (await lockWaitingPids(poller, pids)).length === pids.length)
}

function decideOn(fixture: ApiKeyFixture, action: "approve" | "reject" | "withdraw", token: string): Promise<Response> {
  return Promise.resolve(fixture.appWithEnv(FILE_ENV).request(proposalUrl(receipt.proposal_id, action), {
    method: "POST", headers: keyHeaders(token), body: "{}",
  }))
}

async function status(): Promise<string | undefined> {
  return (await poller.query<{ readonly status: string }>(
    "SELECT status FROM change_proposals WHERE tenant = $1 AND id = $2", [TREE_TENANT, receipt.proposal_id],
  )).rows[0]?.status
}

async function text(): Promise<string> {
  return (await world.files.get("/theirs.md")).text()
}

test("approve interleaved with PUT: either approve wins and the PUT follows the approved version, or the PUT wins and approve returns 409 proposal_conflict", async () => {
  await holdSpaceLock()
  const approve = trackSettled(decideOn(world.fixture, "approve", world.reviewer.token))
  const put = trackSettled(secondFiles.put("/theirs.md", "owner text"))
  await waitFor([world.fixture, second], "批准与 PUT 都停在 Space 行锁上")
  await holder.exec("COMMIT")
  const [approved, written] = await Promise.all([approve.promise, put.promise])
  expect(written.status, await written.clone().text()).toBe(200)
  const write = await written.json() as FileWriteBody
  expect(await text()).toBe("owner text")
  if (approved.status === 200) {
    const body = await approved.json() as Json
    expect(body["status"]).toBe("approved")
    // Last write wins and the version chain is unbroken: the PUT's predecessor is the version the approval wrote.
    expect(write.previous_version_id).toBe(body["approved_version_id"])
    expect(await status()).toBe("accepted")
  } else {
    expect(approved.status).toBe(409)
    expect(await errorOf(approved)).toMatchObject({ code: "proposal_conflict", current_version_id: write.version_id })
    expect(write.previous_version_id).toBe(theirs.version_id)
    expect(await status()).toBe("open")
  }
})

test("two concurrent approvals: one writes a version, the other returns 409 proposal_closed, and only one version is added", async () => {
  await holdSpaceLock()
  const first = trackSettled(decideOn(world.fixture, "approve", world.reviewer.token))
  const other = trackSettled(decideOn(second, "approve", world.owner.token))
  await waitFor([world.fixture, second], "两个批准都停在 Space 行锁上")
  await holder.exec("COMMIT")
  const responses = await Promise.all([first.promise, other.promise])
  expect(responses.map((response) => response.status).sort()).toEqual([200, 409])
  const loser = responses.find((response) => response.status === 409)
  if (loser === undefined) throw new Error("no loser")
  expect(await errorOf(loser)).toMatchObject({ code: "proposal_closed" })
  expect(await status()).toBe("accepted")
  const versions = await poller.query("SELECT 1 FROM versions WHERE entry_id = $1 AND index_state = 'indexed'", [receipt.entry_id])
  expect(versions.rows).toHaveLength(2)
  expect(await text()).toBe("agent text")
})

test("approve and withdraw concurrently: the first to lock wins, the other returns 409 proposal_closed, and status matches the result", async () => {
  await holdSpaceLock()
  const approve = trackSettled(decideOn(world.fixture, "approve", world.reviewer.token))
  const withdraw = trackSettled(decideOn(second, "withdraw", world.author.token))
  await waitFor([world.fixture, second], "批准与撤回都停在 Space 行锁上")
  await holder.exec("COMMIT")
  const [approved, withdrawn] = await Promise.all([approve.promise, withdraw.promise])
  expect([approved.status, withdrawn.status].sort()).toEqual([200, 409])
  if (approved.status === 200) {
    expect(await errorOf(withdrawn)).toMatchObject({ code: "proposal_closed" })
    expect(await status()).toBe("accepted")
    expect(await text()).toBe("agent text")
  } else {
    expect(await errorOf(approved)).toMatchObject({ code: "proposal_closed" })
    expect(await status()).toBe("withdrawn")
    expect(await text()).toBe("human text")
  }
})
