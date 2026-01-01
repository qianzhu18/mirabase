# @mirabase/evidence

Rules for locating evidence in a source: locator validation, conversion between UTF-16 chunk ranges and UTF-8 byte ranges, and projection of stored position facts into the public locators returned with search results and citations.

- Text, DOM and heading ranges are UTF-8 byte offsets, half-open. PDF pages start at 1; regions are normalized with the origin at the top left. Audio times are in milliseconds, rounded outwards.
- A chunk that spans several pages, segments or elements keeps all of its positions, in text order. When an exact position is not known, the locator falls back to the page, the text range or the heading; it never returns a partial exact position.
- `utf8ToCodePointOffset` and `codePointToUtf8Offset` are the single conversion point between wire offsets (UTF-8 bytes) and the engine's internal code-point offsets.
- `sourceQuoteMatches` requires a derived fact to carry a non-empty verbatim quote that is present in the current version of its source.
- Dependencies: Zod for wire validation only. No database, network, environment variables or providers.
- Checks: `pnpm --filter @mirabase/evidence build`, then `test` and `typecheck`.
