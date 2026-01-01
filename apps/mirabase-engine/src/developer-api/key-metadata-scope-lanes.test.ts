import { afterAll, beforeAll, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidCandidateIndex, FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Three side paths of metadata scope that do not go through the per-entry check:
// 1. Account memory has no labels: a scoped key cannot read it, the same as a key fixed to Spaces
//    (`authContentNarrowed`).
// 2. Supersession looks for near-duplicate documents per Space: it supersedes only within the same label lane
//    (`entries/label-lanes.ts`).
// 3. Memory revision edges are linked per Space and memory cell: only within the same label lane.
// Also the feedback endpoint: a scoped key accepts only packs it created. Real routes, a real key and a real database;
// the distillation model is a local stub.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
  MIRABASE_MEMORY_EVIDENCE: "on",
}
const INGEST = `/v2/spaces/${TREE_SPACE}/ingest`
const ACCOUNT_WORD = "okapiland"
const DAY_MS = 86_400_000
const T0 = Date.parse("2026-03-01T09:00:00Z")

type Json = Record<string, unknown>
type Receipt = { readonly entry_id: string }

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let bob: string
let alice: string
/**
 * Supersession candidates come from an external index and a stub supplies them here: the PostgreSQL statement is the
 * actual check, and the lane condition lives there.
 */
const centroidCandidates = new FakeEntryCentroidCandidateIndex()

/**
 * "Budget is now 5k" distills into a single-valued attribute: same subject, predicate and category with a different
 * value must link a revision edge.
 */
const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    const event = promptEvent(prompt)
    const value = /Budget is now (\w+)/u.exec(event.text)?.[1]
    const memoryFacts = value === undefined ? [] : [{
      id: `budget-${value}`, kind: "decision", statement: `Team set budget to ${value}`,
      predicate: { name: "set", subject: "team", object: value, category: "budget", cardinality: "single" },
      polarity: "positive", modality: "stated", explicitness: "explicit",
      sources: [{ rawEventId: event.id, quote: `Budget is now ${value}` }],
    }]
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) })
  },
}

