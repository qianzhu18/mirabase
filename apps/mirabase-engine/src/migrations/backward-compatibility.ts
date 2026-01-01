/**
 * Backward-compatible migrations, the precondition for zero-downtime upgrades.
 *
 * A zero-downtime upgrade migrates first and then rolls the image, so old code runs on the new database in between, and
 * restarts on it if the rollout is rolled back. Old binaries do not know the new migrations, so the author's
 * declaration (`Migration.backwardCompatible`) is written to `mirabase_migrations.backward_compatible` when the
 * migration runs. An older engine keeps working when every ledger row newer than itself is marked compatible and
 * refuses otherwise (`MigrationFutureVersionError`); a missing column counts as unmarked. Equivalently, the highest
 * unmarked migration is the lowest code version that can read the database (`minimumCodeVersion`).
 *
 * A migration is compatible when every read and write of the previous version gives the same result afterwards. In
 * practice only additions qualify:
 * - A nullable column with an allowlisted type (`COLUMN_TYPES`), at most a constant default, and no constraint. SERIAL
 *   and domain types carry hidden NOT NULL or constraints; a function default rewrites the table under an exclusive
 *   lock.
 * - A new table with its own indexes, RLS and policies. Its foreign keys must be `ON DELETE CASCADE`: otherwise old
 *   code is blocked when it deletes the parent row, and `SET NULL` can block too. `CREATE TABLE` may not use
 *   `IF NOT EXISTS` (an existing table would pass as new) or have clauses after the parentheses (`INHERITS` would add
 *   child rows to old queries on the parent).
 * - An index built concurrently on an existing table (an `index` step). Plain columns only, and `WHERE` may only
 *   compare columns with constants: expressions and casts are evaluated on old code's writes and can fail them. A
 *   unique index must include a column added by the same migration without a default, so that rows written by old code
 *   hold NULL and cannot collide.
 *
 * Not compatible: dropping or renaming columns or tables, changing types, adding NOT NULL, CHECK, foreign key or unique
 * constraints to existing columns, backfilling or rewriting data, adding triggers or functions, changing RLS policies,
 * and new columns that are NOT NULL without a default or carry a constraint. These need a downtime upgrade or two
 * releases.
 *
 * A compatible shape does not make a migration declarable. If a new column narrows access (a scope, an exclusion flag,
 * a soft delete), old code that ignores it fails open during the rollout and after a rollback. 0115
 * `api-key-metadata-scope` is such a case and is not declared. The static check cannot see this; the author must.
 *
 * The check runs on what actually executes. A migration with `steps` executes the steps while `sql` only feeds the
 * checksum (`runner.ts`), so the steps must equal `sql` statement by statement (an `index` step adds `CONCURRENTLY`).
 * Statements are split by a small lexer that understands strings and comments, and anything it does not recognize
 * (quoted identifiers, dollar quoting, `E''`) is rejected.
 *
 * Three safeguards, all about schema shape only:
 * 1. The author's declaration. Undeclared means incompatible.
 * 2. The static check here (`backwardCompatibilityViolations`), an allowlist: a declared migration whose statements are
 *    not all of the forms above fails registry validation. Triggers on new tables, including
 *    `tenant_lifecycle_write_fence`, are not allowlisted, because old code deleting a parent row cascades into the new
 *    table and fires them.
 * 3. The list pinned in `backward-compatibility.test.ts`, which must change with every declaration so that a reviewer
 *    sees it.
 *
 * Data written by new code must also stay readable by old code during a rollout (new enum values, new JSON fields);
 * that is release discipline and outside this check.
 */

import type { Queryable } from "../db/db-contract.js"

import { CORE_TRACK } from "./types.js"
import type { Migration } from "./types.js"

/** Ledger column that records the declaration. Old binaries read it by this name. Do not rename. */
export const LEDGER_COMPATIBILITY_COLUMN = "backward_compatible"

/**
 * Expression that reads the flag; `m` is the ledger alias. It yields FALSE when the column is missing instead of
 * failing: the runtime role opens the database read-only, and the column may not exist yet.
 */
export const LEDGER_COMPATIBILITY_SQL = `COALESCE((to_jsonb(m) ->> '${LEDGER_COMPATIBILITY_COLUMN}')::boolean, FALSE)`

