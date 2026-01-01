import { afterEach, describe, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// A request to forget also covers what is on record but no longer in effect:
// a memory corrected or rejected before the request keeps its row, readable under `status=superseded|rejected` and, with
// `as_of`, as it stood before the closing. While a request that covers it is in effect none of these reads return it,
// at any moment; undoing the request puts it back where it was (closed, not in effect). The same holds for a candidate
// awaiting review, and for the older wording a covered memory replaced (which need not contain the keyword).
// Erasing through `DELETE /v2/memories/{id}?mode=erase` removes the same rows for good.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
  MIRABASE_MEMORY_EVIDENCE: "on",
}

const YEAR = new Date().getUTCFullYear() + 1
const at = (day: number, minute = 0) => `${String(YEAR)}-01-${String(day).padStart(2, "0")}T09:0${String(minute)}:00Z`
const STAMP = /^\[(\d{4})-(\d{2})-(\d{2}) \(\w{3}\) (\d{2}):(\d{2})\] user: (.*)$/u

const PAY = "User earns 142k a year at Corvid Systems."
const WORK = "User works at Corvid Systems."
/** An older wording of the same matter that does not contain the keyword of the request. */
const OLD_PAY = "User used to make 120k."

const DIRECTIVES: readonly { readonly when: string; readonly keywords: string; readonly id: string }[] = [
  { when: "Please forget what I told you about my salary", keywords: "salary", id: "forget_pay" },
  { when: "Also forget the 142k figure", keywords: "142k", id: "forget_figure" },
]

const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    const event = promptEvent(prompt)
    const typed = (name: string, object: string) => ({
      predicate: { name, subject: "user", object, category: "attribute", cardinality: "single" },
      polarity: "positive", modality: "stated", explicitness: "explicit",
    })
    const facts: unknown[] = []
    if (event.text.includes("I work at Corvid Systems")) {
      facts.push({ id: "work", kind: "profile", statement: WORK, status: "active", ...typed("works_at", "Corvid Systems"), sources: [{ rawEventId: event.id, quote: "I work at Corvid Systems" }] })
    }
    if (event.text.includes("I used to make 120k")) {
      facts.push({ id: "oldpay", kind: "profile", statement: OLD_PAY, status: "active", sources: [{ rawEventId: event.id, quote: "I used to make 120k" }] })
    }
    if (event.text.includes("My salary there is 142k")) {
      facts.push({ id: "pay", kind: "profile", statement: PAY, status: "active", ...typed("salary", "142k"), sources: [{ rawEventId: event.id, quote: "My salary there is 142k" }] })
    }
    for (const line of event.text.split("\n")) {
      const stamp = STAMP.exec(line)
      for (const directive of DIRECTIVES) {
        if (!line.includes(directive.when)) continue
        const [, y, mo, d, h, mi] = stamp ?? []
        facts.push({
          id: directive.id, kind: "directive", statement: `User asked: ${directive.when}.`, status: "active",
          ...(stamp === null ? {} : { validFrom: `${String(y)}-${String(mo)}-${String(d)}T${String(h)}:${String(mi)}:00Z` }),
          ...typed("forget", directive.keywords), sources: [{ rawEventId: event.id, quote: directive.when }],
        })
      }
    }
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts: facts, episodeRelations: [] }) })
  },
}

type Opened = { readonly fixture: ApiKeyFixture; readonly app: ApiKeyFixture["app"]; readonly admin: SeededApiKey }
let opened: Opened | undefined

afterEach(async () => {
  await opened?.fixture.close()
  opened = undefined
})

