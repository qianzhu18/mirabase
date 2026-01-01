# Changelog

All notable changes to the Mirabase Go SDK. The version follows the TypeScript and Python SDKs of the same release.

## 0.11.0

First release.

- Client with functional options, environment defaults (`MIRABASE_API_KEY`, `MIRABASE_API_URL`), API key and base
  URL validation, Space pinning (`WithSpace`, `Client.Space`, `Client.SpaceFor`).
- Files (write, upload of any size, read, conditional read, extracted text, stat, delete), tree listing, Spaces,
  Entries, conversations, memories, search, context, answers (whole and streamed), API keys (read), billing (read),
  usage and limits, jobs (`Jobs.Get`, `Jobs.Wait`).
- Retries with full-jitter backoff that honour `Retry-After`; an `Idempotency-Key` generated once per write, and per
  `Search`, `Context`, `Answer` and `AnswerStream` call (the service does not charge a repeated billable read with the
  same key for 24 hours), reused across attempts; date-times sent as full RFC 3339 with seconds; per-attempt timeouts; a 45 s idle timeout on streamed answers.
- `*Error` with the API's error fields and `errors.Is` sentinels by status class, including `ErrPaymentRequired` for
  `balance_insufficient`, `key_token_limit_reached` and `budget_exceeded`.
- `ResponseMeta` on every result (request id, rate-limit bucket, prepaid-token usage) and `WithResponseHook`.
- `Pager[T]` with range-over-func iterators (`All`, `Pages`), `Take` and `Collect`.
- Redirects that leave the base URL's origin drop the `Authorization` header.
- Clients built without `WithHTTPClient` share one connection pool per process that keeps up to 16 idle connections
  per host for 90 seconds (Go's default keeps 2), so concurrent calls reuse warm TLS connections instead of opening
  new ones. Error bodies are drained up to 64 KiB before closing so the connection can be reused by a retry.
