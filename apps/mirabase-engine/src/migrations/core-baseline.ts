/**
 * Core migration 1: the whole schema of the first public release, installed into an empty schema in one transaction.
 *
 * The DDL (`core-baseline-ddl.ts`) is followed by the rows and the one privilege change that a schema dump does not
 * carry. The secret of the lexical index is generated here, per database; it is never in source.
 *
 * Frozen: the checksum is in the ledger of every database installed from it (`core-baseline.test.ts` pins it). The
 * next schema change is core migration 2 (`README.md`).
 */
import type { Transaction } from "../db/db-contract.js"

import { CORE_BASELINE_DDL } from "./core-baseline-ddl.js"
import type { Migration } from "./types.js"
import { MigrationVerificationError } from "./types.js"

const SEED = `
REVOKE UPDATE, TRUNCATE ON chunk_lexeme_spaces FROM PUBLIC, CURRENT_USER;

INSERT INTO chunk_lexeme_secret (secret)
VALUES (sha256(convert_to(gen_random_uuid()::text || gen_random_uuid()::text || gen_random_uuid()::text, 'UTF8')));
INSERT INTO meta (key, value)
SELECT 'chunk_lexemes:secret_fingerprint', encode(sha256(convert_to('mirabase.fts.fingerprint', 'UTF8') || s.secret), 'hex')
  FROM chunk_lexeme_secret AS s;
INSERT INTO meta (key, value) VALUES ('chunk_lexemes:distrusted', 'disabled: run lexical-index enable');
INSERT INTO meta (key, value) VALUES ('migration:folders:85:reserved', '1');
INSERT INTO job_fair_frontier (fair_class, fair_rank) VALUES (0, 0), (1, 0), (2, 0);
`

export const CORE_BASELINE_SQL = CORE_BASELINE_DDL + SEED

export const CORE_BASELINE_CHECKSUM = "2818c3aa597b9a10bce52a58f4b5f8d95180b4df0fdbce1b85455db633f0b109"

/** Every table the baseline creates, read from its DDL. */
export const CORE_BASELINE_TABLES: readonly string[] = [...CORE_BASELINE_DDL.matchAll(/^CREATE TABLE (\w+) \(/gmu)]
  .map((match) => match[1] ?? "")

/** Throws unless the current schema has every table in `tables`. Used after an install and before an adoption. */
export async function verifyTablesExist(tx: Transaction, version: number, tables: readonly string[]): Promise<void> {
  const present = await tx.query<{ readonly table_name: string }>(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' AND table_name = ANY($1::text[])`,
    [[...tables]],
  )
  const names = new Set(present.rows.map((row) => row.table_name))
  const missing = tables.find((table) => !names.has(table))
  if (missing !== undefined) throw new MigrationVerificationError(version, missing)
}

export const CORE_BASELINE_MIGRATION: Migration = {
  version: 1,
  name: "baseline",
  sql: CORE_BASELINE_SQL,
  checksum: CORE_BASELINE_CHECKSUM,
  verify: (tx) => verifyTablesExist(tx, 1, CORE_BASELINE_TABLES),
}
