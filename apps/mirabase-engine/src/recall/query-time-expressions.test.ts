import { describe, expect, test } from "vitest"

import { isChronologicalQuestion, isOpenEndedBound, parseQueryTimeExpression } from "./query-time-expressions.js"
import { resolveQuestionTime } from "./temporal-window.js"

/** A Friday; the latest data in the corpus. */
const REFERENCE = new Date("2023-05-12T13:56:00Z")

const day = (date: string): readonly [string, string] => {
  const start = new Date(`${date}T00:00:00.000Z`)
  return [start.toISOString(), new Date(start.getTime() + 86_400_000).toISOString()]
}
const days = (first: string, last: string): readonly [string, string] => [day(first)[0], day(last)[1]]

describe("English time expressions: positive cases", () => {
  test.each<[string, readonly [string, string]]>([
    ["What did we do 3 days ago?", day("2023-05-09")],
    ["What happened 1 day ago?", day("2023-05-11")],
    ["What happened a day ago?", day("2023-05-11")],
    ["What happened one day ago?", day("2023-05-11")],
    ["What happened a couple of days ago?", day("2023-05-10")],
    ["What happened twelve days ago?", day("2023-04-30")],
    ["WHAT HAPPENED 3 DAYS AGO?", day("2023-05-09")],
    ["What did I buy 40 days ago?", day("2023-04-02")],
    ["What did we do a week ago?", days("2023-05-01", "2023-05-07")],
    ["What did we do 1 week ago?", days("2023-05-01", "2023-05-07")],
    ["What did we do two weeks ago?", days("2023-04-24", "2023-04-30")],
    ["What did we do 2 weeks ago?", days("2023-04-24", "2023-04-30")],
    ["What was I doing a month ago?", days("2023-04-01", "2023-04-30")],
    ["What was I doing 1 month ago?", days("2023-04-01", "2023-04-30")],
    ["What was I doing three months ago?", days("2023-02-01", "2023-02-28")],
    ["What was I doing 5 months ago?", days("2022-12-01", "2022-12-31")],
    ["What was I doing 13 months ago?", days("2022-04-01", "2022-04-30")],
    ["What did I eat last Tuesday?", day("2023-05-09")],
    ["what did i eat last tuesday", day("2023-05-09")],
    ["Who called last Monday's meeting?", day("2023-05-08")],
    ["What did I eat last Sunday?", day("2023-05-07")],
    ["What did I eat last Saturday night?", day("2023-05-06")],
    ["What did I eat last Friday?", day("2023-05-05")],
    ["What did I sign earlier this month?", days("2023-05-01", "2023-05-12")],
    ["What did we do on May 8?", day("2023-05-08")],
    ["What did we do on May 8th?", day("2023-05-08")],
    ["What did we do on May 8, 2023?", day("2023-05-08")],
    ["What did we do on May 8 2023?", day("2023-05-08")],
    ["What did we do on march 3rd?", day("2023-03-03")],
    ["What did we do on 8 May 2023?", day("2023-05-08")],
    ["What did we do on 8 May, 2023?", day("2023-05-08")],
    ["What did we do on the 8th of May?", day("2023-05-08")],
    ["What did we do on the 8th of May, 2023?", day("2023-05-08")],
    ["What did we do on 2023-05-08?", day("2023-05-08")],
    ["What did we do on May 12?", day("2023-05-12")],
    ["What did we do on May 13?", day("2022-05-13")],
    ["What did we do on December 25?", day("2022-12-25")],
    ["Which trip did we take on February 29, 2020?", day("2020-02-29")],
    ["Where did we hike in May 2023?", days("2023-05-01", "2023-05-31")],
    ["Where did we hike in may 2023?", days("2023-05-01", "2023-05-31")],
    ["Where did we hike in May, 2023?", days("2023-05-01", "2023-05-31")],
    ["Where did we hike in May of 2023?", days("2023-05-01", "2023-05-31")],
    ["Where did we hike in May?", days("2023-05-01", "2023-05-31")],
    ["Where did we hike in March?", days("2023-03-01", "2023-03-31")],
    ["Where did we hike in january?", days("2023-01-01", "2023-01-31")],
    ["Where did we hike in June?", days("2022-06-01", "2022-06-30")],
    ["Where did we hike in May last year?", days("2022-05-01", "2022-05-31")],
    ["Where did we hike in April this year?", days("2023-04-01", "2023-04-30")],
  ])("%s", (question, [from, to]) => {
    expect(parseQueryTimeExpression(question, REFERENCE, "UTC")).toMatchObject({ from, to })
  })
})

