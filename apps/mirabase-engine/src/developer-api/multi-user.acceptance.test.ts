import { bindDbToScope } from "@mirabase/database"
import { afterEach, beforeEach, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { bootstrapDeveloperTenant } from "../ops/developer-bootstrap.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"

/**
 * Multi-user acceptance: one developer account with several end users, each with a Space, plus a shared team Space.
 *
 * Users, keys, Spaces and members are all created through the public API; only the root key from `developer-bootstrap`
 * exists beforehand. The model is a free fake; routes, database and permission checks are real.
 */

const TENANT = "tenant-multi-user"
const ENV = {
  ...FILE_ENV, MIRABASE_AUTO_SUMMARIZE: "off", MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0", MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
  MIRABASE_MEMORY_EVIDENCE: "on", MIRABASE_MEMORY_DREAMING: "on", MIRABASE_MEMORY_DREAM_D4: "on",
}
const ALL = ["knowledge:read", "knowledge:answer", "knowledge:write", "knowledge:manage", "memory:candidate", "memory:confirm"] as const

const FACTS = [
  // Tool preferences are the example because `MEMORY.md` omits categories such as address and health under minimal
  // disclosure (`sensitiveAccountMemoryCategory`); retrieval and the list still return them.
  { quote: "我常用 bun", id: "uses_bun", statement: "用户常用 bun 管理依赖。", object: "bun" },
  { quote: "我常用 yarn", id: "uses_yarn", statement: "用户常用 yarn 管理依赖。", object: "yarn" },
  { quote: "统一用 PostgreSQL", id: "team_postgres", statement: "团队决定统一用 PostgreSQL。", object: "PostgreSQL" },
]

const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    const event = promptEvent(prompt)
    const memoryFacts = FACTS.flatMap((fact) => !event.text.includes(fact.quote) ? [] : [{
      id: fact.id, kind: "profile", statement: fact.statement, status: "active", reviewState: "none",
      predicate: { name: fact.id.split("_")[0], subject: "user", object: fact.object, category: "attribute", cardinality: "single" },
      polarity: "positive", modality: "stated", explicitness: "explicit", sources: [{ rawEventId: event.id, quote: fact.quote }],
    }])
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) })
  },
}

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let root: string

type User = { readonly id: string; readonly token: string }

function send(token: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const raw = typeof body === "string"
  return Promise.resolve(app.request(path, {
    method, headers: keyHeaders(token, { ...(raw ? { "content-type": "text/markdown" } : {}), ...headers }),
    ...(body === undefined ? {} : { body: raw ? body : JSON.stringify(body) }),
  }))
}

async function ok<T>(response: Response | Promise<Response>, status: number | readonly number[] = [200, 201]): Promise<T> {
  const settled = await response
  expect(typeof status === "number" ? [status] : status, await settled.clone().text()).toContain(settled.status)
  return await settled.json() as T
}

async function newUser(kind: "human" | "agent", capabilities: readonly string[]): Promise<User> {
  const principal = await ok<{ id: string }>(send(root, "POST", "/v2/principals", { kind, grant_capabilities: capabilities }))
  const key = await ok<{ token: string }>(send(root, "POST", "/v2/api-keys", { actor_id: principal.id, name: `key-${principal.id}`, grant_capabilities: capabilities }))
  return { id: principal.id, token: key.token }
}

const files = (space: string, path: string): string => `/v2/spaces/${space}/files?path=${encodeURIComponent(path)}`
const put = (user: User, space: string, path: string, text: string, headers: Record<string, string> = {}): Promise<Response> =>
  send(user.token, "PUT", files(space, path), text, headers)

async function ingest(user: User, space: string, session: string, content: string): Promise<string> {
  const receipt = await ok<{ entry_id: string }>(send(user.token, "POST", `/v2/spaces/${space}/ingest`, {
    kind: "conversation", session_id: session, messages: [{ role: "user", content }, { role: "assistant", content: "好的，记下了。" }],
  }), 202)
  await processUntilIdle(fixture.engine)
  return receipt.entry_id
}

async function memoryTexts(user: User, query = ""): Promise<readonly string[]> {
  const page = await ok<{ data: readonly { text: string }[] }>(send(user.token, "GET", `/v2/memories?limit=100${query}`), 200)
  return page.data.map((memory) => memory.text)
}

