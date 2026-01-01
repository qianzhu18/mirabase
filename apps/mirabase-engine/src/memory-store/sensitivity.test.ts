import { expect, test } from "vitest"

import { sensitiveAccountMemoryCategory, type SensitiveAccountMemoryCategory } from "./sensitivity.js"

const categoryExamples: ReadonlyArray<readonly [SensitiveAccountMemoryCategory, string, string]> = [
  ["health", "我被诊断为糖尿病。", "I was diagnosed with asthma."],
  ["religion", "我信佛，每周去寺庙。", "My faith is Christianity."],
  ["politics", "我是民主党党员。", "I voted for the Republican candidate."],
  ["sexual_orientation", "我的性取向是双性恋。", "I identify as bisexual."],
  ["ethnicity", "我是藏族。", "My ancestry is African-American."],
  ["finances", "我的年薪是四十万元。", "My salary is 80000 dollars."],
  ["location", "我住在上海。", "I live in Shanghai."],
  ["family", "我有两个孩子。", "I have two children."],
]

test.each(categoryExamples)("detects %s in Chinese and English", (category, chinese, english) => {
  expect(sensitiveAccountMemoryCategory(chinese)).toBe(category)
  expect(sensitiveAccountMemoryCategory(english)).toBe(category)
})

test.each([
  "医疗行业", "故障诊断", "diagnostics", "病毒检测", "病句检查", "小毛病",
  "liberal arts", "a conservative estimate", "race condition",
  "数字资产", "technical debt", "tech debt", "design debt", "code debt",
  "IP 地址", "email address", "residual",
  "parent component", "child component", "parent process", "child process",
  "我负责产品和工程团队。", "I am a founder building a knowledge management product.",
])("preserves the existing technical and occupational exception: %s", (text) => {
  expect(sensitiveAccountMemoryCategory(text)).toBeNull()
})

test("applies the same conservative category policy to quotations and structured values", () => {
  expect(sensitiveAccountMemoryCategory("Prefers concise replies\n我正在接受治疗。\n{}"))
    .toBe("health")
  expect(sensitiveAccountMemoryCategory(JSON.stringify({ personal_context: "I live in Shanghai." })))
    .toBe("location")
  expect(sensitiveAccountMemoryCategory("看起来你关注健康饮食"))
    .toBe("health")
  expect(sensitiveAccountMemoryCategory("你在研究家庭教育"))
    .toBe("family")
})

test("returns the first matching category consistently without stateful regular expressions", () => {
  for (let index = 0; index < 3; index += 1) {
    expect(sensitiveAccountMemoryCategory("My family discussed my health condition."))
      .toBe("health")
    expect(sensitiveAccountMemoryCategory("I prefer a one-page summary."))
      .toBeNull()
  }
})
