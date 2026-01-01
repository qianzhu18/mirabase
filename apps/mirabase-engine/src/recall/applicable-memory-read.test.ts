import { expect, test, vi } from "vitest"

import { PrincipalIdSchema, TenantIdSchema, type AuthContext } from "../access/auth/model.js"
import { MemoryContextSectionSchema } from "../contracts/memory-context-contract.js"
import type { Engine } from "../engine.js"
import { clearReferenceCentersForTests, taskMemoriesOf, taskMemoriesStillHeld } from "./applicable-memory-read.js"
import type { MemoryFusionItem } from "./memory-fusion.js"
import type { VisibleMemories, VisibleMemory } from "./memory-fusion-read.js"

// What the task-memory read offers on top of the view's authorization (`applicable-memory-read.ts`). Without a task
// vector only the lexical channel runs, which needs nothing from the engine: most cases never reach it, and the ones
// about the reference center stub only the embedder.
const engine = {} as unknown as Engine

const NOW = Date.parse("2026-12-06T12:00:00.000Z")
const PAST = "2026-11-01T00:00:00.000Z"

const owner: AuthContext = {
  principal_id: PrincipalIdSchema.parse("owner"), tenant_id: TenantIdSchema.parse("tenant"),
  roles: ["member"], entitlements: [], capabilities: ["knowledge:read"],
}
const delegated: AuthContext = {
  ...owner,
  delegation: { marker: "v1", grant_id: "grant", grant_version: 1, actions: ["recall"], space_ids: ["space"], jti: "jti", client_id: "client" },
}

/** Five rare words: in a handful of memories their IDF clears the lexical floor on their own. */
const TASK = "zebrafish quokka narwhal walrus osprey"
const MATCHING = "zebrafish quokka narwhal walrus osprey notes"

function memory(id: string, text: string, item: Partial<MemoryFusionItem> = {}): VisibleMemory {
  return {
    item: {
      source: "account", kind: "fact", text, confidence: 1, status: "active", pinned: false, sensitive: false, superseded: false,
      source_ref: { memory_id: id, entry_id: `ent-${id}`, recorded_at: PAST, valid_from: PAST },
      ...item,
    },
    vectorVersionId: null,
  }
}

// Space memories, so a delegated caller has them too; enough that a few copies of the matching text (replaced or expired
// ones still count towards the IDF) leave the five words rare.
const fillers = Array.from({ length: 20 }, (_, index) => memory(`filler${String(index)}`, `unrelated line ${String(index)}`, {
  source: "project", kind: "decision",
  source_ref: { entry_id: `ent-filler${String(index)}`, version_id: `ver-filler${String(index)}`, space_id: "space", recorded_at: PAST, valid_from: PAST },
}))

function visible(...memories: readonly VisibleMemory[]): VisibleMemories {
  return { memories: [...memories, ...fillers], observedAt: NOW }
}

async function picked(auth: AuthContext, memories: VisibleMemories): Promise<readonly string[]> {
  const read = await taskMemoriesOf(engine, auth, { task: TASK, visible: memories })
  return read.sections.map((section) => section.source_ref.memory_id ?? section.source_ref.entry_id ?? "")
}

const projectMemory = memory("project", MATCHING, {
  source: "project", kind: "decision", source_ref: { entry_id: "ent-project", version_id: "ver-project", space_id: "space", recorded_at: PAST, valid_from: PAST },
})

test("a delegated agent gets the Space's memories, never the person's account memories", async () => {
  const memories = visible(memory("account", MATCHING), projectMemory)
  expect(await picked(owner, memories)).toEqual(["account", "ent-project"])
  expect(await picked(delegated, memories)).toEqual(["ent-project"])
})

test("only confirmed memories in effect: not candidates, usage signals, meta kinds, replaced, expired or not yet valid", async () => {
  const excluded = [
    memory("candidate", MATCHING, { status: "candidate" }),
    memory("usage", MATCHING, { source: "usage", status: "candidate" }),
    memory("ask-less", MATCHING, { kind: "ask_less" }),
    memory("pin", MATCHING, { kind: "first_screen_pin" }),
    memory("replaced", MATCHING, { superseded: true }),
    memory("expired", MATCHING, { valid_until: "2026-12-01T00:00:00.000Z" }),
    memory("later", MATCHING, { source_ref: { memory_id: "later", recorded_at: PAST, valid_from: "2027-01-01T00:00:00.000Z" } }),
  ]
  expect(await picked(owner, visible(...excluded))).toEqual([])
  expect(await picked(owner, visible(...excluded, memory("kept", MATCHING)))).toEqual(["kept"])
})

test("one section per memory, in the view's shape", async () => {
  // An account memory is listed once per claim it is held under.
  const read = await taskMemoriesOf(engine, owner, { task: TASK, visible: visible(memory("twice", MATCHING), memory("twice", MATCHING)) })
  expect(read.sections).toHaveLength(1)
  expect(() => MemoryContextSectionSchema.parse(read.sections[0])).not.toThrow()
})

test("without a task vector the read says it chose on words only, when there was anything to choose from", async () => {
  expect((await taskMemoriesOf(engine, owner, { task: TASK, visible: visible(memory("a", MATCHING)) })).lexicalOnly).toBe(true)
  expect((await taskMemoriesOf(engine, owner, { task: TASK, visible: { memories: [], observedAt: NOW } })).lexicalOnly).toBe(false)
})

