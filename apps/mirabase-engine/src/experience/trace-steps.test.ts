import { describe, expect, test } from "vitest"

import { normalizeCommand, parseTraceSteps, revertTargets, type TaskTrace, type TraceCall } from "./trace-steps.js"

const read = (path: string, ok = true): TraceCall => ({ tool: "Read", kind: "read", path, ok })
const edit = (path: string, ok = true): TraceCall => ({ tool: "Edit", kind: "edit", path, ok })
const run = (command: string, exit = 0): TraceCall => ({ tool: "Bash", kind: "run", command, ok: exit === 0, exit_code: exit })
const search = (path?: string): TraceCall => ({ tool: "Grep", kind: "search", ...(path === undefined ? {} : { path }), ok: true })

const trace = (calls: readonly TraceCall[], verify?: TaskTrace["verify"]): TaskTrace => ({
  prompt: "fix the failing test", tool_calls: calls, ...(verify === undefined ? {} : { verify }),
})

describe("trace → steps", () => {
  test("same input gives the same output, byte for byte", () => {
    const input = trace([read("src/a.ts"), edit("src/a.ts"), run("pnpm test", 1), edit("src/a.ts"), run("pnpm test")], { command: "pnpm test", exit_code: 0 })
    const first = JSON.stringify(parseTraceSteps(input))
    for (let i = 0; i < 5; i += 1) expect(JSON.stringify(parseTraceSteps(structuredClone(input)))).toBe(first)
  })

  test("the failed run is a dead end; the fix and the verify run are the kept path, with conditions", () => {
    const parsed = parseTraceSteps(trace(
      [read("src/a.ts"), search("src"), edit("src/a.ts"), run("pnpm test", 1), read("src/b.ts"), edit("src/b.ts"), run("pnpm  test")],
      { command: "pnpm test", exit_code: 0 },
    ))
    expect(parsed.removed).toEqual([{ call: 3, tool: "Bash", reason: "failed" }])
    expect(parsed.steps.map((step) => step.action)).toEqual(["inspect", "edit", "inspect", "edit", "verify"])
    expect(parsed.steps[0]).toMatchObject({ files: ["src/a.ts"], searches: 1, pre: [{ type: "file_present", path: "src/a.ts" }] })
    expect(parsed.steps[1]).toMatchObject({ files: ["src/a.ts"], pre: [{ type: "file_present", path: "src/a.ts" }], post: [{ type: "file_written", path: "src/a.ts" }] })
    expect(parsed.steps[4]).toMatchObject({
      command: "pnpm test", exit_code: 0,
      pre: [{ type: "files_written", paths: ["src/a.ts", "src/b.ts"] }], post: [{ type: "exit_code", value: 0 }],
    })
    expect(parsed.outcome).toEqual({ status: "succeeded", verified_by: "test" })
    expect(parsed.files).toEqual([{ path: "src/a.ts", roles: ["read", "edit"] }, { path: "src/b.ts", roles: ["read", "edit"] }])
  })

  test("edits a later git restore undid are removed with the restore; the path that worked stays", () => {
    const parsed = parseTraceSteps(trace([
      read("src/a.ts"), edit("src/a.ts"), edit("src/a.ts"), run("pnpm test", 1),
      run("git restore src/a.ts"), edit("src/c.ts"), run("pnpm test"),
    ], { command: "pnpm test", exit_code: 0 }))
    expect(parsed.removed).toEqual([
      { call: 1, tool: "Edit", reason: "reverted" }, { call: 2, tool: "Edit", reason: "reverted" },
      { call: 3, tool: "Bash", reason: "failed" }, { call: 4, tool: "Bash", reason: "revert" },
    ])
    expect(parsed.steps.map((step) => [step.action, step.files ?? step.command])).toEqual([
      ["inspect", ["src/a.ts"]], ["edit", ["src/c.ts"]], ["verify", "pnpm test"],
    ])
    expect(parsed.files.map((file) => file.path)).toEqual(["src/a.ts", "src/c.ts"])
  })

  test("rm of a file the trace created removes both; rm of a file that existed before is a real step", () => {
    const created = parseTraceSteps(trace([edit("tmp.txt"), run("rm -f tmp.txt"), run("make check")], { command: "make check", exit_code: 0 }))
    expect(created.removed.map((removed) => removed.reason)).toEqual(["reverted", "revert"])
    const existing = parseTraceSteps(trace([read("old.txt"), edit("old.txt"), run("rm old.txt")]))
    expect(existing.removed.map((removed) => removed.reason)).toEqual(["reverted"])
    expect(existing.steps.map((step) => step.action)).toEqual(["inspect", "run"])
  })

  test("a command that reverts and then does something else is kept; the verify run is never removed as a revert", () => {
    const parsed = parseTraceSteps(trace(
      [edit("tmp.txt"), edit("src/a.ts"), run("rm tmp.txt && pnpm test")],
      { command: "rm tmp.txt && pnpm test", exit_code: 0 },
    ))
    expect(parsed.removed).toEqual([{ call: 0, tool: "Edit", reason: "reverted" }])
    expect(parsed.steps.map((step) => [step.action, step.files ?? step.command])).toEqual([["edit", ["src/a.ts"]], ["verify", "rm tmp.txt && pnpm test"]])
    expect(parsed.steps[1]?.pre).toEqual([{ type: "files_written", paths: ["src/a.ts"] }])

    const built = parseTraceSteps(trace([read("a.ts"), edit("a.ts"), run("git checkout -- a.ts && pnpm build")]))
    expect(built.removed).toEqual([{ call: 1, tool: "Edit", reason: "reverted" }])
    expect(built.steps.map((step) => step.action)).toEqual(["inspect", "run"])
    // A verify command that is only a revert is still the verify step.
    const odd = parseTraceSteps(trace([edit("tmp.txt"), run("rm tmp.txt")], { command: "rm tmp.txt", exit_code: 0 }))
    expect(odd.steps.map((step) => step.action)).toEqual(["verify"])
  })

  test("a directory target covers the files under it: rm takes them all, git only files that existed before", () => {
    const removed = parseTraceSteps(trace([edit("scratch/a.ts"), edit("scratch/deep/b.ts"), edit("src/keep.ts"), run("rm -rf scratch/")]))
    expect(removed.removed.map((call) => [call.call, call.reason])).toEqual([[0, "reverted"], [1, "reverted"]])
    // The directory may have held more than this trace wrote, so the command stays a step.
    expect(removed.steps.map((step) => [step.action, step.files ?? step.command])).toEqual([["edit", ["src/keep.ts"]], ["run", "rm -rf scratch/"]])

    const restored = parseTraceSteps(trace([read("src/old.ts"), edit("src/old.ts"), edit("src/new.ts"), edit("docs/x.md"), run("git restore .")]))
    // `src/old.ts` existed and is restored; `src/new.ts` and `docs/x.md` were never read first, so they may be new files git leaves alone.
    expect(restored.removed).toEqual([{ call: 1, tool: "Edit", reason: "reverted" }])
    expect(restored.files).toEqual([{ path: "src/old.ts", roles: ["read"] }, { path: "src/new.ts", roles: ["edit"] }, { path: "docs/x.md", roles: ["edit"] }])

    const staged = parseTraceSteps(trace([read("a.ts"), edit("a.ts"), run("git restore --staged a.ts")]))
    expect(staged.removed).toEqual([])
    const elsewhere = parseTraceSteps(trace([edit("a.ts"), run("cd packages/x && rm a.ts")]))
    expect(elsewhere.removed).toEqual([])
  })

  test("a revert of a file not edited in the trace is kept", () => {
    const parsed = parseTraceSteps(trace([run("git checkout -- package-lock.json"), run("npm ci")]))
    expect(parsed.removed).toEqual([])
    expect(parsed.steps.map((step) => step.command)).toEqual(["git checkout -- package-lock.json", "npm ci"])
  })

  test("earlier successful runs of a command that runs again are repeats; reads after the verify run are dropped", () => {
    const parsed = parseTraceSteps(trace([
      run("pnpm build"), edit("a.ts"), run("pnpm build"), run("pnpm test"), read("a.ts"), edit("b.md"),
    ], { command: "pnpm test", exit_code: 0 }))
    expect(parsed.removed).toEqual([{ call: 0, tool: "Bash", reason: "repeated" }, { call: 4, tool: "Read", reason: "after_verify" }])
    expect(parsed.steps.map((step) => [step.action, step.after_verify ?? false])).toEqual([
      ["edit", false], ["run", false], ["verify", false], ["edit", true],
    ])
  })

  test("a verify command that is not among the calls is appended; a failing verify is the outcome", () => {
    const parsed = parseTraceSteps(trace([edit("a.ts")], { command: "cargo test", exit_code: 101 }))
    expect(parsed.steps.at(-1)).toMatchObject({ action: "verify", command: "cargo test", exit_code: 101, calls: [], tools: [] })
    expect(parsed.outcome).toEqual({ status: "failed", verified_by: "test" })
  })

  test("the failing verify run itself is kept", () => {
    const parsed = parseTraceSteps(trace([edit("a.ts"), run("pnpm test", 1)], { command: "pnpm test", exit_code: 1 }))
    expect(parsed.removed).toEqual([])
    expect(parsed.steps.map((step) => step.action)).toEqual(["edit", "verify"])
  })

  test("without verify the caller's outcome is used, never `test`; with neither it is unknown", () => {
    expect(parseTraceSteps({ ...trace([]), outcome: { status: "partial", verified_by: "agent_self" } }).outcome)
      .toEqual({ status: "partial", verified_by: "agent_self" })
    expect(parseTraceSteps(trace([])).outcome).toEqual({ status: "unknown", verified_by: "none" })
    expect(parseTraceSteps(trace([])).steps).toEqual([])
  })

  test("other tools group into one step by name; failed reads are dead ends", () => {
    const parsed = parseTraceSteps(trace([
      { tool: "WebFetch", kind: "other", ok: true }, { tool: "TodoWrite", kind: "other", ok: true }, { tool: "WebFetch", kind: "other", ok: true },
      read("missing.ts", false),
    ]))
    expect(parsed.steps).toEqual([{ index: 1, action: "other", tools: ["WebFetch", "TodoWrite"], calls: [0, 1, 2], pre: [], post: [] }])
    expect(parsed.removed).toEqual([{ call: 3, tool: "Read", reason: "failed" }])
  })

  test("paths are normalized before comparison", () => {
    const parsed = parseTraceSteps(trace([edit("./src//a.ts"), run("git checkout -- src/a.ts")]))
    expect(parsed.removed.map((removed) => removed.reason)).toEqual(["reverted", "revert"])
  })
})