export type SchemaCompatibility = {
  readonly head: number
  /**
   * Highest migration not marked compatible: the code's migration list must reach at least this version to read the
   * database.
   */
  readonly minimumCodeVersion: number
  /**
   * Number of distinct versions in the ledger. Versions are consecutive from 1, so a value below `head` reveals a gap
   * that `max` hides. Not checked when omitted.
   */
  readonly versions?: number
}

const NO_MIGRATIONS: SchemaCompatibility = { head: 0, minimumCodeVersion: 0, versions: 0 }

/**
 * Reads, for every track in the ledger (`ledger.ts`), the head and the compatibility minimum in one round trip. A
 * missing ledger is the caller's error to handle.
 */
export async function readLedgerCompatibility(db: Queryable): Promise<ReadonlyMap<string, SchemaCompatibility>> {
  const result = await db.query<{
    readonly track: string
    readonly head: number
    readonly minimum: number
    readonly versions: number
  }>(
    `SELECT m.track,
            max(m.version)::int AS head,
            COALESCE(max(m.version) FILTER (WHERE NOT m.${LEDGER_COMPATIBILITY_COLUMN}), 0)::int AS minimum,
            count(DISTINCT m.version)::int AS versions
       FROM mirabase_migrations AS m
      GROUP BY m.track`,
  )
  return new Map(result.rows.map((row) => [
    row.track,
    { head: Number(row.head), minimumCodeVersion: Number(row.minimum), versions: Number(row.versions) },
  ]))
}

/** One track of `readLedgerCompatibility`; a track with no rows has head 0. */
export async function readSchemaCompatibility(db: Queryable, track: string = CORE_TRACK): Promise<SchemaCompatibility> {
  return (await readLedgerCompatibility(db)).get(track) ?? NO_MIGRATIONS
}

/** The track in the ledger that the code has no migrations for, if any: the database belongs to another build. */
export function unknownLedgerTrack(
  ledger: ReadonlyMap<string, SchemaCompatibility>,
  heads: ReadonlyMap<string, number>,
): string | undefined {
  return [...ledger.keys()].find((track) => !heads.has(track))
}

/**
 * Whether code whose tracks end at `heads` can serve a database with this ledger: every track of the code serves
 * (`schemaServesCode`), and the ledger has no track the code does not know.
 */
export function ledgerServesTracks(
  ledger: ReadonlyMap<string, SchemaCompatibility>,
  heads: ReadonlyMap<string, number>,
): boolean {
  if (unknownLedgerTrack(ledger, heads) !== undefined) return false
  return [...heads].every(([track, head]) => schemaServesCode(ledger.get(track) ?? NO_MIGRATIONS, head))
}

/**
 * Whether code whose migration list ends at `codeVersion` can serve this database.
 *
 * A database behind the code cannot be served. A database ahead can only if every extra migration is marked compatible.
 * A gap in the ledger also fails: `max` looks complete but one migration's tables are missing.
 */
export function schemaServesCode(schema: SchemaCompatibility, codeVersion: number): boolean {
  if (schema.head < codeVersion) return false
  if (schema.versions !== undefined && schema.versions < schema.head) return false
  return schema.minimumCodeVersion <= codeVersion
}

type Token =
  | { readonly kind: "word"; readonly text: string }
  | { readonly kind: "number"; readonly text: string }
  | { readonly kind: "string"; readonly text: string }
  | { readonly kind: "punct"; readonly text: string }

type Statement = readonly Token[]
type Lexed = { readonly statements: readonly Statement[]; readonly problem?: string }

const TWO_CHARACTER_PUNCTUATION = ["::", "<>", "!=", "<=", ">="] as const

/**
 * Splits SQL into statements and tokens. Accepts only forms that are unambiguous under
 * `standard_conforming_strings = on` and reports anything else as `problem`: a misread here would let a destructive
 * statement into the database marked compatible.
 */
