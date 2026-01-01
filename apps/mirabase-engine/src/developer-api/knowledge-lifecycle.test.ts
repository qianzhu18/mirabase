import { afterEach, describe, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// The knowledge reads follow what happens to their sources: a
// document in the trash, a forgotten fact, a memory that is not a document, and parameters the reads do not take. The
// reads add no rule of their own for any of these: they start from `entryVisibility` and `visibleFactRowsSql`. These
// tests pin that the reuse holds, with no window in which a count or a text outlives its source.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
  MIRABASE_KNOWLEDGE_MAP: "on",
}
const SPACE = `/v2/spaces/${TREE_SPACE}`
const MAP = `${SPACE}/knowledge?view=full&budget_tokens=4000`
const ITEMS = `${SPACE}/knowledge/items`
const INDEX = `${SPACE}/files?path=${encodeURIComponent("/.mirabase/knowledge/INDEX.md")}`

/** One fact per line that ends with a full stop and carries a digit or a weekday, quoted verbatim. */
const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    const event = promptEvent(prompt)
    const lines = event.text.split(/\r?\n/u).map((line) => line.trim()).filter((line) => /^(?:The|Deploys|Releases) .*\.$/u.test(line))
    const memoryFacts = lines.map((line, index) => ({
      id: `f${String(index)}`, kind: "decision", statement: line.replace(/\.$/u, ""), polarity: "positive", modality: "stated",
      explicitness: "explicit", sources: [{ rawEventId: event.id, quote: line.replace(/\.$/u, "") }],
    }))
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) })
  },
}

type Json = Record<string, unknown>
type Opened = { readonly fixture: ApiKeyFixture; readonly app: ApiKeyFixture["app"]; readonly admin: SeededApiKey }
type Fact = { readonly id: string; readonly memory_id: string; readonly text: string }
type KnowledgeMap = {
  readonly map_id: string
  readonly sources: { readonly files: number; readonly independent: number; readonly folders: readonly { readonly path: string }[] }
  readonly facts: { readonly count: number }
  readonly tables: { readonly count: number }
}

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

