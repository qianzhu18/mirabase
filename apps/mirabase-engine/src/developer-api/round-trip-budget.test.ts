import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { processUntilIdle } from "../ingest.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { ENTRY_DUPLICATES_MARK } from "../recall/entry-duplicates.js"
import { pooledRoundTrips, recordRoundTrips, statementsOf, type RoundTrip, type RoundTripRecorder } from "../testing/round-trips.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

/**
 * Database round trips per request on the developer API: a budget for each of the hot read routes.
 *
 * A request's round trips are counted with the driver hook in `testing/round-trips.ts` and converted to the production
 * connection pool's cost (three per scoped top-level statement; a transaction is its statements plus two). The budget
 * is today's count. A change that adds a statement, or takes reads back out of a shared transaction, fails here and has
 * to raise the number on purpose.
 *
 * The numbers are for this fixture (one Space, one file, default settings, no evidence features); production requests
 * differ by the features that are on, not by the shape tested here.
 */
let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let recorder: RoundTripRecorder | undefined

beforeEach(async () => {
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    engineOverrides: {
      reranker: { model: "round-trips", rerank: (_query, candidates) => Promise.resolve(candidates.map((candidate) => ({ index: candidate.index, score: 0.9 }))) },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  await fixture.admin.query("UPDATE collections SET external_id = 'customer-7' WHERE id = $1", [TREE_SPACE])
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
  const put = await app.request(`/v2/spaces/${TREE_SPACE}/files?path=/notes/alpha.md`, {
    method: "PUT", headers: { ...keyHeaders(admin.token), "content-type": "text/markdown" },
    body: "# Alpha\n\nThe alpha release ships on Friday after the gym session with Evan.",
  })
  expect(put.status, await put.clone().text()).toBeLessThan(300)
  await processUntilIdle(fixture.engine)
})

afterEach(async () => {
  recorder?.stop()
  recorder = undefined
  await fixture.close()
})

type Measured = { readonly status: number; readonly body: unknown; readonly trips: readonly RoundTrip[]; readonly roundTrips: number }

/**
 * The key's `last_used_at` write (`touchApiKey`) runs at most once a minute per key, so whether it falls in the measured
 * request depends on the clock: on a loaded machine the minute since `beforeEach` runs out and the measured request
 * carries it (GET file counted 24 instead of 21 on 2026-12-06). It is key bookkeeping, not the route's work, and
 * `management-routes.test.ts` covers it, so the counts leave it out.
 */
const KEY_USAGE_WRITE = /UPDATE api_keys SET last_used_at = clock_timestamp\(\)/u

/** Sends the request once to warm per-process state, then again with the recorder on. */
async function measure(path: string, init: RequestInit = {}): Promise<Measured> {
  const send = (): Promise<Response> => Promise.resolve(app.request(path, { headers: keyHeaders(admin.token), ...init }))
  await (await send()).text()
  recorder ??= recordRoundTrips()
  recorder.take()
  const response = await send()
  const text = await response.text()
  const body: unknown = response.headers.get("content-type")?.includes("json") === true ? JSON.parse(text) : text
  const trips = recorder.take().filter(({ sql }) => !KEY_USAGE_WRITE.test(sql))
  return { status: response.status, body, trips, roundTrips: pooledRoundTrips(trips) }
}

function post(body: unknown): RequestInit {
  return { method: "POST", body: JSON.stringify(body) }
}

/** Where the transactions of a request start and end, as indexes into its statements-and-brackets list. */
function shapeOf(trips: readonly RoundTrip[]): string {
  return trips.flatMap(({ sql }) => {
    if (/^SET mirabase\.tenant\b/u.test(sql)) return []
    if (/^BEGIN\b/u.test(sql)) return ["("]
    if (/^(?:COMMIT|ROLLBACK)\b/u.test(sql)) return [")"]
    return ["s"]
  }).join("")
}

describe("round trips per request", () => {
  test("GET /v2/spaces/{id}: key, principal, then one transaction for the Space, the caller's roots and the external id", async () => {
    const measured = await measure(`/v2/spaces/${TREE_SPACE}`)
    expect(measured.status).toBe(200)
    expect(measured.body).toMatchObject({ id: TREE_SPACE, external_id: "customer-7", access_role: "owner" })
    expect(shapeOf(measured.trips)).toBe("ss(sss)")
    // 15 before the three reads shared a transaction (five statements, three round trips each).
    expect(measured.roundTrips).toBe(11)
  })

  test("GET /v2/spaces: the page, the roots and the external ids share one transaction", async () => {
    const measured = await measure("/v2/spaces")
    expect(measured.status).toBe(200)
    expect((measured.body as { readonly data: readonly unknown[] }).data).toContainEqual(expect.objectContaining({ id: TREE_SPACE, external_id: "customer-7" }))
    expect(shapeOf(measured.trips)).toBe("ss(sss)")
    expect(measured.roundTrips).toBe(11)
  })

  test("GET /v2/spaces?external_id=: the lookup joins the same transaction", async () => {
    const measured = await measure("/v2/spaces?external_id=customer-7")
    expect(measured.status).toBe(200)
    expect((measured.body as { readonly data: readonly unknown[] }).data).toEqual([expect.objectContaining({ id: TREE_SPACE, external_id: "customer-7" })])
    expect(shapeOf(measured.trips)).toBe("ss(ssss)")
    expect(measured.roundTrips).toBe(12)
  })

  test("a Space the caller cannot see is still one 404, and costs no more than before", async () => {
    const measured = await measure("/v2/spaces/col-does-not-exist")
    expect(measured.status).toBe(404)
    expect(shapeOf(measured.trips)).toBe("ss(s)")
    expect(measured.roundTrips).toBe(9)
  })

  test("POST /v2/retrieval/context: the pack's paths, times and duplicates are read in one transaction", async () => {
    const measured = await measure("/v2/retrieval/context", post({ task: "When does the alpha release ship?" }))
    expect(measured.status).toBe(200)
    const items = (measured.body as { readonly items: readonly { readonly path?: string; readonly modified_at?: string; readonly text: string }[] }).items
    expect(items.length).toBeGreaterThan(0)
    expect(items[0]).toMatchObject({ path: "/notes/alpha.md" })
    expect(items[0]?.modified_at).toMatch(/^\d{4}-\d{2}-\d{2}T/u)
    const statements = statementsOf(measured.trips).filter((sql) => !sql.startsWith("SET mirabase.tenant"))
    // The three reads sit next to each other inside the one transaction of this request. The third is the lookup behind
    // the `duplicate` flag (`recall/entry-duplicates.ts`): one statement per pack, added on purpose.
    const shape = shapeOf(measured.trips)
    expect(shape.match(/\(/gu)).toHaveLength(1)
    expect(shape).toContain("(sss)")
    const opened = measured.trips.findIndex(({ sql }) => sql.startsWith("BEGIN"))
    expect(measured.trips[opened + 1]?.sql).toContain("FROM unnest(n.ancestor_ids)")
    expect(measured.trips[opened + 2]?.sql).toContain("FROM versions AS v JOIN entries AS e")
    expect(measured.trips[opened + 3]?.sql.startsWith(ENTRY_DUPLICATES_MARK)).toBe(true)
    expect(statements).toHaveLength(CONTEXT_STATEMENTS)
    // Four fewer than three per statement: the transaction is 5 round trips where three top-level reads would be 9.
    expect(measured.roundTrips).toBe(CONTEXT_STATEMENTS * 3 - 4)
  })

  test("POST /v2/retrieval/search stays at its count", async () => {
    const measured = await measure("/v2/retrieval/search", post({ query: "alpha release Friday" }))
    expect(measured.status).toBe(200)
    expect((measured.body as { readonly data: readonly { readonly path?: string }[] }).data[0]).toMatchObject({ path: "/notes/alpha.md" })
    const statements = statementsOf(measured.trips).filter((sql) => !sql.startsWith("SET mirabase.tenant"))
    expect(statements).toHaveLength(SEARCH_STATEMENTS)
    // The three closing reads already share a transaction (5 round trips instead of 9).
    expect(measured.roundTrips).toBe(SEARCH_STATEMENTS * 3 - 4)
  })

  test("GET tree and GET file stay at their counts", async () => {
    const tree = await measure(`/v2/spaces/${TREE_SPACE}/tree`)
    expect(tree.status).toBe(200)
    expect(tree.roundTrips).toBe(21)
    const file = await measure(`/v2/spaces/${TREE_SPACE}/files?path=/notes/alpha.md`)
    expect(file.status).toBe(200)
    expect(file.roundTrips).toBe(21)
  })
})

/**
 * Statements of a default `context` call in this fixture (key and principal lookups included). 24: since 2026-11-25
 * standing context (`MIRABASE_CONTEXT_STANDING`) is off by default (one statement fewer) and user directives
 * (`MIRABASE_MEMORY_DIRECTIVES`) default to `apply`, which reads the directives in effect before packing (one more).
 */
const CONTEXT_STATEMENTS = 24
/**
 * Statements of a default `search` call in this fixture. 18: since 2026-11-26 search masks the sentences a forget request
 * covers, like context (`MIRABASE_MEMORY_DIRECTIVES=apply` by default), so it reads the directives in effect (one more).
 */
const SEARCH_STATEMENTS = 18