function lex(sql: string): Lexed {
  const statements: Token[][] = []
  let current: Token[] = []
  let at = 0
  const fail = (problem: string): Lexed => ({ statements: [], problem })
  while (at < sql.length) {
    const char = sql.charAt(at)
    const pair = sql.slice(at, at + 2)
    if (char === " " || char === "\t" || char === "\n" || char === "\r" || char === "\f") {
      at += 1
    } else if (pair === "--") {
      // A PostgreSQL line comment ends at \n or \r (`non_newline` in scan.l is `[^\n\r]`). Treating only \n as the end
      // would hide a statement after \r that the database executes.
      let end = at
      while (end < sql.length && sql.charAt(end) !== "\n" && sql.charAt(end) !== "\r") end += 1
      at = end
    } else if (pair === "/*") {
      // PostgreSQL block comments nest.
      let depth = 1
      at += 2
      while (at < sql.length && depth > 0) {
        if (sql.startsWith("/*", at)) {
          depth += 1
          at += 2
        } else if (sql.startsWith("*/", at)) {
          depth -= 1
          at += 2
        } else {
          at += 1
        }
      }
      if (depth > 0) return fail("unterminated block comment")
    } else if (char === "'") {
      // A quote directly after a letter is E'', B'', X'', U&'' or N'': their escape rules differ, so they are rejected.
      if (at > 0 && /[A-Za-z0-9_&]/.test(sql.charAt(at - 1))) return fail("prefixed string (E'', B'', X'', U&'')")
      let text = ""
      at += 1
      for (;;) {
        if (at >= sql.length) return fail("unterminated string")
        const inner = sql.charAt(at)
        if (inner === "\\") return fail("backslash inside a string")
        if (inner !== "'") {
          text += inner
          at += 1
        } else if (sql.charAt(at + 1) === "'") {
          text += "'"
          at += 2
        } else {
          at += 1
          break
        }
      }
      current.push({ kind: "string", text })
    } else if (char === '"') {
      return fail("quoted identifier")
    } else if (char === "$") {
      return fail("dollar-quoted function body, anonymous block or parameter placeholder")
    } else if (/[A-Za-z_]/.test(char)) {
      let end = at + 1
      while (end < sql.length && /[A-Za-z0-9_]/.test(sql.charAt(end))) end += 1
      current.push({ kind: "word", text: sql.slice(at, end).toLowerCase() })
      at = end
    } else if (/[0-9]/.test(char)) {
      let end = at + 1
      while (end < sql.length && /[0-9.]/.test(sql.charAt(end))) end += 1
      if (/[A-Za-z_]/.test(sql.charAt(end))) return fail("digit immediately followed by a letter")
      current.push({ kind: "number", text: sql.slice(at, end) })
      at = end
    } else if (char === ";") {
      if (current.length > 0) statements.push(current)
      current = []
      at += 1
    } else if (char < "!" || char > "~") {
      // JavaScript's \s matches a no-break space and PostgreSQL's whitespace does not, so its parse outside comments
      // and strings is unclear.
      return fail("non-ASCII character outside comments and strings")
    } else if ((TWO_CHARACTER_PUNCTUATION as readonly string[]).includes(pair)) {
      current.push({ kind: "punct", text: pair })
      at += 2
    } else {
      current.push({ kind: "punct", text: char })
      at += 1
    }
  }
  if (current.length > 0) statements.push(current)
  return { statements }
}

function render(tokens: Statement): string {
  return tokens.map((token) => (token.kind === "string" ? `'${token.text.replaceAll("'", "''")}'` : token.text)).join(" ")
}

const isWord = (token: Token | undefined, ...texts: readonly string[]): token is Token =>
  token?.kind === "word" && (texts.length === 0 || texts.includes(token.text))

const isPunct = (token: Token | undefined, text: string): boolean => token?.kind === "punct" && token.text === text

/**
 * Returns the dotted form if `tokens[at]` starts a schema-qualified table name, else `undefined`. A dotted name never
 * equals a new table's name: after creating a table named `public`, `CREATE POLICY p ON public.entries` still targets
 * the existing `entries`.
 */
function qualifiedName(tokens: Statement, at: number): string | undefined {
  const first = tokens[at]
  if (!isWord(first) || !isPunct(tokens[at + 1], ".")) return undefined
  const second = tokens[at + 2]
  return `${first.text}.${second?.text ?? ""}`
}

function wordsAt(tokens: Statement, at: number, words: readonly string[]): boolean {
  return words.every((word, offset) => isWord(tokens[at + offset], word))
}

function hasWords(tokens: Statement, words: readonly string[]): boolean {
  return tokens.some((_token, at) => wordsAt(tokens, at, words))
}