function send(method: string, path: string, body?: unknown, token: string = admin.token): Promise<Response> {
  return Promise.resolve(app.request(path, { method, headers: keyHeaders(token), ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
}

async function ok<T = Json>(response: Response, status?: number): Promise<T> {
  const text = await response.clone().text()
  if (status === undefined ? response.status >= 300 : response.status !== status) throw new Error(`expected ${String(status ?? "2xx")}, got ${String(response.status)}: ${text}`)
  return await response.json() as T
}

async function codeOf(response: Response): Promise<{ readonly status: number; readonly code?: unknown }> {
  const error = (await response.json() as { error?: Json }).error ?? {}
  return { status: response.status, code: error["code"] }
}

async function issue(name: string, scope: Json): Promise<string> {
  return (await ok<{ token: string }>(await send("POST", "/v2/api-keys", {
    actor_id: "principal-alice", name, metadata_scope: scope,
    grant_capabilities: ["knowledge:read", "knowledge:answer", "knowledge:write", "memory:candidate", "memory:confirm"],
  }), 201)).token
}

/** `nearDuplicates`: the index reports these existing entries as nearly identical to the new one (similarity 1). */
async function ingestText(text: string, metadata: Json | undefined, token = admin.token, nearDuplicates: readonly string[] = []): Promise<string> {
  const versions = await fixture.admin.query<{ id: string; current_version_id: string }>(
    "SELECT id, current_version_id FROM entries WHERE id = ANY($1::text[])", [[...nearDuplicates]])
  centroidCandidates.returns(versions.rows.map((row) => ({ entryId: row.id, sourceVersionId: row.current_version_id, score: 1 })))
  try {
    const receipt = await ok<Receipt>(await send("POST", INGEST, { kind: "text", text, ...(metadata === undefined ? {} : { metadata }) }, token), 202)
    await processUntilIdle(fixture.engine)
    return receipt.entry_id
  } finally {
    centroidCandidates.returns([])
  }
}

async function say(content: string, day: number, token: string, metadata?: Json): Promise<void> {
  await ok(await send("POST", INGEST, {
    kind: "conversation", session_id: `lanes-${String(day)}`, ...(metadata === undefined ? {} : { metadata }),
    messages: [{ role: "user", content: `${content} these days.`, timestamp: T0 + day * DAY_MS }],
  }, token), 202)
  await processUntilIdle(fixture.engine)
}

async function supersededBy(entryId: string): Promise<string | null | undefined> {
  return (await fixture.admin.query<{ superseded_by: string | null }>("SELECT superseded_by FROM entries WHERE id = $1", [entryId])).rows[0]?.superseded_by
}

async function revisionPairs(): Promise<readonly string[]> {
  return (await fixture.admin.query<{ pair: string }>(
    `SELECT newer_fact.statement || ' > ' || older_fact.statement AS pair
       FROM claim_links l
       JOIN claims newer_claim ON newer_claim.id = l.subject_claim_id
       JOIN facts newer_fact ON newer_fact.id = newer_claim.source_fact_id
       JOIN claims older_claim ON older_claim.id = l.object_claim_id
       JOIN facts older_fact ON older_fact.id = older_claim.source_fact_id
      WHERE l.rule = 'attribute-revision'
      ORDER BY 1`,
  )).rows.map((row) => row.pair)
}

beforeAll(async () => {
  fixture = await createApiKeyFixture({
    engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { distiller, entryCentroidCandidateIndex: centroidCandidates },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(ENV)
  bob = await issue("bob", { customer: "bob" })
  alice = await issue("alice", { customer: "alice" })
}, 120_000)

afterAll(async () => { await fixture.close() })

test("account memory has no labels: a scoped key cannot list or read it, and it is absent from search and context", async () => {
  const account = await ok<{ id: string }>(await send("POST", "/v2/memories", { scope: "account", kind: "role", text: `我是 ${ACCOUNT_WORD} 的后端负责人` }), 201)
  await processUntilIdle(fixture.engine)
  const listed = async (token: string, query = ""): Promise<string> => JSON.stringify(await ok(await send("GET", `/v2/memories${query}`, undefined, token)))
  // Control: an unscoped key of the same principal sees it, so the absence below is not because it was never written.
  expect(await listed(admin.token)).toContain(ACCOUNT_WORD)
  expect((await send("GET", `/v2/memories/${encodeURIComponent(account.id)}`)).status).toBe(200)

  expect(await listed(bob)).not.toContain(ACCOUNT_WORD)
  expect(await codeOf(await send("GET", "/v2/memories?scope=account", undefined, bob))).toEqual({ status: 403, code: "forbidden" })
  expect(await codeOf(await send("GET", `/v2/memories/${encodeURIComponent(account.id)}`, undefined, bob))).toEqual({ status: 403, code: "forbidden" })
  for (const question of ["what do you remember about me", `${ACCOUNT_WORD} 后端负责人`]) {
    expect(JSON.stringify(await ok(await send("POST", "/v2/retrieval/search", { query: question, include: ["memory"] }, bob))), question).not.toContain(ACCOUNT_WORD)
    for (const tier of ["fast", "standard"]) {
      expect(JSON.stringify(await ok(await send("POST", "/v2/retrieval/context", { task: question, tier }, bob))), `${tier} ${question}`).not.toContain(ACCOUNT_WORD)
    }
  }
  const viaMcp = await send("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mira.memory.list", arguments: {} } }, bob)
  expect(viaMcp.status).toBe(200)
  expect(await viaMcp.text()).not.toContain(ACCOUNT_WORD)
  // Control: an unscoped key asking the same question gets the account memory.
  expect(JSON.stringify(await ok(await send("POST", "/v2/retrieval/search", { query: "what do you remember about me", include: ["memory"] })))).toContain(ACCOUNT_WORD)
})

test("supersession stays within one label lane: a near-duplicate in another scope is not hidden, and an unlabeled document leaves labeled ones alone", async () => {
  const doc = "The shared onboarding handbook explains how the wombatron rollout proceeds in three stages, who signs off each stage, " +
    "which metrics are watched for a full day before the next stage opens, and how a rollback is recorded with its cause and follow-up. ".repeat(3)
  expect(doc.length).toBeGreaterThan(300)
  // The backend writes for alice with an unscoped key (the most common usage), and bob writes a nearly identical
  // document with his own key.
  const aliceDoc = await ingestText(doc, { customer: "alice" })
  const bobFirst = await ingestText(doc, undefined, bob, [aliceDoc])
  expect(await supersededBy(aliceDoc)).toBeNull()
  // Control: supersession still happens within one lane, so the result above is not because it never ran. Alice's
  // document is among the candidates too and stays untouched.
  const bobSecond = await ingestText(doc, undefined, bob, [aliceDoc, bobFirst])
  expect(await supersededBy(bobFirst)).toBe(bobSecond)
  expect(await supersededBy(aliceDoc)).toBeNull()
  // An unlabeled document does not hide either customer's document; it shares a lane with the other unlabeled one and
  // supersedes it as usual.
  const bareFirst = await ingestText(doc, undefined)
  const bareSecond = await ingestText(doc, undefined, admin.token, [aliceDoc, bobSecond, bareFirst])
  expect(await supersededBy(aliceDoc)).toBeNull()
  expect(await supersededBy(bobSecond)).toBeNull()
  expect(await supersededBy(bareFirst)).toBe(bareSecond)
  expect(JSON.stringify(await ok(await send("POST", "/v2/retrieval/search", { query: "wombatron rollout" }, alice)))).toContain("wombatron")
})

test("memory revision edges link only within one label lane: a new value stated in another scope does not make this memory outdated", async () => {
  await say("Budget is now 5k", 1, alice)
  await say("Budget is now 8k", 2, bob)
  expect(await revisionPairs()).toEqual([])
  // A new value the backend writes for alice with an unscoped key is in the same lane as alice's own writes and links
  // an edge as usual.
  await say("Budget is now 9k", 3, admin.token, { customer: "alice" })
  expect(await revisionPairs()).toEqual(["Team set budget to 9k > Team set budget to 5k"])
  const memories = async (token: string): Promise<readonly Json[]> => (await ok<{ data: readonly Json[] }>(await send("GET", `/v2/memories?space_id=${TREE_SPACE}`, undefined, token))).data
  const bobs = await memories(bob)
  expect(bobs.map((memory) => memory["text"])).toEqual(["Team set budget to 8k"])
  expect(bobs[0]?.["replaced_by"]).toBeUndefined()
  expect(bobs[0]?.["valid_to"]).toBeUndefined()
  const alices = await memories(alice)
  expect(alices.find((memory) => memory["text"] === "Team set budget to 5k")?.["replaced_by"]).toMatchObject({ text: "Team set budget to 9k" })
})

test("feedback: a scoped key accepts only packs it created, and a pack created by another key gets the same 404 as a nonexistent one", async () => {
  await ingestText("Bob keeps the numbatix checklist here.", undefined, bob)
  type Pack = { readonly pack_id: string; readonly items: readonly { readonly citation_id: string }[] }
  const feedback = (pack: Pack, token: string): Promise<Response> =>
    send("POST", `/v2/retrieval/context/${pack.pack_id}/feedback`, { used_citation_ids: pack.items.slice(0, 1).map((item) => item.citation_id) }, token)
  const mine = await ok<Pack>(await send("POST", "/v2/retrieval/context", { task: "numbatix checklist", tier: "fast" }, bob))
  expect((await feedback(mine, bob)).status).toBe(204)
  const owners = await ok<Pack>(await send("POST", "/v2/retrieval/context", { task: "numbatix checklist", tier: "fast" }))
  expect(await codeOf(await feedback(owners, bob))).toEqual({ status: 404, code: "not_found" })
  expect(await codeOf(await feedback(mine, alice))).toEqual({ status: 404, code: "not_found" })
  // An unscoped key is unchanged: it can report on every pack of the same principal.
  expect((await feedback(owners, admin.token)).status).toBe(204)
  expect((await feedback(mine, admin.token)).status).toBe(204)
})
