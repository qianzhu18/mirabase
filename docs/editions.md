# Open source and Mirabase Cloud

This repository is the complete Mirabase engine. Mirabase Cloud is the hosted service: it runs the same engine and adds what we need to operate it for many customers.

```mermaid
%%{init: {"theme": "base", "themeVariables": {"fontSize": "15px", "primaryColor": "#fafaf8", "primaryTextColor": "#141414", "primaryBorderColor": "#b9b9b5", "lineColor": "#5b7fa8", "clusterBkg": "#f4f4f1", "clusterBorder": "#8a8a8f", "edgeLabelBackground": "#f4f4f1", "tertiaryColor": "#f4f4f1", "actorBkg": "#fafaf8", "actorBorder": "#8a8a8f", "actorTextColor": "#141414", "signalColor": "#5b7fa8", "signalTextColor": "#5b7fa8", "labelBoxBkgColor": "#e3e7ee", "labelBoxBorderColor": "#27486f", "labelTextColor": "#141414", "loopTextColor": "#5b7fa8", "noteBkgColor": "#e3e7ee", "noteTextColor": "#141414", "noteBorderColor": "#27486f", "activationBkgColor": "#e3e7ee", "actorLineColor": "#8a8a8f"}}}%%
flowchart LR
  U["`**Client**
  API key or sign-in`"] --> C["`**Mirabase Cloud**
  console, teams, billing`"] --> E["`**Same engine**
  scaled for you`"]:::accent --> S[("`**Managed storage**
  backups, upgrades`")]
  classDef accent fill:#e3e7ee,stroke:#27486f,stroke-width:2px,color:#141414
```

Mirabase Cloud adds a console, teams and billing around the same engine, and runs scaling, backups and upgrades for you.

## What this repository includes

- The engine: the REST API (`/v2`) and the MCP server (`/mcp`), with workers and migrations.
- Files, versions, branches, proposals, trash, uploads, imports and exports, webhooks, the change feed.
- Search, context packs and cited answers. Memory distillation, review, correction and forgetting.
- Principals, scoped API keys and audit events.
- The domain packages, the TypeScript, Python and Go SDKs, the Go CLI. The Claude Code plugin and its skills are in [mirabase/skills](https://github.com/mirabase/skills), under the same licence.
- The TypeSpec and OpenAPI description of the API.
- The local stack, the container image, the Docker Compose files, the Helm chart, the AWS template and the migrations.

A self-hosted deployment has no storage or monthly-write quota unless you set one; the limits that stay on by default protect the engine (per-key request rates, concurrency slots, queue length, numbers of keys and Spaces), and you can change those too (see [Configuration](configuration.md#limits)). The engine does not send usage data to us or to anyone else.

## What only Mirabase Cloud runs

| Hosted-only | What you use instead when self-hosting |
|---|---|
| Web console, sign-in, sign-up and account approval | API keys. Create the first one with the bootstrap command, then use `POST /v2/api-keys`. |
| Teams and invitations | Principals and scoped keys in one tenant |
| Billing, prepaid tokens and usage controls | Not needed. Use the deployment limits and your model provider's own limits. |
| Operator tools for many tenants | `/metrics`, logs and each tenant's `GET /v2/queue` ([Queue operations](queue-operations.md)) |
| OAuth sign-in for MCP clients | An API key in the MCP client configuration ([MCP](mcp.md)) |
| Managed model endpoints | Your own model endpoints ([Configuration](configuration.md#models)) |

The API description and the SDKs are the same for both. A few operations exist only on Mirabase Cloud, such as billing. A self-hosted server answers them with `404`.

The engine in this repository does not implement the console, sign-up, teams or billing; the API description and the SDKs still describe those operations, and a few settings for them appear in the environment reference. If a setting that belongs to the hosted service is turned on (`MIRABASE_CONSOLE_ORIGIN`, `MIRABASE_DEVELOPER_BILLING`, `MIRABASE_MCP_OAUTH`), it refuses to start and names the setting.

## Prompts

The model prompts in `apps/mirabase-engine/src/prompts/` are written for this repository. Mirabase Cloud may use different prompts, so answers and memories can differ for the same data.
