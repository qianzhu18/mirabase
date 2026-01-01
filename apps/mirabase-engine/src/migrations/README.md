# Migrations

The schema is built by numbered, checksummed migrations (`open-registry.ts`). The runner (`runner.ts`) records each
one in the ledger table `mirabase_migrations` (track, version, name, checksum), and the engine refuses to start on a
database whose ledger does not match its migrations.

Migrations never run when the engine starts. Run them as a separate step: `node dist/migrate.js` (see
`docs/self-hosting.md`).

## Numbering

This repository's migrations are the **core** track. They are numbered from 1 and the sequence has no gaps.

- **Migration 1 is the baseline** (`core-baseline.ts`): the whole schema of the first public release, installed into an
  empty schema in one transaction. Later schema changes are migrations 2, 3, and so on.
- The next migration takes the next number. A number never means two different migrations.
- A released migration is frozen: its number, name, SQL and checksum never change. Fix a mistake with a new migration.
- A number lower than a database's head is never added.

## Tracks

The ledger key is `(track, version)`. A build that adds schema of its own on top of this engine (a fork, or a hosted
service) keeps its migrations in **its own track**, numbered from 1, and never takes a number from the core track. Each
of its migrations names the core migration it follows (`afterCore`), and the runner executes it right after that one.
The engine in this repository has the core track only.

A database belongs to the build that migrated it. This build refuses, before running any statement:

- a ledger with rows of a track it does not have (`MIGRATION_LEDGER_MISMATCH`);
- a schema that already has tables but no ledger (`MIGRATION_DATABASE_UNRECOGNIZED`): the baseline installs into an
  empty schema only;
- a ledger row whose name or checksum differs from the released migration (`MIGRATION_LEDGER_MISMATCH`,
  `MIGRATION_CHECKSUM_MISMATCH`).

## Adding a migration

1. Add a file for it (for example `0002-short-name.ts`) with the next number. Export the SQL, its SHA-256 checksum and
   a `Migration` object; add a `verify` function that checks the resulting catalog.
2. List it at the end of `CORE_MIGRATIONS` in `open-registry.ts`.
3. A new table with a `tenant` column gets row-level security, enabled and forced, with the statements of
   `tenant-rls-sql.ts`. `core-baseline.test.ts` pins the tables that have none; a table missing from both fails there.
4. Declare `backwardCompatible: true` only when the previous release works unchanged on the migrated database; the
   rules and the static check are in `backward-compatibility.ts`.

The number in a pull request is provisional: if another migration is merged first, yours takes the next number. Only
numbers in a released version are stable.

## Upgrading

`node dist/migrate.js` runs every pending migration under a session advisory lock, so several deployments may start it
at once. `node dist/migrate-rolling.js` runs only if every pending migration is declared backward compatible, for an
upgrade without downtime; with `MIRABASE_MIGRATION_PLAN_ONLY=1` it lists what it would run and changes nothing.

An engine opens a database that is ahead of it only while every newer migration is declared backward compatible. That
is what lets the previous release keep serving during a rolling upgrade, and start again after a rollback.
