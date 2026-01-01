# Versioning and compatibility

How Mirabase is versioned, and what we promise not to break.

## One version number

The engine, the developer API document, the TypeScript, Python and Go SDKs, the integration packages (`integrations/`), and the CLI share one version number (the first public one is 0.11.0), reported by `GET /.well-known/mirabase` and in the SDKs' `User-Agent`. The Go module is also tagged with its directory as a prefix (sdk-go/vX.Y.Z), the form Go needs for a module in a subdirectory. Releases follow [Semantic Versioning](https://semver.org/). Before 1.0, a minor release (`0.x.0`) may contain breaking changes; each one is listed under "Breaking changes" in `CHANGELOG.md`.

## What counts as a breaking change

- Removing an operation, a field, an MCP tool or an enum value that clients can receive.
- Changing the type, meaning or default of a field, a status code, or an error `code`.
- Requiring a new request field or a new capability for an existing operation.

Not breaking: new operations, new optional request fields, new response fields, new error codes on new conditions, new enum values in fields documented as open. Clients should ignore what they do not know.

## Deprecation

From 1.0, a deprecated operation or field keeps working for at least 6 months after the release that deprecates it; before 1.0, for at least one minor release. Responses that use it will carry `Deprecation` and `Sunset` headers, and the changelog names the replacement. Nothing is deprecated yet, so no response carries these headers today.

## Database

Migrations only move forward. A release that cannot run next to the previous version during a rolling update says so under "Migrations" in the changelog.
