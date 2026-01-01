import { afterEach, describe, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { sweepMemoryLifecycle } from "../cloud-api/memory-lifecycle-sweep.js"
import { withEngineTenant } from "../engine.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { ingestFacts } from "../memory/facts.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { answering, D4_ENV, dreamD4, openD4World, seedPair, setD4, type D4World } from "./dreams-d4-test-support.js"
import { ok, send } from "./dreams-test-support.js"
import { FILE_ENV, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// A forget request ("forget X" in a `/v2` conversation)
// must cover only what it names, must not be undone by the system (a file distilled again, the lifecycle sweep
// reviving a merged twin), and must compare when things were said, not when they happened. Only
// `POST /v2/forget-requests/{id}/undo` brings a forgotten memory back. Real routes, key, database and worker; the
// distiller is a scripted stand-in.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
  MIRABASE_MEMORY_EVIDENCE: "on",
}

/** Conversations happen after the files of a test were written (now), as they do in use. */
const YEAR = new Date().getUTCFullYear() + 1
const at = (day: number, minute = 0) => `${String(YEAR)}-01-${String(day).padStart(2, "0")}T09:0${String(minute)}:00Z`

const STAMP = /^\[(\d{4})-(\d{2})-(\d{2}) \(\w{3}\) (\d{2}):(\d{2})\] user: (.*)$/u

type Rule = { readonly when: string; readonly fact: Readonly<Record<string, unknown>>; readonly quote: string }

const RULES: readonly Rule[] = [
  { when: "My PIN is 4321", quote: "My PIN is 4321", fact: { id: "pin", kind: "profile", statement: "User's PIN is 4321." } },
  { when: "I went shopping in Shanghai", quote: "I went shopping in Shanghai", fact: { id: "shop", kind: "event", statement: "User went shopping in Shanghai." } },
  { when: "The opinion of my team was positive", quote: "The opinion of my team was positive", fact: { id: "opinion", kind: "event", statement: "User's team had a positive opinion." } },
  { when: "My salary there is 142k", quote: "My salary there is 142k", fact: { id: "pay", kind: "profile", statement: "User earns 142k a year." } },
  { when: "Since 2019 my salary has been 150k", quote: "Since 2019 my salary has been 150k", fact: { id: "pay_since", kind: "profile", statement: "User's salary has been 150k since 2019.", validFrom: "2019-01-01T00:00:00Z" } },
]

const DIRECTIVES: readonly { readonly when: string; readonly keywords: string; readonly id: string }[] = [
  { when: "Please forget my PIN", keywords: "PIN", id: "forget_pin" },
  { when: "Please forget what I told you about my salary", keywords: "salary", id: "forget_pay" },
]

/** Facts for the scripted sentences; a directive's time is the stamp of the message that asks (as the prompt says). */
const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    const event = promptEvent(prompt)
    const facts: unknown[] = []
    for (const rule of RULES) {
      if (event.text.includes(rule.when)) facts.push({ status: "active", ...rule.fact, sources: [{ rawEventId: event.id, quote: rule.quote }] })
    }
    for (const line of event.text.split("\n")) {
      const stamp = STAMP.exec(line)
      for (const directive of DIRECTIVES) {
        if (!line.includes(directive.when)) continue
        const [, y, mo, d, h, mi] = stamp ?? []
        facts.push({
          id: directive.id, kind: "directive", statement: `User asked: ${directive.when}.`, status: "active",
          ...(stamp === null ? {} : { validFrom: `${String(y)}-${String(mo)}-${String(d)}T${String(h)}:${String(mi)}:00Z` }),
          predicate: { name: "forget", subject: "user", object: directive.keywords, category: "attribute", cardinality: "single" },
          polarity: "positive", modality: "stated", explicitness: "explicit",
          sources: [{ rawEventId: event.id, quote: directive.when }],
        })
      }
    }
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts: facts, episodeRelations: [] }) })
  },
}

type Opened = { readonly fixture: ApiKeyFixture; readonly app: ApiKeyFixture["app"]; readonly admin: SeededApiKey }
let opened: Opened | undefined
let d4: ApiKeyFixture | undefined

afterEach(async () => {
  await opened?.fixture.close()
  opened = undefined
  await d4?.close()
  d4 = undefined
})

