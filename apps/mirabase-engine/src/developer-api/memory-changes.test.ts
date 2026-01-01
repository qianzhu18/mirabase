import { afterEach, describe, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { MAX_PREFER_WAIT_MEMORIES_SECONDS, parsePreferences, preferWaitersHeld } from "../cloud-api/prefer-wait.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeedApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// `Prefer: wait=N; for=memories` on a conversation ingest: the response waits for distillation of that batch and
// carries what it changed in memory. In-process tests run no worker, so each test drives the queue itself while the
// request is waiting.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
}
const EVIDENCE = { ...ENV, MIRABASE_MEMORY_EVIDENCE: "on" }
const INGEST = `/v2/spaces/${TREE_SPACE}/ingest`

type Spec = { readonly quote: string; readonly id: string; readonly kind: string; readonly statement: string; readonly name: string; readonly object: string }
const SHANGHAI: Spec = { quote: "I live in Shanghai", id: "lives_in_shanghai", kind: "profile", statement: "User lives in Shanghai.", name: "lives_in", object: "Shanghai" }
const PNPM: Spec = { quote: "I use pnpm", id: "uses_pnpm", kind: "preference", statement: "User uses pnpm.", name: "package_manager", object: "pnpm" }
const HANGZHOU: Spec = { quote: "moved to Hangzhou", id: "lives_in_hangzhou", kind: "profile", statement: "User moved to Hangzhou.", name: "lives_in", object: "Hangzhou" }

let fixture: ApiKeyFixture | undefined
let distilled = 0
const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    distilled += 1
    const event = promptEvent(prompt)
    const memoryFacts = [SHANGHAI, PNPM, HANGZHOU].flatMap((spec) => !event.text.includes(spec.quote) ? [] : [{
      id: spec.id, kind: spec.kind, statement: spec.statement, status: "active",
      predicate: { name: spec.name, subject: "user", object: spec.object, category: "attribute", cardinality: "single" },
      polarity: "positive", modality: "stated", explicitness: "explicit", sources: [{ rawEventId: event.id, quote: spec.quote }],
    }])
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) })
  },
}

afterEach(async () => {
  await fixture?.close()
  fixture = undefined
  distilled = 0
})

type Change = { event: string; id: string; kind: string; text: string; status: string; replaces?: { id: string; text: string } }
type Receipt = { entry_id: string; version_id: string; memory?: { state: string; count?: number; reason?: string }; memory_changes?: Change[]; memory_status?: string }

