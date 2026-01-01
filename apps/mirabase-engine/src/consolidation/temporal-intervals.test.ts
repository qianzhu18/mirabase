import { expect, test } from "vitest"

import { normalizeTemporalExpression } from "./temporal-intervals.js"

// Temporal semantics: no timezone guessing, uncertain times are intervals, and relative expressions are normalized only
// against the capture time. The vocabulary is closed: an expression that cannot be parsed yields undefined.

test("a date-only value becomes that day's half-open interval in the timezone (Los Angeles, PDT)", () => {
  expect(normalizeTemporalExpression("2023-05-27", { timezone: "America/Los_Angeles" })).toEqual({
    validFrom: "2023-05-27T07:00:00.000Z",
    validTo: "2023-05-28T07:00:00.000Z",
  })
})

test("the day boundary is correct on a DST switch day with only 23 hours", () => {
  expect(normalizeTemporalExpression("2023-03-12", { timezone: "America/Los_Angeles" })).toEqual({
    validFrom: "2023-03-12T08:00:00.000Z",
    validTo: "2023-03-13T07:00:00.000Z",
  })
})

test("a month becomes a whole-month interval (Shanghai, +08:00)", () => {
  expect(normalizeTemporalExpression("2023-05", { timezone: "Asia/Shanghai" })).toEqual({
    validFrom: "2023-04-30T16:00:00.000Z",
    validTo: "2023-05-31T16:00:00.000Z",
  })
})

test("a year becomes a whole-year interval", () => {
  expect(normalizeTemporalExpression("2023", { timezone: "UTC" })).toEqual({
    validFrom: "2023-01-01T00:00:00.000Z",
    validTo: "2024-01-01T00:00:00.000Z",
  })
})

test("a full ISO value with an offset needs no timezone and becomes an instant", () => {
  expect(normalizeTemporalExpression("2023-05-27T10:00:00+08:00")).toEqual({
    validFrom: "2023-05-27T02:00:00.000Z",
  })
})

test("a missing or invalid timezone yields undefined", () => {
  expect(normalizeTemporalExpression("2023-05-27")).toBeUndefined()
  expect(normalizeTemporalExpression("2023-05-27", { timezone: "Mars/Olympus" })).toBeUndefined()
  expect(normalizeTemporalExpression("yesterday", { timezone: "Asia/Shanghai" })).toBeUndefined()
})

test("an impossible calendar date yields undefined and never rolls into the next month", () => {
  // A JS `Date` rolls 2023-02-31 over to 2023-03-03, which is a guess, not normalization.
  expect(normalizeTemporalExpression("2023-02-31", { timezone: "UTC" })).toBeUndefined()
  expect(normalizeTemporalExpression("2023-02-30", { timezone: "UTC" })).toBeUndefined()
  expect(normalizeTemporalExpression("2023-02-31T00:00:00Z")).toBeUndefined()
  expect(normalizeTemporalExpression("2023-13-01", { timezone: "UTC" })).toBeUndefined()
  // February 29 is valid in a leap year.
  expect(normalizeTemporalExpression("2024-02-29", { timezone: "UTC" })).toEqual({
    validFrom: "2024-02-29T00:00:00.000Z",
    validTo: "2024-03-01T00:00:00.000Z",
  })
  expect(normalizeTemporalExpression("2023-02-29", { timezone: "UTC" })).toBeUndefined()
})

test("an expression outside the closed vocabulary yields undefined", () => {
  const context = { timezone: "UTC", captureTime: "2023-05-27T10:00:00Z" }
  expect(normalizeTemporalExpression("sometime soon", context)).toBeUndefined()
  expect(normalizeTemporalExpression("下辈子", context)).toBeUndefined()
  expect(normalizeTemporalExpression("", context)).toBeUndefined()
})

test("yesterday is normalized against the capture time in the timezone, across the UTC day boundary", () => {
  // Captured at 01:00 UTC on May 27, which is 09:00 in Shanghai; yesterday is May 26 in Shanghai.
  expect(
    normalizeTemporalExpression("yesterday", {
      timezone: "Asia/Shanghai",
      captureTime: "2023-05-27T01:00:00Z",
    }),
  ).toEqual({
    validFrom: "2023-05-25T16:00:00.000Z",
    validTo: "2023-05-26T16:00:00.000Z",
  })
})

test("N days/weeks ago and the Chinese vocabulary", () => {
  const context = { timezone: "UTC", captureTime: "2023-05-27T10:00:00Z" }
  expect(normalizeTemporalExpression("3 days ago", context)).toEqual({
    validFrom: "2023-05-24T00:00:00.000Z",
    validTo: "2023-05-25T00:00:00.000Z",
  })
  expect(normalizeTemporalExpression("2 weeks ago", context)).toEqual({
    validFrom: "2023-05-13T00:00:00.000Z",
    validTo: "2023-05-14T00:00:00.000Z",
  })
  expect(normalizeTemporalExpression("3天前", context)).toEqual(
    normalizeTemporalExpression("3 days ago", context),
  )
  expect(normalizeTemporalExpression("昨天", context)).toEqual(
    normalizeTemporalExpression("yesterday", context),
  )
})

test("last week is the previous ISO week, starting on Monday", () => {
  // 2023-05-27 is a Saturday: this Monday is May 22, so last week is [May 15, May 22).
  expect(
    normalizeTemporalExpression("last week", { timezone: "UTC", captureTime: "2023-05-27T10:00:00Z" }),
  ).toEqual({
    validFrom: "2023-05-15T00:00:00.000Z",
    validTo: "2023-05-22T00:00:00.000Z",
  })
})

test("`上个月` and `去年` become whole-month and whole-year intervals", () => {
  const context = { timezone: "Asia/Shanghai", captureTime: "2023-05-15T10:00:00Z" }
  expect(normalizeTemporalExpression("上个月", context)).toEqual({
    validFrom: "2023-03-31T16:00:00.000Z",
    validTo: "2023-04-30T16:00:00.000Z",
  })
  expect(normalizeTemporalExpression("去年", context)).toEqual({
    validFrom: "2021-12-31T16:00:00.000Z",
    validTo: "2022-12-31T16:00:00.000Z",
  })
})

test("the month before January is December of the previous year", () => {
  expect(
    normalizeTemporalExpression("last month", { timezone: "UTC", captureTime: "2023-01-10T00:00:00Z" }),
  ).toEqual({
    validFrom: "2022-12-01T00:00:00.000Z",
    validTo: "2023-01-01T00:00:00.000Z",
  })
})
