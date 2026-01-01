# Mirabase documentation

Mirabase is the open-source agentic Dropbox: one self-hosted engine that gives AI agents a file system, a knowledge base and long-term memory, behind one API and MCP server. Agents put anything in and get it back in the shape a task needs: the original with every version, searchable knowledge, memories that cite their source, and context compiled within a token budget. [Architecture](architecture.md) shows how the four layers (files, knowledge, memory, context compiler) form one chain.

Start with the [Quickstart](quickstart.md). Look up any term in the [Glossary](glossary.md).

## Use Mirabase

| Page | What it covers |
|---|---|
| [Quickstart](quickstart.md) | Run Mirabase locally. Write, edit and revert a file, use a branch, search, connect MCP. |
| [Concepts](concepts.md) | What Mirabase does, and how Spaces, files, versions, branches, retrieval and memory fit together |
| [MCP](mcp.md) | Connect Claude Code, Codex and other MCP clients. The tool list. |
| [SDKs and CLI](sdks.md) | The TypeScript, Python and Go SDKs, the Go CLI, and where the Claude Code plugin is |
| [REST API](api.md) | Authentication, errors, conditional writes, retries, pagination. Where the OpenAPI document is. |
| [Glossary](glossary.md) | The terms used across the API and these pages |
| [FAQ](faq.md) | Short answers: what Mirabase is, self-hosting, models, MCP, SDKs, moving from another memory system |

## Run Mirabase

| Page | What it covers |
|---|---|
| [Self-hosting](self-hosting.md) | The starter, Docker Compose on one machine, Kubernetes (Helm), AWS, migrations, keys, sizing, logs, security, backups, upgrades |
| [Configuration](configuration.md) | Required settings, models, processes and limits |
| [Queue operations](queue-operations.md) | Seeing the job queue, what the engine retries on its own, and what to do when work does not move |
| [Providers and plugins](providers.md) | Model ports, built-in adapters, provider plugins, retrieval profiles |
| [Environment variables](environment-variables.md) | Every variable the engine reads, generated from the source |
| [Architecture](architecture.md) | How the engine, the workers and storage fit together |
| [Troubleshooting](troubleshooting.md) | Common errors and their fixes |
| [Lexical side index](runbooks/lexical-index.md) | Turning the optional lexical side index on and off, repairing it, moving the database |

## Project

| Page | What it covers |
|---|---|
| [Open source and Mirabase Cloud](editions.md) | What this repository includes, and what only the hosted service runs |
| [Versioning and compatibility](versioning.md) | Version numbers, breaking changes, deprecation |
| [Measuring quality](measuring.md) | How we measure: accuracy, tokens and latency together, on a held-out set |
| [Benchmarks](benchmarks.md) | Earlier LoCoMo and token measurements, with their settings, caveats and the rules they miss |
| [Roadmap](roadmap.md) | What comes in the first weeks after the release, what comes after, what we do not plan |
| [Contributing](../CONTRIBUTING.md) | Where help is wanted, the local setup, tests, and how a pull request lands |
| [Good first issues](community/good-first-issues.md) | Small, well-described issues for a first contribution, and how to claim one |
| [Issues and pull requests](community/triage.md) | What happens after you open one, how long it takes, what each label means |
| [Releasing](releasing.md) | How a version is tagged, signed and published to the registries |
