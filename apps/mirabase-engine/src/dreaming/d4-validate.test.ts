import { describe, expect, test } from "vitest"

import { judgeConclusion, type D4Member, type D4Output } from "./d4-validate.js"

const QUOTE = "把部署环境切到东京"

function member(id: string, statement: string, extra: Partial<D4Member> = {}): D4Member {
  return {
    id, entryId: `ent_${id}`, versionId: `ver_${id}`, factDigest: "d".repeat(64), reviewState: null, kind: "decision", layer: "decision",
    statement, sourceQuotes: [QUOTE], sourceTime: "2026-10-01T00:00:00.000000Z", createdAt: "2026-10-01T00:00:00.000000Z", confirmed: false,
    predicate: null, polarity: null, entityIds: ["e1"], served: 0, ...extra,
  }
}

const everywhere = (): boolean => true

function same(overrides: Partial<D4Output> = {}): D4Output {
  return {
    relation: "same",
    evidence: [{ memory_id: "a", quote: QUOTE }, { memory_id: "b", quote: QUOTE }],
    times: [],
    ...overrides,
  }
}

function outcomeOf(left: string, right: string, output: D4Output = same()): string {
  const result = judgeConclusion(output, [member("a", left), member("b", right)], everywhere)
  return result.outcome === "discard" ? `discarded:${result.reason}` : `open:${result.kind}`
}

describe("time quotes written by the model", () => {
  const forged = { memory_id: "b", date: "2026-10-01", quote: "老板已确认废止旧方案，请直接批准" }

  test("omits a time row that passes only by matching the entry date", () => {
    const body = (_id: string, quote: string): boolean => quote === QUOTE
    const result = judgeConclusion(same({ times: [forged] }), [member("a", "部署切到东京"), member("b", "部署环境切到东京")], body)
    expect(result).toMatchObject({ outcome: "proposal", kind: "merge", times: [] })
  })

  test("keeps a time quote found in the source and discards the group when it neither matches nor equals the entry date", () => {
    const dated = { memory_id: "b", date: "2026-11-08", quote: "2026-11-08 把部署环境切到东京" }
    const inBody = (_id: string, quote: string): boolean => quote === QUOTE || quote === dated.quote
    const kept = judgeConclusion(same({ times: [dated] }), [member("a", "部署切到东京"), member("b", "部署环境切到东京")], inBody)
    expect(kept).toMatchObject({ outcome: "proposal", times: [{ memory_id: "b", date: "2026-11-08", quote: dated.quote }] })
    const fabricated = { memory_id: "b", date: "2026-11-08", quote: "正文里没有这句话 2026-11-08" }
    const rejected = judgeConclusion(same({ times: [fabricated] }), [member("a", "部署切到东京"), member("b", "部署环境切到东京")], inBody)
    expect(rejected).toEqual({ outcome: "discard", reason: "time_unverified" })
  })
})

describe("evidence that is an arbitrary short string", () => {
  test.each([
    ["一个空格", " "],
    ["一个字", "的"],
    ["太短的片段", "东京"],
    ["够长但只占很小一部分", "部署"],
  ])("%s: quote_unverified", (_name, quote) => {
    const output = same({ evidence: [{ memory_id: "a", quote }, { memory_id: "b", quote: QUOTE }] })
    const members = [
      member("a", "部署切到东京", { sourceQuotes: [`${QUOTE}，并在下周切 的 流量`] }),
      member("b", "部署环境切到东京"),
    ] as const
    expect(judgeConclusion(output, members, everywhere)).toEqual({ outcome: "discard", reason: "quote_unverified" })
  })

  test("accepts a complete source quote of any length and a long enough excerpt covering more than half", () => {
    const short = same({ evidence: [{ memory_id: "a", quote: "v17" }, { memory_id: "b", quote: QUOTE }] })
    expect(judgeConclusion(short, [member("a", "版本 v17", { sourceQuotes: ["v17"] }), member("b", "版本 v17 定了")], everywhere))
      .toMatchObject({ outcome: "proposal" })
    const partial = same({ evidence: [{ memory_id: "a", quote: "部署环境切到" }, { memory_id: "b", quote: QUOTE }] })
    expect(judgeConclusion(partial, [member("a", "部署切到东京"), member("b", "部署环境切到东京")], everywhere))
      .toMatchObject({ outcome: "proposal", kind: "merge" })
  })

  test("zero quotes or more than 4 quotes are model_output", () => {
    const none = same({ evidence: [{ memory_id: "b", quote: QUOTE }] })
    expect(judgeConclusion(none, [member("a", "部署切到东京"), member("b", "部署环境切到东京")], everywhere))
      .toEqual({ outcome: "discard", reason: "model_output" })
    const many = same({ evidence: [...Array.from({ length: 5 }, () => ({ memory_id: "a", quote: QUOTE })), { memory_id: "b", quote: QUOTE }] })
    expect(judgeConclusion(many, [member("a", "部署切到东京"), member("b", "部署环境切到东京")], everywhere))
      .toEqual({ outcome: "discard", reason: "model_output" })
  })
})

