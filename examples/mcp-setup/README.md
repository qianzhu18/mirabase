# MCP setup for Claude Code and Cursor, with a prompt pack

Connects Claude Code, Cursor, VS Code or Claude Desktop to the Mirabase MCP server with your API key, checks the
connection end to end, and gives you prompts that use it well ([prompts.md](prompts.md)).

## Run it

```sh
cd examples/mcp-setup
cp .env.example .env               # MIRABASE_API_URL and MIRABASE_API_KEY (hosted: https://api.mirabase.io)
pnpm start                         # writes the configs here, prints the one-click links, then runs the smoke test
```

`pnpm configure` writes, for the URL in `.env`:

| File | For | Key |
| --- | --- | --- |
| `.mcp.json` | Claude Code in this folder | `${MIRABASE_API_KEY}` from your environment |
| `.cursor/mcp.json` | Cursor in this folder | `${env:MIRABASE_API_KEY}` |
| `.vscode/mcp.json` | VS Code in this folder | asked once, kept as a secret |

and prints the `claude mcp add ... --scope user` command, the Cursor and VS Code install links and the Claude Desktop
config (all from `@mirabase/mcp`; the hosted versions are in `integrations/mcp/hosts/`).

Then, in Claude Code: `export MIRABASE_API_KEY=...`, run `claude` in this folder, approve the `mirabase` server, and
try a prompt from [prompts.md](prompts.md).

`pnpm smoke` talks to the server the way a client does: `initialize`, `tools/list`, `mira.files.write`,
`mira.files.read` (and a REST `HEAD` that must see the same version), and `mira.answer`, which must cite the file. It
writes `/mcp-smoke/decision.md` in your default Space.

The smoke test does not start Claude Code, Cursor or VS Code (that would change their settings on your machine);
it checks the endpoint and key those configs point to.

Measured on the local stack: `pnpm e2e` 2.8 s. Against `pnpm dev:stack` the answer comes from the examples'
stub model, which is not a language model.
