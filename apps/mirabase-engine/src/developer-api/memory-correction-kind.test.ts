import { afterEach, describe, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// - correcting a `profile` memory produced kind `decision` (reproduced twice), and the history was said not to be
//   listable under `?status=superseded`;
// - the forget half: a hypothesis that "forget my salary" (keyword `salary`) cannot match a memory whose
//   statement the distiller wrote in Chinese ("用户的月薪是 48k"). Matching (`covers` in
//   `consolidation/directive-retirement.ts`) reads the statement and the verbatim quotes, and the quote is in the
//   language the user spoke, so it does match: pinned here.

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

const SALARY = "用户的月薪是 48k。"
const EDITOR = "Lin uses Neovim."

/** A model that answers in Chinese for an English conversation, as production did before the fix. */
const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    const event = promptEvent(prompt)
    const typed = (name: string, object: string) => ({
      predicate: { name, subject: "user", object, cardinality: "single" },
      polarity: "positive", modality: "stated", explicitness: "explicit",
    })
    const facts: Json[] = []
    if (event.text.includes("My salary is 48k per month")) {
      facts.push({ id: "pay", kind: "profile", statement: SALARY, ...typed("salary", "48k"), sources: [{ rawEventId: event.id, quote: "My salary is 48k per month" }] })
    }
    if (event.text.includes("I use Neovim")) {
      facts.push({ id: "editor", kind: "profile", statement: EDITOR, ...typed("uses_editor", "Neovim"), sources: [{ rawEventId: event.id, quote: "I use Neovim" }] })
    }
    for (const line of event.text.split("\n")) {
      const stamp = STAMP.exec(line)
      if (stamp === null || !line.includes("forget what I said about my salary")) continue
      const [, y, mo, d, h, mi] = stamp
      facts.push({
        id: "forget_pay", kind: "directive", statement: "用户要求忘掉自己的薪资。",
        validFrom: `${String(y)}-${String(mo)}-${String(d)}T${String(h)}:${String(mi)}:00Z`,
        ...typed("forget", "salary"), sources: [{ rawEventId: event.id, quote: "forget what I said about my salary" }],
      })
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

async function open(): Promise<Opened> {
  const fixture = await createApiKeyFixture({
    engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { distiller },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  opened = { fixture, app: fixture.appWithEnv(ENV), admin: await fixture.seedKey({ principalId: "principal-alice" }) }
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

async function talk(o: Opened, session: string, day: number, text: string): Promise<void> {
  await send(o, "POST", `/v2/spaces/${TREE_SPACE}/ingest`, {
    kind: "conversation", session_id: session, messages: [
      { role: "user", content: text, timestamp: at(day) },
      { role: "assistant", content: "Noted.", timestamp: at(day, 1) },
    ],
  })
}

type Memory = { readonly id: string; readonly kind: string; readonly text: string; readonly status: string; readonly supersedes?: string }

async function memories(o: Opened, query = ""): Promise<readonly Memory[]> {
  return (await send(o, "GET", `/v2/memories?space_id=${TREE_SPACE}&limit=100${query}`))["data"] as unknown as readonly Memory[]
}

async function factId(o: Opened, statement: string): Promise<string> {
  const row = (await o.fixture.admin.query<{ id: string }>("SELECT id FROM facts WHERE statement = $1", [statement])).rows[0]
  expect(row, statement).toBeDefined()
  return row?.id ?? ""
}

describe("correcting a memory", () => {
  test("keeps its kind, and the corrected version is listed under status=superseded", async () => {
    const o = await open()
    await talk(o, "s-1", 1, "I use Neovim for everything.")
    const editor = await factId(o, EDITOR)
    const corrected = await send(o, "POST", `/v2/memories/${encodeURIComponent(editor)}/correct`, { text: "Lin uses Helix." })
    expect(corrected).toMatchObject({ kind: "profile", supersedes: editor, text: "Lin uses Helix." })
    const replacement = corrected["id"] as string
    expect(await send(o, "GET", `/v2/memories/${encodeURIComponent(replacement)}`)).toMatchObject({ kind: "profile" })
    expect((await memories(o)).find((memory) => memory.id === replacement)).toMatchObject({ kind: "profile", status: "confirmed" })
    expect((await memories(o, "&status=superseded")).map((memory) => [memory.id, memory.kind, memory.text])).toEqual([[editor, "profile", EDITOR]])

    // Correcting the correction keeps the kind too, and the first correction becomes history.
    const again = await send(o, "POST", `/v2/memories/${encodeURIComponent(replacement)}/correct`, { text: "Lin uses Zed." })
    expect(again).toMatchObject({ kind: "profile", supersedes: replacement })
    const history = await memories(o, "&status=superseded")
    expect(history.map((memory) => memory.id).sort()).toEqual([editor, replacement].sort())
    expect(history.every((memory) => memory.kind === "profile")).toBe(true)

    // Undo restores the earlier correction with its kind.
    await send(o, "POST", `/v2/memories/${encodeURIComponent(again["id"] as string)}/undo`)
    expect((await memories(o)).find((memory) => memory.id === replacement)).toMatchObject({ kind: "profile", status: "confirmed" })
  }, 120_000)

  test("a kind the closed set holds is stored as it is", async () => {
    const o = await open()
    await talk(o, "s-1", 1, "I use Neovim for everything.")
    const editor = await factId(o, EDITOR)
    await o.fixture.admin.query("UPDATE facts SET kind = 'preference' WHERE id = $1", [editor])
    const corrected = await send(o, "POST", `/v2/memories/${encodeURIComponent(editor)}/correct`, { text: "Lin prefers Helix." })
    expect(corrected).toMatchObject({ kind: "preference" })
    const rows = await o.fixture.admin.query<{ memory_kind: string }>("SELECT memory_kind FROM entries WHERE id = $1", [corrected["id"]])
    expect(rows.rows).toEqual([{ memory_kind: "preference" }])
  }, 120_000)
})

describe("a request to forget, against a statement in another language", () => {
  test("keyword `salary` covers a Chinese statement through its English quote", async () => {
    const o = await open()
    await talk(o, "s-1", 1, "My salary is 48k per month. I use Neovim.")
    const pay = await factId(o, SALARY)
    expect((await memories(o)).map((memory) => memory.id)).toContain(pay)
    await talk(o, "s-2", 5, "Please forget what I said about my salary.")
    expect((await memories(o)).map((memory) => memory.id)).not.toContain(pay)
    expect(await memories(o, "&q=48k")).toEqual([])
    expect((await memories(o)).map((memory) => memory.text)).toContain(EDITOR)
    const requests = (await send(o, "GET", `/v2/forget-requests?space_id=${TREE_SPACE}`))["data"] as readonly { keywords: readonly string[]; memories: readonly { id: string }[] }[]
    expect(requests.find((request) => request.keywords[0] === "salary")?.memories.map((memory) => memory.id)).toEqual([pay])
  }, 120_000)
})
