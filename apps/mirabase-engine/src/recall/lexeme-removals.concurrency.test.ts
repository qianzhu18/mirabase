import { runInTenantScope, type Db } from "@mirabase/database"
import { Client } from "pg"
import { afterAll, beforeAll, expect, test } from "vitest"

import { resolveLexemeMaintenancePgConfig } from "../db/db-config.js"
import { createClientDb, openLexemeMaintenanceSession } from "../db/db-pg.js"
import { openDb } from "../db/db.js"
import { enableLexicalIndex } from "../ops/lexical-index.js"
import { EXTENSION_SCHEMA, TEST_APP_PG_URL, connectTestPgAdmin, quoteIdent } from "../testing/pg-test-config.js"
import { settleLexemeRemovals, type LexemeMaintenance } from "./lexeme-removals.js"

// 删行记号的两个交错：
// -：记界限的那一步等在一个记号的行锁上时，另一个记号在它语句的快照之后被删行重新标脏、又被认领成干净的；
//   同一句里锁行又算界限的写法会把界限算成那次删除之前的号，记号被撤，400 个死行读得到。现在界限由锁住之后的下一句
//   算，而且一轮跨进程单飞。
// -：可重复读的删除看见的是事务开头的快照，“看见记号是脏的就不写”在那里不成立；现在只在 READ COMMITTED 下跳过，
//   别的级别一律写（worker 改过那一行就报串行化错误、删除回滚）。

const T = "lex_race"
let db: Db
let scoped: Db
let admin: Client
let schema = ""
const clients: Client[] = []

async function connect(asAdmin = false): Promise<Client> {
  const client = asAdmin ? await connectTestPgAdmin() : new Client({ connectionString: TEST_APP_PG_URL, options: `-c search_path=${schema},${EXTENSION_SCHEMA}` })
  if (!asAdmin) await client.connect()
  if (asAdmin) await client.query(`SET search_path TO ${quoteIdent(schema)}, ${quoteIdent(EXTENSION_SCHEMA)}`)
  clients.push(client)
  return client
}

function maintenanceOn(client: Client, beforeVacuum: () => Promise<void> = async () => {}): LexemeMaintenance {
  return {
    tryLock: async () => (await client.query<{ readonly locked: boolean }>(
      "SELECT pg_try_advisory_lock(hashtext('mirabase.lexeme_removals'), hashtext(current_schema())) AS locked")).rows[0]?.locked === true,
    unlock: async () => { await client.query("SELECT pg_advisory_unlock(hashtext('mirabase.lexeme_removals'), hashtext(current_schema()))") },
    vacuum: async () => {
      await beforeVacuum()
      const messages: string[] = []
      const listener = (notice: { readonly message?: string | undefined; readonly detail?: string | undefined }): void => { messages.push(`${notice.message ?? ""}\n${notice.detail ?? ""}`) }
      client.on("notice", listener)
      try {
        await client.query("VACUUM (VERBOSE) chunk_lexemes")
      } finally {
        client.removeListener("notice", listener)
      }
      return messages
    },
  }
}

async function seed(entry: string, space: string, chunks: number, text: string): Promise<void> {
  await admin.query("SET session_replication_role = replica")
  await admin.query(
    "INSERT INTO entries (id, tenant, collection_id, source_type, input_hash, tier, write_intent, current_version_id) VALUES ($1, $2, $3, 'file', $1, 'knowledge', 'append', $4)",
    [entry, T, space, `v_${entry}`])
  await admin.query("INSERT INTO versions (id, entry_id, status) VALUES ($1, $2, 'published')", [`v_${entry}`, entry])
  await admin.query("INSERT INTO documents (id, version_id, content) VALUES ($1, $2, '')", [`d_${entry}`, `v_${entry}`])
  await admin.query("SET session_replication_role = DEFAULT")
  await runInTenantScope(T, () => scoped.query(
    `INSERT INTO chunks (id, entry_id, version_id, document_id, seq, text, fts)
     SELECT $1 || '_' || g, $1, 'v_' || $1, 'd_' || $1, g, $3, to_tsvector('simple', $3) FROM generate_series(1, $2::int) g`, [entry, chunks, text]))
}

type Mark = { readonly scope: string; readonly dirty: boolean; readonly floor: string | null }
const marks = async (): Promise<Mark[]> => (await admin.query<Mark>("SELECT scope, dirty, floor::text AS floor FROM chunk_lexeme_removals WHERE tenant = $1 ORDER BY scope", [T])).rows
const candidates = (space: string, query: string): Promise<string[] | null> => runInTenantScope(T, async () =>
  (await scoped.query<{ readonly ids: string[] | null }>("SELECT mirabase_fts_candidate_ids(ARRAY[$1], $2) AS ids", [space, query])).rows[0]?.ids ?? null)
async function untilBlocked(fragment: string): Promise<void> {
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    const waiting = (await admin.query<{ readonly n: number }>(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%' || $1 || '%' AND pid <> pg_backend_pid()", [fragment])).rows[0]?.n ?? 0
    if (waiting > 0) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`nothing blocked on ${fragment}`)
}
async function settleAll(): Promise<void> {
  const maintenance = maintenanceOn(admin)
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await settleLexemeRemovals(db, maintenance)).marks === 0) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error("marks never cleared")
}

