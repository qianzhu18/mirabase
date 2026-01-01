# @mirabase/database

The shared database ports: `Db`, `Queryable` and transactions, connection borrowing, transaction sequencing, PostgreSQL tenant-scope statements, and the single `AsyncLocalStorage` tenant context. No runtime dependencies.

- `createPooledDatabase` borrows one connection per transaction and keeps every participant on it from `BEGIN` and the tenant `SET LOCAL` to `COMMIT` or `ROLLBACK`; a failed rollback marks the connection for disposal.
- `createSessionDatabase` serializes statements and transactions on a dedicated connection.
- Callbacks receive query capability only, never the ability to release a connection or close the pool.
- `bindDbToScope` applies its tenant only when the caller has none; tenant names are validated before they reach a PostgreSQL setting.
- The engine owns the driver (`node-postgres`), migrations and repositories; this package only defines the transaction boundary.
- Checks: `pnpm --filter @mirabase/database build`, then `test` and `typecheck`. Real-PostgreSQL behavior (row-level security, concurrency) is covered by the engine's integration tests.
