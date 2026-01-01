import { runAcrossAllTenants, type Db, type Transaction } from "@mirabase/database"

import {
  CHUNK_LEXEMES_BACKFILL_CHECK_SQL,
  CHUNK_LEXEMES_BACKFILL_POLICY,
  CHUNK_LEXEMES_BACKFILL_POLICY_SQL,
  CHUNK_LEXEMES_BACKFILL_SQL,
  CHUNK_LEXEMES_DISTRUST_KEY,
  CHUNK_LEXEMES_ENABLE_CURSOR_KEY,
  CHUNK_LEXEME_DROP_TRIGGERS_SQL,
  CHUNK_LEXEME_FUNCTION_CONTRACT,
  CHUNK_LEXEME_POLICIES_SQL,
  CHUNK_LEXEME_SHAPE_SQL,
  CHUNK_LEXEME_TRIGGERS_SQL,
  LEXICAL_INDEX_DISABLED,
  LEXICAL_INDEX_ENABLING,
  chunkLexemePolicyMismatch,
  chunkLexemeShapeFault,
  type ChunkLexemePolicyRow,
  type ChunkLexemeShape,
} from "../migrations/chunk-lexemes-schema.js"

/**
 * 打开、关掉词面旁表的维护（迁移 0128）。迁移只建表、函数、策略和索引，**不建触发器**：关着的时候写块、改条目一点
 * 额外的活都没有（没有触发器、不锁条目），旁表是空的，“别信旁表”的标记在，候选函数对谁都回 NULL。
 *
 * - `enable`：一个事务里写上“回填中”的标记、清空旁表和两张队列、建回填读策略和三个触发器；然后按块 id 分批回填（每批
 *   一个事务，做到哪儿记在 `meta` 里，中断了重跑从那儿接着做）；最后一个事务核对行数、删回填读策略、核对样子、删掉
 *   标记。核对不等时删掉游标再报错：重跑不接着做，而是整张清空重建。标记删掉之前，打开了 `MIRABASE_LEXICAL_INDEX`
 *   的进程照样走原语句。旁表被开库抽查判为不可信时，它也是修法：重跑 `enable` 就是整张重建。
 * - `disable`：一个事务里写上“关着”的标记、删三个触发器（和可能留着的回填读策略）、清空旁表和两张队列。之后写入的
 *   开销与 0128 之前相同；再打开要重新 `enable`（整张回填）。
 *
 * **等锁有上界**：每个事务开头 `SET LOCAL lock_timeout`（`LEXICAL_INDEX_LOCK_WAIT_MS`），表锁用一句
 * `LOCK TABLE` 先条目、后块、再旁表拿齐；等不到就整个事务回滚、退避、重来（最多 `LEXICAL_INDEX_LOCK_ATTEMPTS` 次）。
 * 排在这条命令后面的写入（关的时候还有读取）一次最多多等这么久，不是迁移锁的 10 秒。等锁的上限比 `deadlock_timeout`
 * 的默认值（1 秒）短：和服务的写入互等成环时，先放手的是这条命令，不是用户的写入。死锁（40P01）同样重来。
 * 触发器目录里没有这三个触发器时不删，也就不拿条目和块上的 ACCESS EXCLUSIVE。
 *
 * 要表主人（迁移角色）的连接，而且是一条真会话：命令行（`ops/lexical-index-cli.ts`）拿着迁移锁跑，和迁移互斥。
 */
export type LexicalIndexStatus = {
  /** 三个触发器里装着几个（0 或 3；别的数开库自证会拒绝启动）。 */
  readonly triggers: number
  /** “别信旁表”的标记（`null`：开着、可以用）。 */
  readonly flag: string | null
  /** 回填做到的块 id（只在回填中有）。 */
  readonly cursor: string | null
}

