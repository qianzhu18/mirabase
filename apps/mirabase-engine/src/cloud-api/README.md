# cloud-api

The delivery of the HTTP API (`/v2`) and the developer MCP server, together with many of the API's use cases. Layer:
delivery.

- **Entry points:** `developer-routes.ts` mounts the `/v2` middleware (authentication, tenant scope, rate limits,
  request logs) and calls each `resources/developer-*-routes.ts`; `mcp/developer-register.ts` serves `/mcp`, with the
  tools in `mcp/developer-tools.ts`. Use cases sit next to them (`file-write.ts`, `entry-commands.ts`,
  `memory-commands.ts`, `tree-operations.ts`, ...).
- **Invariants:** an MCP tool is one `/v2` request (`mcp/developer-bridge.ts`), so it has no authorization rules of
  its own. A write route with a Space in its path takes the Space write slot (`developer-limits.ts`) and writes inside
  `space-write-transaction.ts`. Error codes have a remediation entry in `developer-remediation.ts`. The hosted service
  plugs in only through `hosted-extension.ts`.