async function searchTexts(user: User, query: string, spaceIds?: readonly string[]): Promise<{ readonly status: number; readonly texts: readonly string[] }> {
  const response = await send(user.token, "POST", "/v2/retrieval/search", { query, ...(spaceIds === undefined ? {} : { space_ids: spaceIds }) })
  if (response.status !== 200) return { status: response.status, texts: [] }
  return { status: 200, texts: (await response.json() as { data: readonly { text: string }[] }).data.map((hit) => hit.text) }
}

beforeEach(async () => {
  fixture = await createApiKeyFixture({
    engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { distiller },
  })
  app = fixture.appWithEnv(ENV)
  const receipt = await bootstrapDeveloperTenant(
    bindDbToScope(fixture.engine.db, { kind: "tenant", tenant: TENANT }),
    { tenantId: TENANT, spaceName: "Default", keyName: "root" },
  )
  root = receipt.key.token
})

afterEach(async () => {
  await fixture.close()
})

test("two end users with separate Spaces cannot read, search or list each other's memory", async () => {
  const alice = await newUser("human", ALL)
  const bob = await newUser("human", ALL)
  const aliceHome = (await ok<{ id: string; is_default: boolean }>(send(alice.token, "POST", "/v2/spaces", { name: "alice" }))).id
  const bobHome = (await ok<{ id: string }>(send(bob.token, "POST", "/v2/spaces", { name: "bob" }))).id
  const aliceEntry = await ingest(alice, aliceHome, "s-alice", "我常用 bun，在一家做芯片的公司上班。")
  await ingest(bob, bobHome, "s-bob", "我常用 yarn。")

  expect(await memoryTexts(alice)).toEqual(["用户常用 bun 管理依赖。"])
  expect(await memoryTexts(bob)).toEqual(["用户常用 yarn 管理依赖。"])
  expect((await send(bob.token, "GET", `/v2/spaces/${aliceHome}`)).status).toBe(404)
  expect((await send(bob.token, "GET", `/v2/entries/${aliceEntry}`)).status).toBe(404)
  expect((await send(bob.token, "GET", files(aliceHome, "/.mirabase/memory/MEMORY.md"))).status).toBe(404)
  expect((await searchTexts(bob, "我常用什么管理依赖")).texts.join("\n")).not.toContain("bun")
  expect((await searchTexts(alice, "我常用什么管理依赖")).texts.join("\n")).not.toContain("yarn")
  const named = await searchTexts(bob, "我常用什么管理依赖", [aliceHome])
  expect(named.status === 404 || named.status === 403 || named.texts.length === 0).toBe(true)
  // Each user's default Space is the first one they created, so requests without a Space id land in their own.
  expect(await (await send(alice.token, "GET", "/v2/spaces/default/files?path=%2F.mirabase%2Fmemory%2FMEMORY.md")).text()).toContain("bun")
  expect(await (await send(bob.token, "GET", "/v2/spaces/default/files?path=%2F.mirabase%2Fmemory%2FMEMORY.md")).text()).toContain("yarn")
})

