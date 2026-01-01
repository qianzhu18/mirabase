# paths

The path tree of a Space: nodes, tombstones, normalization and the read and write roots of a member. Layer: domain.

- **Entry points:** `normalize.ts` (pure; its results are stored, so changing it changes which stored paths match),
  `store.ts` (the only writer of the path tables), `tree.ts` and `resolve.ts` (reads), `write-root.ts` and
  `read-root.ts` (the directory limits of a member).
- **Invariants:** writes need a `PathWriter`, which is only handed out under the Space write lock (`openPathWriter`);
  a test fails if another module writes the path tables.
