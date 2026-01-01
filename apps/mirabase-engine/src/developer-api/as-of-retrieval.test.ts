import { afterEach, beforeEach, describe, expect, test } from "vitest"

import type { AnswerProvider } from "../adapters/llm.js"
import { processUntilIdle } from "../ingest.js"
import { fileUrl, type Json } from "./file-test-support.js"
import { INSIDE_WORD, OUTSIDE_WORD, entryIdOf, openReadWorld, send, type ReadWorld } from "./read-root-test-support.js"
import { failureOf, ok } from "./write-root-test-support.js"

// `as_of` on search, context and answer: only passages of the version each entry had at that moment, from entries that
// existed and were not in the trash then. Fixture in `read-root-test-support.ts` (alice owns the Space, carol has read
// root `/team`); `/team/in.md` holds INSIDE_WORD and `/outside.md` holds OUTSIDE_WORD. The answer model echoes its
// evidence, so a later word in an answer means later text reached the model.

const SEARCH = "/v2/retrieval/search"
const CONTEXT = "/v2/retrieval/context"
const ANSWER = "/v2/retrieval/answer"
const LATER_WORD = "芒果协议"
const REWRITTEN_WORD = "石榴协议"

type Hit = { readonly entry_id: string; readonly version_id: string; readonly text: string; readonly freshness?: string }
type Moment = {
  readonly time: string
  readonly not_searchable: { readonly count: number; readonly capped: boolean; readonly entries: readonly { readonly entry_id: string; readonly version_id: string }[] }
}
type SearchBody = { readonly data: readonly Hit[]; readonly as_of?: Moment; readonly pending_processing?: Json }
type ContextBody = { readonly items: readonly Hit[]; readonly as_of?: Moment; readonly memory_view?: Json; readonly rendered?: { readonly text: string } }
type AnswerBody = { readonly status: string; readonly answer: string; readonly reason?: string; readonly citations: readonly Hit[]; readonly as_of?: Moment }

const echoAnswerer: AnswerProvider = {
  async generateAnswer(_question, contexts) {
    return { kind: "generated", answer: contexts.map((context) => `${context.text} [${context.label ?? ""}]`).join("\n") }
  },
}

let world: ReadWorld

beforeEach(async () => { world = await openReadWorld({ answerer: echoAnswerer }) }, 120_000)
afterEach(async () => { await world.fixture.close() })

async function moment(): Promise<string> {
  const row = (await world.fixture.admin.query<{ readonly at: string }>(
    `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`,
  )).rows[0]
  if (row === undefined) throw new Error("no clock")
  return row.at
}

async function search(query: string, asOf?: string, token = world.admin.token, extra: Json = {}): Promise<SearchBody> {
  return ok<SearchBody>(await send(world, "POST", SEARCH, { query, ...(asOf === undefined ? {} : { as_of: asOf }), ...extra }, token))
}

async function context(task: string, asOf?: string, token = world.admin.token): Promise<ContextBody> {
  return ok<ContextBody>(await send(world, "POST", CONTEXT, { task, tier: "fast", ...(asOf === undefined ? {} : { as_of: asOf }) }, token))
}

async function answer(question: string, asOf?: string, token = world.admin.token): Promise<AnswerBody> {
  return ok<AnswerBody>(await send(world, "POST", ANSWER, { question, tier: "fast", ...(asOf === undefined ? {} : { as_of: asOf }) }, token))
}

/** Entries among the hits. The stub index returns its nearest passages whatever the query, so tests look for an entry. */
function entriesOf(hits: readonly Hit[]): readonly string[] {
  return [...new Set(hits.map((hit) => hit.entry_id))]
}

async function versionOf(path: string): Promise<string> {
  return (await ok<{ latest_version_id: string }>(await world.files.get(path, "&view=meta"))).latest_version_id
}

