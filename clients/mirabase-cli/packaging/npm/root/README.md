# @mirabase/cli

The `mirabase` command line: read a Mirabase Space, mount it as a folder, sync a local directory with it, work on
branches, save a git repository into a Space and connect your coding agent, from any terminal or CI job.

```sh
npm install -g @mirabase/cli      # or: npx @mirabase/cli version
export MIRABASE_API_KEY=mb_...    # an API key from the console
mirabase version
mirabase sync ./notes --space spc_123 --once     # pull, push local changes, exit
```

| Command | Does |
| --- | --- |
| `mirabase mount <dir> --space <id>` | Mounts the Space as a folder (FUSE), on a branch of its own unless you name one |
| `mirabase sync <dir> --space <id>` | Pulls, watches and pushes a directory, without FUSE; `--once` for one round |
| `mirabase ls [path] --space <id>` | Lists a folder of the Space on main; `-R` for everything below it. A read-only key is enough |
| `mirabase cat <path> --space <id>` | Prints a file; `--text` prints the parsed text, `--offset` and `--max-chars` a part of it |
| `mirabase pull <dir> --space <id>` | Downloads the Space into a folder and, on later runs, only what changed. Keeps files you edited unless `--force`; deletes nothing |
| `mirabase connect <host>` | Adds the Mirabase MCP server to Claude Code, Codex, Cursor, VS Code, Windsurf or Claude Desktop. Writes no key |
| `mirabase drain [dir]` | Waits until every local write is uploaded (exit 0 all uploaded, 1 a write gave up, 2 timed out, 3 overwritten) |
| `mirabase branch ...` | `create`, `list`, `get`, `rename`, `extend`, `diff`, `checkpoint`, `checkpoints`, `rollback`, `merge`, `abandon` |
| `mirabase git save\|restore\|worktree` | Saves a git repository into a Space and restores it |
| `mirabase version` | Prints the version |

`MIRABASE_API_URL` points the CLI at another deployment, such as a self-hosted one; `MIRABASE_SPACE` sets a default
Space and `MIRABASE_STATE_DIR` where the CLI keeps its local state.

## How it installs

The CLI is a native binary. npm installs exactly one platform package next to this one, picked by `os` and `cpu`:

| Platform | Package |
| --- | --- |
| macOS, Apple silicon | `@mirabase/cli-darwin-arm64` |
| macOS, Intel | `@mirabase/cli-darwin-x64` |
| Linux, arm64 | `@mirabase/cli-linux-arm64` |
| Linux, x64 | `@mirabase/cli-linux-x64` |

The `mirabase` command in this package only finds that binary and runs it. If you install with `--omit=optional`
(or `--no-optional`), or reuse a lockfile made on another platform, the binary is missing and the command says
which package to add. To use a binary you built yourself, set `MIRABASE_CLI_BINARY` to its path.

Windows is not supported yet. Mounting needs FUSE: `fuse3` on Linux, macFUSE or FUSE-T on macOS; `sync` does not.

## Licence

Apache-2.0. The binaries also contain third-party code under BSD-3-Clause; the notices are in
`THIRD_PARTY_LICENSES` in each platform package.