async function open(env: Readonly<Record<string, string>>, capabilities?: SeedApiKey["capabilities"]) {
  const opened = await createApiKeyFixture({
    engineEnv: env, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { distiller },
  })
  fixture = opened
  await opened.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  const key = await opened.seedKey({ principalId: "principal-alice", ...(capabilities === undefined ? {} : { capabilities }) })
  const app = opened.appWithEnv(env)
  const send = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> => Promise.resolve(app.request(path, {
    method, headers: { ...keyHeaders(key.token), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
  /** Sends the batch and, while the request waits, runs the queue the way a worker would. */
  const ingest = async (sessionId: string, content: string, prefer: string | undefined, extra: Record<string, unknown> = {}, work = true): Promise<Response> => {
    const pending = send("POST", INGEST, {
      kind: "conversation", session_id: sessionId, messages: [{ role: "user", content }, { role: "assistant", content: "Noted." }], ...extra,
    }, prefer === undefined ? {} : { prefer })
    if (work) {
      // Until the waiter is in place the request has not committed its write; poll for it instead of sleeping a fixed time.
      for (let attempt = 0; attempt < 400 && preferWaitersHeld(opened.engine.tenant).process === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      await processUntilIdle(opened.engine)
    }
    return pending
  }
  return { opened, send, ingest }
}

describe("waiting for memories", () => {
  test("the receipt carries what the batch added, updated and left unchanged", async () => {
    const client = await open(EVIDENCE)
    const first = await client.ingest("s-1", "I live in Shanghai and I use pnpm for everything.", "wait=20; for=memories")
    expect(first.status, await first.clone().text()).toBe(202)
    expect(first.headers.get("preference-applied")).toBe("wait=20; for=memories")
    const one = await first.json() as Receipt
    expect(one.memory).toEqual({ state: "ready", count: 2 })
    expect(one.memory_changes?.map(({ id: _id, ...rest }) => rest).sort((left, right) => left.text.localeCompare(right.text))).toEqual([
      { event: "added", kind: "profile", text: SHANGHAI.statement, status: "confirmed" },
      { event: "added", kind: "preference", text: PNPM.statement, status: "confirmed" },
    ])
    const shanghai = one.memory_changes?.find((change) => change.text === SHANGHAI.statement)
    const pnpm = one.memory_changes?.find((change) => change.text === PNPM.statement)
    // The ids are the ones `/v2/memories` serves.
    const read = await client.send("GET", `/v2/memories/${encodeURIComponent(shanghai?.id ?? "")}`)
    expect((await read.json() as { text: string }).text).toBe(SHANGHAI.statement)

    // A new value of the same attribute replaces the old one; a sentence the Space already holds changes nothing.
    const second = await client.ingest("s-2", "Last month I moved to Hangzhou. I use pnpm still.", "wait=20; for=memories")
    const two = await second.json() as Receipt
    expect(two.memory?.state).toBe("ready")
    const byText = new Map((two.memory_changes ?? []).map((change) => [change.text, change]))
    expect(byText.get(HANGZHOU.statement)).toMatchObject({
      event: "updated", kind: "profile", status: "confirmed", replaces: { id: shanghai?.id, text: SHANGHAI.statement },
    })
    expect(byText.get(PNPM.statement)).toEqual({ event: "unchanged", id: pnpm?.id, kind: "preference", text: PNPM.statement, status: "confirmed" })
    expect(two.memory_changes).toHaveLength(2)

    // The same list is there to poll for afterwards.
    const polled = await (await client.send("GET", `/v2/entries/${two.entry_id}/processing?include=memory_changes`)).json() as Receipt
    expect(polled.memory_changes).toEqual(two.memory_changes)
    const plain = await (await client.send("GET", `/v2/entries/${two.entry_id}/processing`)).json() as Receipt
    expect(plain).not.toHaveProperty("memory_changes")
    expect((await client.send("GET", `/v2/entries/${two.entry_id}/processing?include=everything`)).status).toBe(422)
  })

  test("without evidence distillation a new value reads as added; a key without memory:confirm gets candidates", async () => {
    const client = await open(ENV, ["knowledge:read", "knowledge:write"])
    const first = await (await client.ingest("s-1", "I live in Shanghai.", "wait=20; for=memories")).json() as Receipt
    expect(first.memory_status).toBe("candidate")
    expect(first.memory_changes?.map(({ id: _id, ...rest }) => rest)).toEqual([{ event: "added", kind: "profile", text: SHANGHAI.statement, status: "candidate" }])
    const second = await (await client.ingest("s-2", "I moved to Hangzhou.", "wait=20; for=memories")).json() as Receipt
    expect(second.memory_changes?.map(({ id: _id, ...rest }) => rest)).toEqual([{ event: "added", kind: "profile", text: HANGZHOU.statement, status: "candidate" }])
  })

  test("a batch nothing is distilled from comes back ready with an empty list", async () => {
    const client = await open(EVIDENCE)
    const response = await client.ingest("s-1", "Nice weather today.", "wait=20; for=memories")
    const receipt = await response.json() as Receipt
    expect(receipt.memory?.state === "ready" || receipt.memory?.state === "skipped", JSON.stringify(receipt.memory)).toBe(true)
    if (receipt.memory?.state === "ready") expect(receipt.memory_changes).toEqual([])
  })

  test("on timeout the receipt is the usual one with the current state; the changes are there to poll", async () => {
    const client = await open(EVIDENCE)
    const started = performance.now()
    const response = await client.ingest("s-1", "I live in Shanghai.", "wait=1; for=memories", {}, false)
    expect(performance.now() - started).toBeGreaterThanOrEqual(900)
    expect(response.status).toBe(202)
    expect(response.headers.get("preference-applied")).toBe("wait=1; for=memories")
    expect(response.headers.get("location")).toMatch(/^\/v2\/jobs\//u)
    const receipt = await response.json() as Receipt
    expect(receipt.memory).toEqual({ state: "pending" })
    expect(receipt).not.toHaveProperty("memory_changes")
    // Nothing is left waiting, and the request held no transaction: the queue runs afterwards as usual.
    expect(preferWaitersHeld(client.opened.engine.tenant)).toEqual({ tenant: 0, process: 0 })
    await processUntilIdle(client.opened.engine)
    const polled = await (await client.send("GET", `/v2/entries/${receipt.entry_id}/processing?include=memory_changes`)).json() as Receipt
    expect(polled.memory).toEqual({ state: "ready", count: 1 })
    expect(polled.memory_changes?.map((change) => change.event)).toEqual(["added"])
  })

  test("a replay of the same key waits and reads the same changes; nothing is distilled twice", async () => {
    const client = await open(EVIDENCE)
    const body = { kind: "conversation", session_id: "s-1", messages: [{ role: "user", content: "I live in Shanghai." }] }
    const headers = { prefer: "wait=20; for=memories", "idempotency-key": "wait-1" }
    const pending = client.send("POST", INGEST, body, headers)
    for (let attempt = 0; attempt < 400 && preferWaitersHeld(client.opened.engine.tenant).process === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    await processUntilIdle(client.opened.engine)
    const first = await (await pending).json() as Receipt
    const calls = distilled
    const again = await (await client.send("POST", INGEST, body, headers)).json() as Receipt
    expect(again.entry_id).toBe(first.entry_id)
    expect(again.memory).toEqual({ state: "ready", count: 1 })
    expect(again.memory_changes).toEqual(first.memory_changes)
    expect(distilled).toBe(calls)
  })

  test("a batch that will not be distilled does not wait", async () => {
    const client = await open(EVIDENCE)
    const started = performance.now()
    const response = await client.ingest("s-1", "I live in Shanghai.", "wait=20; for=memories", { memory_exclude: true }, false)
    expect(performance.now() - started).toBeLessThan(5_000)
    const receipt = await response.json() as Receipt
    expect(receipt.memory).toMatchObject({ state: "skipped", reason: "memory_excluded" })
    expect(receipt).not.toHaveProperty("memory_changes")
  })

  test("without for=memories nothing changes: the wait is for indexing and the receipt has no changes", async () => {
    const client = await open(EVIDENCE)
    const response = await client.ingest("s-1", "I live in Shanghai.", "wait=0", {}, false)
    expect(response.headers.get("preference-applied")).toBe("wait=0")
    expect(await response.json()).not.toHaveProperty("memory_changes")
  })
})

describe("the preference", () => {
  test("for=memories allows a longer wait; the limit without it is unchanged", () => {
    expect(parsePreferences(`wait=${String(MAX_PREFER_WAIT_MEMORIES_SECONDS)}; for=memories`)).toMatchObject({ wait: MAX_PREFER_WAIT_MEMORIES_SECONDS, waitFor: "memories" })
    expect(parsePreferences("wait=10")).toMatchObject({ wait: 10, waitFor: "searchable" })
    expect(parsePreferences("wait=10; for=processed")).toMatchObject({ wait: 10, waitFor: "processed" })
    for (const raw of [`wait=${String(MAX_PREFER_WAIT_MEMORIES_SECONDS + 1)}; for=memories`, "wait=11", "wait=11; for=processed"]) {
      expect(() => parsePreferences(raw), raw).toThrowError(expect.objectContaining({ code: "validation_error", status: 422, field: "Prefer" }))
    }
  })

  test("over the limit is 422 and nothing is written", async () => {
    const client = await open(EVIDENCE)
    const response = await client.ingest("s-1", "I live in Shanghai.", "wait=31; for=memories", {}, false)
    expect(response.status).toBe(422)
    expect((await client.opened.admin.query("SELECT 1 FROM entries")).rows).toHaveLength(0)
  })
})
