import { afterEach, beforeEach, expect, test } from "vitest"

import { DeveloperContextResponseSchema, type DeveloperContextResponse } from "../cloud-api/resources/developer-retrieval-contract.js"
import { processUntilIdle } from "../ingest.js"
import { renderPrometheus } from "../observability/metrics.js"
import { clearReferenceCentersForTests } from "../recall/applicable-memory-read.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// `memory_for_task` 走真路由、真 Key、真库：没被问到、但这件事用得上的记忆。嵌入用测试默认的
// 哈希词袋（`createHashEmbedder`）：一条记忆的线索与任务共享的词越多，余弦越高，所以“订餐厅”的线索会碰上“订周五的
// 泰国餐厅”，而记忆正文“对花生严重过敏”与任务一个词都不共享，只能经由线索被选中。

const CONTEXT = "/v2/retrieval/context"
const DINNER = "Book a table at a Thai restaurant for Friday"
const ALLERGY = "Severely allergic to peanuts"

let fixture: ApiKeyFixture | undefined
let admin: SeededApiKey

async function start(env: Readonly<Record<string, string>> = {}): Promise<ApiKeyFixture> {
  const opened = await createApiKeyFixture({
    engineEnv: { ...FILE_ENV, ...env }, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  })
  fixture = opened
  admin = await opened.seedKey({ principalId: "principal-alice" })
  return opened
}

beforeEach(() => {
  // The reference center is kept per model and process; each case starts without it.
  clearReferenceCentersForTests()
})

afterEach(async () => {
  await fixture?.close()
  fixture = undefined
})

function post(opened: ApiKeyFixture, path: string, body: unknown): Promise<Response> {
  return Promise.resolve(opened.appWithEnv(FILE_ENV).request(path, { method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify(body) }))
}

async function remember(opened: ApiKeyFixture, body: Readonly<Record<string, unknown>>): Promise<{ readonly id: string; readonly entry_id?: string }> {
  const response = await post(opened, "/v2/memories", body)
  expect(response.status, await response.clone().text()).toBe(201)
  return await response.json() as { id: string; entry_id?: string }
}

async function context(opened: ApiKeyFixture, body: Readonly<Record<string, unknown>>): Promise<DeveloperContextResponse> {
  const response = await post(opened, CONTEXT, { render: "json", purpose: "task", ...body })
  expect(response.status, await response.clone().text()).toBe(200)
  return DeveloperContextResponseSchema.parse(await response.json())
}

const taskTexts = (result: DeveloperContextResponse): readonly string[] => (result.memory_for_task?.sections ?? []).map((section) => section.text)

test("a memory that applies comes unasked, by its cues; not for an unrelated task, and a sensitive one not for a task sent to someone else", async () => {
  const opened = await start()
  const allergy = await remember(opened, { scope: "account", kind: "fact", text: ALLERGY, applies_when: ["book a restaurant", "order food delivery"] })
  await processUntilIdle(opened.engine)

  const dinner = await context(opened, { task: DINNER })
  expect(dinner.memory_for_task?.sections.map((section) => [section.source, section.text, section.source_ref.memory_id])).toEqual([["account", ALLERGY, allergy.id]])
  // Sensitive: never in the task-independent view, only where it applies.
  expect((dinner.memory_view?.sections ?? []).map((section) => section.text)).not.toContain(ALLERGY)
  expect(dinner.route.rules_fired).toContain("memory:for_task:1")
  expect(dinner.route.rules_fired).not.toContain("memory:for_task:lexical_only")

  expect(taskTexts(await context(opened, { task: "Summarize this article about compilers" }))).toEqual([])
  expect(taskTexts(await context(opened, { task: "Send Anna a message: book a restaurant for Friday" }))).toEqual([])

  // The default compact text lists it under its own heading with its own labels.
  const compact = await post(opened, CONTEXT, { task: DINNER, purpose: "task" })
  expect(compact.status).toBe(200)
  const text = DeveloperContextResponseSchema.parse(await compact.json()).rendered?.text ?? ""
  expect(text).toContain("Memory for this task:")
  expect(text).toMatch(/\[t1\][^\n]*Severely allergic to peanuts/u)
})

