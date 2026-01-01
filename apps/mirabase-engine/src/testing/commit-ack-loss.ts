import type { Db, Transaction } from "@mirabase/database"

/**
 * Test fixture for a COMMIT that takes effect in the database while its acknowledgement never reaches the application.
 *
 * Wraps a `Db`: when any statement in a transaction satisfies `matches`, the transaction commits normally and a
 * connection-lost error is thrown afterwards, so the application sees a failed commit although the data is stored.
 * Fires once.
 */
export function loseCommitAckWhen(
  db: Db,
  matches: (sql: string, params: readonly unknown[] | undefined) => boolean,
): { readonly db: Db; readonly fired: () => boolean } {
  let fired = false
  const wrapped: Db = {
    query: (sql, params) => db.query(sql, params),
    exec: (sql) => db.exec(sql),
    close: () => db.close(),
    transaction: async (callback) => {
      let hit = false
      const result = await db.transaction((tx) => {
        const observed: Transaction = {
          query: (sql, params) => {
            if (!fired && matches(sql, params)) hit = true
            return tx.query(sql, params)
          },
          exec: (sql) => tx.exec(sql),
        }
        return callback(observed)
      })
      if (hit && !fired) {
        fired = true
        throw new Error("Connection terminated unexpectedly")
      }
      return result
    },
  }
  return { db: wrapped, fired: () => fired }
}