describe("revert targets", () => {
  test("three shapes, across a command chain; globs, variables, --source and --staged alone are not guessed", () => {
    expect(revertTargets("git checkout -- a.ts 'b.ts' && git restore --staged --worktree d.ts; rm -rf e/")).toEqual({
      reverted: ["a.ts", "b.ts", "d.ts"], removed: ["e"], pure: true,
    })
    expect(revertTargets("git checkout main")).toEqual({ reverted: [], removed: [], pure: false })
    expect(revertTargets("git restore --source=HEAD~1 a.ts")).toEqual({ reverted: [], removed: [], pure: false })
    // The index goes back; the file stays as edited.
    expect(revertTargets("git restore --staged a.ts")).toEqual({ reverted: [], removed: [], pure: false })
    expect(revertTargets("rm *.log $TMP/x /etc/hosts ~/x")).toEqual({ reverted: [], removed: [], pure: false })
    expect(revertTargets("git restore . && rm -rf ./")).toEqual({ reverted: ["."], removed: ["."], pure: true })
  })

  test("a command that also does something else is not a pure revert; after a cd, paths name nothing", () => {
    expect(revertTargets("rm tmp.txt && pnpm test")).toEqual({ reverted: [], removed: ["tmp.txt"], pure: false })
    expect(revertTargets("cd . && git checkout -- a.ts")).toEqual({ reverted: ["a.ts"], removed: [], pure: true })
    expect(revertTargets("cd packages/x && git checkout -- a.ts")).toEqual({ reverted: [], removed: [], pure: false })
  })

  test("text that reads like a revert is not one: quotes, here-documents, subshells, the next line's words", () => {
    const none = { reverted: [], removed: [], pure: false }
    // A separator inside quotes ends nothing.
    expect(revertTargets("echo \"done; rm src/a.ts; next\"")).toEqual(none)
    expect(revertTargets("git commit -m 'undo: git restore src/a.ts && retry'")).toEqual(none)
    // A here-document's body is text written somewhere, and a subshell may have changed directory.
    expect(revertTargets("cat > notes.md <<EOF\nrm src/a.ts\nEOF")).toEqual(none)
    expect(revertTargets("(cd packages/x; rm a.ts; true)")).toEqual(none)
    expect(revertTargets("rm $(cat list.txt) a.ts")).toEqual(none)
    expect(revertTargets("rm \"unclosed a.ts")).toEqual(none)
    expect(revertTargets("cd -P packages/x && rm a.ts")).toEqual(none)
    expect(revertTargets("rm \"\"")).toEqual(none)
    // A line break ends a command: the next line's words are not targets of the `rm` before it.
    expect(revertTargets("rm -f out.log\nnode build.js src/index.ts")).toEqual({ reverted: [], removed: ["out.log"], pure: false })
    expect(revertTargets("rm -f \\\n  out.log")).toEqual({ reverted: [], removed: ["out.log"], pure: true })

    const parsed = parseTraceSteps(trace([edit("build.js"), edit("src/index.ts"), run("rm -f out.log\nnode build.js src/index.ts"), run("echo \"todo; rm src/index.ts; later\"")]))
    expect(parsed.removed).toEqual([])
    expect(parsed.files.map((file) => file.path)).toEqual(["build.js", "src/index.ts"])
  })

  test("redirections, comments and quoted names with spaces are read as a shell reads them", () => {
    expect(revertTargets("rm -f tmp.txt 2>/dev/null")).toEqual({ reverted: [], removed: ["tmp.txt"], pure: true })
    expect(revertTargets("rm tmp.txt > /dev/null 2>&1; git checkout -- a.ts &>/dev/null")).toEqual({ reverted: ["a.ts"], removed: ["tmp.txt"], pure: true })
    expect(revertTargets("rm tmp.txt # git restore src/a.ts")).toEqual({ reverted: [], removed: ["tmp.txt"], pure: true })
    expect(revertTargets("rm \"my notes.txt\" other\\ file.md")).toEqual({ reverted: [], removed: ["my notes.txt", "other file.md"], pure: true })
    // The revert with its output thrown away is still only a revert, so it goes with the edit it undid.
    const parsed = parseTraceSteps(trace([edit("tmp.txt"), run("rm -f tmp.txt 2>/dev/null"), run("make check")], { command: "make check", exit_code: 0 }))
    expect(parsed.removed.map((removed) => removed.reason)).toEqual(["reverted", "revert"])
  })

  test("whitespace does not change a command's identity", () => {
    expect(normalizeCommand("  pnpm   test\n --run ")).toBe("pnpm test --run")
  })
})
