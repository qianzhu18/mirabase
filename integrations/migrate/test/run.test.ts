import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { applyPlan, mergePlans, placementProblem, planLetta, planMem0, planZep, readState, type Target, writeState } from "../src/index.js";

const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const now = new Date("2026-11-26T00:00:00Z");

interface Call {
  readonly space: string;
  readonly method: string;
  readonly args: unknown[];
}

/** A stand-in for the Mirabase client that records what it is asked to write. */
function recorder(fail?: (call: Call) => unknown) {
  const calls: Call[] = [];
  const made: string[] = [];
  const at = (space: string): Target => {
    const record = (method: string) => async (...args: unknown[]) => {
      const call = { space, method, args };
      const error = fail?.(call);
      if (error !== undefined) throw error;
      calls.push(call);
      return {};
    };
    return {
      memories: { create: record("memories.create") },
      entries: { ingest: record("entries.ingest") },
      conversations: { add: record("conversations.add") },
      files: { write: record("files.write") },
      space: (id) => at(id),
      spaceFor: async (externalId) => {
        made.push(externalId);
        return at(`for:${externalId}`);
      },
    };
  };
  return { target: at("default"), calls, made };
}

describe("placement", () => {
  test("several users in one file need a decision; one user does not", () => {
    const several = planMem0(fixture("mem0-list.json"), { now });
    expect(placementProblem(several, {})).toContain("3 different users");
    expect(placementProblem(several, { spacePerOwner: true })).toBeUndefined();
    expect(placementProblem(several, { space: "spc_1" })).toBeUndefined();
    expect(placementProblem(several, { space: "spc_1", spacePerOwner: true })).toContain("not both");
    expect(placementProblem(planMem0(fixture("mem0-array.json"), { now }), {})).toBeUndefined();
  });

  test("applyPlan refuses before writing anything", async () => {
    const { target, calls } = recorder();
    await expect(applyPlan(target, planMem0(fixture("mem0-list.json"), { now }))).rejects.toThrow(/different users/u);
    expect(calls).toEqual([]);
  });
});

