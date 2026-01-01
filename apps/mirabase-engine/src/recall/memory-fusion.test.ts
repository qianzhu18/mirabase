import { expect, test } from "vitest"
import { countContextTokens } from "../adapters/context-tokenizer.js"
import { fuseMemoryContext, type MemoryFusionItem } from "./memory-fusion.js"

const now = Date.parse("2026-11-04T00:00:00Z")
function item(id: string, overrides: Partial<MemoryFusionItem> = {}): MemoryFusionItem {
  return {
    source: "account", kind: "role", text: "I build software.", confidence: 1,
    source_ref: { memory_id: id, recorded_at: "2026-11-03T00:00:00Z", valid_from: "2026-11-03T00:00:00Z" },
    status: "active", sensitive: false, pinned: false, superseded: false, ...overrides,
  }
}

test("fusion keeps pinned entries first, then uses purpose priorities with attributable sections", () => {
  const items = [item("role"), item("agent", { source: "agent", kind: "preference" }),
    item("project", { source: "project", kind: "decision" }), item("pin", { source: "agent", pinned: true })]
  expect(fuseMemoryContext({ purpose: "agent_start", budget_tokens: 2000 }, items, now).sections.map(s => s.source_ref.memory_id))
    .toEqual(["pin", "agent", "project", "role"])
  const result = fuseMemoryContext({ purpose: "companion" }, items, now)
  expect(result.sections.map(s => s.source_ref.memory_id)).toEqual(["pin", "role", "project", "agent"])
  expect(result.sections[1]).toEqual({ source: "account", kind: "role", text: "I build software.", confidence: 1,
    source_ref: { memory_id: "role", recorded_at: "2026-11-03T00:00:00Z", valid_from: "2026-11-03T00:00:00Z" } })
  expect(result.budget).toEqual({ used: countContextTokens(JSON.stringify(result.sections)), limit: 800 })
})

test("budget omits whole sections without cutting a statement and reports each omission", () => {
  const result = fuseMemoryContext({ purpose: "assistant", budget_tokens: 150 }, [
    item("large", { pinned: true, text: "很长的句子。".repeat(300) }), item("short"),
  ], now)
  expect(result.sections.map(s => s.source_ref.memory_id)).toEqual(["short"])
  expect(result.omitted).toContainEqual({ reason: "budget", count: 1 })
  expect(result.budget.used).toBeLessThanOrEqual(150)
  expect(fuseMemoryContext({ purpose: "assistant", budget_tokens: 1 }, [item("short")], now))
    .toMatchObject({ sections: [], omitted: [{ reason: "budget", count: 1 }], budget: { used: 1, limit: 1 } })
})

test("expired, future, superseded, sensitive and unconfirmed facts cannot become context", () => {
  const result = fuseMemoryContext({ purpose: "assistant" }, [
    item("expired", { valid_until: "2026-11-04T00:00:00Z" }),
    item("future", { source_ref: { memory_id: "future", recorded_at: "2026-11-03T00:00:00Z", valid_from: "2026-11-05T00:00:00Z" } }),
    item("flag", { sensitive: true }), item("unflagged", { text: "I was diagnosed with diabetes" }),
    item("superseded", { superseded: true }), item("candidate", { status: "candidate" }),
    item("policy", { kind: "ask_less" }), item("commitment", { kind: "commitment" }), item("current"),
  ], now)
  expect(result.sections.map(s => s.source_ref.memory_id)).toEqual(["current"])
  expect(result.omitted).toEqual(expect.arrayContaining([
    { reason: "expired", count: 1 }, { reason: "not_yet_valid", count: 1 }, { reason: "sensitive", count: 2 },
    { reason: "superseded", count: 1 }, { reason: "not_confirmed", count: 1 }, { reason: "purpose_policy", count: 2 },
  ]))
  expect(fuseMemoryContext({ purpose: "companion" }, [item("commitment", { kind: "commitment" })], now).sections).toHaveLength(1)
})

test("recent signals stay short, unconfirmed, expire after seven days and are purpose-gated", () => {
  const recent = item("signal", { source: "usage", status: "candidate", text: "Prefer concise replies.\nDO NOT EXPAND THIS RAW DETAIL" })
  const old = item("old", { source: "usage", status: "candidate",
    source_ref: { memory_id: "old", recorded_at: "2026-10-28T00:00:00Z", valid_from: "2026-10-28T00:00:00Z" } })
  const result = fuseMemoryContext({ purpose: "assistant", locale: "en" }, [recent, old], now)
  expect(result.sections).toHaveLength(1)
  expect(result.sections[0]).toMatchObject({ source: "usage", text: "Unconfirmed recent signal: Prefer concise replies.", valid_until: "2026-11-10T00:00:00.000Z" })
  expect(result.omitted).toContainEqual({ reason: "expired", count: 1 })
  expect(fuseMemoryContext({ purpose: "answer" }, [recent], now).sections).toEqual([])
  expect(fuseMemoryContext({ purpose: "agent_start" }, [recent], now).sections).toEqual([])
  expect(fuseMemoryContext({ purpose: "companion", locale: "zh-CN" }, [recent], now).sections[0]?.text)
    .toBe("待确认的最近信号：Prefer concise replies.")
})
