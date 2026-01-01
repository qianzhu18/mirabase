# Mirabase in Cursor

Open the link in [`install-link.txt`](install-link.txt) to add the server in one click, or copy [`mcp.json`](mcp.json) to `~/.cursor/mcp.json` (every project) or `.cursor/mcp.json` (one repository). Get a key for the agent (Mirabase Cloud: in the console; a self-hosted server: as in [docs/mcp.md](../../../../docs/mcp.md#give-the-agent-its-own-key)) and export it as `MIRABASE_API_KEY` in the shell that starts Cursor; the config names the variable, so no key is written to a file.

What you need: Cursor with MCP servers enabled. Cursor reads the variable from its own environment, so start it from a shell where the variable is exported (`cursor .`); a Cursor opened from the Dock or the Start menu does not see what your shell exports.

The config uses `/mcp/lean`, a short tool list for memory and files that costs the agent the fewest tokens per turn: `mira_search`, `mira_read`, `mira_save`, `mira_forget`, `mira_list_spaces` and `mira_history`. For every tool (branches, proposals, cited answers), change `/mcp/lean` to `/mcp`; its tools are named `mira.*`, the names the documentation, the plugin's skills and the Codex section use.

**Self-hosted server.** The files here point at Mirabase Cloud. For your own server, write them with its address, the variable that holds the agent's key and the tool list the documentation names: `node integrations/mcp/dist/cli.js write-configs <dir> --api-url http://127.0.0.1:4010 --key-env AGENT_KEY --tools full` ([build it first](../../README.md#install-into-the-hosts-on-this-machine)), or replace `https://api.mirabase.io/mcp/lean` by hand with your server's address and `/mcp`. A self-hosted server has no console and no OAuth sign-in: issue the key as in [docs/mcp.md](../../../../docs/mcp.md#give-the-agent-its-own-key). The install link carries the Cloud address too; `node integrations/mcp/dist/cli.js links --api-url … --key-env AGENT_KEY --tools full` prints one for your server.

Format: `mcpServers.<name>` with `url` and `headers`; `${env:NAME}` is expanded in both (cursor.com/docs/context/mcp, read 2026-11-26).