describe("applying a plan", () => {
  test("a Space per user, each memory with its idempotency key", async () => {
    const { target, calls, made } = recorder();
    const plan = planMem0(fixture("mem0-list.json"), { now });
    const report = await applyPlan(target, plan, { spacePerOwner: true, spacePrefix: "mem0:" });
    expect(report).toEqual({ written: 4, alreadyDone: 0, failed: [] });
    expect(made).toEqual(["mem0:nora", "mem0:omar", "mem0:agent:helpdesk"]);
    expect(calls.map((call) => [call.space, call.method])).toEqual([
      ["for:mem0:nora", "memories.create"],
      ["for:mem0:nora", "memories.create"],
      ["for:mem0:omar", "memories.create"],
      ["for:mem0:agent:helpdesk", "memories.create"],
    ]);
    expect(calls[0]?.args).toEqual([{ scope: "project", kind: "preference", text: "Prefers window seats on long flights" }, { idempotencyKey: plan.items[0]?.key }]);
  });

  test("conversations, texts and files carry where they came from; credentials are redacted unless told otherwise", async () => {
    const { target, calls } = recorder();
    const plan = mergePlans([planZep(fixture("zep-bundle.json")), planZep(fixture("zep-thread-v3.json"), { name: "friday" })]);
    await applyPlan(target, plan, { space: "spc_nora" });
    expect(calls.map((call) => [call.space, call.method])).toEqual([
      ["spc_nora", "conversations.add"],
      ["spc_nora", "memories.create"],
      ["spc_nora", "entries.ingest"],
      ["spc_nora", "conversations.add"],
    ]);
    expect(calls[0]?.args[1]).toMatchObject({ sessionId: "zep-trip-planning", redactSecrets: true, metadata: { imported_from: "zep", source_id: "zep-trip-planning" } });
    expect(calls[2]?.args[0]).toMatchObject({ kind: "text", title: "Zep episode: packing note", occurred_at: "2026-06-02T00:00:00.000Z", redact_secrets: true });

    const letta = recorder();
    await applyPlan(letta.target, planLetta(fixture("letta-agent-file.json")), { redactSecrets: false });
    expect(letta.calls.map((call) => call.method)).toEqual(["files.write", "files.write", "conversations.add", "files.write"]);
    expect(letta.calls[0]?.args.slice(0, 2)).toEqual(["/imports/letta/Travel-Buddy/human.md", "Name: Nora. Vegetarian. Prefers early dinners.\n"]);
    expect(letta.calls[2]?.args[1]).toMatchObject({ redactSecrets: false });
  });

  test("a second run with the saved state writes nothing; a new row in the export is the only write", async () => {
    const done = new Set<string>();
    const first = recorder();
    await applyPlan(first.target, planMem0(fixture("mem0-array.json"), { now }), { done });
    expect(first.calls).toHaveLength(2);
    const second = recorder();
    expect(await applyPlan(second.target, planMem0(fixture("mem0-array.json"), { now }), { done })).toEqual({ written: 0, alreadyDone: 2, failed: [] });
    expect(second.calls).toEqual([]);
    const grown = [...(fixture("mem0-array.json") as unknown[]), { id: "a9", memory: "Has a cat named Miso", user_id: "nora" }];
    const third = recorder();
    expect((await applyPlan(third.target, planMem0(grown, { now }), { done })).written).toBe(1);
    expect(third.calls[0]?.args[0]).toMatchObject({ text: "Has a cat named Miso" });
  });

  test("one failed item does not stop the rest, and is not marked done", async () => {
    const done = new Set<string>();
    const { target, calls } = recorder((call) => ((call.args[0] as { text?: string }).text === "Is allergic to shellfish" ? Object.assign(new Error("too many requests"), { status: 429 }) : undefined));
    const plan = planMem0(fixture("mem0-list.json"), { now });
    const report = await applyPlan(target, plan, { spacePerOwner: true, done });
    expect(report.written).toBe(3);
    expect(report.failed).toMatchObject([{ type: "memory", sourceId: "7b1f3c1e-0001-4a10-9a01-000000000002", message: "too many requests" }]);
    expect(calls).toHaveLength(3);
    expect(done.has(plan.items[1]?.key ?? "")).toBe(false);
  });

  test("a refused key stops the run at once", async () => {
    const { target, calls } = recorder(() => Object.assign(new Error("invalid key"), { status: 401 }));
    const report = await applyPlan(target, planMem0(fixture("mem0-array.json"), { now }));
    expect(report).toMatchObject({ written: 0, stopped: "invalid key" });
    expect(report.failed).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  test("the state file round-trips and a foreign file is refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "mirabase-migrate-"));
    const file = join(dir, "state.json");
    expect(readState(file).size).toBe(0);
    writeState(file, new Set(["a", "b"]));
    expect([...readState(file)]).toEqual(["a", "b"]);
    copyFileSync(new URL("./fixtures/mem0-array.json", import.meta.url), file);
    expect(() => readState(file)).toThrow(/not an import state file/u);
  });
});

describe("the command", () => {
  // The built command: the package's test script compiles before it runs the tests.
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  let dir: string;
  let server: Server;
  let requests: { method: string; path: string; key: string | undefined; idempotency: string | undefined; body: any }[];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "mirabase-migrate-cli-"));
    for (const name of ["mem0-list.json", "mem0-array.json"]) copyFileSync(new URL(`./fixtures/${name}`, import.meta.url), join(dir, name));
    requests = [];
    // A stand-in Mirabase API on loopback.
    server = createServer((request, response) => {
      let raw = "";
      request.on("data", (chunk) => {
        raw += String(chunk);
      });
      request.on("end", () => {
        const path = request.url ?? "";
        requests.push({ method: request.method ?? "", path, key: request.headers.authorization, idempotency: request.headers["idempotency-key"] as string | undefined, body: raw === "" ? undefined : JSON.parse(raw) });
        const reply = (status: number, body: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
        if (path === "/v2/spaces/default") return reply(200, { id: "spc_default", name: "Default", is_default: true });
        if (path === "/v2/memories") return reply(201, { id: `mem_${String(requests.length)}`, scope: "project", kind: "decision", text: "x", status: "confirmed" });
        if (path.endsWith("/ingest")) return reply(202, { entry_id: "ent_1", version_id: "ver_1", job_id: "job_1", knowledge: { state: "pending" } });
        return reply(404, { error: { code: "not_found", message: "no route" } });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  // Asynchronous on purpose: the stand-in API runs in this process and must be able to answer while the command runs.
  const run = (args: string[], environment: Record<string, string>) =>
    new Promise<{ status: number; stdout: string; stderr: string }>((resolve) => {
      execFile(process.execPath, [cli, ...args], { encoding: "utf8", env: environment, timeout: 10_000 }, (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        resolve({ status: code, stdout, stderr });
      });
    });

  const env = () => ({ PATH: process.env.PATH ?? "", MIRABASE_API_KEY: "mb_test_local_only", MIRABASE_API_URL: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}` });

  test("without --apply it prints the plan, sends nothing and needs no key", async () => {
    const { stdout: out } = await run(["mem0", join(dir, "mem0-list.json")], { PATH: process.env.PATH ?? "" });
    expect(out).toContain("4 items from 1 file (mem0)");
    expect(out).toContain("4 memories, 0 conversation batches");
    expect(out).toContain("left out: 1 expired");
    expect(out).toContain("--space-per-user");
    expect(out).toContain("Nothing was sent");
    expect(requests).toEqual([]);
    expect(existsSync(join(dir, "mem0-list.json.mirabase-import.json"))).toBe(false);
  });

  test("--apply writes through the SDK with idempotency keys, and a second run sends nothing", async () => {
    const file = join(dir, "mem0-array.json");
    const first = JSON.parse((await run(["mem0", file, "--apply", "--json"], env())).stdout);
    expect(first.report).toEqual({ written: 2, alreadyDone: 0, failed: [] });
    const writes = requests.filter((request) => request.method === "POST");
    expect(writes.map((request) => request.path)).toEqual(["/v2/memories", "/v2/spaces/spc_default/ingest"]);
    expect(writes.every((request) => request.key === "Bearer mb_test_local_only")).toBe(true);
    expect(writes.map((request) => request.idempotency)).toEqual([expect.stringMatching(/^migrate-mem0-/u), expect.stringMatching(/^migrate-mem0-/u)]);
    expect(writes[0]?.body).toEqual({ scope: "project", kind: "decision", text: "Likes oolong tea", space_id: "spc_default" });
    expect(writes[1]?.body).toMatchObject({ kind: "text", occurred_at: "2026-02-03T10:00:00.000Z", redact_secrets: true, metadata: { imported_from: "mem0", source_id: "a3" } });

    requests.length = 0;
    const second = JSON.parse((await run(["mem0", file, "--apply", "--json"], env())).stdout);
    expect(second.report).toEqual({ written: 0, alreadyDone: 2, failed: [] });
    expect(requests.filter((request) => request.method === "POST")).toEqual([]);
  });

  test("several users without a placement, a missing file and an unknown source are errors that write nothing", async () => {
    const several = await run(["mem0", join(dir, "mem0-list.json"), "--apply"], env());
    expect(several.status).toBe(2);
    expect(several.stderr).toContain("different users");
    expect((await run(["mem0", join(dir, "nope.json")], env())).status).toBe(2);
    expect((await run(["notion", join(dir, "mem0-list.json")], env())).stderr).toContain("Name the source first");
    expect(requests.filter((request) => request.method === "POST")).toEqual([]);
  });
});
