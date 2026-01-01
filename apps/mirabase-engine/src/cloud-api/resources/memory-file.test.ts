import { expect, test } from "vitest"

import { memoryFileEtag, renderMemoryFile } from "./memory-file.js"
import type { MemoryContextSection } from "../../contracts/memory-context-contract.js"

function section(source: MemoryContextSection["source"], kind: string, text: string, recordedAt = "2026-01-01T00:00:00Z"): MemoryContextSection {
  return { source, kind, text, confidence: 1, source_ref: { recorded_at: recordedAt, valid_from: recordedAt } }
}

test("group order follows the fusion order and order within a group is kept", () => {
  expect(renderMemoryFile([
    section("agent", "preference", "用中文回答"),
    section("project", "decision", "周三发布"),
    section("agent", "progress", "写到第三章"),
    section("account", "role", "后端负责人"),
  ])).toBe(`# Memory

## Agent

- (preference) 用中文回答
- (progress) 写到第三章

## Project

- (decision) 周三发布

## Account

- (role) 后端负责人
`)
})

test("renders a deterministic text when there are no memories", () => {
  expect(renderMemoryFile([])).toBe("# Memory\n")
})

test("the same content yields the same bytes: time, id and confidence are not rendered", () => {
  const left = renderMemoryFile([section("project", "decision", "周三发布", "2026-01-01T00:00:00Z")])
  const right = renderMemoryFile([{ ...section("project", "decision", "周三发布", "2026-06-01T00:00:00Z"), confidence: 0.5, valid_until: "2027-01-01T00:00:00Z" }])
  expect(right).toBe(left)
  expect(memoryFileEtag(right)).toBe(memoryFileEtag(left))
  expect(memoryFileEtag(left)).toMatch(/^"mf1\.[0-9a-f]{64}"$/u)
  expect(memoryFileEtag(`${left} `)).not.toBe(memoryFileEtag(left))
})

test("a multi-line memory stays in one list item and cannot start a heading", () => {
  expect(renderMemoryFile([section("project", "decision", "第一行\r\n## 假标题\n")])).toBe(
    "# Memory\n\n## Project\n\n- (decision) 第一行\n  ## 假标题\n",
  )
})
