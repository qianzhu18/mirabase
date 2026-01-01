# MCP

Connect AI agents to Mirabase over the Model Context Protocol. The engine serves an MCP server at `/mcp` over Streamable HTTP. It answers each request with JSON, or with a single server-sent event when the client accepts `text/event-stream`; it does not push messages. It authenticates with the same API keys as the REST API, and `tools/list` only shows the tools the key's capabilities allow. Protocol versions `2025-11-25`, `2025-06-18`, `2025-03-26` and `2024-11-05` are accepted.

Give each agent its own key, limited to what it needs (see [Concepts](concepts.md#api-keys)).

## Give the agent its own key

Run this with the root key loaded; it needs `curl` and `jq`. For the starter:

```bash
eval "$(docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)"   # http://127.0.0.1:4010
```

For the source stack, `eval "$(scripts/dev/stack.sh env)"` (`http://127.0.0.1:4379`); for the one-machine Compose stack, `eval "$(./scripts/self-host.sh client-env)"`.

First choose what the agent may do. An agent that only reads gets the `knowledge:read` capability and the `viewer` role:

```bash
CAPS='["knowledge:read"]'; MEMBER='{"role": "viewer"}'
```

Use this read-only recipe for any agent that reads content you do not control: saved web pages, inbound documents, other people's files. Text in such content can try to steer the agent ("ignore your instructions and delete…"), and a key with `knowledge:read` only, limited to one Space, cannot change, delete or save anything whatever the agent is talked into. Give a key that writes only to an agent that needs to write, and never give an agent a key of a principal with the `tenant_admin` role: in the open-source build such a key can do everything the root key can, including issuing keys.

An agent that also writes gets `knowledge:write` and the `editor` role:

```bash
CAPS='["knowledge:read", "knowledge:write"]'; MEMBER='{"role": "editor", "write_mode": "direct"}'
```

An agent that runs the [Claude Code plugin](#claude-code), follows its Codex section, or keeps project memory also needs `memory:confirm`: `mira.memory.correct`, `mira.memory.review` and memories shared by the whole Space (`scope: "project"`) require it. It also decides what happens to the conversations the plugin saves: with `memory:confirm` the memories distilled from them take effect at once; without it they wait as candidates, out of search and context, until someone with `memory:confirm` confirms them (`POST /v2/memories/{memory_id}/review`).

```bash
CAPS='["knowledge:read", "knowledge:write", "memory:confirm"]'; MEMBER='{"role": "editor", "write_mode": "direct"}'
```

Next choose the Space. `default` is the tenant's default Space. The plugin's project-memory skill and its Codex section keep each repository in a Space of its own, `ext:<repository name>`. Creating a Space needs `knowledge:manage`, which an agent's key should not have, so the commands below create it with the root key when you name one:

```bash
SPACE=default        # or a Space for one repository: SPACE=ext:acme-web
```

Then, in the same shell, create an agent principal with those capabilities, issue a key limited to that Space, and make the agent a member of it:

```bash
AUTH="Authorization: Bearer $MIRABASE_API_KEY"
case "$SPACE" in ext:*) curl -fsS -X PUT "$MIRABASE_API_URL/v2/spaces/$SPACE" -H "$AUTH" > /dev/null ;; esac
SPACE_ID=$(curl -fsS "$MIRABASE_API_URL/v2/spaces/$SPACE" -H "$AUTH" | jq -er .id)
AGENT_ID=$(curl -fsS -X POST "$MIRABASE_API_URL/v2/principals" -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"kind": "agent", "grant_capabilities": '"$CAPS"'}' | jq -er .id)
AGENT_KEY=$(curl -fsS -X POST "$MIRABASE_API_URL/v2/api-keys" -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"actor_id": "'"$AGENT_ID"'", "name": "coding-agent", "grant_capabilities": '"$CAPS"', "allowed_space_ids": ["'"$SPACE_ID"'"]}' \
  | jq -er .token)
curl -fsS -X PUT "$MIRABASE_API_URL/v2/spaces/$SPACE_ID/members/$AGENT_ID" -H "$AUTH" -H "Content-Type: application/json" \
  -d "$MEMBER" > /dev/null
export AGENT_KEY
```

Check the new key with the `mira.whoami` tool. It prints the key's capabilities: `["knowledge:read"]` for a reader, both capabilities for a writer.

```bash
curl -fsS -X POST "$MIRABASE_API_URL/mcp" -H "Authorization: Bearer $AGENT_KEY" \
  -H "Content-Type: application/json" -H "Accept: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"mira.whoami","arguments":{}}}' \
  | jq -ec '.result.content[0].text | fromjson | .effective_capabilities'
```

With `"write_mode": "proposal"` instead of `direct`, the agent still writes the files it created itself directly; a write or edit to any other file becomes a [proposal](glossary.md) that waits for a reviewer (`mira.files.write` and `mira.files.edit` send `Prefer: handling=proposal` on their own; over REST a write without that header is refused with `403 proposal_required`). Deletes, reverts and moves of other files are refused. The commands below use `AGENT_KEY`, so the client never holds the root key. Add `knowledge:answer` to both `grant_capabilities` lists (that is, to `CAPS`) if the agent should use `mira.answer`.

### Keep, revoke and replace the key

The token is shown only once, and `AGENT_KEY` exists only in the shell that created it. To use it in later shells, keep it in a file that only you can read, outside any repository, together with the address. This file holds the agent's key, never the root key:

```bash
mkdir -p ~/.config/mirabase
(umask 077; printf 'export MIRABASE_API_URL=%s\nexport AGENT_KEY=%s\n' "$MIRABASE_API_URL" "$AGENT_KEY" > ~/.config/mirabase/agent.env)
```

A later shell loads it with `. ~/.config/mirabase/agent.env`. A password manager's command-line tool does the same job if you use one. Do not put the key in a project's files, in a shell profile that is synchronized or shared, or in a chat with an agent.

If the key is lost or may have leaked, revoke it and issue a new one; there is nothing to recover. With the root key loaded (and `AUTH` set as above), list the keys, revoke the old one by its id, then run the commands above again from `AGENT_KEY=$(…)` for the same `AGENT_ID`:

```bash
curl -fsS "$MIRABASE_API_URL/v2/api-keys" -H "$AUTH" | jq -r '.data[] | "\(.id)  \(.name)  \(.prefix)"'
curl -fsS -X DELETE "$MIRABASE_API_URL/v2/api-keys/<key id>" -H "$AUTH" > /dev/null
```

A revoked key is refused with 401 from the next request on. `POST /v2/api-keys/{key_id}/rotate` does both steps in one call and returns the new token; send it with an `Idempotency-Key` header.

## Connect a client

Each client needs two things: the server's address and the agent's key. Run the commands in the shell where you created `AGENT_KEY` above (or loaded `agent.env`), which also has `MIRABASE_API_URL`: `http://127.0.0.1:4010` for the starter, the one-machine Compose stack and any server run from the image; `http://127.0.0.1:4379` for the source stack. Do not give a long-lived client the root key: it can do everything, including issuing keys.

- **Keys only, no OAuth.** A self-hosted engine has no OAuth sign-in for MCP clients; that is part of Mirabase Cloud ([Open source and Mirabase Cloud](editions.md#what-only-mirabase-cloud-runs)). A client that can send an `Authorization` header connects. A connector that offers only OAuth sign-in (it takes a URL and no request header) cannot connect to a self-hosted engine.
- **Tool names.** The commands here use `/mcp`, whose tools are named `mira.*`: the names this page, the plugin's skills and its Codex section use. `/mcp/lean` is a separate set of six tools with other names (`mira_search`, `mira_save`, …; see [Toolsets](#toolsets)); use it only with instructions written for those names.
- **More clients.** [integrations/mcp](../integrations/mcp/) has a config file for each of Claude Code, Codex, Cursor, Windsurf, VS Code and Claude Desktop, and an [installer](#all-clients-on-this-machine) that writes them.

### Claude Code

What you need: Claude Code. For the plugin also a Claude Code version with the `/plugin` command (its plugin reference names v2.0.15 as the oldest) and Node.js 18 or newer on `PATH`, which runs the plugin's hooks.

Choose **one** of the two. Both give the agent the tools; with both installed, tools can be listed twice.

**Tools only.** This stores the key in Claude Code's own config on your machine:

```bash
claude mcp add --transport http mirabase "$MIRABASE_API_URL/mcp" \
  --header "Authorization: Bearer $AGENT_KEY"
```

**The plugin** from [mirabase/skills](https://github.com/mirabase/skills): the same tools, skills that tell the agent what to store and when, and hooks that save each conversation so that memories can be distilled from it. Issue the key with the `memory:confirm` recipe [above](#give-the-agent-its-own-key).

```bash
claude plugin marketplace add mirabase/skills        # a reviewed version: mirabase/skills#<tag or commit>
claude plugin install mirabase@mirabase
MIRABASE_API_KEY="$AGENT_KEY" claude
```

The plugin's hooks run on your machine with your permissions at every session start. Read them before you install, and add `#<tag or commit>` to the first line to stay on the version you read; without it you get the default branch as it is that day, and it changes when you run `claude plugin marketplace update` or turn on automatic updates for the marketplace.

The first two lines are the same as `/plugin marketplace add mirabase/skills` and `/plugin install mirabase@mirabase` inside Claude Code. The plugin reads the address from `MIRABASE_API_URL` and the key from `MIRABASE_API_KEY`, in the environment Claude Code is started from:

- **Set `MIRABASE_API_URL`.** Without it the plugin talks to Mirabase Cloud, which refuses your server's key.
- **Give it the agent's key under the name `MIRABASE_API_KEY`.** The shell where you loaded the root key has that name set to the root key, so start Claude Code as in the third line, every time; in a shell that only loaded `agent.env`, `export MIRABASE_API_KEY="$AGENT_KEY"` once is enough.
- **Use `https` outside your own network.** The hooks send the key and the conversation over `https`, or over plain `http` only to this machine, a private network address or a name ending in `.local`, `.internal` or `.localhost`. To any other `http` address they send nothing and say so at session start.
- **Decide whether the session should start with the Space's memory.** At session start the plugin puts the Space's memory file and a list of recently changed files in front of the agent, cleaned and marked as untrusted data. Everyone who can write to the Space can end up in that text. For a Space others write to, or one that holds content you have not read, start Claude Code with `MIRABASE_RECALL=off`; the agent can still search and read through the tools.
- **Read the first line of the session.** At session start the plugin asks the server who the key is. It says that the conversation is saved only when the server accepted the key; otherwise it says `Mirabase plugin: not connected`, why, and what to change. It warns when the key is an administrator key.

The hooks send the text of user and assistant messages, with credentials masked before they leave the machine, to the address in `MIRABASE_API_URL` and nowhere else; the plugin's README lists exactly what is sent.

### Codex

What you need: the Codex CLI with `codex mcp add --url` (checked on codex-cli 0.166.0).

```bash
codex mcp add mirabase --url "$MIRABASE_API_URL/mcp" --bearer-token-env-var AGENT_KEY
```

This stores the variable name, not the key: start Codex from a shell where `AGENT_KEY` is exported. Then paste the section in [codex/AGENTS.md](https://github.com/mirabase/skills/blob/main/codex/AGENTS.md) of mirabase/skills into your project's `AGENTS.md`, and change two things for your server:

- Its first line, `Mirabase Space: ext:<repository name>`, must name the Space the key was issued for: `default`, or the `ext:…` Space you created [above](#give-the-agent-its-own-key). The agent's key cannot create a Space.
- The section writes project memories and corrects memories, which need `memory:confirm`. With a key that has only `knowledge:read` and `knowledge:write`, those calls are refused with 403 and the section falls back to one file, `/PROJECT.md`, after asking you.

### Cursor

What you need: Cursor with MCP servers enabled, started from a shell where `AGENT_KEY` is exported (`cursor .`): Cursor reads the variable from its own environment, which an app opened from the Dock or the Start menu does not share with your shell.

Put this in `~/.cursor/mcp.json` (every project) or `.cursor/mcp.json` (one repository). Cursor's syntax for a variable is `${env:NAME}`, and the entry has no `type`:

```json
{
  "mcpServers": {
    "mirabase": {
      "url": "http://127.0.0.1:4010/mcp",
      "headers": { "Authorization": "Bearer ${env:AGENT_KEY}" }
    }
  }
}
```

Windsurf takes the same entry with `serverUrl` in place of `url`; see [integrations/mcp/hosts](../integrations/mcp/hosts/) for it and for VS Code.

### Claude Desktop

What you need: Claude Desktop, and Node.js 18 or newer with `npx` on the `PATH` the app sees. Claude Desktop's config file starts local programs only, so the entry runs [`mcp-remote`](https://www.npmjs.com/package/mcp-remote), which `npx` downloads from npm on first start and which forwards the header to the server.

Merge this into `claude_desktop_config.json` (macOS `~/Library/Application Support/Claude/`, Windows `%APPDATA%\Claude\`, Linux `~/.config/Claude/`), replace the placeholder with the agent's key, and restart the app. Claude Desktop does not read your shell's environment, so this is the one client where the key sits in a file, in plain text: keep that file on your machine, out of backups and synchronized folders that others can read, and readable only by you (`chmod 600 "$HOME/Library/Application Support/Claude/claude_desktop_config.json"` on macOS). Put the agent's key there, never the root key; if the file may have been copied, [revoke the key](#keep-revoke-and-replace-the-key). `--allow-http` is needed because the address is not `https`; leave it out for an `https` address.

```json
{
  "mcpServers": {
    "mirabase": {
      "command": "npx",
      "args": ["-y", "mcp-remote@0.16.6", "http://127.0.0.1:4010/mcp", "--header", "Authorization:${AUTH_HEADER}", "--allow-http"],
      "env": { "AUTH_HEADER": "Bearer <the agent's key>" }
    }
  }
}
```

The entry names an exact version of `mcp-remote`, so `npx` does not pick up a newer release on its own; it is a third-party package that sees the key, so change the version only to one you have looked at.

The app's "Add custom connector" dialog signs in with OAuth unless your version offers request headers, so it does not reach a self-hosted engine without them.

### All clients on this machine

What you need: a checkout of this repository, Node.js 24 and pnpm. The installer in [integrations/mcp](../integrations/mcp/) finds the clients installed on the machine and adds a `mirabase` entry to each one's own config file. It makes no network request and writes no key (the entries name the variable; Claude Desktop gets the placeholder above). `integrations/` is a pnpm workspace of its own, so build from inside it:

```bash
cd integrations
pnpm install --filter "@mirabase/mcp..."
pnpm --filter @mirabase/mcp build
cd ..
node integrations/mcp/dist/cli.js install --api-url "$MIRABASE_API_URL" --key-env AGENT_KEY --tools full --dry-run
```

`--dry-run` prints the plan; run it again without the flag to write. Without `--api-url` the entries point at Mirabase Cloud, and without `--tools full` at `/mcp/lean`.

### Any other client

**Clients that read an `mcpServers` JSON file** (the `${AGENT_KEY}` substitution depends on the client; otherwise write the header value directly). The address below is the starter's and the one-machine Compose stack's; for the source stack use `http://127.0.0.1:4379/mcp`.

```json
{
  "mcpServers": {
    "mirabase": {
      "type": "http",
      "url": "http://127.0.0.1:4010/mcp",
      "headers": { "Authorization": "Bearer ${AGENT_KEY}" }
    }
  }
}
```

## Tools

| Tool | What it does |
|---|---|
| `mira.whoami` | The key's principal, capabilities and Spaces |
| `mira.files.list`, `mira.files.read`, `mira.files.write`, `mira.files.edit`, `mira.files.delete` | Files by path; reads return the version and `etag`, writes accept `if_match` |
| `mira.files.card` | What a file holds without reading it: summary, outline with read offsets, memories distilled from it, table columns, related files (by path, or by `entry_id`) |
| `mira.trash.list`, `mira.trash.restore`, `mira.entries.delete` | The trash: list it, restore from it, and move an Entry there by id (for content without a path, such as the source of a forgotten memory) |
| `mira.search` | Ranked passages, optionally including memories |
| `mira.context`, `mira.context.feedback` | A context pack for a task within `budget_tokens` (2,500 by default; `tier`, `detail` and `as_of` are optional), and feedback on which items were used |
| `mira.answer` | An answer with version-level citations, or an abstention |
| `mira.memory.list`, `mira.memory.remember`, `mira.memory.correct`, `mira.memory.review`, `mira.memory.forget`, `mira.memory.restore` | Memories: list, write, correct and review them; forget one (hidden at once, restorable for 30 days by default) and restore it |
| `mira.memory.get` | One memory by id, with its sources. Listed only when dreaming, the optional background consolidation of memories, is on (`MIRABASE_MEMORY_DREAMING=on`). |
| `mira.memory.related` | Memories linked to one memory. Listed only with `MIRABASE_MEMORY_LINKING=on`. |
| `mira.profile.get` | The profile built from a Space's memories. Listed only with `MIRABASE_MEMORY_PROFILE=on`. |
| `mira.knowledge.map`, `mira.knowledge.search`, `mira.knowledge.get`, `mira.knowledge.aggregate` | The knowledge layer: a map of what a Space holds, knowledge items with their evidence, and sums, counts and averages over a table. Listed only with `MIRABASE_KNOWLEDGE_MAP=on`. |
| `mira.conversation.ingest`, `mira.text.ingest`, `mira.url.ingest` | Send a conversation, a text or a URL for processing |
| `mira.entries.read` | Read a processed entry, including parsed content |
| `mira.activity` | Recent changes in a Space, grouped by principal |
| `mira.files.history`, `mira.files.diff`, `mira.files.revert` | A file's versions and where they came from, a diff between two, and a revert to an older one (`if_match` required) |
| `mira.files.move` | Directory operations: `mkdir`, `move`, `copy`, `delete`, `restore`; all or none; copies, deletes and restores up to 200 nodes and moves up to 1,000, larger ones run as jobs over REST |
| `mira.branches`, `mira.branches.change` | List, inspect and diff branches; open, checkpoint, roll back, merge (with `idempotency_key`) and abandon them. The file tools take `branch`. |
| `mira.proposals`, `mira.proposals.review` | List, read and diff proposals; approve, reject or withdraw one |

### Toolsets

Every tool definition is sent to the model with each tool listing, so list only what the agent uses: `/mcp?toolsets=core,history` lists the toolsets named.

| Toolset | Tools |
|---|---|
| `core` | `mira.whoami`; files by path (`list`, `read`, `card`, `write`, `edit`, `delete`); `mira.search`; `mira.context` and its feedback; `mira.activity`; `mira.memory.list` and `mira.memory.remember`; `mira.conversation.ingest`; `mira.entries.read`; `mira.profile.get` when it is on |
| `history` | Versions, diff, revert, directory operations, the trash, branches and proposals |
| `memory` | Forget, restore, correct and review; `mira.memory.get` and `mira.memory.related` when they are on |
| `ingest` | `mira.text.ingest` and `mira.url.ingest` |
| `answer` | `mira.answer` |
| `knowledge` | The four `mira.knowledge.*` tools. The toolset exists only with `MIRABASE_KNOWLEDGE_MAP=on`. |

A default deployment lists 33 tools to a root key; a key with fewer capabilities lists only the tools it may call. Four optional features add up to 7 more: dreaming, the background consolidation of memories (`MIRABASE_MEMORY_DREAMING=on`, adds `mira.memory.get`), memory linking (`MIRABASE_MEMORY_LINKING=on`, `mira.memory.related`), the profile (`MIRABASE_MEMORY_PROFILE=on`, `mira.profile.get`) and the knowledge layer (`MIRABASE_KNOWLEDGE_MAP=on`, the four `mira.knowledge.*` tools). An unknown toolset name is refused with `422 validation_error`.

- **Without the parameter** every toolset is listed, unless the deployment sets `MIRABASE_MCP_DEFAULT_TOOLSETS` (for example `core,memory`), which then applies to `/mcp`.
- **`/mcp/full`** ignores that default and lists every toolset; `?toolsets=` still narrows it.
- **A tool that is not listed can still be called**, and permissions do not depend on toolsets. When a connection leaves toolsets out, the `instructions` the server returns from the MCP `initialize` call end with one line that names the toolsets left out, so the agent can tell the user which ones to add to `?toolsets=`.
- **`/mcp/lean`** is a separate, fixed set of six simpler tools for agents with little context to spare (`mira_search`, `mira_read`, `mira_save`, `mira_forget`, `mira_list_spaces`, `mira_history`); `?toolsets=` does not change it.
- **`MIRABASE_MCP_TOOLSETS=off`** serves only `/mcp`, with every toolset; `/mcp/lean` and `/mcp/full` are then not served, and `MIRABASE_MCP_DEFAULT_TOOLSETS` cannot be set.
- **Rate limits.** Each MCP tool call counts as two requests against the key's rate limit.

`GET /llms.txt` lists the tool names and the `?toolsets=` syntax for agents, and says which toolsets the deployment lists by default when that was narrowed.

These are available over REST and the TypeScript and Python SDKs, not over MCP: snapshots, purging, uploads of binary files, key management, the requests to forget that users made in conversations (`/v2/forget-requests`), memory undo (within 30 minutes of writing or correcting a memory; restore is for a forgotten one), memory provenance (except the sources `mira.memory.get` returns where dreaming is on), signed download URLs and streamed answers.

## Try it with curl

First list the tools the key can use:

```bash
curl -fsS -X POST "$MIRABASE_API_URL/mcp" \
  -H "Authorization: Bearer $AGENT_KEY" \
  -H "Content-Type: application/json" -H "Accept: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | jq -r '.result.tools[].name'
```

Then read a file. This reads the one the README's quickstart writes; after the [quickstart](quickstart.md) walkthrough, use `/notes/launch.md`, or any path your key can read.

```bash
curl -fsS -X POST "$MIRABASE_API_URL/mcp" \
  -H "Authorization: Bearer $AGENT_KEY" \
  -H "Content-Type: application/json" -H "Accept: application/json" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"mira.files.read","arguments":{"path":"/notes/plan.md"}}}'
```

The server is stateless, so a `tools/call` works without a prior `initialize`; MCP clients still initialize first. When a tool's request fails, the failure comes back as a tool result (`isError: true`) with a `code`, whether retrying can help (`retryable`) and usually a next step (`next`); this includes a reserved metadata key such as `user_id` (`identity_override`). Protocol problems are JSON-RPC errors instead: an unknown tool is `-32601`, and arguments that do not match the schema are `-32602` before protocol `2025-11-25` (a tool result from `2025-11-25` on). A missing or invalid key is HTTP 401, an unsupported `MCP-Protocol-Version` header is HTTP 400, and a reserved name in the JSON-RPC envelope itself (outside `arguments`) is HTTP 403 `identity_override`.