test("commitments are offered for the task; a memory already in the view is not given twice, sent now or held by the caller", async () => {
  const opened = await start()
  const promise = await remember(opened, { scope: "account", kind: "commitment", text: "Promised Lea the quarterly slides by Friday", applies_when: ["plan my week"] })
  const seats = await remember(opened, {
    scope: "project", space_id: TREE_SPACE, kind: "preference", text: "Prefers window seats at restaurants", applies_when: ["book a restaurant"],
  })
  await processUntilIdle(opened.engine)

  const week = await context(opened, { task: "Plan my week" })
  expect(week.memory_for_task?.sections.map((section) => section.source_ref.memory_id)).toEqual([promise.id])

  const dinner = await context(opened, { task: "Book a restaurant for Friday" })
  expect((dinner.memory_view?.sections ?? []).map((section) => section.source_ref.entry_id)).toContain(seats.id)
  expect((dinner.memory_for_task?.sections ?? []).map((section) => section.source_ref.entry_id)).not.toContain(seats.id)
  // Nor as a knowledge item: it is a memory the caller has.
  expect(dinner.items.filter((item) => item.entry_id === seats.id)).toEqual([])

  const held = await context(opened, { task: "Book a restaurant for Friday", have_memory_etag: dinner.memory_view_etag })
  expect(held.memory_view).toBeUndefined()
  expect((held.memory_for_task?.sections ?? []).map((section) => section.source_ref.entry_id)).not.toContain(seats.id)
})

test("fast calls no model: words only, and the rules say so", async () => {
  const opened = await start()
  await remember(opened, { scope: "account", kind: "fact", text: ALLERGY, applies_when: ["book a restaurant"] })
  await processUntilIdle(opened.engine)
  const fast = await context(opened, { task: DINNER, tier: "fast" })
  expect(fast.memory_for_task).toBeUndefined()
  expect(fast.route.rules_fired).toContain("memory:for_task:lexical_only")
})

test("MIRABASE_CONTEXT_TASK_MEMORY=off: no block and no rule", async () => {
  const opened = await start({ MIRABASE_CONTEXT_TASK_MEMORY: "off" })
  await remember(opened, { scope: "account", kind: "fact", text: ALLERGY, applies_when: ["book a restaurant"] })
  await processUntilIdle(opened.engine)
  const dinner = await context(opened, { task: DINNER })
  expect(dinner.memory_for_task).toBeUndefined()
  expect(dinner.route.rules_fired.filter((rule) => rule.startsWith("memory:for_task"))).toEqual([])
})

test("a task memory gone while the pack is built: the service builds it again without it, not a 409", async () => {
  const opened = await start()
  const promise = await remember(opened, { scope: "account", kind: "commitment", text: "Promised Lea the quarterly slides by Friday", applies_when: ["plan my week"] })
  await processUntilIdle(opened.engine)
  expect(promise.entry_id).toBeDefined()
  // The trace is written after packing and before the final check: the first write deletes the memory's evidence entry,
  // the second finds it deleted and changes nothing.
  await opened.admin.query(`
    CREATE FUNCTION test_drop_task_memory() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      UPDATE entries SET deleted = TRUE WHERE id = '${promise.entry_id ?? ""}' AND deleted = FALSE;
      RETURN NEW;
    END $$`)
  await opened.admin.query("CREATE TRIGGER test_drop_task_memory BEFORE INSERT ON recall_traces FOR EACH ROW EXECUTE FUNCTION test_drop_task_memory()")

  const week = await context(opened, { task: "Plan my week" })
  expect(week.memory_for_task).toBeUndefined()
  const traces = await opened.admin.query<{ id: string }>("SELECT id FROM recall_traces WHERE mode = 'context'")
  expect(traces.rows.map((row) => row.id)).toEqual([week.pack_id])
  expect(renderPrometheus()).toMatch(/^mirabase_context_evidence_redos_total\{outcome="recovered"\} [1-9]/mu)
})