beforeAll(async () => {
  db = await openDb()
  schema = (await db.query<{ readonly s: string }>("SELECT current_schema() AS s")).rows[0]?.s ?? ""
  const client = await connect()
  scoped = createClientDb(client, () => Promise.resolve())
  admin = await connect(true)
  await enableLexicalIndex(db)
})
afterAll(async () => {
  for (const client of clients.reverse()) await client.end().catch(() => {})
  await db.close()
})

test("记界限等在一个记号的行锁上时另一个记号被删行重新标脏、又被认领：界限在那次删除之后，记号不撤；第二个进程这一轮不跑", async () => {
  await seed("e0", "s0", 10, "zerostuff")
  await seed("e1", "s1", 400, "secretword filler")
  await seed("e1b", "s1", 10, "public text")
  await runInTenantScope(T, () => scoped.query("DELETE FROM chunks WHERE id = 'e0_1'"))
  await runInTenantScope(T, () => scoped.query("DELETE FROM chunks WHERE id = 'e1b_1'"))
  await settleAll()
  await runInTenantScope(T, () => scoped.query("DELETE FROM chunks WHERE id = 'e0_2'"))
  await runInTenantScope(T, () => scoped.query("DELETE FROM chunks WHERE id = 'e1b_2'"))
  expect(await marks()).toEqual([{ scope: "2:s0", dirty: true, floor: null }, { scope: "2:s1", dirty: true, floor: null }])

  // W1：认领之后、记界限之前停住。
  let reachFloor: () => void = () => {}
  const atFloor = new Promise<void>((resolve) => { reachFloor = resolve })
  let goFloor: () => void = () => {}
  const floorGate = new Promise<void>((resolve) => { goFloor = resolve })
  const hooked: Pick<Db, "query" | "transaction"> = {
    query: (sql, params) => db.query(sql, params),
    transaction: async (work) => { reachFloor(); await floorGate; return db.transaction(work) },
  }
  const w1Admin = await connect(true)
  const w1 = settleLexemeRemovals(hooked, maintenanceOn(w1Admin))
  await atFloor
  expect((await marks()).map((mark) => mark.dirty)).toEqual([false, false])

  // L：在 s0 删行，把 M0 重新标脏、拿着那一行。
  const L = await connect()
  await L.query("BEGIN")
  await L.query(`SET LOCAL mirabase.tenant = '${T}'`)
  await L.query("DELETE FROM chunks WHERE id = 'e0_3'")
  // W1 记界限：锁记号时等在 M0 上。
  goFloor()
  await untilBlocked("chunk_lexeme_removals")
  // Z：之后开始、一直开着的写事务（把可回收界限压在它那里）。
  const Z = await connect()
  await Z.query("BEGIN")
  await Z.query(`SET LOCAL mirabase.tenant = '${T}'`)
  const xZ = BigInt((await Z.query<{ readonly x: string }>("SELECT pg_current_xact_id()::text AS x")).rows[0]?.x ?? "0")
  // E：在 s1 删 400 个块，提交（M1 重新标脏）。
  const E = await connect()
  await E.query("BEGIN")
  await E.query(`SET LOCAL mirabase.tenant = '${T}'`)
  await E.query("DELETE FROM chunks WHERE entry_id = 'e1'")
  const xE = BigInt((await E.query<{ readonly x: string }>("SELECT pg_current_xact_id()::text AS x")).rows[0]?.x ?? "0")
  await E.query("COMMIT")
  expect(xE).toBeGreaterThan(xZ)
  // 第二个进程（另一个 worker）这一轮拿不到单飞锁，不跑。
  const w2Admin = await connect(true)
  const w2Client = await connect()
  const w2Db = createClientDb(w2Client, () => Promise.resolve())
  expect(await settleLexemeRemovals(w2Db, maintenanceOn(w2Admin))).toMatchObject({ cleared: 0, kept: "busy" })
  // 就算有人绕过锁把 M1 认领成干净的，W1 记的界限也在 E 之后。
  await admin.query("UPDATE chunk_lexeme_removals SET dirty = FALSE, floor = NULL WHERE tenant = $1 AND scope = '2:s1' AND dirty", [T])
  await L.query("COMMIT")
  const round = await w1
  expect(round.cleared).toBe(0)
  const m1 = (await marks()).find((mark) => mark.scope === "2:s1")
  expect(m1?.dirty).toBe(false)
  expect(BigInt(m1?.floor ?? "0")).toBeGreaterThan(xE)
  // 记号在：s1 的读者走原语句，一页旁表都不读。
  expect(await candidates("s1", "secretword")).toBeNull()
  await Z.query("COMMIT")
  await settleAll()
  expect(await candidates("s1", "secretword")).toEqual([])
}, 120_000)