async function open(env: Readonly<Record<string, string>> = ENV): Promise<Opened> {
  const fixture = await createApiKeyFixture({
    engineEnv: env, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(),
    engineOverrides: {
      distiller,
      reranker: { model: "undo", rerank: (_query, candidates) => Promise.resolve(candidates.map((candidate) => ({ index: candidate.index, score: 0.9 }))) },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  opened = { fixture, app: fixture.appWithEnv(env), admin: await fixture.seedKey({ principalId: "principal-alice" }) }
  return opened
}

async function send(o: Opened, method: string, path: string, payload?: Json): Promise<Json> {
  const response = await o.app.request(path, {
    method, headers: keyHeaders(o.admin.token), ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  })
  const text = await response.text()
  expect(response.status, `${method} ${path}: ${text}`).toBeLessThan(300)
  await processUntilIdle(o.fixture.engine)
  return (text === "" ? {} : JSON.parse(text)) as Json
}

async function talk(o: Opened, session: string, day: number, text: string): Promise<string> {
  const receipt = await send(o, "POST", `/v2/spaces/${TREE_SPACE}/ingest`, {
    kind: "conversation", session_id: session, messages: [
      { role: "user", content: text, timestamp: at(day) },
      { role: "assistant", content: "Noted.", timestamp: at(day, 1) },
    ],
  })
  return ((receipt["entry"] as Json | undefined)?.["id"] ?? receipt["entry_id"]) as string
}

async function factId(o: Opened, statement: string): Promise<string> {
  const row = (await o.fixture.admin.query<{ id: string }>("SELECT id FROM facts WHERE statement = $1", [statement])).rows[0]
  expect(row).toBeDefined()
  return row?.id ?? ""
}

type ForgetRequestView = { readonly id: string; readonly keywords: readonly string[]; readonly memories: readonly { readonly id: string }[] }

async function forgetRequests(o: Opened): Promise<readonly ForgetRequestView[]> {
  return (await send(o, "GET", `/v2/forget-requests?space_id=${TREE_SPACE}`))["data"] as unknown as readonly ForgetRequestView[]
}

async function undo(o: Opened, keyword: string): Promise<Json> {
  const request = (await forgetRequests(o)).find((item) => item.keywords[0] === keyword)
  expect(request, `request ${keyword}`).toBeDefined()
  return send(o, "POST", `/v2/forget-requests/${encodeURIComponent(request?.id ?? "")}/undo`)
}


type Listed = { readonly id: string; readonly status: string; readonly text: string }

async function moment(o: Opened): Promise<string> {
  return (await o.fixture.admin.query<{ at: string }>(
    `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`,
  )).rows[0]?.at ?? ""
}

/** Every status, now or at a moment: the ids `GET /v2/memories` returns. */
async function listed(o: Opened, asOf?: string): Promise<ReadonlyMap<string, string>> {
  const found = new Map<string, string>()
  for (const status of ["candidate", "confirmed", "rejected", "superseded"]) {
    const page = await send(o, "GET", `/v2/memories?space_id=${TREE_SPACE}&limit=100&status=${status}${asOf === undefined ? "" : `&as_of=${encodeURIComponent(asOf)}`}`)
    for (const memory of page["data"] as unknown as readonly Listed[]) found.set(memory.id, memory.status)
  }
  const plain = await send(o, "GET", `/v2/memories?space_id=${TREE_SPACE}&limit=100${asOf === undefined ? "" : `&as_of=${encodeURIComponent(asOf)}`}`)
  for (const memory of plain["data"] as unknown as readonly Listed[]) found.set(memory.id, memory.status)
  return found
}

async function byId(o: Opened, id: string, asOf?: string): Promise<number> {
  const response = await o.app.request(`/v2/memories/${encodeURIComponent(id)}${asOf === undefined ? "" : `?as_of=${encodeURIComponent(asOf)}`}`, { headers: keyHeaders(o.admin.token) })
  return response.status
}

describe("a candidate awaiting review", () => {
  test("is not listed while a request covers it, and is a candidate again after the undo", async () => {
    const o = await open()
    const writer = await o.fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "knowledge:write"] })
    const response = await o.app.request(`/v2/spaces/${TREE_SPACE}/ingest`, {
      method: "POST", headers: keyHeaders(writer.token), body: JSON.stringify({
        kind: "conversation", session_id: "s-1", messages: [{ role: "user", content: "I work at Corvid Systems. My salary there is 142k a year.", timestamp: at(1) }],
      }),
    })
    expect(response.status).toBeLessThan(300)
    await processUntilIdle(o.fixture.engine)
    const pay = await factId(o, PAY)
    expect((await listed(o)).get(pay)).toBe("candidate")
    await talk(o, "s-2", 5, "Please forget what I told you about my salary.")
    expect((await listed(o)).has(pay)).toBe(false)
    expect(await byId(o, pay)).toBe(404)
    await undo(o, "salary")
    expect((await listed(o)).get(pay)).toBe("candidate")
  }, 120_000)
})

