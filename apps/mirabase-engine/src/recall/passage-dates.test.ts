import { describe, expect, test } from "vitest"

import { documentStatedDate, fullDatesIn, statedDateOf } from "./passage-dates.js"

describe("fully written dates", () => {
  test("accepts several formats", () => {
    expect(fullDatesIn("2026-11-12 上线；2026/11/13 复查；2026年11月14日 发布；2026.11.15 归档")).toEqual(["2026-11-12", "2026-11-13", "2026-11-14", "2026-11-15"])
    expect(fullDatesIn("Shipped Nov 12, 2026, reviewed 3 December 2026 and on January 2nd, 2027.")).toEqual(["2026-11-12", "2026-12-03", "2027-01-02"])
    expect(fullDatesIn("modified: 2026-11-14T18:49:34.536Z")).toEqual(["2026-11-14"])
  })

  test("ignores dates without a year, relative dates, and digits in file names and version numbers", () => {
    expect(fullDatesIn("11-12 当晚 18:24 已升级；见 notes-1111.md；昨天；v2.4.1；12-12 到期")).toEqual([])
    expect(fullDatesIn("版本 1.2026.11.12 和 20261112，编号 12026-11-121")).toEqual([])
  })

  test("rejects dates that do not exist", () => {
    expect(fullDatesIn("2026-02-30、2026-13-01、2026-00-10")).toEqual([])
  })
})

describe("the date of a passage", () => {
  const DOC = [
    "---", "name: notes", "metadata:", "  modified: 2026-11-14T18:49:34.536Z", "---", "",
    "# 升级记录（2026-11-10）", "", "开头一段，没有日期，说明这份记录做什么用。", "",
    "## 2026-11-12 中午：升级上线了", "", "线上现在是 core 81fa2eac，停机约 18 分钟。", "",
    "### 验收", "", "二十三项线上验收全部通过，没有一项要重试。", "",
    "## 结论", "", "这一节没有日期，也不在上面那一节下面。", "",
  ].join("\n")

  test("a leading date in the text is the passage date; the latest one not after the write time wins", () => {
    expect(statedDateOf("2026-11-12 升级到 ee417259；2026-11-16 14:42 升级到 5c9c20b4；计划 2026-12-01 再升。", { notAfter: "2026-11-16T11:42:40Z" }))
      .toEqual({ date: "2026-11-16", from: "text" })
    // The date in “计划 再升” is not leading: the sentence mentions that day but is not dated by it. The same
    // holds without a write time to compare.
    expect(statedDateOf("2026-11-12 升级；计划 2026-12-01 再升。")).toEqual({ date: "2026-11-12", from: "text" })
    expect(statedDateOf("- 2026-11-10 发现问题\n- 2026-11-12 修好了\n")).toEqual({ date: "2026-11-12", from: "text" })
    expect(statedDateOf("1. Nov 12, 2026: shipped\n2. 3 December 2026: reviewed")).toEqual({ date: "2026-12-03", from: "text" })
    expect(statedDateOf("> **2026-11-12** 上线")).toEqual({ date: "2026-11-12", from: "text" })
  })

  test("a date marked with “截至”, “as of” or “updated” is the passage date and precedes the section heading", () => {
    expect(statedDateOf("线上是 5c9c20b4（截至 2026-11-16）。")).toEqual({ date: "2026-11-16", from: "text" })
    expect(statedDateOf("The API runs on cluster B as of Nov 16, 2026.")).toEqual({ date: "2026-11-16", from: "text" })
    expect(statedDateOf("Status: green. Last updated: 2026-11-16 09:00")).toEqual({ date: "2026-11-16", from: "text" })
    expect(statedDateOf("数据 2026-11-16 更新，来自线上。")).toEqual({ date: "2026-11-16", from: "text" })
    expect(statedDateOf("线上现在是 core 81fa2eac（截至 2026-11-13）。", { document: DOC })).toEqual({ date: "2026-11-13", from: "text" })
  })

  test("a date mentioned mid-sentence is not the passage date: history, birthdays, start dates", () => {
    const current = "---\nmodified: 2026-11-16\n---\n# Deploy status\n\nSince the 2026-03-01 migration the API runs on cluster B.\n"
    // The current document mentions the migration day; its date is the one in the document head, not the migration's.
    expect(statedDateOf("Since the 2026-03-01 migration the API runs on cluster B.", { document: current, notAfter: "2026-11-16T10:00:00Z" }))
      .toEqual({ date: "2026-11-16", from: "document" })
    // The outdated document still reads as its own date, so it ranks after the current one.
    expect(statedDateOf("2026-06-10: the API runs on cluster A.", { notAfter: "2026-11-16T10:00:00Z" })).toEqual({ date: "2026-06-10", from: "text" })
    expect(statedDateOf("Alice (born 1990-04-02) is the current on-call lead.", { document: "---\ndate: 2026-11-15\n---\n", notAfter: "2026-11-16T00:00:00Z" }))
      .toEqual({ date: "2026-11-15", from: "document" })
    expect(statedDateOf("合同自 2024-01-01 起生效，目前仍在履行。", { document: "# 合同台账（2026-11-01）\n\n合同自 2024-01-01 起生效，目前仍在履行。" }))
      .toEqual({ date: "2026-11-01", from: "document" })
    // A section heading precedes a leading date inside the section: the heading dates the section, and a sentence that
    // starts with a date may be a look back.
    expect(statedDateOf("2026-11-10 的版本是 81fa2eac，这次换掉了。", { document: "# 记录\n\n## 2026-11-12 升级\n\n2026-11-10 的版本是 81fa2eac，这次换掉了。\n" }))
      .toEqual({ date: "2026-11-12", from: "heading" })
    // No reliable date anywhere: better none.
    expect(statedDateOf("Alice (born 1990-04-02) is the current on-call lead.")).toBeUndefined()
    expect(statedDateOf("自 2026-03-01 迁移之后，API 跑在 B 集群；上一次事故是 2025-12-24。")).toBeUndefined()
    expect(statedDateOf("版本 12 2026-11-12 之前的数据不准")).toBeUndefined()
  })

  test("in a long text, looks back only a short span and does not treat digits on the previous line as the start", () => {
    const table = `${"1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 ".repeat(4)}2026-11-12 是其中一格`
    expect(statedDateOf(table)).toBeUndefined()
  })

  test("without a date in the text, uses the enclosing section headings, level by level", () => {
    expect(statedDateOf("线上现在是 core 81fa2eac，停机约 18 分钟。", { document: DOC })).toEqual({ date: "2026-11-12", from: "heading" })
    expect(statedDateOf("二十三项线上验收全部通过，没有一项要重试。", { document: DOC })).toEqual({ date: "2026-11-12", from: "heading" })
  })

  test("sibling sections do not count; falls back to the document head, front matter before the level-1 heading", () => {
    expect(statedDateOf("这一节没有日期，也不在上面那一节下面。", { document: DOC })).toEqual({ date: "2026-11-14", from: "document" })
    expect(statedDateOf("开头一段，没有日期，说明这份记录做什么用。", { document: DOC })).toEqual({ date: "2026-11-14", from: "document" })
    expect(documentStatedDate("# 缺口清单（2026-11-12）\n\n正文")).toBe("2026-11-12")
  })

  test("gives the document date from the document head alone", () => {
    expect(statedDateOf("当晚 18:24 已升级到 ee417259。", { head: "# 缺口清单（2026-11-12）\n\n给做开放 API 线的会话用。" }))
      .toEqual({ date: "2026-11-12", from: "document" })
  })

  test("returns nothing when no date exists anywhere", () => {
    expect(statedDateOf("当晚 18:24 已升级到 ee417259。", { document: "没有标题的一份文档。\n\n当晚 18:24 已升级到 ee417259。" })).toBeUndefined()
    expect(statedDateOf("当晚已升级。")).toBeUndefined()
  })

  test("skips dates after the write time and moves to the next place when all are later", () => {
    expect(statedDateOf("Key 在 2026-12-16 到期。", { document: `# 测试账号（2026-11-16）\n\nKey 在 2026-12-16 到期。`, notAfter: "2026-11-16T03:00:00Z" }))
      .toEqual({ date: "2026-11-16", from: "document" })
  })
})

