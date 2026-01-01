/**
 * 打开、关掉词面旁表的维护（迁移 0128，`ops/lexical-index.ts`）。运维入口，不进用户可见面。
 *
 *   MIRABASE_MIGRATION_DATABASE_URL=postgres://… node dist/ops/lexical-index-cli.js status|enable|disable
 *
 * 用迁移那一个连接串（表主人、直连、session 模式）：建删触发器要表主人，整个过程拿着迁移锁，和迁移命令互斥。
 * `enable` 中断了重跑同一条命令，从回填做到的地方接着做。输出只有计数和状态，不带正文。
 */

import { resolveMigrationPgConfig } from "../db/db-config.js"
import { connectPgClient, createClientDb } from "../db/db-pg.js"
import { withMigrationLock } from "../migrations/deploy.js"
import { safeErrorText } from "../observability/redaction.js"
import { disableLexicalIndex, enableLexicalIndex, lexicalIndexStatus } from "./lexical-index.js"

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((arg) => arg !== "--")
  const command = args[0]
  if (command !== "status" && command !== "enable" && command !== "disable") {
    throw new Error("lexical-index accepts only status / enable / disable")
  }
  const config = resolveMigrationPgConfig(process.env)
  const client = await connectPgClient({ ...config, applicationName: "mirabase-lexical-index" })
  const db = createClientDb(client, () => client.end())
  try {
    if (command === "status") {
      console.log(JSON.stringify(await lexicalIndexStatus(db)))
      return
    }
    await withMigrationLock(db, async () => {
      const onLockBusy = (step: string, attempt: number): void => { console.log(JSON.stringify({ lock_busy: step, attempt })) }
      if (command === "disable") {
        await disableLexicalIndex(db, { onLockBusy })
        console.log(JSON.stringify({ disabled: true }))
        return
      }
      const result = await enableLexicalIndex(db, {
        onLockBusy,
        afterBatch: (done) => { if (done % 100_000 < 2_000) console.log(JSON.stringify({ backfilled: done })) },
      })
      console.log(JSON.stringify(result))
    })
    console.log(JSON.stringify(await lexicalIndexStatus(db)))
  } finally {
    await db.close()
  }
}

main().catch((error: unknown) => {
  console.error("mirabase lexical-index failed:", safeErrorText(error))
  process.exitCode = 1
})
