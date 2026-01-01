type EnvMap = Readonly<Record<string, string | undefined>>

/** Deployment switch for reading lexical candidates through the side table `chunk_lexemes` (migration 0128). */
export const LEXICAL_INDEX_ENV = "MIRABASE_LEXICAL_INDEX"

/**
 * Whether lexical candidates use the side-table index. Off by default: unset, empty or `off` is off, only the literal
 * `on` is on, and any other value fails at startup (`createEngine` calls this once before opening the database).
 *
 * When off:
 * - Lexical candidates never call `mirabase_fts_candidate_ids`; the statement is identical to the one before 0128
 *   (`recall/fts-statement-pre-0128.test.ts` compares it verbatim).
 * - The worker does not run the side-table key rewrite, health query or cleanup (`recall/lexeme-rekey.ts`,
 *   `recall/lexeme-removals.ts`).
 * - Opening the database checks only the side table's shape (`db/db-lexical-guard.ts`) and does not sample data,
 *   because sampling computes keys and inserts rows into the sequence-number table.
 *
 * Whether triggers maintain the side table is a separate, database-level setting: off after the migration (no triggers,
 * no write overhead) and switched by the operator commands `lexical-index enable` / `disable` (`ops/lexical-index.ts`).
 * Reads use the side table only when both are on.
 */
export function lexicalIndexEnabled(env: EnvMap): boolean {
  const raw = env[LEXICAL_INDEX_ENV]?.trim()
  if (raw === undefined || raw === "" || raw === "off") return false
  if (raw === "on") return true
  throw new Error(`${LEXICAL_INDEX_ENV}=${raw} is invalid; expected on or off (default off)`)
}
