# @mirabase/chunking

Splits a document body into overlapping chunks and keeps the UTF-16 source range of every chunk. `chunkText` returns the chunk texts; `chunkSpans` returns `text`, `start` and `end`, where the range is half-open, includes the overlap, and matches the source text character for character once whitespace is normalized.

- Public entry point: the package root only.
- Dependencies: `@mirabase/text-boundaries`. No database, network, environment variables or providers.
- Changing the splitting rules only affects text chunked afterwards; stored chunks are re-chunked by reprocessing.
- Checks: `pnpm --filter @mirabase/chunking... build`, then `test` and `typecheck`.