/** Index of the parenthesis matching the one at `tokens[open]`, or -1. */
function closing(tokens: Statement, open: number): number {
  let depth = 0
  for (let at = open; at < tokens.length; at += 1) {
    if (isPunct(tokens[at], "(")) depth += 1
    if (isPunct(tokens[at], ")")) {
      depth -= 1
      if (depth === 0) return at
    }
  }
  return -1
}

function splitOutsideParentheses(tokens: Statement, separator: (token: Token) => boolean): readonly Statement[] {
  const parts: Token[][] = [[]]
  let depth = 0
  for (const token of tokens) {
    if (isPunct(token, "(")) depth += 1
    if (isPunct(token, ")")) depth -= 1
    if (depth === 0 && separator(token)) parts.push([])
    else parts.at(-1)?.push(token)
  }
  return parts
}

const isComma = (token: Token): boolean => isPunct(token, ",")

/**
 * Types allowed for a new column. The `SERIAL` family carries NOT NULL and a sequence default (a table rewrite), and
 * domain types can carry NOT NULL or CHECK; neither is visible in the column definition.
 */
const COLUMN_TYPES = new Set([
  "text", "varchar", "integer", "int", "bigint", "smallint", "boolean", "bool", "jsonb", "json",
  "timestamptz", "timestamp", "date", "uuid", "bytea", "real", "numeric", "decimal",
])
const SIZED_COLUMN_TYPES = new Set(["varchar", "numeric", "decimal"])

/** End of the type starting at `at`, or undefined if the type is not allowlisted. */
function typeEnd(tokens: Statement, at: number): number | undefined {
  const first = tokens[at]
  if (!isWord(first)) return undefined
  let end: number
  if (first.text === "double" && isWord(tokens[at + 1], "precision")) end = at + 2
  else if (COLUMN_TYPES.has(first.text)) end = at + 1
  else return undefined
  if (SIZED_COLUMN_TYPES.has(first.text) && isPunct(tokens[end], "(")) {
    const close = closing(tokens, end)
    const size = tokens.slice(end + 1, close)
    const wellFormed = (size.length === 1 || size.length === 3)
      && size.every((token, index) => (index === 1 ? isComma(token) : token.kind === "number"))
    if (close === -1 || !wellFormed) return undefined
    end = close + 1
  }
  while (isPunct(tokens[end], "[") && isPunct(tokens[end + 1], "]")) end += 2
  return end
}

/**
 * End of the constant starting at `at` and whether it is NULL, or undefined if it is not a constant. Function calls,
 * even `now()`, are not constants.
 */
function literalEnd(tokens: Statement, at: number): { readonly end: number; readonly isNull: boolean } | undefined {
  const first = tokens[at]
  if (first === undefined) return undefined
  if (first.kind === "string") {
    if (!isPunct(tokens[at + 1], "::")) return { end: at + 1, isNull: false }
    const end = typeEnd(tokens, at + 2)
    return end === undefined ? undefined : { end, isNull: false }
  }
  if (first.kind === "number") return { end: at + 1, isNull: false }
  if ((isPunct(first, "-") || isPunct(first, "+")) && tokens[at + 1]?.kind === "number") return { end: at + 2, isNull: false }
  if (isWord(first, "true", "false")) return { end: at + 1, isNull: false }
  if (isWord(first, "null")) return { end: at + 1, isNull: true }
  return undefined
}

type AddedColumn = { readonly name: string; readonly hasDefault: boolean }