// A heading regex with cubic backtracking on long whitespace lines would let one stored file stall the whole process.
describe("long lines in user content do not slow date extraction", () => {
  const within = (budgetMs: number, run: () => unknown): void => {
    const started = performance.now()
    run()
    expect(performance.now() - started).toBeLessThan(budgetMs)
  }

  test("the first line of the document head is a heading with thousands of spaces", () => {
    within(50, () => expect(documentStatedDate(`# x${" ".repeat(1_990)}y\n\n正文`)).toBeUndefined())
  })

  test("the whole look-back window for section headings is spaces", () => {
    const passage = "API 跑在 B 集群上，别的都没配。"
    const lines = [`## x${" ".repeat(39_000)}y`, `## x${" ".repeat(4_000)}#${" ".repeat(4_000)}`, `### ${"\t ".repeat(10_000)} `]
    for (const line of lines) within(50, () => expect(statedDateOf(passage, { document: `# 标题\n\n${line}\n\n${passage}\n` })).toBeUndefined())
  })

  test("an overlong key-value line in the document head is not read", () => {
    within(50, () => expect(documentStatedDate(`---\nmodified:${" ".repeat(20_000)}2026-11-12\n---\n正文`)).toBeUndefined())
    expect(documentStatedDate(`---\nmodified:   2026-11-12\n---\n正文`)).toBe("2026-11-12")
  })

  test("headings follow CommonMark: up to three spaces of indentation and closing hashes", () => {
    expect(statedDateOf("段落正文写在这里。", { document: `# 文档\n\n   ## 2026-11-12 进展 ##\n\n段落正文写在这里。` })).toEqual({ date: "2026-11-12", from: "heading" })
  })
})

// An empty heading line (`# #`) is still a section boundary; otherwise the paragraph after it would inherit the
// previous section's date.
describe("an empty heading line is still a section boundary", () => {
  const passage = "API 跑在 B 集群上，别的都没配。"
  test("a paragraph after an empty level-1 heading does not inherit the previous section's date", () => {
    for (const empty of ["# #", "#", "# ##  ", "  # #"]) {
      expect(statedDateOf(passage, { document: `# 标题\n## 2026-03-01\n${empty}\n${passage}\n` }), JSON.stringify(empty)).toBeUndefined()
    }
  })
  test("an empty level-2 heading blocks the sibling section before it", () => {
    expect(statedDateOf(passage, { document: `# 标题\n## 2026-03-01\n## #\n${passage}\n` })).toBeUndefined()
    // A heading with text behaves as before: the section's own date.
    expect(statedDateOf(passage, { document: `# 标题\n## 2026-03-01\n${passage}\n` })).toEqual({ date: "2026-03-01", from: "heading" })
  })
  test("seven hashes are neither a heading nor a boundary", () => {
    expect(statedDateOf(passage, { document: `# 标题\n## 2026-03-01\n#######\n${passage}\n` })).toEqual({ date: "2026-03-01", from: "heading" })
  })
})