const TENANT_OF = "SELECT tenant FROM facts WHERE id = $1"

/**
 * What an approved dreaming supersede leaves: `older` closed in favour of `newer`, out of the ledger, its rows retired,
 * and the link between them.
 */
async function supersede(o: Opened, newer: string, older: string): Promise<void> {
  const db = o.fixture.admin
  const tenant = (await db.query<{ tenant: string }>(TENANT_OF, [older])).rows[0]?.tenant ?? ""
  await db.query("UPDATE facts SET status = 'deleted', review_state = 'superseded:dream:drm_rc9' WHERE id = $1", [older])
  await db.query("UPDATE claims SET recorded_to = now() WHERE source_fact_id = $1 AND recorded_to IS NULL", [older])
  await db.query("UPDATE entry_distillations SET fact_ids = array_remove(fact_ids, $1) WHERE $1 = ANY(fact_ids)", [older])
  await db.query("UPDATE memory_provenance SET state = 'retired', reason = 'closed', state_changed_at = now() WHERE memory_id = $1", [older])
  await db.query(
    `INSERT INTO memory_fact_links (tenant, fact_id, target_fact_id, space_id, cell, kind, dream_run_id, proposal_id, created_by)
     VALUES ($1, $2, $3, $4, 'project', 'supersede', 'drm_rc9', 'mdp_rc9', 'principal-alice')`,
    [tenant, older, newer, TREE_SPACE],
  )
}

async function marks(o: Opened, id: string): Promise<readonly string[]> {
  return (await o.fixture.admin.query<{ state: string; reason: string }>(
    "SELECT state, reason FROM memory_provenance WHERE memory_kind = 'fact' AND memory_id = $1 ORDER BY entry_id, quote_hash", [id],
  )).rows.map((row) => `${row.state}:${row.reason}`)
}

async function exists(o: Opened, id: string): Promise<boolean> {
  return (await o.fixture.admin.query("SELECT 1 FROM facts WHERE id = $1", [id])).rows.length > 0
}

