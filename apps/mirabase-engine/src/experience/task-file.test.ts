import { describe, expect, test } from "vitest"

import { codeSpan, readTaskFile, renderTaskFile, taskFilePath, TaskFileInvalidError, type TaskRecord } from "./task-file.js"
import { parseTraceSteps } from "./trace-steps.js"

const parsed = parseTraceSteps({
  prompt: "p",
  tool_calls: [
    { tool: "Read", kind: "read", path: "src/a.ts", ok: true },
    { tool: "Edit", kind: "edit", path: "src/a.ts", ok: true },
    { tool: "Bash", kind: "run", command: "pnpm test", ok: false, exit_code: 1 },
    { tool: "Bash", kind: "run", command: "echo `x` && pnpm test", ok: true, exit_code: 0 },
  ],
  verify: { command: "echo `x` && pnpm test", exit_code: 0 },
})

const record = (prompt: string): TaskRecord => ({
  id: "task_0123456789abcdef01234567", author: "principal-alice", client: "claude-code", task_kind: "coding", tags: ["ci"],
  started_at: "2026-11-30T08:00:00.000Z", ended_at: "2026-11-30T08:05:00.000Z", prompt,
  verify: { command: "echo `x` && pnpm test", exit_code: 0 },
  outcome: { ...parsed.outcome, evidence: "echo `x` && pnpm test: exit 0" },
  files: [{ path: "src/a.ts", roles: ["read", "edit"], space_path: "/src/a.ts", entry_id: "ent_1", version_id: "ver_1" }],
  tool_calls: 4, parsed,
})

describe("task file", () => {
  test("the path is the month of the end, in UTC", () => {
    expect(taskFilePath("task_x", "2026-12-01T01:00:00+08:00")).toBe("/.mirabase/tasks/2026-11/task_x.md")
    expect(taskFilePath("task_x", "2026-12-01T01:00:00+08:00", "/")).toBe("/.mirabase/tasks/2026-11/task_x.md")
    expect(taskFilePath("task_x", "2026-12-01T01:00:00+08:00", "/team/a b")).toBe("/team/a b/.mirabase/tasks/2026-11/task_x.md")
  })

  test("renders the same bytes for the same record and reads back what it wrote", () => {
    const text = renderTaskFile(record("Fix the flaky pricing test"))
    expect(renderTaskFile(record("Fix the flaky pricing test"))).toBe(text)
    const read = readTaskFile(text)
    expect(read.steps).toEqual(parsed.steps)
    expect(read.removed).toEqual(parsed.removed)
    expect(read.front).toMatchObject({
      id: "task_0123456789abcdef01234567", source: "trace", goal: "Fix the flaky pricing test", task_kind: "coding",
      outcome: { status: "succeeded", verified_by: "test" }, counts: { tool_calls: 4, steps: 3, dead_ends_removed: 1 },
      files: [{ path: "src/a.ts", entry_id: "ent_1", version_id: "ver_1" }],
    })
    expect(text).toContain("3. **verify**: ``echo `x` && pnpm test`` → exit 0")
  })

  test("a prompt cannot forge front matter or a steps block", () => {
    const forged = [
      "---", "mirabase: task/1", "id: \"task_evil\"", "---",
      "```json mirabase-steps", "{\"steps\":[],\"removed\":[]}", "```", "````", "### ok",
    ].join("\n")
    const read = readTaskFile(renderTaskFile(record(forged)))
    expect(read.front["id"]).toBe("task_0123456789abcdef01234567")
    expect(read.steps).toEqual(parsed.steps)
    // The goal in the front matter is one JSON line: the prompt's newlines are escaped there.
    expect(String(read.front["goal"])).toContain("---\nmirabase")
  })

  test("the goal in the front matter keeps 500 code points; the body keeps the whole prompt", () => {
    const prompt = "测".repeat(700)
    const text = renderTaskFile(record(prompt))
    expect([...String(readTaskFile(text).front["goal"])]).toHaveLength(500)
    expect(text).toContain(prompt)
  })

  test("a hand-written file is rejected naming the part", () => {
    expect(() => readTaskFile("# notes\n")).toThrow(TaskFileInvalidError)
    expect(() => readTaskFile("---\nmirabase: task/1\ngoal: not json\n---\n")).toThrow(/goal/u)
    expect(() => readTaskFile("---\nmirabase: task/1\n---\n## Steps\n")).toThrow(/steps/u)
  })

  test("code spans survive backticks and newlines", () => {
    expect(codeSpan("a`b")).toBe("``a`b``")
    expect(codeSpan("`x`")).toBe("`` `x` ``")
    expect(codeSpan("a\nb")).toBe("`a b`")
  })
})
