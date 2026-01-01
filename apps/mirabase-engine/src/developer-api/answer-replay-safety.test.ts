import { bindDbToScope } from "@mirabase/database"
import { afterEach, beforeEach, expect, test } from "vitest"

import type { AnswerContext } from "../adapters/llm.js"
import { processUntilIdle } from "../ingest.js"
import { textParsers } from "../ingest/distill-test-support.js"
import { bootstrapDeveloperTenant } from "../ops/developer-bootstrap.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"

// An answer replay is served only after the Space is resolved with the caller's current permissions and every cited
// Space, entry, version and memory is still visible to the caller; otherwise the question is answered again. Purge,
// forget and Space deletion clear the tenant's replays, so purged text does not survive in the idempotency ledger.

const TENANT = "tenant-replay-safety"
const ALL = ["knowledge:read", "knowledge:answer", "knowledge:write", "knowledge:manage", "memory:candidate", "memory:confirm"] as const

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let root: string
let answerCalls = 0

type User = { readonly id: string; readonly token: string }

/** The fake model repeats the first evidence item verbatim, so the answer shows whether that text is present. */
function answerFrom(contexts: readonly AnswerContext[]): string {
  const first = contexts[0]
  return first === undefined ? "" : `${first.text.split("\n").filter((line) => line.trim() !== "" && !line.startsWith("#")).join(" ")} [${first.label ?? "c1"}]`
}

beforeEach(async () => {
  answerCalls = 0
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(), parsers: textParsers(),
    answerer: {
      generateAnswer(_question, contexts, onDelta) {
        answerCalls += 1
        const answer = answerFrom(contexts)
        onDelta?.(answer)
        return Promise.resolve({ kind: "generated", answer })
      },
    },
  })
  app = fixture.appWithEnv(FILE_ENV)
  root = (await bootstrapDeveloperTenant(
    bindDbToScope(fixture.engine.db, { kind: "tenant", tenant: TENANT }),
    { tenantId: TENANT, spaceName: "Default", keyName: "root" },
  )).key.token
}, 120_000)

afterEach(async () => { await fixture.close() })

function send(token: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const raw = typeof body === "string"
  return Promise.resolve(app.request(path, {
    method, headers: keyHeaders(token, { ...(raw ? { "content-type": "text/markdown" } : {}), ...headers }),
    ...(body === undefined ? {} : { body: raw ? body : JSON.stringify(body) }),
  }))
}

async function ok<T>(response: Promise<Response>, status: readonly number[] = [200, 201, 202]): Promise<T> {
  const settled = await response
  expect(status, await settled.clone().text()).toContain(settled.status)
  return await settled.json() as T
}

async function newUser(kind: "human" | "agent", capabilities: readonly string[]): Promise<User> {
  const principal = await ok<{ id: string }>(send(root, "POST", "/v2/principals", { kind, grant_capabilities: capabilities }))
  const key = await ok<{ token: string }>(send(root, "POST", "/v2/api-keys", { actor_id: principal.id, name: `k-${principal.id}`, grant_capabilities: capabilities }))
  return { id: principal.id, token: key.token }
}

type Answer = { readonly status: number; readonly answer: string; readonly pack_id: string }

async function ask(user: User, question: string, key: string | undefined, extra: Record<string, unknown> = {}): Promise<Answer> {
  const response = await send(user.token, "POST", "/v2/retrieval/answer", { question, ...extra }, key === undefined ? {} : { "idempotency-key": key })
  const body = await response.json() as { answer?: string; pack_id?: string }
  return { status: response.status, answer: body.answer ?? "", pack_id: body.pack_id ?? "" }
}

async function write(user: User, space: string, path: string, text: string): Promise<string> {
  const receipt = await ok<{ entry: { id: string } }>(send(user.token, "PUT", `/v2/spaces/${space}/files?path=${encodeURIComponent(path)}`, text))
  await processUntilIdle(fixture.engine)
  return receipt.entry.id
}

async function replayRows(): Promise<number> {
  return (await fixture.admin.query<{ readonly n: number }>(
    "SELECT count(*)::int AS n FROM cloud_idempotency_ledger WHERE tenant = $1 AND starts_with(idempotency_key, 'answer-retry:')", [TENANT],
  )).rows[0]?.n ?? 0
}