test("可重复读的删除，快照早于 worker 记界限：标记那一步写进去，撞上 worker 的修改就报串行化错误、删除回滚，死行不出现", async () => {
  await seed("e5", "s5", 50, "rrword filler")
  await seed("e5b", "s5", 10, "other text")
  await runInTenantScope(T, () => scoped.query("DELETE FROM chunks WHERE id = 'e5b_1'"))
  expect((await marks()).find((mark) => mark.scope === "2:s5")).toEqual({ scope: "2:s5", dirty: true, floor: null })
  const D = await connect()
  await D.query("BEGIN ISOLATION LEVEL REPEATABLE READ")
  await D.query(`SET LOCAL mirabase.tenant = '${T}'`)
  await D.query("SELECT count(*) FROM chunks")
  // 一轮：认领、记界限，清理之前停住。
  let reachVacuum: () => void = () => {}
  const atVacuum = new Promise<void>((resolve) => { reachVacuum = resolve })
  let goVacuum: () => void = () => {}
  const vacuumGate = new Promise<void>((resolve) => { goVacuum = resolve })
  const workerAdmin = await connect(true)
  const round = settleLexemeRemovals(db, maintenanceOn(workerAdmin, async () => { reachVacuum(); await vacuumGate }))
  await atVacuum
  expect((await marks()).find((mark) => mark.scope === "2:s5")?.floor).not.toBeNull()
  // D 的快照里记号还是脏的；它这时才删行、才拿到事务号（在界限之后）。原来的写法这里不写记号，记号随后被撤。
  await expect(D.query("DELETE FROM chunks WHERE entry_id = 'e5'")).rejects.toMatchObject({ code: "40001" })
  await D.query("ROLLBACK")
  goVacuum()
  await round
  expect((await admin.query<{ readonly n: number }>("SELECT count(*)::int AS n FROM chunks WHERE entry_id = 'e5'")).rows[0]?.n).toBe(50)
  await settleAll()
}, 120_000)

test("记号是脏的时候删行，READ COMMITTED 不碰记号那一行（不加互等），REPEATABLE READ 一律写（行锁到提交）", async () => {
  await seed("e6", "s6", 10, "isoword")
  await runInTenantScope(T, () => scoped.query("DELETE FROM chunks WHERE id = 'e6_1'"))
  const lockable = async (): Promise<boolean> => {
    await admin.query("BEGIN")
    try {
      await admin.query("SELECT 1 FROM chunk_lexeme_removals WHERE tenant = $1 AND scope = '2:s6' FOR UPDATE NOWAIT", [T])
      return true
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "55P03") return false
      throw error
    } finally {
      await admin.query("ROLLBACK")
    }
  }
  for (const [level, expected] of [["READ COMMITTED", true], ["REPEATABLE READ", false], ["SERIALIZABLE", false]] as const) {
    const deleter = await connect()
    await deleter.query(`BEGIN ISOLATION LEVEL ${level}`)
    await deleter.query(`SET LOCAL mirabase.tenant = '${T}'`)
    await deleter.query("DELETE FROM chunks WHERE id = (SELECT id FROM chunks WHERE entry_id = 'e6' ORDER BY id LIMIT 1)")
    expect(await lockable(), level).toBe(expected)
    await deleter.query("COMMIT")
    expect((await marks()).find((mark) => mark.scope === "2:s6"), level).toEqual({ scope: "2:s6", dirty: true, floor: null })
  }
  await settleAll()
}, 120_000)

test("F2：一轮用配置给的直连——锁和解锁在同一条会话上，另一个进程同时只能等；解锁时锁不在（事务池上会这样）报错，不悄悄留锁", async () => {
  const config = resolveLexemeMaintenancePgConfig({ MIRABASE_JOB_NOTIFY_DATABASE_URL: TEST_APP_PG_URL, MIRABASE_DB_SCHEMA: `${schema},${EXTENSION_SCHEMA}` })
  if (config === undefined) throw new Error("no maintenance connection")
  const first = await openLexemeMaintenanceSession(config)
  const second = await openLexemeMaintenanceSession(config)
  try {
    expect(await first.tryLock()).toBe(true)
    expect(await second.tryLock()).toBe(false)
    // 锁在一条 application_name 认得出的会话上，就一把。
    const holders = (await admin.query<{ readonly app: string }>(
      `SELECT a.application_name AS app FROM pg_locks AS l JOIN pg_stat_activity AS a ON a.pid = l.pid
        WHERE l.locktype = 'advisory' AND l.granted AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND l.classid::int = hashtext('mirabase.lexeme_removals') AND l.objid::int = hashtext($1)`, [schema])).rows
    expect(holders).toEqual([{ app: "mirabase-lexeme-maintenance" }])
    await first.unlock()
    await expect(first.unlock()).rejects.toThrow(/found no lock/u)
    expect(await second.tryLock()).toBe(true)
    await second.unlock()
    // 完整的一轮也在这条会话上跑得通（锁、清理、撤记号）。
    expect((await settleLexemeRemovals(db, first)).kept).not.toBe("busy")
  } finally {
    await first.close()
    await second.close()
  }
})
