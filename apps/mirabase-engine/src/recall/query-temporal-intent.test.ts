import { expect, test } from "vitest"

import { parseQueryIntent } from "./evidence-ledger.js"
import { parseTimeHintInZone } from "./answer-dates.js"

const context = { timezone: "Asia/Shanghai", captureTime: "2026-10-23T10:00:00Z" }

test.each([
  ["我现在住在哪", "current"],
  ["目前我的地址是什么", "current"],
  ["我还住在杭州吗", "current"],
  ["我还在杭州吗", "current"],
  ["我还用这个地址吗", "current"],
  ["我还是工程师吗", "current"],
  ["我还喜欢咖啡吗", "current"],
  ["我还做设计吗", "current"],
  ["我还当老师吗", "current"],
  ["Where do I live now?", "current"],
  ["Where am I currently living?", "current"],
  ["What is my current address?", "current"],
  ["Where did I live on May 7, 2023?", "as_of"],
  ["我 2023 年 3 月住在哪", "as_of"],
  ["我在 2023-03-15 住在哪", "as_of"],
  ["Where did I live in March 2023?", "as_of"],
  ["What was my address in 2023?", "as_of"],
  ["What was my job in May 2023?", "as_of"],
  ["What was my role in May 2023?", "as_of"],
  ["Which car did I possess in May 2023?", "as_of"],
  ["What did I prefer in May 2023?", "as_of"],
  ["那时我住在哪", "as_of"],
  ["Where did I live back then?", "as_of"],
  ["上个月去过哪些地方", "range"],
  ["Which places did I visit last month?", "range"],
  ["2023 年 3 月发生了什么", "range"],
  ["What did I work on in May 2023?", "range"],
  ["What projects was I working on in May 2023?", "range"],
  ["What did my own notes state in May 2023?", "range"],
  ["Which status updates did I send in May 2023?", "range"],
  ["最新版怎么装", "unspecified"],
  ["How do I change my password?", "unspecified"],
  ["What is electric current?", "unspecified"],
  ["How do I install Office 2023?", "unspecified"],
  ["What is my 1234 PIN?", "unspecified"],
  ["住在哪里", "unspecified"],
  ["还有别的吗", "unspecified"],
  ["你还记得吗", "unspecified"],
  ["还有其他菜谱吗", "unspecified"],
])("temporal intent: %s → %s", (query, mode) => {
  expect(parseQueryIntent(query, undefined, context).temporalMode).toBe(mode)
})

test("an explicit day is a local whole-day interval; only a datetime with an offset is a single instant", () => {
  expect(parseQueryIntent("Where did I live on May 7, 2023?", undefined, context).timeInterval).toMatchObject({
    from: "2023-05-06T16:00:00.000Z", to: "2023-05-07T16:00:00.000Z",
  })
  expect(parseQueryIntent("Where did I live as of 2023-05-07T12:00:00Z?", undefined, context).timeInterval).toEqual({
    from: "2023-05-07T12:00:00.000Z", matched: "2023-05-07T12:00:00Z",
  })
})

test("a reused relative time hint on a DST change day still uses local midnight in the target time zone", () => {
  const captureTime = "2026-09-28T00:00:00Z"
  const timezone = "Pacific/Auckland"
  const hint = parseTimeHintInZone("昨天我住在哪", new Date(captureTime), timezone)
  expect(parseQueryIntent("昨天我住在哪", hint, { timezone, captureTime }).timeInterval).toMatchObject({
    from: "2026-09-26T12:00:00.000Z", to: "2026-09-27T11:00:00.000Z",
  })
})

test("Chinese and English months reuse half-open intervals with the reference time zone and relative anchor passed explicitly", () => {
  for (const query of ["我 2023 年 3 月住在哪", "Where did I live in March 2023?"]) {
    expect(parseQueryIntent(query, undefined, context).timeInterval).toMatchObject({
      from: "2023-02-28T16:00:00.000Z", to: "2023-03-31T16:00:00.000Z",
    })
  }
  expect(parseQueryIntent("上个月去过哪些地方", undefined, context).timeInterval).toMatchObject({
    from: "2026-08-31T16:00:00.000Z", to: "2026-09-30T16:00:00.000Z",
  })
  expect(parseQueryIntent("我在 2023-02-31 住在哪", undefined, context).temporalMode).toBe("unspecified")
  expect(parseQueryIntent("Where did I live on May 7, 2023?", undefined, context).timeInterval?.from).toBe("2023-05-06T16:00:00.000Z")
})
