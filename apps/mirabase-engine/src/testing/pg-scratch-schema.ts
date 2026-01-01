/**
 * A bare schema plus a connection config that points at it.
 *
 * `pg-test-db.ts` hands out a ready `Db`; this module hands out a schema name and a `PgConnectionConfig`, for driver
 * and migration-command tests whose subject is the path from connection string to `Db`.
 *
 * `search_path` must include `extensions`, or the vector type and HNSW operator classes are not found. It deliberately
 * excludes `public` so suites cannot see each other's tables.
 */

import type { PgConnectionConfig } from "../db/db-config.js"

import { EXTENSION_SCHEMA, connectTestPg, quoteIdent } from "./pg-test-config.js"
import { TEST_APP_PG_URL } from "./pg-test-config.js"

let scratchCounter = 0

export type ScratchSchema = {
  readonly schema: string
  readonly config: PgConnectionConfig
  /** Runs `DROP SCHEMA CASCADE`. Called by the test, never automatically. */
  readonly drop: () => Promise<void>
}

export async function createScratchSchema(label: string): Promise<ScratchSchema> {
  scratchCounter += 1
  const schema = `mbt_scratch_${label}_${process.pid}_${scratchCounter}`
  const client = await connectTestPg()
  try {
    await client.query(`CREATE SCHEMA ${quoteIdent(schema)}`)
  } finally {
    await client.end()
  }

  return {
    schema,
    config: {
      url: TEST_APP_PG_URL,
      options: `-c search_path=${schema},${EXTENSION_SCHEMA}`,
      applicationName: `mirabase-scratch-${label}`,
    },
    drop: async () => {
      const dropper = await connectTestPg()
      try {
        await dropper.query(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`)
      } finally {
        await dropper.end()
      }
    },
  }
}
