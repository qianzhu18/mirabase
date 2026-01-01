# recall

Retrieval: candidates from the lexical index, the vector index and memories, fusion, reranking, the context compiler
and cited answers. Layer: pipelines.

- **Entry points:** `retrieval-candidates.ts` and `recall-candidates.ts` (candidate branches and fusion),
  `search.ts`, `context-router/route-context.ts` (the context compiler behind `POST /v2/retrieval/context`),
  `retrieval-profiles.ts` (retrieval controls), `answer-citations.ts` (citation checks).
- **Invariants:** candidates are only leads. Every candidate, whatever its source, is rechecked against the main
  database for access and for being the current version before anything is returned
  (`rehydrateAuthorizedRecallCandidates`); a new source produces candidate ids and does not read content or decide
  access itself.
