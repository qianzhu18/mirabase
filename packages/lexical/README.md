# @mirabase/lexical

Tokenization and normalization shared by documents and queries for full-text search. Both sides go through `normalizeForMatch` (NFKC, removal of soft hyphens, zero-width characters and byte-order marks, rejoining CJK words split by a single line break). `segmentForFts` produces query terms: letter-and-digit words in any script (at most 64 code points each) and single CJK characters.

- Public entry point: the package root only.
- Dependencies: none at run time. No database, network, environment variables or providers.
- Changing document-side rules only affects text indexed afterwards; re-index stored chunks to apply them.
- Checks: `pnpm --filter @mirabase/lexical... build`, then `test` and `typecheck`.