/** `ADD COLUMN name type [COLLATE x] [DEFAULT constant] [NULL]` and nothing else. */
function addColumnAction(action: Statement): { readonly column?: AddedColumn; readonly problem?: string } {
  if (!wordsAt(action, 0, ["add", "column"])) return { problem: `action other than adding a column: ${render(action).slice(0, 60)}` }
  if (wordsAt(action, 2, ["if", "not", "exists"])) {
    return { problem: "ADD COLUMN with IF NOT EXISTS: an existing column of the same name would pass as the new one" }
  }
  const nameToken = action[2]
  if (!isWord(nameToken)) return { problem: "cannot read the name of the new column" }
  const name = nameToken.text
  let at = typeEnd(action, 3)
  if (at === undefined) {
    return { problem: `new column ${name}: type is not on the allow-list (SERIAL and domain types bring NOT NULL, constraints or a table rewrite)` }
  }
  if (isWord(action[at], "collate") && isWord(action[at + 1])) at += 2
  let hasDefault = false
  if (isWord(action[at], "default")) {
    const literal = literalEnd(action, at + 1)
    if (literal === undefined) return { problem: `new column ${name}: default is not a constant (a function default rewrites the whole table under an exclusive lock)` }
    hasDefault = !literal.isNull
    at = literal.end
  }
  if (isWord(action[at], "null")) at += 1
  const rest = action.slice(at)
  if (rest.length === 0) return { column: { name, hasDefault } }
  if (hasWords(rest, ["not", "null"])) return { problem: `new column ${name} is NOT NULL` }
  return { problem: `new column ${name} has ${(rest[0]?.text ?? "").toUpperCase()}` }
}

type IndexStatement = {
  readonly unique: boolean
  readonly concurrently: boolean
  readonly ifNotExists: boolean
  readonly name: string
  readonly table: string
  /** What follows the table name: `[USING x] (columns…) [INCLUDE (…)] [WITH (…)] [WHERE …]`. */
  readonly rest: Statement
}

function indexStatement(statement: Statement): IndexStatement | undefined {
  if (!isWord(statement[0], "create")) return undefined
  let at = 1
  const unique = isWord(statement[at], "unique")
  if (unique) at += 1
  if (!isWord(statement[at], "index")) return undefined
  at += 1
  const concurrently = isWord(statement[at], "concurrently")
  if (concurrently) at += 1
  const ifNotExists = wordsAt(statement, at, ["if", "not", "exists"])
  if (ifNotExists) at += 3
  const name = statement[at]
  if (!isWord(name) || !isWord(statement[at + 1], "on")) return undefined
  at += 2
  if (isWord(statement[at], "only")) at += 1
  const table = statement[at]
  if (!isWord(table)) return undefined
  return { unique, concurrently, ifNotExists, name: name.text, table: qualifiedName(statement, at) ?? table.text, rest: statement.slice(at + 1) }
}

/** `column IS [NOT] NULL` or `column =|<>|!= constant`: predicates whose evaluation cannot fail. */
function isSimplePredicateTerm(term: Statement): boolean {
  if (!isWord(term[0])) return false
  if (wordsAt(term, 1, ["is", "null"])) return term.length === 3
  if (wordsAt(term, 1, ["is", "not", "null"])) return term.length === 4
  const operator = term[1]
  if (operator?.kind !== "punct" || !["=", "<>", "!="].includes(operator.text)) return false
  const value = term[2]
  return term.length === 3 && value !== undefined
    && (value.kind === "string" || value.kind === "number" || isWord(value, "true", "false"))
}

/**
 * Problems of an index on an existing table. Old code maintains it on every write, so nothing in it may fail at write
 * time, and a unique index must not make rows written by old code collide.
 */
