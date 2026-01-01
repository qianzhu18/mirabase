# entries

Entries and their immutable versions: creating, updating, moving between Spaces, retrying, and the stored original of
each version. Layer: domain.

- **Entry points:** `entry-create.ts` and `entries.ts` (create and update), `entry-version.ts`, `content-storage.ts`
  (originals), `entry-retry.ts` (retrying a failed version), `source-types.ts` (reserved source types).
- **Invariants:** a version is never changed after it is written; a rename or revert writes a new version
  (`version-replay.ts`). Reads of an Entry go through the access predicates of `access/space-access.ts`.
