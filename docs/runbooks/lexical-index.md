# Lexical side index: operations

The design summary lives in the header of `apps/mirabase-engine/src/migrations/chunk-lexemes-schema.ts`. This page holds
the operating procedures: how to turn the index on and off, repair it and move the database.

## Two switches

- **Side table maintained or not**: decided by three triggers in the database (`chunk_lexemes_sync` on `chunks`,
  `entry_lexemes_sync` on `entries`, `chunk_lexemes_removed` on `chunk_lexemes`). Migrations do not create them.
  A newly migrated database has an empty side table and a `disabled: …` flag in `meta`. Writes cost the same as without
  the index: no triggers, no `FOR SHARE` on entries, no removal marks.
- **Reads use it or not**: decided per process by `MIRABASE_LEXICAL_INDEX` (`recall/lexical-index-switch.ts`, default
  `off`). When off, lexical candidates never call the candidate function and the statement is byte for byte the
  one from before the index existed; the worker runs no rekeying, health query or vacuum, and the
  startup check only verifies the schema shape. When on while the flag is still present, the candidate function returns
  NULL for everyone and reads use the original statement.

## Turn it on

The service keeps running. Run as the migration role; the command holds the migration lock
(`ops/lexical-index-cli.ts`).

1. Confirm PostgreSQL 17 and that the runtime role has MAINTAIN on `chunk_lexemes` (the migrate command grants it).
   Without it, Spaces that ever had rows deleted keep using the original statement forever: slow, but no leak. The
   worker logs `worker.lexeme_vacuum_unavailable` at startup in that case.
2. `node dist/ops/lexical-index-cli.js enable` in the engine image, with the migration settings (for example
   `docker run --rm --env-file mirabase.env --env-file mirabase-admin.env <image> node dist/ops/lexical-index-cli.js enable`;
   from a checkout, `pnpm -C apps/mirabase-engine lexical-index enable`)
   - One transaction sets the flag to `enabling: …`, truncates the side table and both queues, and creates the backfill
     read policy and the three triggers (one `LOCK TABLE` taking SHARE ROW EXCLUSIVE on `entries`, then `chunks`).
   - Backfill runs in batches by chunk id, one transaction per batch. Progress is stored in `meta` under
     `chunk_lexemes:enable_cursor`; if interrupted, rerun the same command and it resumes.
   - A final transaction compares row counts, drops the backfill read policy, verifies the schema shape and removes the
     flag. Until the flag is removed every read uses the original statement. If the counts differ, the cursor is
     deleted and the next run rebuilds the whole table.
   - Each transaction waits at most 0.5 s for locks (`lock_timeout`, shorter than the default 1 s `deadlock_timeout`, so
     this command is the one that gives way). On timeout it rolls back, backs off and retries, up to 20 times. Service
     writes queue behind it for at most that long.
   - Backfill takes `FOR KEY SHARE` on the chunks it reads and `FOR SHARE` on their entries, like the chunk trigger.
     Without the chunk lock a concurrently deleted chunk fails the foreign key; without the entry lock a batch whose
     snapshot predates a trash or version change would insert rows that the entry trigger can no longer delete.
3. Restart processes with `MIRABASE_LEXICAL_INDEX=on`. The order of steps 2 and 3 may be swapped: reads switch only once
   step 2 has removed the flag.

## Turn it off

1. Set `MIRABASE_LEXICAL_INDEX=off` and restart, so reads return to the original statement.
2. `node dist/ops/lexical-index-cli.js disable` (run as in step 2 above): one transaction writes the `disabled: …` flag, drops the three
   triggers (ACCESS EXCLUSIVE on `entries` and `chunks`, so reads queue too, again at most 0.5 s per attempt; skipped
   when the triggers are already absent) and truncates the side table and both queues.

Writes then carry no extra cost. Turning it on again starts from step 2 above with a full backfill.

The startup check requires the three triggers to be all present or all absent; when absent, the flag must be present.
It also refuses to start if the backfill cursor exists without the flag (someone deleted the flag by hand).

## Removal marks and vacuum

Deleting a side-table row leaves its GIN entries until vacuum, and GIN has no per-tuple dead marker, so a probe still
visits the dead heap rows. Any statement that deletes side-table rows marks the Space dirty in `chunk_lexeme_removals`
(one row per Space), and that Space reads through the original statement until the worker clears the mark.

