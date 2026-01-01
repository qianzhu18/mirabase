import { expect, test } from "vitest"

import type { ChunkHit } from "../chunk-hit.js"
import { interleaveClauseHits, MAX_TASK_CLAUSES, taskClauses } from "./task-clauses.js"

test("splits a sentence with several requests at punctuation and keeps the order", () => {
  expect(taskClauses("帮我订一家餐厅，注意我的饮食禁忌，餐厅要在我现在住的城市")).toEqual([
    "帮我订一家餐厅", "注意我的饮食禁忌", "餐厅要在我现在住的城市",
  ])
  expect(taskClauses("Summarize the launch plan. Then list who owns each step.")).toEqual([
    "Summarize the launch plan", "Then list who owns each step.",
  ])
})

test("does not split a single request", () => {
  expect(taskClauses("报销截止是哪天")).toEqual([])
  expect(taskClauses("2.4 版什么时候发布？")).toEqual([])
  // The other half is too short to search on its own.
  expect(taskClauses("好的，发布窗口是什么时候")).toEqual([])
})

test("does not split coordination, version numbers or thousands separators, and counts a repeated clause once", () => {
  expect(taskClauses("对比 A 方案和 B 方案的成本")).toEqual([])
  expect(taskClauses("v2.4 的发布说明，1,000 人以上的客户名单")).toEqual(["v2.4 的发布说明", "1,000 人以上的客户名单"])
  expect(taskClauses("查一下报销流程，查一下报销流程")).toEqual([])
})

test("returns at most three clauses", () => {
  const clauses = taskClauses("第一件事要查清楚；第二件事要查清楚；第三件事要查清楚；第四件事要查清楚")
  expect(clauses).toHaveLength(MAX_TASK_CLAUSES)
  expect(clauses[0]).toBe("第一件事要查清楚")
})

function hit(id: string, score: number): ChunkHit {
  return { chunk_id: id, score } as ChunkHit
}

test("interleaves passes best-first and keeps one copy of a chunk with the higher score", () => {
  const merged = interleaveClauseHits(
    [hit("whole-1", 0.9), hit("shared", 0.2), hit("whole-3", 0.15)],
    [[hit("a-1", 0.8), hit("shared", 0.7)], [hit("b-1", 0.6)]],
  )
  expect(merged.map((item) => item.chunk_id)).toEqual(["whole-1", "a-1", "b-1", "shared", "whole-3"])
  expect(merged.find((item) => item.chunk_id === "shared")?.score).toBe(0.7)
})

test("returns the whole-sentence hits unchanged when there are no clauses", () => {
  const whole = [hit("x", 0.5), hit("y", 0.4)]
  expect(interleaveClauseHits(whole, [])).toEqual(whole)
})

test("a clause without content words of its own is not searched separately", () => {
  // Without its question words, “什么时候上线的” leaves only “上线”, which would match any passage about a launch.
  expect(taskClauses("开放 API 线上现在是哪个 core 版本，什么时候上线的？")).toEqual([])
  expect(taskClauses("What is the current core version, and when was it?")).toEqual([])
  // Each clause has its own subject, so the task is still split.
  expect(taskClauses("线上现在是哪个 core 版本，上一次停机升级用了多久")).toEqual(["线上现在是哪个 core 版本", "上一次停机升级用了多久"])
})

test("splits at a Chinese conjunction when both sides are requests of their own (two requests joined by 和)", () => {
  // No punctuation between the two requests: reranked as one sentence, the unit rule fell under the floor.
  expect(taskClauses("当前外部客户报告单位和CSV列顺序是什么？")).toEqual(["当前外部客户报告单位", "CSV列顺序是什么"])
  expect(taskClauses("青禾站现任负责人是谁以及巡检周期是多久")).toEqual(["青禾站现任负责人是谁", "巡检周期是多久"])
  // A punctuation clause can still be split further, up to the clause cap.
  expect(taskClauses("外部客户报告的距离单位和CSV列顺序，备注字段怎么转义")).toEqual(["外部客户报告的距离单位", "CSV列顺序", "备注字段怎么转义"])
})

test("does not split coordinated noun phrases, words that contain a conjunction character, or fragments", () => {
  // The left side is one item of a coordinated noun phrase: splitting would drop the shared head “成本”.
  expect(taskClauses("对比 A 方案和 B 方案的成本")).toEqual([])
  expect(taskClauses("张三的电话和邮箱是什么")).toEqual([])
  // “总和”“涉及”“参与” are words, not conjunctions.
  expect(taskClauses("第三季度各区域销售额的总和是多少")).toEqual([])
  expect(taskClauses("这份巡检规范文档里涉及的距离单位是什么")).toEqual([])
  expect(taskClauses("上个季度客户成功团队参与的续约项目有哪些")).toEqual([])
  // The right side has nothing of its own to find.
  expect(taskClauses("外部客户报告的距离单位和是什么")).toEqual([])
})

test("does not split a shared head, a name or a word with 和/及 while two requests joined by 和 still split", () => {
  // A comparison or aggregate on the right belongs to both sides.
  expect(taskClauses("计算第一季度和第二季度销售额的差值")).toEqual([])
  expect(taskClauses("第一季度华东区销售额和第二季度华东区销售额差值")).toEqual([])
  // “A和B的C”: the head after 的 may belong to both.
  expect(taskClauses("上海市浦东新区和徐汇区的房价")).toEqual([])
  // A name: a surname right before 和.
  expect(taskClauses("上海研发中心张和明负责哪些项目进度")).toEqual([])
  // Words: 及其, 和服.
  expect(taskClauses("母公司腾讯控股及其子公司营收情况")).toEqual([])
  expect(taskClauses("日本东京分公司和服租赁业务收入")).toEqual([])
  // The field-test question is still two requests.
  expect(taskClauses("当前外部客户报告单位和CSV列顺序是什么？")).toEqual(["当前外部客户报告单位", "CSV列顺序是什么"])
})