test("team Space: members read and write by role, the read root narrows reads, an Agent edits others' files through proposals, and removal takes effect at once", async () => {
  const alice = await newUser("human", ALL)
  const bob = await newUser("human", ALL)
  const viewer = await newUser("human", ["knowledge:read", "knowledge:answer"])
  const carol = await newUser("human", ALL)
  const agent = await newUser("agent", ["knowledge:read", "knowledge:write", "memory:candidate"])
  const team = (await ok<{ id: string }>(send(alice.token, "POST", "/v2/spaces", { name: "team" }))).id
  const member = (user: User, body: unknown): Promise<Response> => send(alice.token, "PUT", `/v2/spaces/${team}/members/${user.id}`, body)
  await ok(member(bob, { role: "editor" }))
  await ok(member(viewer, { role: "viewer" }))
  await ok(member(agent, { role: "editor" }))

  await ok(put(alice, team, "/public/handbook.md", "# 团队手册\n\n周会在每周一上午十点。\n"))
  await ok(put(alice, team, "/private/salary.md", "# 薪酬\n\n调薪窗口在每年四月。\n"))
  await ok(put(bob, team, "/public/notes-bob.md", "# bob 的笔记\n\n下个版本代号 Borealis。\n"))
  await processUntilIdle(fixture.engine)

  // A read-only member can read and search but not write.
  expect(await (await send(viewer.token, "GET", files(team, "/public/handbook.md"))).text()).toContain("周一")
  expect((await searchTexts(viewer, "周会在什么时候", [team])).texts.join("\n")).toContain("周一")
  expect((await put(viewer, team, "/public/viewer.md", "x\n")).status).toBe(403)
  expect((await send(viewer.token, "POST", `/v2/spaces/${team}/ingest`, { kind: "text", text: "写不进来" })).status).toBe(403)
  // For an outsider the Space, its files and its search results do not exist.
  expect((await send(carol.token, "GET", `/v2/spaces/${team}`)).status).toBe(404)
  expect((await send(carol.token, "GET", files(team, "/public/handbook.md"))).status).toBe(404)
  expect((await searchTexts(carol, "周会在什么时候")).texts.join("\n")).not.toContain("周一")

  // Read root: the viewer sees only /public.
  await ok(member(viewer, { role: "viewer", read_root: "/public" }))
  expect((await send(viewer.token, "GET", files(team, "/private/salary.md"))).status).toBe(404)
  expect((await searchTexts(viewer, "调薪窗口在什么时候", [team])).texts.join("\n")).not.toContain("四月")
  expect((await send(viewer.token, "GET", files(team, "/public/handbook.md"))).status).toBe(200)

  // An Agent editing another member's file gets 403 directly; with the preference header it becomes a proposal that
  // takes effect after the owner approves.
  const refused = await put(agent, team, "/public/handbook.md", "# 团队手册\n\n周会改到每周二上午十点。\n")
  expect(refused.status).toBe(403)
  expect(await refused.json()).toMatchObject({ error: { code: "proposal_required" } })
  const proposed = await ok<{ applied: boolean; proposal_id: string }>(
    put(agent, team, "/public/handbook.md", "# 团队手册\n\n周会改到每周二上午十点。\n", { prefer: "handling=proposal" }), 202)
  expect(proposed.applied).toBe(false)
  expect(await (await send(viewer.token, "GET", files(team, "/public/handbook.md"))).text()).toContain("周一")
  await ok(send(alice.token, "POST", `/v2/proposals/${proposed.proposal_id}/approve`, {}))
  expect(await (await send(viewer.token, "GET", files(team, "/public/handbook.md"))).text()).toContain("周二")

  // Conversation memory in the team Space is visible to the owner and editors, not to outsiders, and not to a member
  // whose read root is /public because it has no path.
  await ingest(bob, team, "s-team", "我们团队决定以后统一用 PostgreSQL，不再用 MySQL。")
  expect(await memoryTexts(alice, `&space_id=${team}`)).toContain("团队决定统一用 PostgreSQL。")
  expect(await memoryTexts(carol)).not.toContain("团队决定统一用 PostgreSQL。")
  expect(await memoryTexts(viewer, `&space_id=${team}`)).not.toContain("团队决定统一用 PostgreSQL。")

  // Two users edit from the same version: the later one gets 412.
  const meta = await send(bob.token, "GET", `${files(team, "/public/notes-bob.md")}&view=meta`)
  const etag = meta.headers.get("etag") ?? (await meta.json() as { file: { etag: string } }).file.etag
  expect((await put(alice, team, "/public/notes-bob.md", "# bob 的笔记\n\nalice 改的。\n", { "if-match": etag })).status).toBeLessThan(300)
  expect((await put(bob, team, "/public/notes-bob.md", "# bob 的笔记\n\nbob 改的。\n", { "if-match": etag })).status).toBe(412)

  // A removed member cannot read on the next request.
  expect((await send(alice.token, "DELETE", `/v2/spaces/${team}/members/${bob.id}`)).status).toBeLessThan(300)
  expect((await send(bob.token, "GET", files(team, "/public/handbook.md"))).status).toBe(404)

  // A key limited to the team Space cannot reach the user's other Spaces. Only a tenant admin can issue keys: an end
  // user gets 403.
  const home = (await ok<{ id: string }>(send(alice.token, "POST", "/v2/spaces", { name: "alice-home" }))).id
  expect((await send(alice.token, "POST", "/v2/api-keys", { actor_id: alice.id, name: "self", grant_capabilities: ["knowledge:read"] })).status).toBe(403)
  const narrow = await ok<{ token: string }>(send(root, "POST", "/v2/api-keys", {
    actor_id: alice.id, name: "team-only", grant_capabilities: ["knowledge:read"], allowed_space_ids: [team],
  }))
  // An admin who is not a member of the team Space can issue this key; a Space nobody can see is still 404.
  expect((await send(root, "POST", "/v2/api-keys", {
    actor_id: carol.id, name: "not-hers", grant_capabilities: ["knowledge:read"], allowed_space_ids: [team],
  })).status).toBe(404)
  expect((await send(narrow.token, "GET", `/v2/spaces/${home}`)).status).toBe(404)
  expect((await send(narrow.token, "GET", `/v2/spaces/${team}`)).status).toBe(200)
})