describe("English time expressions: negative cases", () => {
  test.each([
    "May I ask where we hiked?",
    "may i know what we did",
    "What I put in may be gone",
    "They marched in march order",
    "Who was in April's room?",
    "What happened in Mayfair?",
    "Tell me about the last Friday of every month",
    "What did we do last Friday of the month?",
    "What happens on Monday?",
    "What did we do last week's weekly sync?",
    "Who runs the weekly review?",
    "Was the last weekly meeting useful?",
    "What about the last weekend?",
    "What did I say at our one-year anniversary?",
    "我们的一周年纪念怎么过",
    "周年庆是哪天",
    "How was our 3-day trip?",
    "Was it 20-30 days ago?",
    "What happened 0 days ago?",
    "What happened a few days ago?",
    "What happened some weeks ago?",
    "What happened 2 years ago?",
    "What is planned for next Tuesday?",
    "What is planned for this Tuesday?",
    "I did 30 days of yoga",
    "Are we on track?",
    "Is the meeting on 5/8/2023?",
    "What did we do on February 31?",
    "What did we do on May 32?",
    "What did we do on 2023-13-01?",
    "What did we do last mondays?",
    "Put these in order",
    "My name is August",
  ])("%s", (question) => {
    expect(parseQueryTimeExpression(question, REFERENCE, "UTC")).toBeUndefined()
  })
})

test("the day boundary follows the time zone", () => {
  const evening = new Date("2023-05-12T20:00:00Z")
  expect(parseQueryTimeExpression("What did we do 3 days ago?", evening, "UTC")).toMatchObject({ from: "2023-05-09T00:00:00.000Z" })
  expect(parseQueryTimeExpression("What did we do 3 days ago?", evening, "Asia/Shanghai")).toMatchObject({
    from: "2023-05-09T16:00:00.000Z", to: "2023-05-10T16:00:00.000Z",
  })
})

test("on a Tuesday, last Tuesday means the previous week's Tuesday, not the same day", () => {
  expect(parseQueryTimeExpression("last Tuesday", new Date("2023-05-09T08:00:00Z"), "UTC")).toMatchObject({ from: day("2023-05-02")[0] })
})

test("earlier this month at the start of a month does not give an empty interval", () => {
  expect(parseQueryTimeExpression("earlier this month", new Date("2023-05-01T08:00:00Z"), "UTC")).toMatchObject({ from: day("2023-05-01")[0], to: day("2023-05-01")[1] })
})

describe("resolveQuestionTime", () => {
  test("last week resolves against the reference time, near the data", () => {
    const { hint, intent } = resolveQuestionTime("Where did we hike last week?", REFERENCE, "UTC")
    expect(hint).toMatchObject({ matched: "last week", from: day("2023-05-01")[0], to: day("2023-05-08")[0] })
    expect(intent.temporalMode).toBe("range")
  })

  test("an absolute time yields a window, and the intent and the window are the same interval", () => {
    const { hint, intent } = resolveQuestionTime("Where did we hike in May 2023?", REFERENCE, "UTC")
    expect(hint).toMatchObject({ from: day("2023-05-01")[0], to: day("2023-06-01")[0] })
    expect(intent.timeInterval).toEqual(hint)
  })

  test("an absolute time parsed by the existing rules and intent but not by the new expressions also yields a window", () => {
    expect(resolveQuestionTime("What did we do May 8, 2023?", REFERENCE, "UTC").hint).toMatchObject({ from: day("2023-05-08")[0], to: day("2023-05-09")[0] })
    expect(resolveQuestionTime("我 2023 年 3 月在做什么", REFERENCE, "UTC").hint).toMatchObject({ from: day("2023-03-01")[0], to: day("2023-04-01")[0] })
  })

  test("an instant without an interval yields no window", () => {
    const { hint, intent } = resolveQuestionTime("What was true at 2023-05-08T10:00:00Z?", REFERENCE, "UTC")
    expect(hint).toBeUndefined()
    expect(intent.timeInterval?.to).toBeUndefined()
  })

  test.each(["Where did we hike before May 2023?", "Where did we hike after last week?", "What changed since March 2023?", "What did we do prior to May 8, 2023?"])("%s: one end of an open interval is not a window", (question) => {
    expect(resolveQuestionTime(question, REFERENCE, "UTC").hint).toBeUndefined()
  })

  test.each(["Where did we hike?", "May I ask where we hiked?", "Who runs the weekly review?", "我们的一周年纪念怎么过"])("%s: no time cue", (question) => {
    expect(resolveQuestionTime(question, REFERENCE, "UTC").hint).toBeUndefined()
  })
})

test("isOpenEndedBound checks only the word right before the time expression", () => {
  expect(isOpenEndedBound("Was it before May 2023?", "May 2023")).toBe(true)
  expect(isOpenEndedBound("What came before, in May 2023?", "May 2023")).toBe(false)
  expect(isOpenEndedBound("May 2023 trip", "May 2023")).toBe(false)
})

describe("chronological questions", () => {
  test.each([
    "Give me a timeline of the move",
    "List the trips in order",
    "In what order did we visit them?",
    "What was the first thing I bought?",
    "What did I do before the wedding?",
    "What did I do after the wedding?",
    "When did I move?",
    "Tell me the events chronologically",
  ])("%s → yes", (question) => {
    expect(isChronologicalQuestion(question)).toBe(true)
  })

  test.each([
    "Where did we hike?",
    "What is my first name?",
    "It was fine after all, right?",
    "Before I forget, what is my address?",
    "Whenever is fine",
    "Why is it so firstly?",
    "我什么时候搬家的",
  ])("%s → no", (question) => {
    expect(isChronologicalQuestion(question)).toBe(false)
  })
})