test("Space access removed: the member's retry is answered fresh, without the Space it can no longer read", async () => {
  const owner = await newUser("human", ALL)
  const agent = await newUser("agent", ["knowledge:read", "knowledge:answer"])
  const team = (await ok<{ id: string }>(send(owner.token, "POST", "/v2/spaces", { name: "team" }))).id
  await ok(send(owner.token, "PUT", `/v2/spaces/${team}/members/${agent.id}`, { role: "viewer" }))
  await write(owner, team, "/notes/project.md", "# Project\n\nThe project codename for space two is Borealis.\n")
  const first = await ask(agent, "What is the project codename for space two?", "rp-1")
  expect(first.status).toBe(200)
  expect(first.answer).toContain("Borealis")
  expect(answerCalls).toBe(1)
  // Still a member: the retry is replayed.
  expect((await ask(agent, "What is the project codename for space two?", "rp-1")).answer).toBe(first.answer)
  expect(answerCalls).toBe(1)
  expect((await send(owner.token, "DELETE", `/v2/spaces/${team}/members/${agent.id}`)).status).toBeLessThan(300)
  const retry = await ask(agent, "What is the project codename for space two?", "rp-1")
  expect(retry.answer).not.toContain("Borealis")
  expect(retry.pack_id).not.toBe(first.pack_id)
})

test("cited Entry trashed, then purged: no replay after either, and the purge drops the stored answers", async () => {
  const owner = await newUser("human", ALL)
  const space = (await ok<{ id: string }>(send(owner.token, "POST", "/v2/spaces", { name: "vault" }))).id
  const entry = await write(owner, space, "/vault.md", "# Vault\n\nThe vault code is A-4242.\n")
  const first = await ask(owner, "What is the vault code?", "rp-2")
  expect(first.answer).toContain("A-4242")
  expect(await replayRows()).toBe(1)
  expect((await send(owner.token, "DELETE", `/v2/entries/${entry}`)).status).toBeLessThan(300)
  const trashed = await ask(owner, "What is the vault code?", "rp-2")
  expect(trashed.answer).not.toContain("A-4242")
  expect(trashed.pack_id).not.toBe(first.pack_id)
  expect((await send(owner.token, "POST", `/v2/entries/${entry}/purge`, {})).status).toBeLessThan(300)
  expect(await replayRows()).toBe(0)
  const purged = await ask(owner, "What is the vault code?", "rp-2")
  expect(purged.answer).not.toContain("A-4242")
})

test("a newer version of the cited file: the retry is answered from the current version", async () => {
  const owner = await newUser("human", ALL)
  const space = (await ok<{ id: string }>(send(owner.token, "POST", "/v2/spaces", { name: "plans" }))).id
  await write(owner, space, "/plan.md", "# Plan\n\nThe release ships on Thursday.\n")
  const first = await ask(owner, "When does the release ship?", "rp-v", { space_ids: [space] })
  expect(first.answer).toContain("Thursday")
  await write(owner, space, "/plan.md", "# Plan\n\nThe release ships on Friday.\n")
  const retry = await ask(owner, "When does the release ship?", "rp-v", { space_ids: [space] })
  expect(retry.answer).toContain("Friday")
  expect(answerCalls).toBe(2)
})

test("a forgotten memory and a deleted Space drop the stored answers; another key or tenant never sees them", async () => {
  const owner = await newUser("human", ALL)
  const space = (await ok<{ id: string }>(send(owner.token, "POST", "/v2/spaces", { name: "prefs" }))).id
  const memory = await ok<{ id: string }>(send(owner.token, "POST", "/v2/memories", { kind: "preference", text: "Prefers green tea in the afternoon", scope: "project", space_id: space }))
  await processUntilIdle(fixture.engine)
  const first = await ask(owner, "What does the user prefer to drink?", "rp-3", { space_ids: [space] })
  expect(first.status).toBe(200)
  // Another key of the same principal, and a principal of another tenant, never get this answer.
  const second = await ok<{ token: string }>(send(root, "POST", "/v2/api-keys", { actor_id: owner.id, name: "second", grant_capabilities: [...ALL] }))
  const calls = answerCalls
  await ask({ id: owner.id, token: second.token }, "What does the user prefer to drink?", "rp-3", { space_ids: [space] })
  expect(answerCalls).toBe(calls + 1)
  expect(await replayRows()).toBeGreaterThan(0)
  const forgot = await send(owner.token, "DELETE", `/v2/memories/${memory.id}`)
  expect(forgot.status, await forgot.clone().text()).toBeLessThan(300)
  expect(await replayRows()).toBe(0)
  const afterForget = await ask(owner, "What does the user prefer to drink?", "rp-3", { space_ids: [space] })
  expect(afterForget.answer).not.toContain("green tea")
  // Deleting a Space drops them too (the owner's first Space is its default and cannot be deleted: use a second one).
  const scratch = (await ok<{ id: string }>(send(owner.token, "POST", "/v2/spaces", { name: "scratch" }))).id
  await write(owner, scratch, "/drink.md", "# Drinks\n\nThe office kettle is for green tea.\n")
  await ask(owner, "What is the office kettle for?", "rp-4", { space_ids: [scratch] })
  expect(await replayRows()).toBeGreaterThan(0)
  const deleted = await send(owner.token, "DELETE", `/v2/spaces/${scratch}`)
  expect(deleted.status, await deleted.clone().text()).toBeLessThan(300)
  expect(await replayRows()).toBe(0)
})

