import { describe, expect, test } from "vitest"

import { parseTimeHint } from "./timeparse.js"

// Fixed reference: Tuesday 2026-07-14 15:00 local time.
const NOW = new Date(2026, 6, 14, 15, 0, 0)

function day(year: number, month: number, dayOfMonth: number): string {
  return new Date(year, month - 1, dayOfMonth).toISOString()
}

describe("parseTimeHint", () => {
  test("`今天`, `昨天` and `前天` resolve to days", () => {
    expect(parseTimeHint("今天记了什么", NOW)).toMatchObject({ from: day(2026, 7, 14) })
    expect(parseTimeHint("昨天的会议纪要", NOW)).toMatchObject({ from: day(2026, 7, 13), to: day(2026, 7, 14) })
    expect(parseTimeHint("前天说的那件事", NOW)).toMatchObject({ from: day(2026, 7, 12), to: day(2026, 7, 13) })
  })

  test("`上周` spans the previous Monday-based week", () => {
    const hint = parseTimeHint("上周讨论的同步方案", NOW)
    expect(hint).toMatchObject({ from: day(2026, 7, 6), to: day(2026, 7, 13) })
  })

  test("`上上周` walks back two weeks", () => {
    expect(parseTimeHint("上上周的想法", NOW)).toMatchObject({ from: day(2026, 6, 29), to: day(2026, 7, 6) })
  })

  test("`本周` and `这周` open at Monday with no upper bound", () => {
    const hint = parseTimeHint("这周做了什么", NOW)
    expect(hint?.from).toBe(day(2026, 7, 13))
    expect(hint?.to).toBeUndefined()
  })

  test("`上个月`, `本月`, `去年` and `今年` resolve to month and year spans", () => {
    expect(parseTimeHint("上个月的支出", NOW)).toMatchObject({ from: day(2026, 6, 1), to: day(2026, 7, 1) })
    expect(parseTimeHint("这个月的计划", NOW)).toMatchObject({ from: day(2026, 7, 1) })
    expect(parseTimeHint("去年的总结", NOW)).toMatchObject({ from: day(2025, 1, 1), to: day(2026, 1, 1) })
    expect(parseTimeHint("今年的目标", NOW)).toMatchObject({ from: day(2026, 1, 1) })
  })

  test("`最近N天` accepts Arabic and Chinese numerals", () => {
    expect(parseTimeHint("最近7天的笔记", NOW)).toMatchObject({ from: day(2026, 7, 7) })
    expect(parseTimeHint("最近三天想到的", NOW)).toMatchObject({ from: day(2026, 7, 11) })
    expect(parseTimeHint("最近两周的进展", NOW)).toMatchObject({ from: day(2026, 6, 30) })
  })

  test("english variants", () => {
    expect(parseTimeHint("what did I write yesterday", NOW)).toMatchObject({
      from: day(2026, 7, 13),
      to: day(2026, 7, 14),
    })
    expect(parseTimeHint("notes from last week", NOW)).toMatchObject({ from: day(2026, 7, 6), to: day(2026, 7, 13) })
  })

  test("plain queries yield no hint", () => {
    expect(parseTimeHint("混合检索的融合策略", NOW)).toBeUndefined()
    expect(parseTimeHint("上海的天气", NOW)).toBeUndefined()
  })

  test("`周末` and weekend are not week spans", () => {
    // `周末` is the most frequent mismatch of the `周` rule: `这周末想去爬山` would restrict candidates to entries stored this
    // week. Weekend parsing is not implemented, so the expectation is no time hint.
    for (const query of [
      "本周末想去爬山",
      "这周末想去爬山，我之前存过什么攻略",
      "上周末去哪玩",
      "this weekend hiking guides I saved",
      "I am free this weekend",
      "last weekend plans",
    ]) {
      expect(parseTimeHint(query, NOW), query).toBeUndefined()
    }
  })

  test("`周` and week rules still fire without `末`", () => {
    expect(parseTimeHint("本周的计划", NOW)).toMatchObject({ from: day(2026, 7, 13) })
    expect(parseTimeHint("这周做了什么", NOW)).toMatchObject({ from: day(2026, 7, 13) })
    expect(parseTimeHint("上周讨论的同步方案", NOW)).toMatchObject({ from: day(2026, 7, 6), to: day(2026, 7, 13) })
    expect(parseTimeHint("what did I save this week", NOW)).toMatchObject({ from: day(2026, 7, 13) })
    expect(parseTimeHint("notes from last week", NOW)).toMatchObject({ from: day(2026, 7, 6), to: day(2026, 7, 13) })
  })

  test("english time words are not eaten as prefixes of longer words", () => {
    for (const query of [
      "last weekly report",
      "the last weekly digest",
      "this weekly newsletter",
      "last monthly report",
      "this monthly digest",
      "last yearly review",
      "this yearly planning doc",
    ]) {
      expect(parseTimeHint(query, NOW), query).toBeUndefined()
    }
  })

  test("a time word whose first character belongs to the previous word is not a time hint", () => {
    for (const query of [
      // `前天`.
      "目前天气怎么样",
      "当前天数统计",
      "之前天天跑步的计划",
      "眼前天空很蓝",
      "睡前天已经黑了",
      "以前天真的想法",
      "此前天天加班",
      // `上周`.
      "早上周报要交",
      "晚上周会记录",
      "在路上周围都是人",
      "马上周转不开了",
      // `本周`.
      "日本周刊的文章",
      "日本周边游攻略",
      "成本周转率怎么算",
      "资本周转天数",
      "样本周期怎么定",
      "剧本周期表",
      "文本周边空白",
      "这周围有什么餐厅",
      "这周边的餐厅",
      // `本月`.
      "日本月刊订阅",
      "成本月报怎么做",
      "资本月度报告",
      "剧本月度计划",
      "样本月份分布",
      // `最近N周` versus `周年`.
      "最近一周年庆典的照片",
      "最近两周年的合影",
    ]) {
      expect(parseTimeHint(query, NOW), query).toBeUndefined()
    }
  })

  // These are real mismatches, but the characters that would block them also reject frequent valid queries (`发现今天`,
  // `找回去年`, `跟前天说的`, `从前天开始`), so they are allowed. A false rejection hides the user's own content without any sign; a
  // missed block can be worked around by rephrasing.
  test("known residual: these mismatches are allowed on purpose because blocking them would reject valid queries", () => {
    for (const query of [
      "当今天下第一",
      "至今天数已经很多",
      "当今年代的问题",
      "至今年底还有多久",
      "现今年龄结构",
      "过去年度的数据",
      "失去年华的感慨",
      "回不去年少时光",
      "从前天天如此",
    ]) {
      expect(parseTimeHint(query, NOW), query).toBeDefined()
    }
  })

  test("valid time words still match with the adjacency guards", () => {
    expect(parseTimeHint("前天天气怎么样", NOW)).toMatchObject({ from: day(2026, 7, 12), to: day(2026, 7, 13) })
    expect(parseTimeHint("我前天存的链接", NOW)).toMatchObject({ from: day(2026, 7, 12), to: day(2026, 7, 13) })
    expect(parseTimeHint("今天下午的安排", NOW)).toMatchObject({ from: day(2026, 7, 14) })
    expect(parseTimeHint("比如今天的会", NOW)).toMatchObject({ from: day(2026, 7, 14) })
    expect(parseTimeHint("上周报告了什么", NOW)).toMatchObject({ from: day(2026, 7, 6), to: day(2026, 7, 13) })
    expect(parseTimeHint("上周会议纪要", NOW)).toMatchObject({ from: day(2026, 7, 6), to: day(2026, 7, 13) })
    expect(parseTimeHint("上周转发的文章", NOW)).toMatchObject({ from: day(2026, 7, 6), to: day(2026, 7, 13) })
    expect(parseTimeHint("上个星期的邮件", NOW)).toMatchObject({ from: day(2026, 7, 6), to: day(2026, 7, 13) })
    expect(parseTimeHint("上星期的安排", NOW)).toMatchObject({ from: day(2026, 7, 6), to: day(2026, 7, 13) })
    expect(parseTimeHint("本周报告", NOW)).toMatchObject({ from: day(2026, 7, 13) })
    expect(parseTimeHint("本周转发的", NOW)).toMatchObject({ from: day(2026, 7, 13) })
    expect(parseTimeHint("这个星期的安排", NOW)).toMatchObject({ from: day(2026, 7, 13) })
    expect(parseTimeHint("这一周的进展", NOW)).toMatchObject({ from: day(2026, 7, 13) })
    expect(parseTimeHint("本月份的支出", NOW)).toMatchObject({ from: day(2026, 7, 1) })
    expect(parseTimeHint("上上个月的账单", NOW)).toMatchObject({ from: day(2026, 5, 1), to: day(2026, 6, 1) })
    expect(parseTimeHint("去年底的复盘", NOW)).toMatchObject({ from: day(2025, 1, 1), to: day(2026, 1, 1) })
    expect(parseTimeHint("比如今年的规划", NOW)).toMatchObject({ from: day(2026, 1, 1) })
    expect(parseTimeHint("最近两周的进展", NOW)).toMatchObject({ from: day(2026, 6, 30) })
    expect(parseTimeHint("expenses this month", NOW)).toMatchObject({ from: day(2026, 7, 1) })
    expect(parseTimeHint("goals this year", NOW)).toMatchObject({ from: day(2026, 1, 1) })
  })

  // These queries were once rejected by the negative lookbehind sets (`现`/`至`/`当` before `今天` and `今年`, `过`/`失`/`回`
  // before `去年`, `跟`/`从` before `前天`). Do not add these characters back: they end very common verbs, and rejecting
  // `找回去年的笔记` is worse than matching `目前天气`.
  test("frequent valid queries are not rejected by the adjacency guards", () => {
    for (const [query, from] of [
      ["我发现今天的会议记录", day(2026, 7, 14)],
      ["出现今天这种情况", day(2026, 7, 14)],
      ["截至今天的进度", day(2026, 7, 14)],
      ["甚至今天还在下雨", day(2026, 7, 14)],
      ["实现今年的目标", day(2026, 1, 1)],
      ["体现今年的战略", day(2026, 1, 1)],
      ["相当今年的产量", day(2026, 1, 1)],
    ] as const) {
      expect(parseTimeHint(query, NOW), query).toMatchObject({ from })
    }
    for (const query of ["找回去年的笔记", "错过去年的活动", "经过去年的调整", "丢失去年的文件", "撤回去年的申请"]) {
      expect(parseTimeHint(query, NOW), query).toMatchObject({ from: day(2025, 1, 1), to: day(2026, 1, 1) })
    }
    for (const query of ["跟前天说的一样", "从前天开始下雨"]) {
      expect(parseTimeHint(query, NOW), query).toMatchObject({ from: day(2026, 7, 12), to: day(2026, 7, 13) })
    }
  })

  // Known residual: these still match and cannot be fixed with a minimal regex, because the text equals a real time
  // word or the fix would reject frequent valid phrases. The test pins the current behavior.
  test("known residual: time-word collisions that a regex cannot disambiguate still match", () => {
    // English proper nouns identical to a time word; a word boundary does not help.
    expect(parseTimeHint("USA Today 的那篇报道", NOW)).toBeDefined()
    expect(parseTimeHint("Today.com 上看到的", NOW)).toBeDefined()
    expect(parseTimeHint("Beatles 的 Yesterday 歌词", NOW)).toBeDefined()
    // `如今X`: adding `如` to the lookbehind set would also reject `比如今天` and `例如今天`.
    expect(parseTimeHint("如今天下大乱", NOW)).toBeDefined()
    expect(parseTimeHint("如今年轻人的消费习惯", NOW)).toBeDefined()
    // Month name versus number of months is ambiguous; telling them apart needs a feature, not an assertion.
    expect(parseTimeHint("最近5月的报表", NOW)).toBeDefined()
    expect(parseTimeHint("最近12月的安排", NOW)).toBeDefined()
    // `上周期`, `最近三年级`, `最近一年半`: a lookahead has unclear benefit or would reject valid input, so they are left as they
    // are.
    expect(parseTimeHint("上周期的数据", NOW)).toBeDefined()
    expect(parseTimeHint("最近三年级的教材", NOW)).toBeDefined()
    expect(parseTimeHint("最近一年半的开销", NOW)).toBeDefined()
  })
})
