# Mirabase in Codex

What you need: the Codex CLI with `codex mcp add --url` (checked on codex-cli 0.166.0).

Append [`config.toml`](config.toml) to `~/.codex/config.toml`, or run [`add.sh`](add.sh), which writes the same table. Get a key for the agent (Mirabase Cloud: in the console; a self-hosted server: as in [docs/mcp.md](../../../../docs/mcp.md#give-the-agent-its-own-key)) and export it as `MIRABASE_API_KEY` in the shell that starts Codex; the config names the variable, so no key is written to a file. Codex reads the key from the variable named in `bearer_token_env_var`. `codex mcp list` should then show `mirabase` as enabled.

To tell Codex when to read and save, paste the Codex section of [mirabase/skills](https://github.com/mirabase/skills) into your project's `AGENTS.md`; it is written for the full tool list (`mira.*`), so change `/mcp/lean` to `/mcp` in the config before you paste it.

The config uses `/mcp/lean`, a short tool list for memory and files that costs the agent the fewest tokens per turn: `mira_search`, `mira_read`, `mira_save`, `mira_forget`, `mira_list_spaces` and `mira_history`. For every tool (branches, proposals, cited answers), change `/mcp/lean` to `/mcp`; its tools are named `mira.*`, the names the documentation, the plugin's skills and the Codex section use.

**Self-hosted server.** The files here point at Mirabase Cloud. For your own server, write them with its address, the variable that holds the agent's key and the tool list the documentation names: `node integrations/mcp/dist/cli.js write-configs <dir> --api-url http://127.0.0.1:4010 --key-env AGENT_KEY --tools full` ([build it first](../../README.md#install-into-the-hosts-on-this-machine)), or replace `https://api.mirabase.io/mcp/lean` by hand with your server's address and `/mcp`. A self-hosted server has no console and no OAuth sign-in: issue the key as in [docs/mcp.md](../../../../docs/mcp.md#give-the-agent-its-own-key).

Format: `[mcp_servers.<name>]` with `url` and `bearer_token_env_var` (Codex configuration reference, read 2026-11-26; checked with `codex mcp list` on codex-cli 0.166.0).
