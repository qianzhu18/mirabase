# lifecycle

Deletion, purge, export and the retention sweeps. Layer: domain.

- **Entry points:** `purge.ts` and `purge-relational.ts` (purging an Entry and what was derived from it),
  `release-objects.ts` (originals in the object store), `export.ts`, and one `*-retention.ts` per retained table.
- **Invariants:** a delete first writes a tombstone, which hides the Entry from every read at once; cleanup jobs then
  remove what was derived from it. Originals are kept until purge, so a restore does not need the client to upload
  again.
