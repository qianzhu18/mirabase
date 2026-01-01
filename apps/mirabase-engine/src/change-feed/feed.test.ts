import type { Db, QueryResult, Transaction } from "@mirabase/database"
import { expect, test } from "vitest"

import { appendChangeEvents, attributeChanges, createChangeFeed, recordChange, rememberRetiredPath, type ChangeEvent } from "./feed.js"

const ENABLED = { MIRABASE_DEVELOPER_API: "on", MIRABASE_API_KEY: "feed-key" }

type Fact = Record<string, unknown>

function recordingDb(facts: readonly Fact[]): { readonly db: Db; readonly statements: string[]; readonly commits: { value: number } } {
  const statements: string[] = []
  const commits = { value: 0 }
  const query = <Row>(sql: string): Promise<QueryResult<Row>> => {
    statements.push(sql.trim().split(/\s+/u).slice(0, 2).join(" "))
    return Promise.resolve({ rows: (sql.includes("ARRAY(") ? facts : []) as readonly Row[] })
  }
  const tx: Transaction = { query, exec: () => Promise.resolve([]) }
  return {
    statements,
    commits,
    db: {
      query, exec: () => Promise.resolve([]), close: () => Promise.resolve(),
      transaction: async (callback) => {
        const result = await callback(tx)
        statements.push("COMMIT")
        commits.value += 1
        return result
      },
    },
  }
}

const fact = (id: string, extra: Fact = {}): Fact => ({
  id, tenant: "t", collection_id: "s", tier: "knowledge", memory_scope: null, source_type: "note",
  latest_version_id: "ver_latest", node_space_id: "s", path: "/a.md", ...extra,
})

test("does not wrap Db when the switch is off and recording is a no-op", async () => {
  const feed = createChangeFeed({})
  const { db, statements } = recordingDb([])
  expect(feed.enabled).toBe(false)
  expect(feed.instrument(db)).toBe(db)
  await db.transaction(async (tx) => {
    recordChange(tx, { entryId: "ent_1", op: "create" })
    attributeChanges(tx, "principal")
    rememberRetiredPath(tx, "ent_1", "/a.md")
    await tx.query("UPDATE entries SET x = 1")
  })
  expect(statements).toEqual(["UPDATE entries", "COMMIT"])
})

test("appends as the last step of the transaction, after statements issued following `recordChange`", async () => {
  const { db, statements } = recordingDb([fact("ent_1")])
  await createChangeFeed(ENABLED).instrument(db).transaction(async (tx) => {
    await tx.query("UPDATE entries SET x = 1")
    recordChange(tx, { entryId: "ent_1", op: "update" })
    await tx.query("UPDATE cloud_idempotency SET done = true")
  })
  expect(statements).toEqual(["UPDATE entries", "UPDATE cloud_idempotency", "SELECT e.id,", "WITH head", "COMMIT"])
})

test("appends nothing when the transaction callback throws", async () => {
  const { db, statements } = recordingDb([fact("ent_1")])
  await expect(createChangeFeed(ENABLED).instrument(db).transaction((tx) => {
    recordChange(tx, { entryId: "ent_1", op: "update" })
    return Promise.reject(new Error("rolled back"))
  })).rejects.toThrow("rolled back")
  expect(statements).toEqual([])
})

test("issues no extra statement for a transaction without events", async () => {
  const { db, statements } = recordingDb([])
  await createChangeFeed(ENABLED).instrument(db).transaction((tx) => tx.query("SELECT 1"))
  expect(statements).toEqual(["SELECT 1", "COMMIT"])
})

test("issues one statement per Space in a fixed order when a transaction spans two Spaces", async () => {
  const seen: unknown[] = []
  const tx: Transaction = {
    query: <Row>(_sql: string, params?: readonly unknown[]): Promise<QueryResult<Row>> => {
      seen.push(params?.[1])
      return Promise.resolve({ rows: [] })
    },
    exec: () => Promise.resolve([]),
  }
  const event = (spaceId: string): ChangeEvent => ({
    tenant: "t", spaceId, entryId: "ent_1", op: "update", path: null, versionId: null, actorPrincipalId: null,
  })
  await appendChangeEvents(tx, [event("space-b"), event("space-a"), event("space-b")], () => "topic")
  expect(seen).toEqual(["space-a", "space-b"])
})

test("wakes in-process waiters only after commit and not after a rollback", async () => {
  const feed = createChangeFeed(ENABLED)
  const { db, commits } = recordingDb([fact("ent_1")])
  const waiter = feed.waiters.enter({ owner: "k", topic: feed.topic("t", "s") })
  const instrumented = feed.instrument(db)
  await expect(instrumented.transaction(async (tx) => {
    recordChange(tx, { entryId: "ent_1", op: "update" })
    await tx.query("UPDATE entries SET x = 1")
    throw new Error("rolled back")
  })).rejects.toThrow()
  let woke = false
  const pending = waiter.next(60_000).then(() => { woke = true })
  await Promise.resolve()
  expect(woke).toBe(false)
  await instrumented.transaction((tx) => {
    recordChange(tx, { entryId: "ent_1", op: "update" })
    return Promise.resolve()
  })
  expect(commits.value).toBe(1)
  await pending
  waiter.leave()
})

test("the topic is a keyed digest that hides the Space and changes with the key", () => {
  const feed = createChangeFeed(ENABLED)
  const topic = feed.topic("tenant-a", "space-a")
  expect(topic).toMatch(/^[0-9a-f]{64}$/u)
  expect(topic).toBe(createChangeFeed(ENABLED).topic("tenant-a", "space-a"))
  expect(topic).not.toBe(feed.topic("tenant-a", "space-b"))
  expect(topic).not.toBe(createChangeFeed({ ...ENABLED, MIRABASE_API_KEY: "other" }).topic("tenant-a", "space-a"))
})
