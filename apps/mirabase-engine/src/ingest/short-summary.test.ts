import { expect, test } from "vitest"

import { SHORT_SUMMARY_MAX_CHARS, denseEnoughForSummary, shortDocumentSummary } from "./short-summary.js"

test("a short Markdown document is summarized by its own text without markup", () => {
  expect(shortDocumentSummary("---\ntitle: SLO\n---\n# Checkout SLO\n\n- Availability **99.95%** per month\n- p99 latency under 300 ms\n"))
    .toBe("Checkout SLO. Availability 99.95% per month. p99 latency under 300 ms.")
  expect(shortDocumentSummary("## 发布节奏\n每周二和周四发布")).toBe("发布节奏。 每周二和周四发布。")
  expect(shortDocumentSummary("See [the runbook](https://example.com/rb) now.")).toBe("See the runbook now.")
})

test("a parsed table is summarized by its columns and row count", () => {
  expect(shortDocumentSummary("| 行 | date | service |\n| --- | --- | --- |\n| 2 | 2026-10-03 | checkout |\n| 3 | 2026-10-17 | search |"))
    .toBe("date · service (2 rows)")
})

test("text with no words has no summary, and the result is bounded", () => {
  expect(shortDocumentSummary("---\n\n```\n```")).toBeUndefined()
  const long = shortDocumentSummary("word ".repeat(200)) ?? ""
  expect([...long].length).toBe(SHORT_SUMMARY_MAX_CHARS)
  expect(long.endsWith("…")).toBe(true)
})

test("the model-summary threshold counts tokens: a 250-character Chinese runbook qualifies, a 250-character English note does not", () => {
  const chinese = "结账服务发布手册：每周二和周四 14:00 UTC 发布，发布前在预发环境跑完整回归，确认支付回调、库存扣减和优惠券核销三条链路的监控面板全部为绿。发布由值班工程师执行，产品经理确认；如果错误率超过千分之五或者 P99 延迟超过八百毫秒，立即回滚到上一个版本，并在事故频道说明原因和影响范围。回滚完成后补写复盘，记录根因、修复计划和负责人，周五例会上评审。".slice(0, 250)
  expect(chinese.length).toBeLessThan(300)
  expect(denseEnoughForSummary(chinese)).toBe(true)
  const english = "Checkout releases ship on Tuesdays and Thursdays at 14:00 UTC after a full regression run on staging. ".repeat(3).slice(0, 250)
  expect(denseEnoughForSummary(english)).toBe(false)
})

test("a short table keeps its column names and row count: its cells cost tokens but are not prose for a model", () => {
  const table = ["| 行 | date | region | units |", "| --- | --- | --- | --- |", "| 2 | 2026-10-01 | north | 10 台 |", "| 3 | 2026-10-02 | south | 5 台 |", "| 4 | 2026-11-01 | north | 7 台 |"].join("\n")
  expect(table.length).toBeLessThan(300)
  expect(denseEnoughForSummary(table)).toBe(false)
  expect(shortDocumentSummary(table)).toBe("date · region · units (3 rows)")
})

test("input is cut before the per-line patterns run: a long line of unclosed brackets returns at once", () => {
  const hostile = "![".repeat(200_000)
  const started = performance.now()
  expect(shortDocumentSummary(hostile)).toBeUndefined()
  expect(performance.now() - started).toBeLessThan(2_000)
  // Short input, the only kind the pipeline passes, reads the same as before.
  expect(shortDocumentSummary("See [the runbook](https://example.com/r) and ![chart](c.png).")).toBe("See the runbook and chart.")
})
