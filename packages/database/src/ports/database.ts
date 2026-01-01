/**
 * The database contract of this repository. Engine code depends only on these types, never on a concrete driver.
 *
 * The surface is deliberately narrow: query, transaction, exec and close are the only members in use, and each extra
 * member is one more thing every driver must implement.
 */

/**
 * The result of one query: only `rows`.
 *
 * The affected-row count is left out: nothing reads it, and drivers name it differently.
 *
 * `rows` is read-only, which prevents sorting returned rows in place.
 */
export type QueryResult<Row = unknown> = {
  readonly rows: readonly Row[]
}

export type Queryable = {
  query<Row = unknown>(sql: string, params?: readonly unknown[]): Promise<QueryResult<Row>>
  /** Multi-statement DDL, used only by the migration runner. */
  exec(sql: string): Promise<readonly QueryResult[]>
}

/**
 * Transaction handle. Every statement of one transaction must run on the same connection; a connection pool does not
 * guarantee that by itself.
 */
export type Transaction = Queryable

export type Db = Queryable & {
  transaction<T>(callback: (tx: Transaction) => Promise<T>): Promise<T>
  close(): Promise<void>
}