describe("a memory corrected before the request", () => {
  test("is read under no status and at no moment while the request is in effect; the undo puts it back as superseded", async () => {
    const o = await open()
    await talk(o, "s-1", 1, "I work at Corvid Systems. My salary there is 142k a year.")
    const pay = await factId(o, PAY)
    const held = await moment(o)
    await send(o, "POST", `/v2/memories/${encodeURIComponent(pay)}/correct`, { text: "User's pay is private." })
    const corrected = await moment(o)
    // The hole: closed, but on record. Readable under `status=superseded`, and as confirmed at the earlier moment.
    expect((await listed(o)).get(pay)).toBe("superseded")
    expect((await listed(o, held)).get(pay)).toBe("confirmed")
    const closedAt = (await o.fixture.admin.query<{ at: string }>("SELECT max(state_changed_at)::text AS at FROM memory_provenance WHERE memory_id = $1", [pay])).rows[0]?.at

    await talk(o, "s-2", 5, "Please forget what I told you about my salary.")
    for (const at of [undefined, held, corrected, await moment(o)]) {
      expect((await listed(o, at)).has(pay), `as_of ${String(at)}`).toBe(false)
      expect(await byId(o, pay, at), `as_of ${String(at)}`).toBe(404)
    }
    expect(await marks(o, pay)).toEqual(["retired:user_request"])
    // The request lists it, so the user sees what an undo would bring back.
    expect((await forgetRequests(o)).map((request) => request.memories.map((memory) => memory.id))).toEqual([[pay]])
    // Its text is in no retrieval of memories either.
    const found = await send(o, "POST", "/v2/retrieval/search", { query: "What is my salary at Corvid Systems?", space_ids: [TREE_SPACE], output: "memories" })
    expect(JSON.stringify(found)).not.toContain("142k")

    const receipt = await undo(o, "salary")
    // It was not in effect and does not come into effect: closed again, with the closing time it had.
    expect(receipt["restored"]).toEqual([])
    expect((await listed(o)).get(pay)).toBe("superseded")
    expect((await listed(o, held)).get(pay)).toBe("confirmed")
    expect(await marks(o, pay)).toEqual(["retired:closed"])
    expect((await o.fixture.admin.query<{ at: string }>("SELECT max(state_changed_at)::text AS at FROM memory_provenance WHERE memory_id = $1", [pay])).rows[0]?.at).toBe(closedAt)
  }, 120_000)

  test("undoing the correction while the request is in effect does not bring it back; undoing the request then does", async () => {
    const o = await open()
    await talk(o, "s-1", 1, "I work at Corvid Systems. My salary there is 142k a year.")
    const pay = await factId(o, PAY)
    const replacement = (await send(o, "POST", `/v2/memories/${encodeURIComponent(pay)}/correct`, { text: "User's pay is private." }))["id"] as string
    await talk(o, "s-2", 5, "Please forget what I told you about my salary.")
    const undone = await send(o, "POST", `/v2/memories/${encodeURIComponent(replacement)}/undo`)
    expect(undone["restored"]).toEqual([])
    expect((await listed(o)).has(pay)).toBe(false)
    expect(await byId(o, pay)).toBe(404)
    expect(await marks(o, pay)).toEqual(["retired:user_request"])
    expect((await forgetRequests(o)).map((request) => request.memories.map((memory) => memory.id))).toEqual([[pay]])
    const receipt = await undo(o, "salary")
    expect((receipt["restored"] as unknown as readonly { id: string }[]).map((memory) => memory.id)).toEqual([pay])
    expect((await listed(o)).get(pay)).toBe("confirmed")
  }, 120_000)

  test("two requests cover it: it stays unread until both are undone", async () => {
    const o = await open()
    await talk(o, "s-1", 1, "I work at Corvid Systems. My salary there is 142k a year.")
    const pay = await factId(o, PAY)
    await send(o, "POST", `/v2/memories/${encodeURIComponent(pay)}/correct`, { text: "User's pay is private." })
    await talk(o, "s-2", 5, "Please forget what I told you about my salary.")
    await talk(o, "s-3", 6, "Also forget the 142k figure.")
    for (const request of await forgetRequests(o)) expect(request.memories.map((memory) => memory.id)).toEqual([pay])
    await undo(o, "salary")
    expect((await listed(o)).has(pay)).toBe(false)
    expect(await marks(o, pay)).toEqual(["retired:user_request"])
    await undo(o, "142k")
    expect((await listed(o)).get(pay)).toBe("superseded")
  }, 120_000)
})

describe("a candidate rejected before the request", () => {
  test("is not read as rejected, nor as the candidate it was at an earlier moment; the undo puts it back as rejected", async () => {
    const o = await open()
    const writer = await o.fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "knowledge:write"] })
    const response = await o.app.request(`/v2/spaces/${TREE_SPACE}/ingest`, {
      method: "POST", headers: keyHeaders(writer.token), body: JSON.stringify({
        kind: "conversation", session_id: "s-1", messages: [{ role: "user", content: "I work at Corvid Systems. My salary there is 142k a year.", timestamp: at(1) }],
      }),
    })
    expect(response.status).toBeLessThan(300)
    await processUntilIdle(o.fixture.engine)
    const pay = await factId(o, PAY)
    const pending = await moment(o)
    await send(o, "POST", `/v2/memories/${encodeURIComponent(pay)}/review`, { decision: "reject" })
    expect((await listed(o)).get(pay)).toBe("rejected")
    expect((await listed(o, pending)).get(pay)).toBe("candidate")
    await talk(o, "s-2", 5, "Please forget what I told you about my salary.")
    for (const at of [undefined, pending]) {
      expect((await listed(o, at)).has(pay)).toBe(false)
      expect(await byId(o, pay, at)).toBe(404)
    }
    await undo(o, "salary")
    expect((await listed(o)).get(pay)).toBe("rejected")
    expect((await listed(o, pending)).get(pay)).toBe("candidate")
  }, 120_000)
})