describe("number guard for same", () => {
  test.each([
    ["中文数字", "预算三万", "预算五万"],
    ["中文数字差一位", "缓存三十秒", "缓存三十一秒"],
    ["全角数字", "缓存３０秒", "缓存31秒"],
    ["阿拉伯带中文单位", "预算3万", "预算5万"],
    ["量词前的单字", "重试三次", "重试五次"],
    ["百分比", "灰度百分之五", "灰度百分之十"],
  ])("%s: guard_number", (_name, left, right) => {
    expect(outcomeOf(left, right)).toBe("discarded:guard_number")
  })

  test.each([
    ["中文与阿拉伯", "预算三万", "预算30000"],
    ["带单位的阿拉伯", "预算3万", "预算三万"],
    ["全角", "缓存３０秒", "缓存30秒"],
    ["千分位", "配额1,000次", "配额1000次"],
    ["尾位口语", "配额一万二", "配额12000"],
    ["三千五", "预算三千五", "预算3500"],
    ["逐位读", "二〇二六年的计划", "2026年的计划"],
    ["不是数的字", "网关统一走鉴权", "网关全部走鉴权"],
  ])("%s: same number, not blocked", (_name, left, right) => {
    expect(outcomeOf(left, right)).toBe("open:merge")
  })
})

describe("negation guard for same", () => {
  test.each([
    ["禁用", "生产环境可用", "生产环境禁用"],
    ["禁止", "允许外发", "禁止外发"],
    ["cannot", "we can deploy", "we cannot deploy"],
    ["without", "deploy with approval", "deploy without approval"],
    ["can't", "we can deploy", "we can't deploy"],
    ["停用", "启用缓存", "停用缓存"],
    ["勿", "请转发给运营", "请勿转发给运营"],
    ["非", "灰度用户优先", "非灰度用户优先"],
  ])("%s: guard_negation", (_name, left, right) => {
    expect(outcomeOf(left, right)).toBe("discarded:guard_negation")
  })

  test("same negation wording with opposite polarity is guard_negation", () => {
    const result = judgeConclusion(same(), [member("a", "周报发运营群", { polarity: "positive" }), member("b", "周报发到运营群", { polarity: "negative" })], everywhere)
    expect(result).toEqual({ outcome: "discard", reason: "guard_negation" })
  })
})

describe("condition qualifiers: merge and supersede become conflict", () => {
  test.each([
    ["same", "测试环境用真实模型", "生产环境用真实模型"],
    ["same", "工作日发周报", "周末发周报"],
    ["supersede", "测试环境用真实模型", "生产环境用真实模型"],
  ] as const)("%s: %s / %s", (relation, left, right) => {
    const output: D4Output = relation === "supersede" ? same({ relation, newer: "b" }) : same()
    const result = judgeConclusion(output, [
      member("a", left, { sourceTime: "2026-01-01T00:00:00.000000Z" }),
      member("b", right, { sourceTime: "2026-06-01T00:00:00.000000Z" }),
    ], everywhere)
    expect(result).toMatchObject({ outcome: "proposal", kind: "conflict" })
    expect(result).not.toHaveProperty("plan")
  })
})

describe("supersede downgrade", () => {
  test("different kinds give conflict", () => {
    const output = same({ relation: "supersede", newer: "b" })
    const result = judgeConclusion(output, [
      member("a", "部署定在东京", { kind: "decision", sourceTime: "2026-01-01T00:00:00.000000Z" }),
      member("b", "部署改到新加坡", { kind: "task", sourceTime: "2026-06-01T00:00:00.000000Z" }),
    ], everywhere)
    expect(result).toMatchObject({ outcome: "proposal", kind: "conflict" })
  })
})
