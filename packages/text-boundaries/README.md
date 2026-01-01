# @mirabase/text-boundaries

Cuts text and builds excerpts on word and sentence boundaries. `snapStart` and `snapEnd` return UTF-16 offsets; `excerpt` returns a normalized, truncated excerpt. It uses `Intl.Segmenter` and falls back to a hard cut when no boundary is available.

- Public entry point: the package root only.
- Dependencies: none at run time. No database, network, environment variables or providers.
- Checks: `pnpm --filter @mirabase/text-boundaries build`, then `test` and `typecheck`.
