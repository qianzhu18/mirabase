// Runs the demo end to end against the offline stand-in (test/mock-api.ts): no network, no model.
//
//   node --test test/          (pnpm test)
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { Mirabase, MirabaseConflictError } from "@mirabase/sdk/developer";

import { runDemo } from "../demo.ts";
import { normalizeRepository, ProjectMemory, repositoryKey } from "../project-memory.ts";
import { MockApi } from "./mock-api.ts";

let api: MockApi;
const client = () => new Mirabase({ apiKey: "mb_test_key", baseUrl: api.url, maxRetries: 0 });

before(async () => {
  api = await new MockApi().start();
});
after(() => api.stop());

test("the demo records decisions, briefs a task and answers why with the decision file cited", async () => {
  const lines: string[] = [];
  const { project, retries, accepted, why } = await runDemo({
    root: client(),
    repository: "Example/Payments-Service.git",
    check: true,
    log: (line) => lines.push(line),
  });
  assert.equal(lines.at(-1), "e2e passed");
  assert.equal(retries.path, "/decisions/0001-retry-payment-calls-with-idempotency-keys.md");
  assert.equal(accepted.path, "/decisions/0002-send-receipts-from-a-queue.md");
  assert.equal(why.citations[0]?.path, retries.path);
  assert.equal(why.tokensCharged, 42);
  assert.equal(why.rateLimitRemaining, 117);
  assert.match(why.requestId ?? "", /^req_\d+$/u);

  // Everything stayed in the repository's Space.
  const space = await project.client.spaceId();
  assert.equal(project.repository, "example/payments-service");
  const ensure = `/v2/spaces/ext:${repositoryKey("example/payments-service")}`;
  assert.ok(api.seen.some((seen) => seen.method === "PUT" && seen.path === ensure));
  for (const memory of api.memories) assert.equal(memory.space, space);
  for (const seen of api.seen.filter((request) => request.path.startsWith("/v2/retrieval/"))) {
    assert.deepEqual((JSON.parse(seen.body) as { space_ids: string[] }).space_ids, [space]);
  }
  // Decisions are created only if the path is free, and every write can be retried safely.
  const writes = api.seen.filter((seen) => seen.method === "PUT" && seen.path.endsWith("/files"));
  assert.equal(writes[0]?.headers["if-none-match"], "*");
  for (const write of writes) assert.match(String(write.headers["idempotency-key"]), /^[0-9a-f-]{36}$/u);
  // The amended decision kept its first text as an earlier version.
  const versions = api.files.get(space)?.get(accepted.path)?.versions ?? [];
  assert.equal(versions.length, 2);
  assert.match(versions[0]?.text ?? "", /Status: proposed/u);
  assert.match(versions[1]?.text ?? "", /Status: accepted/u);
  // The session was stored with secrets redacted.
  assert.deepEqual(api.sessions, [{ space, sessionId: "session-1", redact: true }]);
});

test("a decision number another agent took a moment earlier moves to the next one", async () => {
  const project = await ProjectMemory.open("example/race", client());
  api.raceOnce.add("/decisions/0001-use-one-database-migration-per-change.md");
  const recorded = await project.decide({
    title: "Use one database migration per change",
    context: "Two changes in one migration could not be rolled back separately.",
    decision: "One migration file per change.",
  });
  assert.equal(recorded.path, "/decisions/0002-use-one-database-migration-per-change.md");
});

test("a conflict other than a taken path is reported, not taken as the next decision number", async () => {
  const project = await ProjectMemory.open("example/busy", client());
  api.busyOnce.add("/decisions/0001-cache-exchange-rates.md");
  await assert.rejects(
    project.decide({ title: "Cache exchange rates", context: "Rates were fetched per request.", decision: "Cache them." }),
    (error: unknown) => error instanceof MirabaseConflictError && error.code === "job_in_flight",
  );
  const space = await project.client.spaceId();
  assert.equal(api.files.get(space)?.size ?? 0, 0);
});

test("the SSH and HTTPS forms of one remote are one repository", () => {
  const forms = [
    "git@github.com:acme/x.git",
    "github.com:acme/x",
    "ssh://git@github.com/acme/x.git",
    "ssh://git@github.com:22/acme/x",
    "https://github.com/acme/x",
    "https://github.com/Acme/X.git/",
    `https://${"ci-user"}:${"not-a-real-token"}@github.com/acme/x.git`,
  ];
  for (const form of forms) {
    assert.equal(normalizeRepository(form), "github.com/acme/x", form);
    assert.equal(repositoryKey(form), repositoryKey(forms[0] ?? ""), form);
  }
  // Credentials in a remote never reach the Space's id or name.
  assert.doesNotMatch(repositoryKey(forms[6] ?? ""), /token|ci-user/u);
  assert.match(repositoryKey("git@github.com:acme/x.git"), /^repo-github-com-acme-x-[0-9a-f]{12}$/u);
});

test("repositories that differ only in punctuation or host get different Spaces", () => {
  assert.notEqual(repositoryKey("acme/payments-api"), repositoryKey("acme/payments_api"));
  assert.notEqual(repositoryKey("acme/payments.api"), repositoryKey("acme/payments-api"));
  assert.notEqual(repositoryKey("github.com/acme/x"), repositoryKey("gitlab.com/acme/x"));
  assert.notEqual(repositoryKey("git@github.com:acme/x.git"), repositoryKey("git@gitlab.com:acme/x.git"));
  assert.notEqual(repositoryKey("acme/x"), repositoryKey("github.com/acme/x"));
  assert.throws(() => repositoryKey("///"));
  assert.throws(() => repositoryKey("https://github.com/"));
  assert.throws(() => repositoryKey("../../etc"));
});

test("memory.ts, the command an agent calls, works end to end", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = async (args: string[], input?: string) => {
    const child = promisify(execFile)(process.execPath, ["memory.ts", "--repo", "example/cli", ...args], {
      cwd: new URL("..", import.meta.url),
      env: { ...process.env, MIRABASE_API_URL: api.url, MIRABASE_API_KEY: "mb_test_key" },
    });
    if (input !== undefined) {
      child.child.stdin?.end(input);
    }
    return (await child).stdout;
  };
  assert.match(
    await run(["decide", "--title", "Pin toolchain versions", "--context", "A minor compiler update broke CI.", "--decision", "Pin the compiler and lint versions exactly."]),
    /^\/decisions\/0001-pin-toolchain-versions\.md \(version ver_\d+\)\n$/u,
  );
  assert.match(await run(["prefer", "Run the linter before every commit."]), /^remembered: mem_\d+\n$/u);
  assert.match(await run(["brief", "update", "the", "compiler", "version"]), /Run the linter before every commit\.[\s\S]*Pin the compiler/u);
  assert.match(await run(["why", "Why", "do", "we", "pin", "compiler", "versions?"]), /\[1\] \/decisions\/0001-pin-toolchain-versions\.md @ ver_\d+/u);
  assert.match(
    await run(["session", "s-cli"], JSON.stringify([{ role: "user", content: "Use the fake clock in tests." }])),
    /^stored as ent_\d+\n$/u,
  );
});
