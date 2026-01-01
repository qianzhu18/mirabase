import { expect, test } from "vitest"
import { checkboxOnly } from "./task-checkbox.js"

test.each([
  ["四空格缩进代码", "    - [ ] 示例", "    - [x] 示例"],
  ["Tab 缩进代码", "\t- [ ] 示例", "\t- [x] 示例"],
  ["列表内嵌围栏", "- ```md\n  - [ ] 示例\n  ```", "- ```md\n  - [x] 示例\n  ```"],
  ["列表内嵌波浪线围栏", "- ~~~md\n  - [ ] 示例\n  ~~~", "- ~~~md\n  - [x] 示例\n  ~~~"],
  ["列表内的缩进代码", "- 示例\n\n      - [ ] 示例", "- 示例\n\n      - [x] 示例"],
  ["HTML 代码块", "<pre>\n- [ ] 示例\n</pre>", "<pre>\n- [x] 示例\n</pre>"],
  ["HTML 注释", "<!--\n- [ ] 示例\n-->", "<!--\n- [x] 示例\n-->"],
])("a checkbox change in %s is not a task check", (_name, before, after) => {
  expect(checkboxOnly(before!, after!)).toBe(false)
})

test.each([
  ["顶层任务", "- [ ] 买菜", "- [x] 买菜"],
  ["嵌套任务", "- 清单\n    - [ ] 买菜", "- 清单\n    - [x] 买菜"],
  ["Tab 嵌套任务", "- 清单\n\t- [ ] 买菜", "- 清单\n\t- [x] 买菜"],
  ["嵌套围栏后的真实任务", "- ```md\n  - [ ] 示例\n  ```\n- [ ] 买菜", "- ```md\n  - [ ] 示例\n  ```\n- [x] 买菜"],
  ["取消任务", "* [X] 买菜", "* [ ] 买菜"],
  ["原始 CRLF", "标题\r\n  *  [ ] 买菜  \r\n", "标题\r\n  *  [x] 买菜  \r\n"],
])("%s changes only the status character", (_name, before, after) => {
  expect(checkboxOnly(before!, after!)).toBe(true)
})

test.each([
  ["正文改动", "- [ ] 买菜", "- [x] 买饭"],
  ["空白改动", "- [ ] 买菜", "- [x] 买菜 "],
  ["换行改动", "- [ ] 买菜\r\n", "- [x] 买菜\n"],
  ["状态大小写", "- [x] 买菜", "- [X] 买菜"],
  ["未改动", "- [ ] 买菜", "- [ ] 买菜"],
  ["顶层围栏", "```md\n- [ ] 示例\n```", "```md\n- [x] 示例\n```"],
  ["裸 CR 的原文", "前言\r- [ ] 买菜", "前言\r- [x] 买菜"],
])("%s does not get the direct check exception", (_name, before, after) => {
  expect(checkboxOnly(before!, after!)).toBe(false)
})

test.each([20, 21])("a direct check covers at most 20 items: %i", count => {
  const before = Array.from({ length: count }, (_, i) => `- [ ] 任务${i}`).join("\n")
  const after = Array.from({ length: count }, (_, i) => `- [x] 任务${i}`).join("\n")
  expect(checkboxOnly(before, after)).toBe(count <= 20)
})
