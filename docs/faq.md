# Frequently asked questions

Short answers to what people ask first, each with the page that has the detail. Terms are defined in the [Glossary](glossary.md).

## What Mirabase is

### What is Mirabase?

Mirabase is the open-source agentic Dropbox: a self-hosted engine where AI agents store files, knowledge, and memory. Agents write files and conversations over REST or MCP. Mirabase versions every write, parses and indexes the content for search, extracts memories that cite the file version and sentence they came from, and compiles the context a task needs within a token budget. See [Concepts](concepts.md).

### How is Mirabase different from a memory layer for agents?

Services that only store memories keep short facts. Mirabase keeps the source too: it extracts memories from versioned files and conversations, each memory cites the file version and sentence it came from, and it follows the file when the file changes. [mirabase.io/compare](https://mirabase.io/compare) compares it with other memory systems, capability by capability, with a link to each vendor's documentation.

### Is Mirabase a vector database or a RAG framework?

Neither. It uses full-text and vector search internally, but what it stores and returns are files with versions, passages, memories with sources, and a context pack for a task. A Space has four layers over the same data: versioned files, extracted knowledge, memory with provenance, and the context compiler. See [Architecture](architecture.md).

### What happens to a memory when its source file changes?

Memories tied to sentences that did not change move to the new version immediately. Background jobs re-distill the changed text and replace the memories that came from it. Deleting a file hides its memories, restoring the file brings them back, and purging removes them unless another source still supports them. See [Architecture](architecture.md).

### Can a memory be forgotten, and can that be undone?

Yes. Forgetting a memory hides it immediately, and by default you can restore it within 30 days. Erasing one is permanent.

## Running it

### Is Mirabase open source?

Yes. The engine, the TypeScript, Python and Go SDKs, the CLI and the framework integrations are under the [Apache License 2.0](../LICENSE). The license does not cover the Mirabase name and logo; see [TRADEMARKS.md](../TRADEMARKS.md).

### Can I self-host Mirabase?

Yes, in four ways that use the same image and migrations: a starter for trying it out, Docker Compose on one machine, Kubernetes with a Helm chart, and an AWS template. A self-hosted deployment has no storage or monthly-write quota unless you set one. See [Self-hosting](self-hosting.md).

### What do I need to try it?

Git and Docker with Compose, 6 GiB of memory and 12 GB of free disk. No model API key and no local Node.js are needed: the starter runs a small local embedding model and a built-in stand-in answer model. See the [Quickstart](quickstart.md).

### Does Mirabase need a model API key?

Not to run. Storing, versioning and searching files work without one. On the starter and the one-machine stack search ranks by meaning with a small local embedding model; the Helm chart and the AWS template rank by shared words until you name an embedding endpoint. Extracting memories and writing answers need a chat model; the starter includes a stand-in so you can see the flow. To connect a real model, export one provider key or run Ollama and run `./scripts/setup-models.sh`. See [Configuration](configuration.md#models).

### What does Mirabase run on?

One engine process (Node.js) that serves the API, the MCP server and the background jobs, and PostgreSQL for files, versions, chunks, memories and the job queue. Original files live in an object store or a local directory, and dense vectors in a vector index or, in the starter, in PostgreSQL. There is no separate message broker. See [Architecture](architecture.md).

### Does the engine send telemetry?

No. The engine does not send usage data to us or to anyone else. See [Open source and Mirabase Cloud](editions.md).

### What is the difference between this repository and Mirabase Cloud?

This repository is the complete engine. Mirabase Cloud is the hosted service at [mirabase.io](https://mirabase.io): it runs the same engine and API and adds a web console, sign-in, teams and billing, and runs scaling, backups and upgrades for you. See [Open source and Mirabase Cloud](editions.md).

## Connecting agents and code

### Does Mirabase have an MCP server?

Yes. The engine serves an MCP server at `/mcp`, with toolsets to list fewer tools and a smaller set of six tools at `/mcp/lean`. There are configurations and an installer for Claude Code, Codex, Cursor, Windsurf, VS Code and Claude Desktop. See [MCP](mcp.md).

### How do I give Claude Code or Codex memory across sessions?

Run Mirabase, create a key for the agent, and install the Claude Code plugin from [mirabase/skills](https://github.com/mirabase/skills), which also has an `AGENTS.md` section for Codex. The agent then reads context before a task and saves files and decisions for later sessions. See [MCP: Claude Code](mcp.md#claude-code) and [Give the agent its own key](mcp.md#give-the-agent-its-own-key).

### Which SDKs are there?

TypeScript (`@mirabase/sdk`), Python (`mirabase`) and Go, plus a Go CLI that mounts and syncs a Space. All of them use the `/v2` REST API. See [SDKs and CLI](sdks.md).

### Which agent frameworks are supported?

In TypeScript: the Vercel AI SDK, LangChain.js, LangGraph.js, the OpenAI Agents SDK and Mastra. In Python: LangChain, LangGraph, LlamaIndex, the OpenAI Agents SDK and CrewAI. See [integrations](../integrations/README.md).

### Can I move from Mem0, Zep or Letta?

Yes. [`@mirabase/migrate`](../integrations/migrate/) imports the memories and conversations you exported from them. It reads JSON files on your disk, never calls the other service, and prints a plan without writing anything unless you pass `--apply`.

### Which file types can agents store?

Agents write files by path, and every write keeps a version. Mirabase parses text, Markdown, PDF, Office documents and web pages for search and memory, plus images and audio when you configure OCR and transcription.

## Status

### How does Mirabase score on benchmarks?

[Benchmarks](benchmarks.md) has the published numbers with their settings and caveats: answer accuracy on a long-conversation memory benchmark, and the input tokens a compiled context uses compared with putting the whole conversation in the prompt. They are earlier measurements; [Measuring quality](measuring.md) has the rules new runs follow.

### Is Mirabase production-ready?

The API is pre-1.0 and can change between minor versions. The README lists [what is not here yet](../README.md#what-is-not-here-yet), and [Versioning and compatibility](versioning.md) says how breaking changes are announced.
