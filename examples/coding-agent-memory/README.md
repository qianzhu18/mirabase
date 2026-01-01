# Coding-agent project memory

A memory for a coding agent that belongs to the repository, not to one chat: one Space per repository holds the
team's **decisions** as versioned decision records (`/decisions/0001-....md`), its standing **preferences** as pinned
memories, and what earlier **sessions** taught. At the start of a task the agent reads a brief; when it decides
something it writes a record; when someone asks "why did we choose X?" it answers with the file and version the
answer came from.

Only the developer SDK (`@mirabase/sdk`), no agent framework: call it from any agent, hook or script.

## Run it

```sh
# once, from the repository root: the local API and the examples' setup (see examples/README.md)
cd examples/coding-agent-memory
cp .env.example .env               # fill in from your shell (examples/README.md), or a key from the console
pnpm start                         # preferences, two decisions (one amended), a session, a brief, a cited "why"
pnpm test                          # the same against an offline stand-in for the API (test/mock-api.ts)
```

`pnpm e2e` runs the demo against the API with checks: amending a decision makes a new version, the brief for a
related task carries the retry decision, and the answer to "why" cites `/decisions/0001-...md`.

## Give it to your agent

`memory.ts` is the command an agent calls. The repository defaults to your git `origin` remote.

```sh
pnpm memory brief "add a partial refund endpoint"            # paste into the system prompt, or print from a hook
pnpm memory decide --title "Pin toolchain versions" \
  --context "A minor compiler update broke CI." --decision "Pin the compiler and lint versions exactly."
pnpm memory prefer "Run the linter before every commit."
pnpm memory why "Why do we pin compiler versions?"
pnpm memory session s-42 < transcript.json                    # [{ "role": "user", "content": "..." }, ...]
```

For example, a session-start hook can run `pnpm --silent memory brief "$TASK"` and hand the output to the agent, and
the agent's instructions can say: "When you make a design decision, record it with `pnpm memory decide`."

## The code that matters (`project-memory.ts`)

```ts
const project = await root.spaceFor(repositoryKey("git@github.com:acme/payments.git"));  // one Space per repository
await project.context(task, { purpose: "coding", budget_tokens: 1500, render: "compact" });   // the brief
await project.files.write("/decisions/0003-....md", record, { createOnly: true, waitSeconds: 10 });
await project.memories.create({ scope: "project", kind: "preference", text, pinned: true });
await project.conversations.add(messages, { sessionId, redactSecrets: true, memoryInstructions });
const answer = await project.answer("Why ...?", { purpose: "coding" });     // answer.citations: path + version_id
responseMeta(answer)?.tokens?.charged;                                      // what it cost, from the headers
```

- **Decision numbers do not collide.** `createOnly` sends `If-None-Match: *`, so two agents that pick the same number
  get one success and one 412; the loser takes the next number.
- **Records keep their history.** Rewriting a record (here, from proposed to accepted) makes a new version; an answer
  cites the version it read, so you can see what was decided at the time.
- **Sessions are filtered before they are kept.** Secrets are redacted, and the memory instructions keep conventions,
  decisions and pitfalls and leave out code and file contents.
- **One Space per repository, whatever the remote looks like.** `git@github.com:acme/api.git` and
  `https://github.com/acme/api` are the same repository (`github.com/acme/api`); credentials and ports in a remote are
  dropped. The Space's external id is a readable slug plus a digest of that identity, so `acme/payments-api` and
  `acme/payments_api` never share a Space.
- **Cost is visible.** `responseMeta(answer)` gives the response's request id, rate-limit state and, on deployments
  that sell tokens, what the question cost (`tokens.charged`).

## About the offline test

`test/mock-api.ts` stands in for the API with keyword matching instead of Mirabase's retrieval, so the test runs
without a server or a model. It checks the requests (one Space, create-only writes, idempotency keys, redaction) and
that the example reads the responses as the API returns them; the wording of answers comes from the stand-in.