function existingTableIndexProblems(index: IndexStatement, added: ReadonlyMap<string, AddedColumn> | undefined): readonly string[] {
  const { rest, name, table } = index
  const problems: string[] = []
  let at = isWord(rest[0], "using") && isWord(rest[1]) ? 2 : 0
  const close = isPunct(rest[at], "(") ? closing(rest, at) : -1
  if (close === -1) return [`cannot read the columns of index ${name} on existing table ${table}`]
  const keyColumns: string[] = []
  for (const key of splitOutsideParentheses(rest.slice(at + 1, close), isComma)) {
    // A column name may be followed by an operator class, ASC/DESC or NULLS FIRST/LAST, all words; a parenthesis or
    // operator means an expression.
    const column = key[0]
    if (!isWord(column) || key.length > 4 || !key.every((token) => token.kind === "word")) {
      problems.push(`index ${name} on existing table ${table} has an expression: rows written by the old code may make it fail`)
    } else {
      keyColumns.push(column.text)
    }
  }
  at = close + 1
  if (wordsAt(rest, at, ["nulls", "not", "distinct"])) {
    problems.push(`index ${name} uses NULLS NOT DISTINCT: NULLs written by the old code would collide`)
    at += 3
  }
  for (const clause of ["include", "with"] as const) {
    if (!isWord(rest[at], clause) || !isPunct(rest[at + 1], "(")) continue
    const end = closing(rest, at + 1)
    const plain = rest.slice(at + 2, end).every((token) => token.kind !== "punct" || token.text === "," || token.text === "=")
    if (end === -1 || !plain) return [...problems, `cannot read the ${clause.toUpperCase()} clause of index ${name} on existing table ${table}`]
    at = end + 1
  }
  if (isWord(rest[at], "where")) {
    const predicate = rest.slice(at + 1)
    const terms = splitOutsideParentheses(predicate, (token) => isWord(token, "and"))
    if (predicate.some((token) => isPunct(token, "(")) || !terms.every(isSimplePredicateTerm)) {
      problems.push(`index ${name} on existing table ${table}: WHERE is not a simple comparison of a column with a constant; rows written by the old code may make it fail`)
    }
    at = rest.length
  }
  if (at < rest.length) problems.push(`index ${name} on existing table ${table} is followed by an unrecognised clause: ${render(rest.slice(at)).slice(0, 40)}`)
  if (index.unique && !keyColumns.some((column) => added?.get(column)?.hasDefault === false)) {
    problems.push(
      `unique index ${name} on existing table ${table} does not include a column added in this migration (one without a default, so the old code writes NULL): writes from the old code may collide with it`,
    )
  }
  return problems
}

type Executed = {
  readonly statement: Statement
  /**
   * Name of the `index` step that builds this index concurrently outside a transaction; unset for statements run in a
   * transaction.
   */
  readonly indexStep?: string
}

/**
 * Statements the migration actually executes, in order. With `steps`, the steps execute and `sql` only feeds the
 * checksum.
 */
function executionPlan(migration: Migration, violations: string[]): readonly Executed[] | undefined {
  const declared = lex(migration.sql)
  if (declared.problem !== undefined) {
    violations.push(`unrecognised syntax in sql: ${declared.problem}`)
    return undefined
  }
  if (migration.steps === undefined) return declared.statements.map((statement) => ({ statement }))

  const plan: Executed[] = []
  for (const step of migration.steps) {
    if (step.kind === "batch" || step.kind === "autocommit") {
      violations.push(`steps contains a ${step.kind} step: a compatible migration does not rewrite data or clean up outside a transaction`)
      continue
    }
    const lexed = lex(step.sql)
    if (lexed.problem !== undefined) {
      violations.push(`unrecognised syntax in steps: ${lexed.problem}`)
      return undefined
    }
    if (step.kind === "transaction") {
      for (const statement of lexed.statements) plan.push({ statement })
      continue
    }
    const [statement, ...extra] = lexed.statements
    if (statement === undefined || extra.length > 0) {
      violations.push(`index step ${step.name} must be exactly one statement`)
      continue
    }
    plan.push({ statement, indexStep: step.name })
  }
  // The checksum freezes `sql` while `steps` run, so both must match statement by statement.
  const executed = plan.map((item) =>
    render(item.indexStep === undefined ? item.statement : item.statement.filter((token) => !isWord(token, "concurrently"))),
  )
  const frozen = declared.statements.map(render)
  if (executed.length !== frozen.length || executed.some((statement, index) => statement !== frozen[index])) {
    violations.push("the statements run by steps differ from sql: the checksum covers sql, but steps is what runs")
  }
  return plan
}

/**
 * Returns where a migration declared backward compatible is not purely additive; an empty array passes.
 *
 * An allowlist, not a denylist: an unrecognized statement is a violation. Sending a harmless migration down the
 * downtime path is better than letting an unknown form into the database marked compatible.
 */
