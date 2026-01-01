# Mirabase in Claude Code

What you need: Claude Code, and a key for the agent in `MIRABASE_API_KEY` in your shell (Mirabase Cloud: create it in the console; a self-hosted server: issue it as in [docs/mcp.md](../../../../docs/mcp.md#give-the-agent-its-own-key)). Then either:

- Copy [`.mcp.json`](.mcp.json) to a repository's root to share the server with everyone who works there. It names `${MIRABASE_API_KEY}`, which Claude Code reads from the environment when it starts, so no key is written to a file.
- Or run [`add.sh`](add.sh) once. It adds the server for the current project on your machine (edit it to add `--scope user` for every project). The shell expands `$MIRABASE_API_KEY` before Claude Code sees it, so the key itself is stored in Claude Code's own config, `~/.claude.json`, which stays on your machine.

`claude mcp list` should then show `mirabase` as connected.

For skills and automatic recall and saving on top of the tools, install the plugin from [mirabase/skills](https://github.com/mirabase/skills) instead (`/plugin marketplace add mirabase/skills`, then `/plugin install mirabase@mirabase`); it brings its own MCP entry, so use the plugin or one of the two ways above, not both.

The config uses `/mcp/lean`, a short tool list for memory and files that costs the agent the fewest tokens per turn: `mira_search`, `mira_read`, `mira_save`, `mira_forget`, `mira_list_spaces` and `mira_history`. For every tool (branches, proposals, cited answers), change `/mcp/lean` to `/mcp`; its tools are named `mira.*`, the names the documentation, the plugin's skills and the Codex section use.

**Self-hosted server.** The files here point at Mirabase Cloud. For your own server, write them with its address, the variable that holds the agent's key and the tool list the documentation names: `node integrations/mcp/dist/cli.js write-configs <dir> --api-url http://127.0.0.1:4010 --key-env AGENT_KEY --tools full` ([build it first](../../README.md#install-into-the-hosts-on-this-machine)), or replace `https://api.mirabase.io/mcp/lean` by hand with your server's address and `/mcp`. A self-hosted server has no console and no OAuth sign-in: issue the key as in [docs/mcp.md](../../../../docs/mcp.md#give-the-agent-its-own-key).

Format: `claude mcp add --transport http … --header`, and `.mcp.json` with `"type": "http"` and `${VAR}` expansion (code.claude.com/docs/en/mcp, read 2026-11-26).
