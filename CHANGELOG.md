# Changelog

All notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions follow [Semantic Versioning](https://semver.org/), as described in [docs/versioning.md](docs/versioning.md).

The engine, the API document, the TypeScript, Python and Go SDKs, the integration packages and the CLI share one version number.

<!--
Template for each release. Keep the headings in this order and leave out the empty ones.
"Breaking changes" and "Migrations" are required in every release, even when they say "None".

## [X.Y.Z] - YYYY-MM-DD

### Breaking changes
### Migrations
(Does this release need a stop-the-world upgrade? Which migrations run, and how long might they take?)
### Added
### Changed
### Deprecated
### Removed
### Fixed
### Security
-->

## [Unreleased]

<!-- Release step: on release day, rename this heading to "## [0.11.0] - YYYY-MM-DD" with the day the v0.11.0 tag is pushed, add an empty "## [Unreleased]" above it, and replace the link references at the end with the [Unreleased] compare link and a [0.11.0] release link. The release workflow refuses a tag whose version has no dated entry. -->

To be released as 0.11.0, the first public release.

### Breaking changes

None.

### Migrations

A new installation runs every migration once (`node dist/migrate.js`).

### Added

- Engine serving the developer API (`/v2`) and an MCP server (`/mcp`, with toolsets; versions, diff, revert, branches and proposals are MCP tools too): Spaces, path-addressed files with immutable versions, diff, lineage and revert; branches with checkpoints, rollback and merge (all at once or not at all up to 1,000 paths; larger merges run as a resumable background job); proposals; trash and restore; uploads; imports and exports; webhooks; change feed.
- Retrieval: hybrid lexical and dense search with optional reranking, context packs within a token budget, and answers whose citations name file versions and that abstain without evidence.
- Memory: memories distilled from files and conversations, with provenance, review, correction and forgetting; a memory you wrote or corrected can be undone within 30 minutes.
- Access control: principals for people and agents; API keys limited by capability, Space, tag and expiry; directory limits on a principal's Space membership; audit events.
- Limits you set: per-key request rates, concurrency and per-tenant quotas (`MIRABASE_DEVELOPER_*`); `0` removes the storage and monthly-write quotas ([docs/configuration.md](docs/configuration.md#limits)).
- TypeScript SDK (`@mirabase/sdk`), Python SDK (`mirabase`) and Go SDK (`sdk-go`).
- Integration packages, released with the SDKs under the same version: for the Vercel AI SDK, LangChain.js, LangGraph.js, Mastra and the OpenAI Agents SDK on npm (`@mirabase/vercel-ai`, `@mirabase/langchain`, `@mirabase/langgraph`, `@mirabase/mastra`, `@mirabase/openai-agents`), for LangChain, LangGraph, LlamaIndex, CrewAI and the OpenAI Agents SDK on PyPI (`mirabase-langchain`, `mirabase-langgraph`, `mirabase-llamaindex`, `mirabase-crewai`, `mirabase-openai-agents`), an installer of MCP host configs (`@mirabase/mcp`) and an importer of Mem0, Zep and Letta exports (`@mirabase/migrate`).
- Go CLI that syncs a directory with a Space or mounts one with FUSE. The Claude Code plugin and the Codex instructions are in [mirabase/skills](https://github.com/mirabase/skills).
- One-line installer for the starter (`scripts/install.sh`): downloads the latest release without Git, uses its published engine image, starts it, and upgrades an install in place after a backup.
- Starter deployment (`compose.quickstart.yml`: the engine, PostgreSQL, a stand-in chat model and a small embedding model), local stack for contributors (`pnpm dev:stack`), container image, Docker Compose file for one machine, Helm chart, AWS CloudFormation template, migrations as a separate step, Prometheus metrics.

[Unreleased]: https://github.com/mirabase/mirabase/commits/main
