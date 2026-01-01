# Mirabase in VS Code

Open the link in [`install-link.txt`](install-link.txt), run [`add.sh`](add.sh), or copy [`mcp.json`](mcp.json) to `.vscode/mcp.json` in a repository. The link and the command read the key from `MIRABASE_API_KEY`; the workspace file asks for it once and keeps it as a secret, so it can be committed. The key is the agent's own (Mirabase Cloud: from the console; a self-hosted server: as in [docs/mcp.md](../../../../docs/mcp.md#give-the-agent-its-own-key)).

What you need: a VS Code version with MCP servers in agent mode; `add.sh` also needs the `code` command on `PATH`.

The config uses `/mcp/lean`, a short tool list for memory and files that costs the agent the fewest tokens per turn: `mira_search`, `mira_read`, `mira_save`, `mira_forget`, `mira_list_spaces` and `mira_history`. For every tool (branches, proposals, cited answers), change `/mcp/lean` to `/mcp`; its tools are named `mira.*`, the names the documentation, the plugin's skills and the Codex section use.

**Self-hosted server.** The files here point at Mirabase Cloud. For your own server, write them with its address, the variable that holds the agent's key and the tool list the documentation names: `node integrations/mcp/dist/cli.js write-configs <dir> --api-url http://127.0.0.1:4010 --key-env AGENT_KEY --tools full` ([build it first](../../README.md#install-into-the-hosts-on-this-machine)), or replace `https://api.mirabase.io/mcp/lean` by hand with your server's address and `/mcp`. A self-hosted server has no console and no OAuth sign-in: issue the key as in [docs/mcp.md](../../../../docs/mcp.md#give-the-agent-its-own-key).

Format: `servers.<name>` with `"type": "http"`, `url`, `headers`, and a `promptString` input (code.visualstudio.com, MCP configuration reference, read 2026-11-26). Whether `${env:NAME}` is expanded inside `headers` of a server added by link is not stated there; the workspace file is the documented way.
