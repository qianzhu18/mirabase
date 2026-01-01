# @mirabase/mcp

Connects agent hosts to the Mirabase MCP server: an installer that edits the hosts' own config files, plus one-click
install links and copy-paste configs for Claude Code, Codex, Cursor, Windsurf, VS Code and Claude Desktop. No link
or snippet contains a key: each names the `MIRABASE_API_KEY` environment variable (VS Code asks once and keeps it
as a secret; Claude Desktop takes a placeholder you replace), so they can be published as they are.

Status: `0.11.0`, released with the SDKs under the same version. Apache-2.0.

## Install into the hosts on this machine

```sh
npx @mirabase/mcp install          # from 0.11.0 on (0.11.0-rc.1 today); shows the plan, asks, then writes
```

From this checkout (Node.js 24 and pnpm; `integrations/` is a pnpm workspace of its own, and this installs only what
this package needs):

```sh
cd integrations
pnpm install --filter "@mirabase/mcp..."
pnpm --filter @mirabase/mcp build
cd ..
node integrations/mcp/dist/cli.js install
```

- It looks for each host's config folder under your home directory and adds a `mirabase` entry to the ones it finds.
  `--host <name>` (repeatable) names hosts yourself, `--project` writes the repository files (`.mcp.json`,
  `.cursor/mcp.json`, `.vscode/mcp.json`, `.codex/config.toml`) in the current directory instead.
- It makes no network request, starts no other program and writes no key. Only the `mirabase` entry is touched; a
  file it changes is first copied to `<file>.mirabase-backup`; a file it cannot read as plain JSON is left alone and
  the snippet to add by hand is printed. Running it again changes nothing.
- `--dry-run` prints the plan only. Without a terminal to ask on, nothing is written unless you pass `--yes`.
- Claude Code keeps its user-level servers in a state file it rewrites itself, so for Claude Code the installer
  prints the `claude mcp add` command (or use `--project`).
- `--tools full` points at `/mcp` (every tool, named `mira.*`) instead of `/mcp/lean`; `--api-url` names another
  server and `--key-env` the variable that holds the key.

**For a self-hosted server**, pass its address, the variable that holds the agent's key, and the full tool list (the
one the documentation and the plugin's skills name). The starter and every server run from the image listen on
`http://127.0.0.1:4010`; the source stack on `http://127.0.0.1:4379`:

```sh
node integrations/mcp/dist/cli.js install --api-url http://127.0.0.1:4010 --key-env AGENT_KEY --tools full
```

Issue that key first ([docs/mcp.md](../../docs/mcp.md#give-the-agent-its-own-key)): a self-hosted server has no web
console, and no OAuth sign-in for MCP clients, so every host connects with a key in the `Authorization` header.

## Copy-paste configs

One folder per host under [`hosts/`](hosts/), each with a short README. A test keeps the files in step with the code
and sends each one's handshake to a stand-in MCP server.

| Host | Files | What you need | Checked against |
| --- | --- | --- | --- |
| [Claude Code](hosts/claude-code/) | `add.sh`, `.mcp.json` | Claude Code | code.claude.com/docs/en/mcp |
| [Codex](hosts/codex/) | `add.sh`, `config.toml` | Codex CLI with `codex mcp add --url` | Codex configuration reference; `codex mcp list` (codex-cli 0.166.0) reads the file |
| [Cursor](hosts/cursor/) | `install-link.txt`, `mcp.json` | Cursor, started from a shell that has the key variable | cursor.com/docs/context/mcp and /install-links |
| [Windsurf](hosts/windsurf/) | `mcp_config.json` | Windsurf, started from a shell that has the key variable | Windsurf Cascade MCP documentation |
| [VS Code](hosts/vscode/) | `install-link.txt`, `add.sh`, `mcp.json` | VS Code with MCP servers (agent mode) | VS Code MCP configuration reference |
| [Claude Desktop](hosts/claude-desktop/) | `claude_desktop_config.json` | Claude Desktop, and Node.js for `npx`, which downloads `mcp-remote` from npm on first start | the `mcp-remote` README (pinned to 0.16.6) |

The installer itself needs Node.js 22 or newer; building it from this checkout needs Node.js 24 and pnpm. The files
under `hosts/` point at Mirabase Cloud; each README says how to point them at a self-hosted server.

Formats were read on 2026-11-17 (Cursor links, VS Code, Claude Desktop) and 2026-11-26 (all six).

**Lean by default.** The configs use `https://api.mirabase.io/mcp/lean`: a short list of tools for memory and files,
which costs an agent the fewest tokens per turn. Its six tools have their own names (`mira_search`, `mira_read`,
`mira_save`, `mira_forget`, `mira_list_spaces`, `mira_history`). `/mcp` is the full list (branches, proposals, cited
answers, more), named `mira.*`: the names the documentation, the plugin's skills and its Codex section use, so pass
`--tools full` when you follow those. `/mcp?toolsets=core,history` lists chosen groups. Before 2026-11-26 this package generated `/mcp`; configs that
point there keep working.

## In code

```ts
import { installAssets } from "@mirabase/mcp";

const assets = installAssets();                        // or { tools: "full" }, { apiUrl: "http://127.0.0.1:4010" }
console.log(assets.cursor.link);                       // cursor://anysphere.cursor-deeplink/mcp/install?...
console.log(assets.vscode.link);                       // vscode:mcp/install?...
console.log(assets.claudeCode.command);                // claude mcp add --transport http mirabase ...
console.log(assets.codex.configToml);                  // [mcp_servers.mirabase] ...
```

`mirabase-mcp links` prints the same as JSON, and `mirabase-mcp write-configs <dir>` writes the `hosts/` files.

Notes:

- A web page can link `vscode:` and `cursor://` URLs directly. GitHub Markdown does not render `vscode:` links; the
  `https://vscode.dev/redirect/mcp/install?...` wrapper some projects use is not in VS Code's docs, so it is not
  generated here.
- Whether VS Code expands `${env:…}` inside `headers` of a server added by link is not stated in its docs (the
  variable syntax is). The workspace file with an input is the documented way to keep the key out of files.
- Claude Desktop's config file starts local programs only, so the entry runs `mcp-remote`, which forwards the header.
- The VS Code user-level path the installer writes (`<config>/Code/User/mcp.json`) is where the "MCP: Open User
  Configuration" command opens the file; VS Code's docs name the command, not the path.

## Test

```sh
pnpm --dir integrations --filter @mirabase/mcp test
```