The worker (`recall/lexeme-removals.ts`) claims dirty marks, writes their floor (the next transaction id, `xid8`) in a
separate transaction, runs its own `VACUUM (VERBOSE) chunk_lexemes`, and clears a mark only when the removable horizon
has passed the floor, the report covers the table and an index scan, no dead rows were skipped for lack of a cleanup
lock, and index cleanup was not bypassed (including failsafe). Autovacuum and vacuums from other sessions are never
trusted. Old snapshots (long transactions, logical dumps, replication slots) hold the horizon back and keep the marks.
Vacuums run at least 10 s apart and at least 10 times the previous duration apart.

Watch `mirabase_lexical_vacuum_last_duration_seconds` and `mirabase_lexical_removal_oldest_mark_age_seconds`.

Table storage parameters (checked at startup) are a backstop: `autovacuum_vacuum_threshold = 2000`,
`autovacuum_vacuum_scale_factor = 0`, `vacuum_index_cleanup = on`. The worker's clearing rule depends on the last one.
After vacuum, terms whose posting list once grew into a tree keep one or two pages until a reindex.

Entries with many chunks moved to the trash are queued for rekeying instead of being deleted on the spot; their Space
uses the original statement until the queue drains.

## Rebuild and repair

- Rebuild the index with `REINDEX INDEX CONCURRENTLY chunk_lexemes_keys_ix`. The startup check ignores the invalid
  index while it is being built.
- Do not use tools that attach triggers to these tables (pg_repack and similar): the startup check refuses to start.
  Use `VACUUM` and the reindex above.
- When the startup sample finds missing rows or wrong keys it writes `chunk_lexemes:distrusted` to `meta`; every read
  then uses the original statement. Repair by rerunning `lexical-index enable` (full rebuild).
- If the secret changed (startup fails with `secret_fingerprint_mismatch`), set the fingerprint to the current secret
  and then run `enable`:

  ```sql
  UPDATE meta
     SET value = (SELECT encode(sha256(convert_to('mirabase.fts.fingerprint', 'UTF8') || s.secret), 'hex')
                    FROM chunk_lexeme_secret AS s)
   WHERE key = 'chunk_lexemes:secret_fingerprint';
  ```

## Restore and database moves

- `pg_dump` / `pg_restore` carry sequence values; nothing extra is needed.
- **Logical replication does not copy sequence values.** Before cutting over to the new instance, and before the engine
  starts there, advance the Space number sequence as the migration role. Otherwise new Spaces are numbered from 1 and
  key writes fail on the unique constraint of `no` until fixed:

  ```sql
  SELECT setval(pg_get_serial_sequence('chunk_lexeme_spaces', 'no'),
                GREATEST((SELECT max(no) FROM chunk_lexeme_spaces), 1));
  ```

- Move the `chunk_lexeme_secret` row together with the `chunk_lexemes:secret_fingerprint` entry in `meta`. Moving the
  tables without the secret makes startup fail with `secret_fingerprint_mismatch`; fix it as in the previous section.

## Tenant deletion

`purgeTenantRelationalRows` in `tenancy/tenant-deletion.ts` deletes chunks, and the foreign key cascades to the side
table. The Space number table and the removal mark table are deleted by their `tenant` column. The restrictive policy
`chunk_lexeme_spaces_retire` allows deleting a Space number only when the tenant has no entries, and the runtime role
has no UPDATE on that table (`RUNTIME_NO_UPDATE_TABLES` in `migrations/deploy.ts`). Numbers come from a non-cycling
identity column, so a recreated Space gets a new number and stale keys cannot match it.

## Schema

The tables, secret, functions, policies and the `disabled: …` flag of the index are part of the baseline migration
(`core-baseline.ts`), with the GIN index on the empty side table; no triggers. During `enable`, the extra read policy
`chunk_lexemes_backfill_read` admits rows only for the `*` scope (the backfill's `ON CONFLICT DO NOTHING` needs new rows
to pass a read policy); it is dropped when the backfill finishes, and the startup check tolerates it only while the flag
is `enabling: …`.

There is no separate migration to roll back. To stop using the index, turn it off as described above; its objects stay
in the schema and cost nothing while the triggers are absent.