/** 回填做到哪儿（`meta`）。 */
export const LEXICAL_INDEX_CURSOR_KEY = CHUNK_LEXEMES_ENABLE_CURSOR_KEY
/** 一批回填的块数（一个事务）。 */
export const LEXICAL_INDEX_BACKFILL_BATCH = 2_000
/** 一个事务里一次等锁最多等多久（毫秒）。见文件头。 */
export const LEXICAL_INDEX_LOCK_WAIT_MS = 500
/** 一步等锁失败之后最多重来几次。 */
export const LEXICAL_INDEX_LOCK_ATTEMPTS = 20

const LOCK_NOT_AVAILABLE = "55P03"
const DEADLOCK_DETECTED = "40P01"
const CHECK_VIOLATION = "23514"

export type LockOptions = {
  readonly lockWaitMs?: number
  readonly lockAttempts?: number
  /** 第 `attempt` 次等锁失败之后睡多久（毫秒）。 */
  readonly backoffMs?: (attempt: number) => number
  /** 每次等锁失败调（命令行打一行；测试数次数）。 */
  readonly onLockBusy?: (step: string, attempt: number) => void
}

export async function lexicalIndexStatus(db: Pick<Db, "query">): Promise<LexicalIndexStatus> {
  const row = (await runAcrossAllTenants("lexical-index-status", () => db.query<{ readonly triggers: number; readonly flag: string | null; readonly cursor: string | null }>(
    `SELECT (SELECT count(*)::int FROM pg_trigger AS t
              JOIN pg_class AS owner ON owner.oid = t.tgrelid AND owner.relnamespace = current_schema()::regnamespace
              WHERE NOT t.tgisinternal
                AND ((t.tgrelid = to_regclass('chunks') AND t.tgname = 'chunk_lexemes_sync')
                  OR (t.tgrelid = to_regclass('entries') AND t.tgname = 'entry_lexemes_sync')
                  OR (t.tgrelid = to_regclass('chunk_lexemes') AND t.tgname = 'chunk_lexemes_removed'))) AS triggers,
            (SELECT m.value FROM meta AS m WHERE m.key = $1) AS flag,
            (SELECT m.value FROM meta AS m WHERE m.key = $2) AS cursor`,
    [CHUNK_LEXEMES_DISTRUST_KEY, LEXICAL_INDEX_CURSOR_KEY]))).rows[0]
  return { triggers: row?.triggers ?? 0, flag: row?.flag ?? null, cursor: row?.cursor ?? null }
}

export type EnableOptions = LockOptions & {
  readonly batchSize?: number
  /** 每批提交之后调（命令行打进度；测试在这里打断）。 */
  readonly afterBatch?: (done: number, cursor: string) => Promise<void> | void
}

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined
}

function defaultBackoffMs(attempt: number): number {
  return Math.min(3_000, 100 * 2 ** Math.min(attempt, 5)) + Math.floor(Math.random() * 100)
}

/** 一个等锁有上界的事务：等不到锁（或撞上死锁）就回滚、退避、整个重来。见文件头。 */
async function boundedLockTransaction<T>(
  db: Pick<Db, "transaction">,
  step: string,
  options: LockOptions,
  body: (tx: Transaction) => Promise<T>,
): Promise<T> {
  const waitMs = options.lockWaitMs ?? LEXICAL_INDEX_LOCK_WAIT_MS
  if (!Number.isInteger(waitMs) || waitMs <= 0) throw new Error(`lexical index: lock wait must be a positive integer (${String(waitMs)})`)
  const attempts = options.lockAttempts ?? LEXICAL_INDEX_LOCK_ATTEMPTS
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await db.transaction(async (tx) => {
        await tx.exec(`SET LOCAL lock_timeout = '${String(waitMs)}ms'`)
        return body(tx)
      })
    } catch (error) {
      const code = errorCode(error)
      if (code !== LOCK_NOT_AVAILABLE && code !== DEADLOCK_DETECTED) throw error
      if (attempt >= attempts) {
        throw new Error(`lexical index ${step}: tables stayed busy for ${String(attempts)} attempts; nothing was left half-done, rerun later`, { cause: error })
      }
      options.onLockBusy?.(step, attempt)
      await new Promise((resolve) => setTimeout(resolve, (options.backoffMs ?? defaultBackoffMs)(attempt)))
    }
  }
}

