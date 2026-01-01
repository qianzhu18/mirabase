import { expect, test } from "vitest"

import { countContextTokens } from "../adapters/context-tokenizer.js"
import {
  MEMORY_INDEX_BUDGET_TOKENS, MEMORY_INDEX_FACT_BUDGET_TOKENS, memoryIndexEtag, oneLine, recentFileEtag, renderMemoryIndex,
  renderRecent, RECENT_BUDGET_TOKENS, RECENT_MAX_ITEMS, type IndexItem,
} from "./memory-index.js"

const SPACE = "col-index"

function item(memoryId: string, kind: string, text: string): IndexItem {
  return { memoryId, kind, text }
}

function lines(body: string, prefix: string): readonly string[] {
  return body.split("\n").filter((line) => line.startsWith(prefix))
}

function overflow(body: string): number {
  const match = /^… (\d+) more: GET \/v2\/memories\?space_id=col-index$/mu.exec(body)
  return match === null ? 0 : Number(match[1])
}

test("renders sections with human-written items first and citations numbered in render order, without dates and deterministically", () => {
  const input = {
    spaceId: SPACE,
    human: [item("ent_rule", "preference", "用中文回答"), item("ent_ship", "decision", "周三发布\n  不再拖"), item("mem_role", "role", "后端负责人")],
    facts: [item("distill:ent_a:f1", "experience", "做过：搬了备份"), item("distill:ent_a:f2", "preference", "偏好：短句")],
    hiddenCount: 0,
  }
  const body = renderMemoryIndex(input)
  expect(body).toBe([
    "# Memory",
    "",
    "## Rules and preferences",
    "",
    "- 用中文回答 [m1]",
    "- 偏好：短句 [m2]",
    "",
    "## Decisions and progress",
    "",
    "- 周三发布 不再拖 [m3]",
    "",
    "## Facts",
    "",
    "- 后端负责人 [m4]",
    "- 做过：搬了备份 [m5]",
    "",
    "## References",
    "",
    "[m1]: ent_rule",
    "[m2]: distill:ent_a:f2",
    "[m3]: ent_ship",
    "[m4]: mem_role",
    "[m5]: distill:ent_a:f1",
    "",
  ].join("\n"))
  expect(renderMemoryIndex(input)).toBe(body)
  expect(memoryIndexEtag(body)).toMatch(/^"mf2\.[0-9a-f]{64}"$/u)
  expect(memoryIndexEtag(body)).toBe(memoryIndexEtag(renderMemoryIndex(input)))
  expect(renderMemoryIndex({ spaceId: SPACE, human: [], facts: [], hiddenCount: 0 })).toBe("# Memory\n")
})

test("a line break in the text cannot create a heading or citation", () => {
  expect(oneLine("第一行\r\n## 假标题\n[m9]: x")).toBe("第一行 ## 假标题 [m9]: x")
})

test("limits facts with their citation lines to 800 tokens and the whole to 2000, skipping whole items and counting them in the overflow line", () => {
  const facts = Array.from({ length: 120 }, (_, index) =>
    item(`distill:ent_${String(index).padStart(3, "0")}:fact`, "experience", `做过：第 ${String(index)} 件事，关于机房的备份磁带和恢复手册的核对`))
  const body = renderMemoryIndex({ spaceId: SPACE, human: [], facts, hiddenCount: 7 })
  const written = lines(body, "- ")
  const refs = lines(body, "[m")
  expect(countContextTokens([...written, ...refs].join("\n"))).toBeLessThanOrEqual(MEMORY_INDEX_FACT_BUDGET_TOKENS)
  expect(countContextTokens(body)).toBeLessThanOrEqual(MEMORY_INDEX_BUDGET_TOKENS)
  expect(written.length).toBeGreaterThan(0)
  expect(written.length).toBeLessThan(facts.length)
  // The overflow count is the items not written plus those never passed in.
  expect(overflow(body)).toBe(facts.length - written.length + 7)
  // Higher priority is picked first and order is kept: the citation table is an order-preserving subsequence of the
  // input starting at the first item.
  const positions = refs.map((line) => facts.findIndex((fact) => fact.memoryId === line.split(": ")[1]))
  expect(positions[0]).toBe(0)
  expect(positions).toEqual(positions.toSorted((a, b) => a - b))
  expect(positions.every((position) => position >= 0)).toBe(true)
})

test("human-written items can use all 2000 tokens, the fact quota applies only to facts, and skipped human items are counted", () => {
  const human = Array.from({ length: 200 }, (_, index) => item(`ent_${String(index)}`, "decision", `决定：第 ${String(index)} 条规则要写清楚它的条件和例外，否则会被误读`))
  const facts = [item("distill:ent_x:f", "experience", "做过：一件事")]
  const body = renderMemoryIndex({ spaceId: SPACE, human, facts, hiddenCount: 0 })
  expect(countContextTokens(body)).toBeLessThanOrEqual(MEMORY_INDEX_BUDGET_TOKENS)
  expect(countContextTokens(body)).toBeGreaterThan(MEMORY_INDEX_FACT_BUDGET_TOKENS)
  const written = lines(body, "- ").length
  expect(overflow(body)).toBe(human.length + facts.length - written)
})

test("RECENT.md lists newest first, labels candidates, prefixes citations with r, and holds at most 50 items and 1000 tokens", () => {
  const body = renderRecent({
    spaceId: SPACE,
    items: [
      { memoryId: "distill:ent_b:f", kind: "task", text: "要做：核对手册", status: "candidate" },
      { memoryId: "ent_a", kind: "decision", text: "周三发布", status: "confirmed" },
    ],
    total: 2,
  })
  expect(body).toBe([
    "# Recent memory",
    "",
    "- (task, candidate) 要做：核对手册 [r1]",
    "- (decision, confirmed) 周三发布 [r2]",
    "",
    "## References",
    "",
    "[r1]: distill:ent_b:f",
    "[r2]: ent_a",
    "",
  ].join("\n"))
  expect(recentFileEtag(body)).toMatch(/^"rf1\.[0-9a-f]{64}"$/u)

  const many = Array.from({ length: 80 }, (_, index) => ({
    memoryId: `ent_${String(index)}`, kind: "decision", text: `决定：第 ${String(index)} 条`, status: "confirmed" as const,
  }))
  const capped = renderRecent({ spaceId: SPACE, items: many, total: 300 })
  expect(lines(capped, "- ").length).toBeLessThanOrEqual(RECENT_MAX_ITEMS)
  expect(countContextTokens(capped)).toBeLessThanOrEqual(RECENT_BUDGET_TOKENS)
  expect(overflow(capped)).toBe(300 - lines(capped, "- ").length)
})