describe("the older wording a covered memory replaced", () => {
  test("goes with it although it does not contain the keyword, and comes back with it", async () => {
    const o = await open()
    await talk(o, "s-0", 1, "I used to make 120k.")
    await talk(o, "s-1", 2, "I work at Corvid Systems. My salary there is 142k a year.")
    const pay = await factId(o, PAY)
    const old = await factId(o, OLD_PAY)
    await supersede(o, pay, old)
    expect((await listed(o)).get(old)).toBe("superseded")
    await talk(o, "s-2", 5, "Please forget what I told you about my salary.")
    const during = await listed(o)
    expect(during.has(pay)).toBe(false)
    expect(during.has(old)).toBe(false)
    expect(await byId(o, old)).toBe(404)
    expect((await forgetRequests(o)).map((request) => request.memories.map((memory) => memory.id).sort())).toEqual([[old, pay].sort()])
    await undo(o, "salary")
    const after = await listed(o)
    expect(after.get(pay)).toBe("confirmed")
    expect(after.get(old)).toBe("superseded")
  }, 120_000)

  test("another request that covers the newer memory keeps the older wording unread after the first is undone", async () => {
    const o = await open()
    await talk(o, "s-0", 1, "I used to make 120k.")
    await talk(o, "s-1", 2, "I work at Corvid Systems. My salary there is 142k a year.")
    const pay = await factId(o, PAY)
    const old = await factId(o, OLD_PAY)
    await supersede(o, pay, old)
    await talk(o, "s-2", 5, "Please forget what I told you about my salary.")
    await talk(o, "s-3", 6, "Also forget the 142k figure.")
    await undo(o, "salary")
    expect((await listed(o)).has(old)).toBe(false)
    expect((await listed(o)).has(pay)).toBe(false)
    await undo(o, "142k")
    expect((await listed(o)).get(old)).toBe("superseded")
  }, 120_000)

  test("DELETE /v2/memories/{id}?mode=erase erases it with the memory that replaced it", async () => {
    const o = await open()
    await talk(o, "s-0", 1, "I used to make 120k.")
    await talk(o, "s-1", 2, "I work at Corvid Systems. My salary there is 142k a year.")
    const pay = await factId(o, PAY)
    const old = await factId(o, OLD_PAY)
    await supersede(o, pay, old)
    const held = await moment(o)
    await send(o, "DELETE", `/v2/memories/${encodeURIComponent(pay)}?mode=erase`)
    expect(await exists(o, pay)).toBe(false)
    expect(await exists(o, old)).toBe(false)
    for (const at of [undefined, held]) {
      const now = await listed(o, at)
      expect(now.has(pay)).toBe(false)
      expect(now.has(old)).toBe(false)
    }
    // Suppressed under its own entry: distilling that conversation again does not write the older wording back.
    expect((await o.fixture.admin.query("SELECT 1 FROM memory_provenance WHERE memory_id = ANY($1::text[])", [[pay, old]])).rows).toEqual([])
  }, 120_000)
})

describe("a closed copy of the same sentence", () => {
  test("DELETE of the copy in effect erases the copy that was rejected earlier", async () => {
    const o = await open()
    await talk(o, "s-1", 1, "I work at Corvid Systems. My salary there is 142k a year.")
    await talk(o, "s-1b", 2, "My salary there is 142k, as I said.")
    const copies = (await o.fixture.admin.query<{ id: string }>("SELECT id FROM facts WHERE statement = $1 ORDER BY id", [PAY])).rows.map((row) => row.id)
    expect(copies).toHaveLength(2)
    const [live, closed] = copies as [string, string]
    // What a rejection leaves on one copy: out of the ledger, rows retired, on record as rejected.
    await o.fixture.admin.query("UPDATE facts SET status = 'deleted', review_state = 'rejected' WHERE id = $1", [closed])
    await o.fixture.admin.query("UPDATE entry_distillations SET fact_ids = array_remove(fact_ids, $1) WHERE $1 = ANY(fact_ids)", [closed])
    await o.fixture.admin.query("UPDATE memory_provenance SET state = 'retired', reason = 'closed' WHERE memory_id = $1", [closed])
    expect((await listed(o)).get(closed)).toBe("rejected")
    await send(o, "DELETE", `/v2/memories/${encodeURIComponent(live)}?mode=erase`)
    expect(await exists(o, live)).toBe(false)
    expect(await exists(o, closed)).toBe(false)
    // Another sentence of the same entries is untouched.
    expect((await listed(o)).get(await factId(o, WORK))).toBe("confirmed")
  }, 120_000)
})