export function backwardCompatibilityViolations(migration: Migration): readonly string[] {
  const violations: string[] = []
  if (migration.detectLegacy !== undefined) violations.push("has detectLegacy: a compatible migration must be a new migration")
  const plan = executionPlan(migration, violations)
  if (plan === undefined) return violations

  // Accumulated in execution order: a table or column is new only after the statement that creates it. Steps commit
  // separately, so a step that touches an existing table before a later `CREATE TABLE` of the same name has already
  // taken effect.
  const newTables = new Set<string>()
  const newColumns = new Map<string, Map<string, AddedColumn>>()

  for (const { statement, indexStep } of plan) {
    const index = indexStatement(statement)
    if (indexStep !== undefined) {
      if (index === undefined || index.name !== indexStep) {
        violations.push(`index step ${indexStep} is not a CREATE INDEX of the same name`)
        continue
      }
      if (!index.concurrently) violations.push(`index step ${indexStep} has no CONCURRENTLY`)
    }
    if (index !== undefined) {
      if (index.ifNotExists) violations.push(`index ${index.name} has IF NOT EXISTS: an existing index of the same name would pass as built`)
      if (indexStep === undefined && index.concurrently) {
        violations.push(`index ${index.name}: CONCURRENTLY is only allowed in an index step`)
      }
      if (newTables.has(index.table)) continue
      if (indexStep === undefined) {
        violations.push(`index ${index.name} is built inside the transaction on existing table ${index.table} with no matching concurrent index step: it would block writes for a long time`)
      }
      violations.push(...existingTableIndexProblems(index, newColumns.get(index.table)))
      continue
    }

    if (wordsAt(statement, 0, ["create", "table"])) {
      if (wordsAt(statement, 2, ["if", "not", "exists"])) {
        violations.push("CREATE TABLE with IF NOT EXISTS: an existing table of the same name would pass as the new one")
        continue
      }
      const table = statement[2]
      const close = isPunct(statement[3], "(") ? closing(statement, 3) : -1
      if (!isWord(table) || close === -1) {
        violations.push(`statement not on the allow-list: ${render(statement).slice(0, 80)}`)
        continue
      }
      if (close !== statement.length - 1) {
        violations.push(`new table ${table.text}: clauses after the definition are not accepted (INHERITS, PARTITION, AS, WITH)`)
      }
      // Each REFERENCES must be followed by ON DELETE CASCADE before the next REFERENCES or the end of the element.
      const releases = splitOutsideParentheses(statement.slice(4, close), isComma).every((element) =>
        element.every((token, at) => {
          if (!isWord(token, "references")) return true
          const next = element.findIndex((later, position) => position > at && isWord(later, "references"))
          return hasWords(element.slice(at, next === -1 ? element.length : next), ["on", "delete", "cascade"])
        }),
      )
      if (!releases) {
        violations.push(
          `new table ${table.text}: not every foreign key has ON DELETE CASCADE; the old code would be blocked when it deletes the parent row (SET NULL also blocks on a NOT NULL column or a composite key)`,
        )
      }
      newTables.add(table.text)
      continue
    }

    if (wordsAt(statement, 0, ["alter", "table"])) {
      const at = isWord(statement[2], "only") ? 3 : 2
      const table = statement[at]
      const actions = splitOutsideParentheses(statement.slice(at + 1), isComma)
      if (!isWord(table) || !actions.some((action) => wordsAt(action, 0, ["add", "column"]))) {
        const rls = isWord(table) && isWord(statement[at + 1], "enable", "force")
          && wordsAt(statement, at + 2, ["row", "level", "security"]) && statement.length === at + 5
        if (!rls) violations.push(`statement not on the allow-list: ${render(statement).slice(0, 80)}`)
        else if (!newTables.has(table.text)) violations.push(`changes row-level security of existing table ${table.text}`)
        continue
      }
      const known = newColumns.get(table.text) ?? new Map<string, AddedColumn>()
      newColumns.set(table.text, known)
      for (const action of actions) {
        const added = addColumnAction(action)
        if (added.problem !== undefined) violations.push(`${table.text}: ${added.problem}`)
        if (added.column !== undefined) known.set(added.column.name, added.column)
      }
      continue
    }

    if (wordsAt(statement, 0, ["create", "policy"]) && isWord(statement[2]) && isWord(statement[3], "on")) {
      const table = statement[4]
      if (isWord(table)) {
        const name = qualifiedName(statement, 4) ?? table.text
        if (!newTables.has(name)) violations.push(`changes row-level security of existing table ${name}`)
        continue
      }
    }

    const last = statement.at(-1)
    if (wordsAt(statement, 0, ["comment", "on"]) && isWord(statement.at(-2), "is")
      && (last?.kind === "string" || isWord(last, "null"))) continue
    violations.push(`statement not on the allow-list: ${render(statement).slice(0, 80)}`)
  }
  return violations
}