describe("retrieval at a moment answers only from what was there then", () => {
  test("text written or rewritten later is not returned by search, context or answer, and the entries that changed are named", async () => {
    const inside = await entryIdOf(world, "/team/in.md")
    const outside = await entryIdOf(world, "/outside.md")
    const insideVersion = await versionOf("/team/in.md")
    const outsideVersion = await versionOf("/outside.md")
    const t0 = await moment()
    await world.files.write("/team/later.md", `later ${LATER_WORD}`)
    await world.files.write("/outside.md", `rewritten ${REWRITTEN_WORD}`)
    await processUntilIdle(world.fixture.engine)

    // Now: both later texts are found.
    expect((await search(LATER_WORD)).data.map((hit) => hit.text).join("\n")).toContain(LATER_WORD)
    expect((await search(REWRITTEN_WORD)).data.map((hit) => hit.text).join("\n")).toContain(REWRITTEN_WORD)
    expect((await search(LATER_WORD)).as_of).toBeUndefined()

    for (const word of [LATER_WORD, REWRITTEN_WORD]) {
      // Whatever the stub index proposes, nothing of the later text comes back and every hit is a version of then.
      const found = await search(word, t0)
      expect(JSON.stringify(found), word).not.toContain(word)
      expect(found.data.every((hit) => hit.version_id === insideVersion || hit.entry_id !== inside)).toBe(true)
      expect(entriesOf(found.data)).not.toContain(outside)
      expect(JSON.stringify(await context(word, t0))).not.toContain(word)
      const answered = await answer(word, t0)
      expect(JSON.stringify(answered)).not.toContain(word)
      expect(entriesOf(answered.citations)).not.toContain(outside)
    }

    // An entry unchanged since is found, at the version it had.
    const unchanged = await search(INSIDE_WORD, t0)
    expect(unchanged.data.map((hit) => [hit.entry_id, hit.version_id])).toContainEqual([inside, insideVersion])
    expect(entriesOf(unchanged.data)).not.toContain(outside)
    expect(unchanged.as_of?.time).toBe(new Date(t0).toISOString())
    const pack = await context(INSIDE_WORD, t0)
    expect(pack.items.map((item) => [item.entry_id, item.version_id])).toContainEqual([inside, insideVersion])
    expect(pack.memory_view).toBeUndefined()
    const cited = await answer(INSIDE_WORD, t0)
    expect(cited.status).toBe("answered")
    expect(entriesOf(cited.citations)).toContain(inside)
    expect(cited.answer).not.toContain(REWRITTEN_WORD)
    expect(cited.as_of?.time).toBe(new Date(t0).toISOString())

    // The rewritten entry's old text is not in the index: it is not returned (not even the new text in its place), and
    // the response says which entry is missing and which version to read by id.
    const old = await search(OUTSIDE_WORD, t0)
    expect(entriesOf(old.data)).not.toContain(outside)
    expect(JSON.stringify(old.data)).not.toContain(OUTSIDE_WORD)
    expect(old.as_of?.not_searchable).toEqual({ count: 1, capped: false, entries: [{ entry_id: outside, version_id: outsideVersion }] })
    const read = await send(world, "GET", `/v2/entries/${outside}/content?view=text&as_of=${encodeURIComponent(t0)}`)
    expect((await ok<{ text: string }>(read)).text).toContain(OUTSIDE_WORD)
  })

  test("an entry that was in the trash at the moment contributes nothing, and one still processing now is not read", async () => {
    const inside = await entryIdOf(world, "/team/in.md")
    const t0 = await moment()
    expect((await send(world, "DELETE", fileUrl("/team/in.md"))).status).toBe(200)
    await processUntilIdle(world.fixture.engine)
    const t1 = await moment()
    // In the trash now: nothing at any moment.
    expect(entriesOf((await search(INSIDE_WORD, t0)).data)).not.toContain(inside)
    await ok(await send(world, "POST", `/v2/entries/${inside}/restore`))
    await processUntilIdle(world.fixture.engine)
    const t2 = await moment()

    expect(entriesOf((await search(INSIDE_WORD, t0)).data)).toContain(inside)
    expect(entriesOf((await search(INSIDE_WORD, t1)).data)).not.toContain(inside)
    expect(JSON.stringify(await context(INSIDE_WORD, t1))).not.toContain(INSIDE_WORD)
    expect(JSON.stringify(await answer(INSIDE_WORD, t1))).not.toContain(INSIDE_WORD)
    expect(entriesOf((await search(INSIDE_WORD, t2)).data)).toContain(inside)

    // Written and not yet processed: found now through the fresh buffer, never at an earlier moment.
    await world.files.write("/team/fresh.md", `fresh ${LATER_WORD}`)
    expect((await search(LATER_WORD)).data.map((hit) => hit.freshness)).toContain("pending_index")
    const then = await search(LATER_WORD, t2)
    expect(JSON.stringify(then)).not.toContain(LATER_WORD)
    expect(then.data.map((hit) => hit.freshness).filter((value) => value !== undefined)).toEqual([])
    expect(then.pending_processing).toBeUndefined()
    expect(JSON.stringify(await context(LATER_WORD, t2))).not.toContain(LATER_WORD)
  })
})

