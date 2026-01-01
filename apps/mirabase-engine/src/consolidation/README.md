# consolidation

Distillation of memories from an Entry and the relations between memories. Layer: pipelines.

- **Entry points:** `entry-distillation.ts` (distill one Entry, write its memories and provenance in one transaction;
  called from `ingest/stage-distill.ts`), `attribute-revision.ts` (linking successive values of one attribute),
  `fact-links.ts`, `fact-suppressions.ts`.
- **Invariants:** a new extraction replaces the stale memories of an edited Entry in the same transaction, so there is
  no moment without memories.