test("another tenant with the same Idempotency-Key and question never gets this tenant's stored answer", async () => {
  const owner = await newUser("human", ALL)
  const space = (await ok<{ id: string }>(send(owner.token, "POST", "/v2/spaces", { name: "secrets" }))).id
  await write(owner, space, "/vault.md", "# Vault\n\nThe vault code is A-4242.\n")
  const first = await ask(owner, "What is the vault code?", "rp-x")
  expect(first.answer).toContain("A-4242")
  const otherRoot = (await bootstrapDeveloperTenant(
    bindDbToScope(fixture.engine.db, { kind: "tenant", tenant: "tenant-replay-other" }),
    { tenantId: "tenant-replay-other", spaceName: "Default", keyName: "root" },
  )).key.token
  const calls = answerCalls
  const other = await ask({ id: "root", token: otherRoot }, "What is the vault code?", "rp-x")
  expect(other.status).toBe(200)
  expect(other.answer).not.toContain("A-4242")
  expect(other.pack_id).not.toBe(first.pack_id)
  // Nothing of tenant A's was read for it: no evidence there, so the model was not even asked.
  expect(answerCalls).toBe(calls)
})

test("a corrected, undone or edited memory drops the stored answers: the retry answers from the memory as it is now", async () => {
  const owner = await newUser("human", ALL)
  const space = (await ok<{ id: string }>(send(owner.token, "POST", "/v2/spaces", { name: "habits" }))).id
  const question = "What does A prefer in the morning?"
  const memory = await ok<{ id: string }>(send(owner.token, "POST", "/v2/memories", { kind: "preference", text: "A prefers green tea in the morning", scope: "project", space_id: space }))
  await processUntilIdle(fixture.engine)
  const first = await ask(owner, question, "rp-c", { space_ids: [space] })
  expect(first.answer).toContain("green tea")
  expect(await replayRows()).toBe(1)
  // The correction writes a new memory and closes the old one in place: nothing the stored answer cites changes version.
  const corrected = await ok<{ id: string }>(send(owner.token, "POST", `/v2/memories/${memory.id}/correct`, { text: "A prefers black coffee in the morning" }))
  expect(await replayRows()).toBe(0)
  await processUntilIdle(fixture.engine)
  const calls = answerCalls
  const afterCorrect = await ask(owner, question, "rp-c", { space_ids: [space] })
  expect(answerCalls).toBe(calls + 1)
  expect(afterCorrect.answer).toContain("black coffee")
  expect(afterCorrect.answer).not.toContain("green tea")
  // Undoing the correction brings the old memory back: the answer stored after the correction goes too.
  expect(await replayRows()).toBe(1)
  await ok(send(owner.token, "POST", `/v2/memories/${corrected.id}/undo`))
  expect(await replayRows()).toBe(0)
  await processUntilIdle(fixture.engine)
  const afterUndo = await ask(owner, question, "rp-c", { space_ids: [space] })
  expect(afterUndo.answer).toContain("green tea")
  expect(afterUndo.answer).not.toContain("black coffee")
  // Any other memory write does the same.
  expect(await replayRows()).toBe(1)
  await ok(send(owner.token, "PATCH", `/v2/memories/${memory.id}`, { pinned: true }))
  expect(await replayRows()).toBe(0)
  await ask(owner, question, "rp-c", { space_ids: [space] })
  expect(await replayRows()).toBe(1)
  await ok(send(owner.token, "POST", "/v2/memories", { kind: "preference", text: "A reads the news at noon", scope: "project", space_id: space }))
  expect(await replayRows()).toBe(0)
})