function send(at: Opened, method: string, route: string, body?: unknown): Promise<Response> {
  return Promise.resolve(at.app.request(route, { method, headers: keyHeaders(at.admin.token), ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
}

async function ok<T = Json>(response: Response): Promise<T> {
  expect(response.status, await response.clone().text()).toBeLessThan(300)
  return await response.json() as T
}

async function write(at: Opened, path: string, text: string, type = "text/markdown", query = ""): Promise<string> {
  const response = await at.app.request(`${SPACE}/files?path=${encodeURIComponent(path)}${query}`, {
    method: "PUT", headers: keyHeaders(at.admin.token, { "content-type": type }), body: text,
  })
  expect(response.status, await response.clone().text()).toBeLessThan(300)
  await processUntilIdle(at.fixture.engine)
  return (await response.json() as { entry: { id: string } }).entry.id
}

const DEPLOY = "Deploys run on Tuesdays"
const TTL = "The cart cache TTL is 300 seconds"

async function seed(at: Opened): Promise<{ readonly cache: string; readonly deploy: string; readonly orders: string }> {
  return {
    cache: await write(at, "/design/cache.md", `# Cache design\n\n${TTL}.\n`),
    deploy: await write(at, "/runbooks/deploy.md", `# Deploys\n\n${DEPLOY}.\n`),
    orders: await write(at, "/sales/orders.csv", "date,region,units\n2026-10-01,north,10\n2026-10-02,south,5\n", "text/csv"),
  }
}

async function factTexts(at: Opened): Promise<readonly string[]> {
  return (await ok<{ data: Fact[] }>(await send(at, "GET", `${ITEMS}?limit=50`))).data.map((fact) => fact.text).toSorted()
}

async function factNamed(at: Opened, text: string): Promise<Fact> {
  const found = (await ok<{ data: Fact[] }>(await send(at, "GET", `${ITEMS}?limit=50`))).data.find((fact) => fact.text === text)
  if (found === undefined) throw new Error(`no fact: ${text}`)
  return found
}

describe("the knowledge reads follow their sources", () => {
  test("a document in the trash leaves the map, the items, INDEX.md and the item reads at once; restoring brings it back", async () => {
    const at = await open()
    const ids = await seed(at)
    const before = await ok<KnowledgeMap>(await send(at, "GET", MAP))
    expect(before.sources.files).toBe(3)
    expect(before.facts.count).toBe(2)
    expect(before.tables.count).toBe(1)
    const deploy = await factNamed(at, DEPLOY)
    const table = (await ok<{ data: { id: string }[] }>(await send(at, "GET", `${ITEMS}?type=table`))).data[0]?.id ?? ""

    // No worker runs between the delete and the reads: nothing may depend on the cleanup job having run.
    expect((await send(at, "DELETE", `${SPACE}/files?path=${encodeURIComponent("/runbooks/deploy.md")}`)).status).toBeLessThan(300)
    expect((await send(at, "DELETE", `${SPACE}/files?path=${encodeURIComponent("/sales/orders.csv")}`)).status).toBeLessThan(300)
    const check = async (): Promise<void> => {
      const map = await ok<KnowledgeMap>(await send(at, "GET", MAP))
      expect(map.sources).toMatchObject({ files: 1, independent: 1 })
      expect(map.sources.folders.map((folder) => folder.path)).toEqual(["/design"])
      expect(map.facts.count).toBe(1)
      expect(map.tables.count).toBe(0)
      expect(map.map_id).not.toBe(before.map_id)
      expect(await factTexts(at)).toEqual([TTL])
      expect((await ok<{ data: unknown[] }>(await send(at, "GET", `${ITEMS}?type=table`))).data).toEqual([])
      expect((await ok<{ data: unknown[] }>(await send(at, "GET", `${ITEMS}?q=Tuesdays`))).data).toEqual([])
      expect((await send(at, "GET", `/v2/knowledge/items/${encodeURIComponent(deploy.id)}?view=evidence`)).status).toBe(404)
      expect((await send(at, "GET", `/v2/knowledge/items/${encodeURIComponent(table)}`)).status).toBe(404)
      expect((await send(at, "POST", `${SPACE}/knowledge/tables/${ids.orders}/aggregate`, { op: "count" })).status).toBe(404)
      const index = await (await send(at, "GET", INDEX)).text()
      expect(index).not.toMatch(/runbooks|orders\.csv|sales/u)
      expect(index).toContain("/design")
    }
    await check()
    // The same after the cleanup job has suspended the facts of the deleted documents.
    await processUntilIdle(at.fixture.engine)
    await check()

    await ok(await send(at, "POST", `/v2/entries/${ids.deploy}/restore`, {}))
    await processUntilIdle(at.fixture.engine)
    const after = await ok<KnowledgeMap>(await send(at, "GET", MAP))
    expect(after.sources.files).toBe(2)
    expect(after.facts.count).toBe(2)
    expect(await factTexts(at)).toEqual([DEPLOY, TTL].toSorted())
  })

  test("a forgotten fact leaves the items and the count, and its item id is 404; the document stays a source", async () => {
    const at = await open()
    await seed(at)
    const deploy = await factNamed(at, DEPLOY)
    for (const mode of ["forget", "erase"] as const) {
      const target = mode === "forget" ? deploy : await factNamed(at, TTL)
      expect((await send(at, "DELETE", `/v2/memories/${encodeURIComponent(target.memory_id)}?mode=${mode}`)).status).toBeLessThan(300)
      expect(await factTexts(at)).not.toContain(target.text)
      expect((await send(at, "GET", `/v2/knowledge/items/${encodeURIComponent(target.id)}`)).status).toBe(404)
      expect((await send(at, "GET", `/v2/knowledge/items/${encodeURIComponent(target.id)}?view=evidence`)).status).toBe(404)
    }
    const map = await ok<KnowledgeMap>(await send(at, "GET", MAP))
    expect(map.facts.count).toBe(0)
    expect(map.sources.files).toBe(3)
  })

  test("only documents: a written memory and a conversation are neither sources nor fact items", async () => {
    const at = await open()
    await seed(at)
    const before = await ok<KnowledgeMap>(await send(at, "GET", MAP))
    await ok(await send(at, "POST", "/v2/memories", { kind: "decision", text: "The team budget is 7000321 dollars", scope: "project", space_id: TREE_SPACE }))
    await ok(await send(at, "POST", `${SPACE}/ingest`, {
      kind: "conversation", session_id: "s-knowledge", messages: [{ role: "user", content: "The launch code is 8000432.\n" }, { role: "assistant", content: "Noted." }],
    }))
    await processUntilIdle(at.fixture.engine)
    const after = await ok<KnowledgeMap>(await send(at, "GET", MAP))
    expect({ sources: after.sources, facts: after.facts, tables: after.tables }).toEqual({ sources: before.sources, facts: before.facts, tables: before.tables })
    expect(await factTexts(at)).toEqual([DEPLOY, TTL].toSorted())
    for (const route of [MAP, `${ITEMS}?limit=50`, `${ITEMS}?type=attention&limit=50`, `${ITEMS}?q=7000321`, `${ITEMS}?q=8000432`, INDEX]) {
      expect(await (await send(at, "GET", route)).text(), route).not.toMatch(/7000321|8000432/u)
    }
    // They are memories, and `origin` says which kind: nothing is lost, it is only not knowledge.
    const memories = await ok<{ data: { text: string; origin: string }[] }>(await send(at, "GET", `/v2/memories?space_id=${TREE_SPACE}`))
    expect(memories.data.find((memory) => memory.text.includes("7000321"))?.origin).toBe("direct")
    const fromConversation = memories.data.find((memory) => memory.text.includes("8000432"))
    if (fromConversation !== undefined) expect(fromConversation.origin).toBe("conversation")
    expect(new Set(memories.data.filter((memory) => memory.text === DEPLOY || memory.text === TTL).map((memory) => memory.origin))).toEqual(new Set(["document"]))
  })

  test("task records are system files: a record at any depth is not a source, a table, a fact or an attention item; other files beside it are", async () => {
    const at = await open()
    await seed(at)
    const before = await ok<KnowledgeMap>(await send(at, "GET", MAP))
    const texts = await factTexts(at)
    // Records by the one shared rule: the record's layout, `.mirabase/tasks/<yyyy-mm>/task_<24 hex>.md`,
    // and excluded from memory, which a record gets when its bytes declare one. A member with a write root has its
    // records under `<root>/.mirabase/tasks/<month>/`; the name keys fold case.
    const hidden = [
      await write(at, "/team/.mirabase/tasks/2026-12/task_0123456789abcdef09000417.md", "# Task\n\nThe hidden step count is 9000417.\n", "text/markdown", "&memory_exclude=true"),
      await write(at, "/team/sub/.MiraBase/Tasks/2026-12/Task_0123456789ABCDEF09000418.md", "# Task\n\nThe hidden retry count is 9000418.\n", "text/markdown", "&memory_exclude=true"),
    ]
    await processUntilIdle(at.fixture.engine)
    const after = await ok<KnowledgeMap>(await send(at, "GET", MAP))
    expect({ sources: after.sources, facts: after.facts, tables: after.tables }).toEqual({ sources: before.sources, facts: before.facts, tables: before.tables })
    expect(after.map_id).toBe(before.map_id)
    expect(await factTexts(at)).toEqual(texts)
    for (const route of [MAP, `${ITEMS}?limit=50`, `${ITEMS}?type=table&limit=50`, `${ITEMS}?type=attention&limit=50`, `${ITEMS}?q=9000417`, `${ITEMS}?q=hidden`, INDEX]) {
      expect(await (await send(at, "GET", route)).text(), route).not.toMatch(/900041[78]|task_|\/team/iu)
    }
    expect((await send(at, "GET", `/v2/knowledge/items/${encodeURIComponent(`attention:not_extracted:${hidden[0] ?? ""}`)}`)).status).toBe(404)
    // They are still files: listed in the tree and readable as files.
    expect((await send(at, "GET", `${SPACE}/files?path=${encodeURIComponent("/team/.mirabase/tasks/2026-12/task_0123456789abcdef09000417.md")}`)).status).toBe(200)

    // Not records, so ordinary sources, as they are in the context pack: another name in a task directory, a table, the
    // record's layout without the exclusion, and look-alike directories.
    await write(at, "/team/.mirabase/tasks/2026-12/notes.md", "# Note\n\nThe synced note count is 7000551.\n")
    await write(at, "/team/.mirabase/tasks/2026-12/steps_9000419.csv", "step,exit\n1,9000419\n2,0\n", "text/csv")
    await write(at, "/team/.mirabase/tasks/2026-11/task_0123456789abcdef07000552.md", "# Task\n\nThe distilled record count is 7000552.\n")
    await write(at, "/team/.mirabase/taskss/note.md", "# Note\n\nThe look-alike count is 7000555.\n")
    await write(at, "/team/tasks/.mirabase/note.md", "# Note\n\nThe reversed count is 7000556.\n")
    const widened = await ok<KnowledgeMap>(await send(at, "GET", MAP))
    expect(widened.sources.files).toBe(before.sources.files + 5)
    expect(widened.tables.count).toBe(before.tables.count + 1)
    expect(await factTexts(at)).toEqual([...texts, "The distilled record count is 7000552", "The look-alike count is 7000555", "The reversed count is 7000556", "The synced note count is 7000551"].toSorted())
  })

  test("parameters the reads do not take are refused: branch, snapshot, as_of and unknown names are 422", async () => {
    const at = await open()
    const ids = await seed(at)
    const fact = await factNamed(at, TTL)
    for (const extra of ["branch=main", "snapshot=snp_1", "as_of=2026-11-01T00:00:00Z", "nope=1"]) {
      for (const route of [`${SPACE}/knowledge`, ITEMS, `/v2/knowledge/items/${encodeURIComponent(fact.id)}`]) {
        const response = await send(at, "GET", `${route}?${extra}`)
        expect(response.status, `${route}?${extra}`).toBe(422)
        expect((await response.json() as { error: { code: string } }).error.code).toBe("validation_error")
      }
    }
    // The aggregate takes a strict body.
    expect((await send(at, "POST", `${SPACE}/knowledge/tables/${ids.orders}/aggregate`, { op: "count", branch: "main" })).status).toBe(422)
    expect((await send(at, "GET", `${ITEMS}?limit=0`)).status).toBe(422)
    expect((await send(at, "GET", `${ITEMS}?limit=51`)).status).toBe(422)
    expect((await send(at, "GET", `${ITEMS}?budget_tokens=8001`)).status).toBe(422)
    expect((await send(at, "GET", `${SPACE}/knowledge?budget_tokens=4001`)).status).toBe(422)
    expect((await send(at, "GET", `${ITEMS}?cursor=kc1.5.000000000000`)).status).toBe(422)
  })
})
