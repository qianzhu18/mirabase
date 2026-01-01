# @mirabase/migrate

Imports what you exported from Mem0, Zep or Letta into Mirabase. It reads JSON files on your disk; it never calls
the other service and needs none of its credentials.

Status: `0.11.0`, a draft, released with the SDKs under the same version. Apache-2.0.

```sh
npx @mirabase/migrate mem0 memories.json                              # from 0.11.0 on: shows the plan, sends nothing
npx @mirabase/migrate mem0 memories.json --apply --space-per-user     # writes to the account of MIRABASE_API_KEY
```

From this checkout: `pnpm --dir integrations --filter @mirabase/migrate build`, then
`node integrations/migrate/dist/cli.js <mem0|zep|letta> <file.json>...`.

- **Dry run by default.** Without `--apply` the command prints how many memories, conversations, texts and files it
  would write, what it leaves out and why, and makes no network request. It needs no key.
- **Safe to run again.** Every item has a key made from its id and content in the source. Keys already written are
  kept in `<first file>.mirabase-import.json` (`--state` names another file) and skipped on the next run; the same
  key is also sent as `Idempotency-Key`, which the service honours for 24 hours. An export that has grown since the
  last run adds only the new items.
- **One Space per end user.** Mem0 and Zep file data under a user id. When a file holds several users the command
  stops and asks you to choose: `--space-per-user` gives each a Space found or made by that id
  (`--space-prefix mem0:` to prefix it), `--space <id>` puts everything in one Space on purpose.
- **Credentials.** Conversations and texts are sent with `redact_secrets` on; `--no-redact-secrets` turns it off.
- A failed item is reported and the rest continue; a refused key (401, 402, 403) stops the run. `--json` prints the
  plan or the report as JSON. Each item is one write against your plan's monthly writes.

## What is read

| Source | Files it reads | Becomes |
| --- | --- | --- |
| Mem0 | The memory list (`get_all` or the list endpoint): a bare array, `{ results }` or `{ memories }` | One memory per row (`preference` when a category says so, else `decision`); a row longer than 2,000 characters becomes a text Entry dated by `created_at` |
| Zep | A thread's messages (`{ messages }`, `{ items }` or an array); graph edges; episodes; or one object with `threads`, `edges` and `episodes` | One conversation per thread (`zep-<thread id>`, in batches of 200 messages); one memory per fact that still holds; one text Entry per text or JSON episode |
| Letta | An agent file (`.af`); archival passages; a message list | Memory blocks as files at `/imports/letta/<agent>/<label>.md`; one conversation per agent (`letta-<agent id>`); one memory per passage |

Left out, and counted in the report: expired or replaced Mem0 rows and graph relations; Zep facts with `invalid_at`
or `expired_at`, episodes that are thread messages, nodes; Letta system prompts, tool calls and results, reasoning,
heartbeat and login events, tools, sources and MCP servers. Only what the user and the assistant said is kept from
conversations. A Mirabase memory has no date of its own, so a memory's original `created_at` is not carried over;
conversations and texts keep their times.

Mem0's structured "memory export" produces a model-written extract in a shape you define, not a dump of the stored
memories, so it is not read: export the memory list instead. Zep has no export file: save the responses of its list
endpoints. Shapes were taken from each product's public API reference on 2026-11-26; a file that does not match is
refused with a message that says what was expected.

## In code

```ts
import { applyPlan, planExport, summarize } from "@mirabase/migrate";
import { Mirabase } from "@mirabase/sdk";

const plan = planExport("zep", JSON.parse(readFileSync("thread.json", "utf8")), { name: "thread-42" });
console.log(summarize(plan));                                   // nothing is sent
await applyPlan(new Mirabase(), plan, { spacePerOwner: true });
```

## Test

```sh
pnpm --dir integrations --filter @mirabase/migrate test
```

The fixtures in `test/fixtures/` are invented for the tests. `--apply` is tested against a stand-in API on loopback.