test("a request waits for the reference center no longer than its signal, then chooses on words only", async () => {
  clearReferenceCentersForTests()
  let asked = 0
  const slow = { embedder: { model: "slow-model", dimensions: 3, embed: async () => { asked += 1; return await new Promise<never>(() => undefined) } } } as unknown as Engine
  const started = Date.now()
  const read = await taskMemoriesOf(slow, owner, { task: TASK, visible: visible(memory("a", MATCHING)), taskVector: [1, 0, 0], signal: AbortSignal.timeout(20) })
  expect(Date.now() - started).toBeLessThan(1_000)
  expect(read).toMatchObject({ lexicalOnly: true })
  expect(read.sections.map((section) => section.source_ref.memory_id)).toEqual(["a"])
  // The embedding goes on for the requests after it: it is asked once.
  await taskMemoriesOf(slow, owner, { task: TASK, visible: visible(memory("a", MATCHING)), taskVector: [1, 0, 0], signal: AbortSignal.timeout(20) })
  expect(asked).toBe(1)
  clearReferenceCentersForTests()
})

test("a request that finds the reference center still being embedded does not wait for it", async () => {
  clearReferenceCentersForTests()
  const hanging = { embedder: { model: "hanging-model", dimensions: 3, embed: async () => await new Promise<never>(() => undefined) } } as unknown as Engine
  await taskMemoriesOf(hanging, owner, { task: TASK, visible: visible(memory("a", MATCHING)), taskVector: [1, 0, 0], signal: AbortSignal.timeout(20) })
  // Without a signal of its own it would wait `CENTER_WAIT_MS` (2 s) had it started the embedding.
  const started = Date.now()
  const read = await taskMemoriesOf(hanging, owner, { task: TASK, visible: visible(memory("a", MATCHING)), taskVector: [1, 0, 0] })
  expect(Date.now() - started).toBeLessThan(500)
  expect(read.lexicalOnly).toBe(true)
  clearReferenceCentersForTests()
})

test("a failed reference center is asked for again after a minute, and the one that arrives serves the requests after it", async () => {
  clearReferenceCentersForTests()
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  try {
    let asked = 0
    const flaky = {
      embedder: {
        model: "flaky-model", dimensions: 3,
        embed: async (texts: readonly string[]) => {
          asked += 1
          if (asked === 1) throw new Error("provider down")
          return texts.map((_text, index) => [1, index % 2, 0])
        },
      },
    } as unknown as Engine
    // Text-only memories without a stored vector: the dense channel runs without reading any vector rows.
    const read = async () => await taskMemoriesOf(flaky, owner, { task: TASK, visible: visible(memory("a", MATCHING)), taskVector: [1, 0, 0] })
    expect((await read()).lexicalOnly).toBe(true)
    expect((await read()).lexicalOnly).toBe(true)
    expect(asked).toBe(1)
    vi.advanceTimersByTime(60_000)
    expect((await read()).lexicalOnly).toBe(false)
    expect((await read()).lexicalOnly).toBe(false)
    expect(asked).toBe(2)
  } finally {
    vi.useRealTimers()
    clearReferenceCentersForTests()
  }
})

test("a failed read of the memories' stored vectors means words only, not a failed pack", async () => {
  clearReferenceCentersForTests()
  const failingDb = {
    query: async () => { throw new Error("relation does not exist") },
    exec: async () => { throw new Error("unused") },
    transaction: async () => { throw new Error("unused") },
    close: async () => undefined,
  }
  const broken = {
    db: failingDb,
    embedder: { model: "ok-model", dimensions: 3, embed: async (texts: readonly string[]) => texts.map(() => [1, 0, 0]) },
  } as unknown as Engine
  const stored = memory("a", MATCHING)
  const read = await taskMemoriesOf(broken, owner, { task: TASK, visible: visible({ ...stored, vectorVersionId: "ver-a" }), taskVector: [1, 0, 0] })
  expect(read.lexicalOnly).toBe(true)
  expect(read.sections.map((section) => section.source_ref.memory_id)).toEqual(["a"])
  clearReferenceCentersForTests()
})

test("a reference center of another dimension than the task vector means words only, not uncentered cosines", async () => {
  clearReferenceCentersForTests()
  const other = { embedder: { model: "other-model", dimensions: 2, embed: async (texts: readonly string[]) => texts.map(() => [1, 0]) } } as unknown as Engine
  const read = await taskMemoriesOf(other, owner, { task: TASK, visible: visible(memory("a", MATCHING)), taskVector: [1, 0, 0] })
  expect(read.lexicalOnly).toBe(true)
  clearReferenceCentersForTests()
})

test("still held: unchanged and in effect; not when forgotten, reworded, expired, or the caller is now a delegated agent", async () => {
  const before = visible(memory("a", MATCHING))
  const { sections } = await taskMemoriesOf(engine, owner, { task: TASK, visible: before })
  expect(sections).toHaveLength(1)
  expect(taskMemoriesStillHeld(sections, before, owner)).toBe(true)
  expect(taskMemoriesStillHeld(sections, visible(), owner)).toBe(false)
  expect(taskMemoriesStillHeld(sections, visible(memory("a", `${MATCHING}, corrected`)), owner)).toBe(false)
  expect(taskMemoriesStillHeld(sections, visible(memory("a", MATCHING, { valid_until: "2026-12-06T11:00:00.000Z" })), owner)).toBe(false)
  expect(taskMemoriesStillHeld(sections, before, delegated)).toBe(false)
  expect(taskMemoriesStillHeld([], visible(), owner)).toBe(true)
})
