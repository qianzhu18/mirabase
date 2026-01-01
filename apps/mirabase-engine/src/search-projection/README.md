# search-projection

The vector index: a rebuildable projection of chunks into PostgreSQL or Qdrant, and the dense candidate read side.
Layer: providers.

- **Entry points:** `search-index.ts` (the ports), `worker.ts` (the projection job stage), `pg-projection-store.ts` and
  `pg-candidate-index.ts` (PostgreSQL), `qdrant/` (Qdrant: `transport.ts` is its only outbound seam).
- **Invariants:** the index holds nothing that cannot be rebuilt from the main database. Writes are fenced by a
  watermark in PostgreSQL (`projection-watermark.ts`): an older version is refused, the same version replayed.
