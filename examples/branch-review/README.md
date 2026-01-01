# Branch review

An agent edits files on a branch; main does not change until a person reads the diff and merges. The merge writes
all paths or none, and answers afterwards cite the merged versions.

## Run it

```sh
# once, from the repository root: the local API and the examples' setup (see examples/README.md)
cd examples/branch-review
cp .env.example .env               # fill in from your shell (examples/README.md, Before you start)
pnpm start                         # the agent works on a new branch; prints the diff and writes review.diff
pnpm merge <branch-id>             # after review: merge into main   (or: pnpm merge <branch-id> --discard)
```

`pnpm e2e` runs the whole loop with checks: branch, agent edits, main unchanged, diff, merge, then an answer that
must cite the merged version.

## What happens

1. `space.ts`: the example's own Space (`mb.spaceFor("example-branch-review")`) with `docs/` on main.
2. `agent.ts`: `mb.branches.create(...)`, then the agent changes `/docs/pricing.md` and appends to
   `/docs/CHANGELOG.md` through `mirabaseTools({ client, branch })`: every read and write goes to the branch, and
   writes pass `if_match` so they never overwrite a newer change. Then a checkpoint, and `mb.branches.diff` as a
   unified diff.
3. `merge.ts`: `mb.branches.merge(branchId, { message }, { idempotencyKey })`; a retry never merges twice.

With `OPENAI_API_KEY` set, a real model (`AGENT_MODEL`, default `gpt-5-mini`) decides which tools to call. Without
one, **a scripted stand-in plays the agent**: it calls the same tools in a fixed order. It is not an LLM; it shows the
flow. The answer at the end comes from the local API's stub model (`examples/stub-model`), also not an LLM.

Branches, checkpoints and diffs are also MCP tools, in the `history` toolset (`/mcp?toolsets=core,history`).

Measured on the local stack (fresh Space): `pnpm e2e` 8.5 s. Right after the merge, answers cite the previous version until the merged files are indexed (about 2 s here), so the e2e waits for `files.stat(...).knowledgeState === "indexed"` first.