/**
 * 一句拿齐这一步要的表锁：先条目、后块（改块的触发器先锁条目），再三张旁表（清空要 ACCESS EXCLUSIVE）。
 * `entriesAndChunks` 是条目和块上要的锁：建触发器 SHARE ROW EXCLUSIVE，删触发器 ACCESS EXCLUSIVE，不动它们就不锁。
 */
async function lockTables(tx: Transaction, entriesAndChunks: "SHARE ROW EXCLUSIVE" | "ACCESS EXCLUSIVE" | undefined): Promise<void> {
  if (entriesAndChunks !== undefined) await tx.exec(`LOCK TABLE entries, chunks IN ${entriesAndChunks} MODE`)
  await tx.exec("LOCK TABLE chunk_lexemes, chunk_lexeme_rekeys, chunk_lexeme_removals IN ACCESS EXCLUSIVE MODE")
}

/** 见文件头。回这一次回填了多少块、是不是接着上一次没做完的做。已经开着的回 `{ alreadyEnabled: true }`。 */
export async function enableLexicalIndex(
  db: Pick<Db, "query" | "transaction">,
  options: EnableOptions = {},
): Promise<{ readonly alreadyEnabled: boolean; readonly resumed: boolean; readonly chunks: number }> {
  return runAcrossAllTenants("lexical-index-enable", async () => {
    const status = await lexicalIndexStatus(db)
    // 游标在、标记不在（有人手删了标记）不算开着：回填没做完，整张重建。
    if (status.triggers === 3 && status.flag === null && status.cursor === null) return { alreadyEnabled: true, resumed: false, chunks: 0 }
    // 只有回填做过至少一批（游标在）才接着做；核对失败时游标被删掉，重跑走下面的整张重建。
    const resumed = status.triggers === 3 && status.flag === LEXICAL_INDEX_ENABLING && status.cursor !== null
    if (!resumed) {
      await boundedLockTransaction(db, "setup", options, async (tx) => {
        await lockTables(tx, status.triggers > 0 ? "ACCESS EXCLUSIVE" : "SHARE ROW EXCLUSIVE")
        await tx.query(
          "INSERT INTO meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
          [CHUNK_LEXEMES_DISTRUST_KEY, LEXICAL_INDEX_ENABLING])
        await tx.query("DELETE FROM meta WHERE key = $1", [LEXICAL_INDEX_CURSOR_KEY])
        if (status.triggers > 0) await tx.exec(CHUNK_LEXEME_DROP_TRIGGERS_SQL)
        await tx.exec(`DROP POLICY IF EXISTS ${CHUNK_LEXEMES_BACKFILL_POLICY} ON chunk_lexemes`)
        // 整张重建：旧的行（上一次开着时留下的、或者被判为不可信的）一行不留。TRUNCATE 不留死行，不用记号。
        await tx.exec("TRUNCATE chunk_lexemes, chunk_lexeme_rekeys, chunk_lexeme_removals")
        await tx.exec(CHUNK_LEXEMES_BACKFILL_POLICY_SQL)
        // 触发器先于回填：从这个事务提交起写入的块由触发器写键，回填跳过已经有行的（ON CONFLICT DO NOTHING）。
        await tx.exec(CHUNK_LEXEME_TRIGGERS_SQL)
      })
    }
    const batchSize = options.batchSize ?? LEXICAL_INDEX_BACKFILL_BATCH
    let cursor = resumed ? status.cursor ?? "" : ""
    let chunks = 0
    for (;;) {
      const batch = (await db.query<{ readonly id: string }>(
        "SELECT c.id FROM chunks AS c WHERE c.id > $1 ORDER BY c.id LIMIT $2", [cursor, batchSize])).rows.map((row) => row.id)
      if (batch.length === 0) break
      const last = batch[batch.length - 1] ?? cursor
      // 一批在块上拿 FOR KEY SHARE、在条目上拿 FOR SHARE；等某一行的锁最多等一次上限，等不到整批回滚重来，
      // 它已经锁住的条目随之放开：服务的发布、放进废纸篓排在它后面不会等满迁移锁的 10 秒。
      await boundedLockTransaction(db, "backfill", options, async (tx) => {
        await tx.query(CHUNK_LEXEMES_BACKFILL_SQL, [batch])
        await tx.query(
          "INSERT INTO meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
          [LEXICAL_INDEX_CURSOR_KEY, last])
      })
      cursor = last
      chunks += batch.length
      await options.afterBatch?.(chunks, cursor)
    }
    try {
      await boundedLockTransaction(db, "finish", options, async (tx) => {
        await tx.exec(CHUNK_LEXEMES_BACKFILL_CHECK_SQL)
        await tx.exec(`DROP POLICY ${CHUNK_LEXEMES_BACKFILL_POLICY} ON chunk_lexemes`)
        await tx.query("DELETE FROM meta WHERE key = $1", [LEXICAL_INDEX_CURSOR_KEY])
        await tx.query("DELETE FROM meta WHERE key = $1 AND value = $2", [CHUNK_LEXEMES_DISTRUST_KEY, LEXICAL_INDEX_ENABLING])
        // 同一个事务里核对样子：不对就整个回滚，标记留着，读取照样走原语句。
        const shape = (await tx.query<ChunkLexemeShape>(CHUNK_LEXEME_SHAPE_SQL, [CHUNK_LEXEME_FUNCTION_CONTRACT.map((entry) => entry.signature)])).rows[0]
        const fault = shape === undefined ? { fault: "shape_missing", detail: "" } : chunkLexemeShapeFault(shape, false)
        if (fault !== undefined) throw new Error(`lexical index enable: ${fault.fault}${fault.detail === "" ? "" : `: ${fault.detail}`}`)
        if (shape?.distrust_flag !== null) throw new Error(`lexical index enable: flag still set (${String(shape?.distrust_flag)})`)
        const mismatch = chunkLexemePolicyMismatch((await tx.query<ChunkLexemePolicyRow>(CHUNK_LEXEME_POLICIES_SQL)).rows)
        if (mismatch !== undefined) throw new Error(`lexical index enable: policy ${mismatch}`)
      })
    } catch (error) {
      if (errorCode(error) !== CHECK_VIOLATION || !(error instanceof Error) || !error.message.includes("chunk_lexemes_backfill_incomplete")) throw error
      // 行数对不上：接着做也补不回多出来的行。删掉游标，
      // 重跑走整张重建。标记还是 enabling，读取照样走原语句。
      await db.query("DELETE FROM meta WHERE key = $1", [LEXICAL_INDEX_CURSOR_KEY])
      throw new Error("lexical index enable: side-table rows do not match the indexable chunks; the backfill cursor was cleared, rerun enable to rebuild from scratch", { cause: error })
    }
    return { alreadyEnabled: false, resumed, chunks }
  })
}

/** 见文件头。 */
export async function disableLexicalIndex(db: Pick<Db, "query" | "transaction">, options: LockOptions = {}): Promise<void> {
  await runAcrossAllTenants("lexical-index-disable", async () => {
    const status = await lexicalIndexStatus(db)
    await boundedLockTransaction(db, "disable", options, async (tx) => {
      // 没有触发器就不删，也不在条目和块上拿 ACCESS EXCLUSIVE（读取不用排队）。
      await lockTables(tx, status.triggers > 0 ? "ACCESS EXCLUSIVE" : undefined)
      await tx.query(
        "INSERT INTO meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
        [CHUNK_LEXEMES_DISTRUST_KEY, LEXICAL_INDEX_DISABLED])
      await tx.query("DELETE FROM meta WHERE key = $1", [LEXICAL_INDEX_CURSOR_KEY])
      if (status.triggers > 0) await tx.exec(CHUNK_LEXEME_DROP_TRIGGERS_SQL)
      await tx.exec(`DROP POLICY IF EXISTS ${CHUNK_LEXEMES_BACKFILL_POLICY} ON chunk_lexemes`)
      await tx.exec("TRUNCATE chunk_lexemes, chunk_lexeme_rekeys, chunk_lexeme_removals")
    })
  })
}