describe("permissions are those of now", () => {
  test("a member with a read root finds nothing outside it at any moment, nor is told what changed outside it", async () => {
    const t0 = await moment()
    await world.files.write("/outside.md", `rewritten ${REWRITTEN_WORD}`)
    await processUntilIdle(world.fixture.engine)
    const carol = world.carol.token
    const inside = await entryIdOf(world, "/team/in.md")
    const found = await search(OUTSIDE_WORD, t0, carol)
    expect(JSON.stringify(found)).not.toContain(OUTSIDE_WORD)
    expect(found.as_of?.not_searchable).toEqual({ count: 0, capped: false, entries: [] })
    expect(JSON.stringify(await context(OUTSIDE_WORD, t0, carol))).not.toContain(OUTSIDE_WORD)
    expect(JSON.stringify(await answer(OUTSIDE_WORD, t0, carol))).not.toContain(OUTSIDE_WORD)
    expect(entriesOf((await search(INSIDE_WORD, t0, carol)).data)).toContain(inside)

    // Moved out of her root since: was hers then, is not now.
    await ok(await send(world, "POST", "/v2/spaces/col-default-alice/tree/operations", { operations: [{ op: "move", from: "/team/in.md", to: "/in-moved.md" }] }))
    await processUntilIdle(world.fixture.engine)
    expect(JSON.stringify(await search(INSIDE_WORD, t0, carol))).not.toContain(INSIDE_WORD)
    expect(entriesOf((await search(INSIDE_WORD, t0)).data)).toContain(inside)
  })

  test("a purged entry is found at no moment", async () => {
    const t0 = await moment()
    const outside = await entryIdOf(world, "/outside.md")
    expect((await send(world, "DELETE", fileUrl("/outside.md"))).status).toBe(200)
    expect((await send(world, "POST", `/v2/entries/${outside}/purge`)).status).toBe(202)
    expect(JSON.stringify(await search(OUTSIDE_WORD, t0))).not.toContain(OUTSIDE_WORD)
    await processUntilIdle(world.fixture.engine)
    const after = await search(OUTSIDE_WORD, t0)
    expect(JSON.stringify(after)).not.toContain(OUTSIDE_WORD)
    expect(entriesOf(after.data)).not.toContain(outside)
    expect(after.as_of?.not_searchable.entries).toEqual([])
    expect(JSON.stringify(await answer(OUTSIDE_WORD, t0))).not.toContain(OUTSIDE_WORD)
  })
})

test("a moment out of range or malformed is refused before anything is retrieved", async () => {
  const old = new Date(Date.now() - 91 * 86_400_000).toISOString()
  const future = new Date(Date.now() + 3_600_000).toISOString()
  for (const [route, body] of [[SEARCH, { query: "x" }], [CONTEXT, { task: "x" }], [ANSWER, { question: "x" }]] as const) {
    expect(await failureOf(await send(world, "POST", route, { ...body, as_of: old }))).toMatchObject({ status: 422, code: "as_of_out_of_range", field: "as_of" })
    expect(await failureOf(await send(world, "POST", route, { ...body, as_of: future }))).toMatchObject({ status: 422, code: "as_of_out_of_range" })
    expect(await failureOf(await send(world, "POST", route, { ...body, as_of: "last tuesday" }))).toMatchObject({ status: 422, code: "validation_error", field: "as_of" })
  }
})