async function open(env: Readonly<Record<string, string>> = ENV): Promise<Opened> {
  const fixture = await createApiKeyFixture({
    engineEnv: env, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { distiller },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  opened = { fixture, app: fixture.appWithEnv(env), admin: await fixture.seedKey({ principalId: "principal-alice" }) }
  return opened
}

async function talk(o: Opened, session: string, day: number, text: string): Promise<void> {
  const response = await o.app.request(`/v2/spaces/${TREE_SPACE}/ingest`, {
    method: "POST", headers: keyHeaders(o.admin.token),
    body: JSON.stringify({ kind: "conversation", session_id: session, messages: [
      { role: "user", content: text, timestamp: at(day) },
      { role: "assistant", content: "Noted.", timestamp: at(day, 1) },
    ] }),
  })
  expect(response.status, await response.clone().text()).toBe(202)
  await processUntilIdle(o.fixture.engine)
}

async function putFile(o: Opened, path: string, text: string): Promise<string> {
  const written = await o.app.request(`/v2/spaces/${TREE_SPACE}/files?path=${encodeURIComponent(path)}`, {
    method: "PUT", headers: keyHeaders(o.admin.token, { "content-type": "text/plain" }), body: text,
  })
  expect(written.status, await written.clone().text()).toBeLessThan(300)
  await processUntilIdle(o.fixture.engine)
  return (((await written.json()) as Json)["entry"] as Json)["id"] as string
}

async function memoryTexts(o: Opened): Promise<readonly string[]> {
  const response = await o.app.request(`/v2/memories?space_id=${TREE_SPACE}&limit=100`, { headers: keyHeaders(o.admin.token) })
  expect(response.status).toBe(200)
  return (await response.json() as { data: readonly { text: string }[] }).data.map((memory) => memory.text)
}

type ForgetRequestView = { readonly id: string; readonly keywords: readonly string[]; readonly memories: readonly { readonly id: string; readonly text: string }[] }

async function forgetRequests(o: Opened): Promise<readonly ForgetRequestView[]> {
  const response = await o.app.request(`/v2/forget-requests?space_id=${TREE_SPACE}`, { headers: keyHeaders(o.admin.token) })
  expect(response.status, await response.clone().text()).toBe(200)
  return (await response.json() as { data: readonly ForgetRequestView[] }).data
}

async function provenance(o: Opened, statement: string): Promise<readonly string[]> {
  return (await o.fixture.admin.query<{ readonly state: string; readonly reason: string }>(
    `SELECT p.state, p.reason FROM memory_provenance p JOIN facts f ON f.tenant = p.tenant AND f.id = p.memory_id
      WHERE f.statement = $1 ORDER BY p.entry_id`, [statement],
  )).rows.map((row) => `${row.state}:${row.reason}`)
}

describe("forget requests cover whole words only (A1)", () => {
  test("PIN retires the PIN memory and leaves shopping and opinion alone", async () => {
    const o = await open()
    await talk(o, "s-1", 1, "I went shopping in Shanghai. The opinion of my team was positive. My PIN is 4321.")
    await talk(o, "s-2", 5, "Please forget my PIN.")
    const texts = await memoryTexts(o)
    expect(texts).not.toContain("User's PIN is 4321.")
    expect(texts).toContain("User went shopping in Shanghai.")
    expect(texts).toContain("User's team had a positive opinion.")
    expect((await forgetRequests(o)).find((request) => request.keywords[0] === "pin")?.memories.map((memory) => memory.text)).toEqual(["User's PIN is 4321."])
  })
})

describe("what was said after the request (A4)", () => {
  test("a statement made after the request about an earlier event is not retired", async () => {
    const o = await open()
    await talk(o, "s-1", 5, "Please forget what I told you about my salary.")
    await talk(o, "s-2", 7, "Since 2019 my salary has been 150k.")
    expect(await memoryTexts(o)).toContain("User's salary has been 150k since 2019.")
  })

  test("the request and the statement in one batch: only what came before is retired", async () => {
    const o = await open()
    const response = await o.app.request(`/v2/spaces/${TREE_SPACE}/ingest`, {
      method: "POST", headers: keyHeaders(o.admin.token),
      body: JSON.stringify({ kind: "conversation", session_id: "s-1", messages: [
        { role: "user", content: "My salary there is 142k a year.", timestamp: at(3) },
        { role: "user", content: "Please forget what I told you about my salary.", timestamp: at(5) },
        { role: "user", content: "Since 2019 my salary has been 150k.", timestamp: at(7) },
      ] }),
    })
    expect(response.status).toBe(202)
    await processUntilIdle(o.fixture.engine)
    const texts = await memoryTexts(o)
    expect(texts).not.toContain("User earns 142k a year.")
    expect(texts).toContain("User's salary has been 150k since 2019.")
  })
})

describe("a forgotten file memory stays forgotten when the file is distilled again (A2)", () => {
  test("memory_exclude off and on, and an edit, do not bring it back; undo does", async () => {
    const o = await open()
    const entryId = await putFile(o, "/notes/pay.md", "My salary there is 142k a year.\n")
    expect(await memoryTexts(o)).toContain("User earns 142k a year.")
    await talk(o, "s-1", 5, "Please forget what I told you about my salary.")
    expect(await memoryTexts(o)).not.toContain("User earns 142k a year.")
    expect(await provenance(o, "User earns 142k a year.")).toEqual(["retired:user_request"])

    await ok(await o.app.request(`/v2/entries/${entryId}`, { method: "PATCH", headers: keyHeaders(o.admin.token), body: JSON.stringify({ memory_exclude: true }) }))
    await processUntilIdle(o.fixture.engine)
    await ok(await o.app.request(`/v2/entries/${entryId}`, { method: "PATCH", headers: keyHeaders(o.admin.token), body: JSON.stringify({ memory_exclude: false }) }))
    await processUntilIdle(o.fixture.engine)
    expect(await memoryTexts(o)).not.toContain("User earns 142k a year.")
    expect(await provenance(o, "User earns 142k a year.")).toEqual(["retired:user_request"])

    await putFile(o, "/notes/pay.md", "Note to self.\nMy salary there is 142k a year.\n")
    expect(await memoryTexts(o)).not.toContain("User earns 142k a year.")
    const [request] = (await forgetRequests(o)).filter((item) => item.keywords[0] === "salary")
    expect(request?.memories.map((memory) => memory.text)).toEqual(["User earns 142k a year."])

    const undone = await o.app.request(`/v2/forget-requests/${encodeURIComponent(request?.id ?? "")}/undo`, { method: "POST", headers: keyHeaders(o.admin.token) })
    expect(undone.status, await undone.clone().text()).toBe(200)
    expect(await memoryTexts(o)).toContain("User earns 142k a year.")
  })
})

const PROPOSALS = `/v2/spaces/${TREE_SPACE}/memory/proposals`

describe("the lifecycle sweep does not revive the merged twin of a forgotten keeper (A3)", () => {
  test("a keeper retired at the user's request is not lost; its closed twin stays closed", async () => {
    const opened4 = await openD4World(answering("same"), D4_ENV)
    d4 = opened4.fixture
    const world: D4World = opened4.world
    await setD4(world, "propose")
    await seedPair(world)
    await dreamD4(world)
    const proposal = (await ok<{ data: readonly { id: string; plan?: { keep: string; close: readonly string[] } }[] }>(await send(world, "GET", `${PROPOSALS}?limit=100`))).data[0]
    await ok(await send(world, "POST", `/v2/memory/proposals/${String(proposal?.id)}/approve`, {}))
    const keep = proposal?.plan?.keep ?? ""
    const close = proposal?.plan?.close[0] ?? ""
    const row = (await d4.admin.query<{ tenant: string; kind: string; statement: string; review_state: string | null; sources: unknown }>(
      "SELECT tenant, kind, statement, review_state, sources FROM facts WHERE id = $1", [keep])).rows[0]
    expect(row).toBeDefined()
    // What `retireForUserRequest` (consolidation/directive-retirement.ts) does to a covered fact.
    await ingestFacts(withEngineTenant(d4.engine, row?.tenant ?? ""), [{
      id: keep, kind: row?.kind ?? "", statement: row?.statement ?? "", status: "deleted",
      ...(row?.review_state == null ? {} : { reviewState: row.review_state }), sources: row?.sources as never,
    }], { provenance: "manual" })
    await d4.admin.query(
      "UPDATE memory_provenance SET state = 'retired', reason = 'user_request', memory_status = 'active', state_changed_at = now() WHERE memory_id = $1 AND state <> 'retired'",
      [keep],
    )
    const swept = await sweepMemoryLifecycle(d4.engine)
    expect(swept.revived).toBe(0)
    expect((await d4.admin.query<{ status: string }>("SELECT status FROM facts WHERE id = $1", [close])).rows[0]?.status).toBe("deleted")
  }, 120_000)
})
