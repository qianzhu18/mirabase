import { describe, expect, test } from "vitest"
import { profileTable, type TableProfile } from "./aggregate-profile.js"
import { questionHasAggregateWords, readAggregateQuestion, type AggregatePlan } from "./aggregate-question.js"
import { ordersCsv, tableOf } from "./aggregate-test-support.js"

function profileOf(csv: string): TableProfile {
  const { sheet, grid } = tableOf(csv)
  const profiled = profileTable(sheet, grid)
  if ("skip" in profiled) throw new Error(`fixture table was rejected: ${profiled.skip}`)
  return profiled.profile
}

/**
 * Renders a plan on one line: `sum(units) | region=新加坡 | date=2026-10`. A year inferred from the table is marked with
 * `*`.
 */
function planText(profile: TableProfile, plan: AggregatePlan): string {
  const name = (index: number | undefined): string => profile.columns.find((column) => column.index === index)?.name ?? "?"
  const core = plan.op === "count" ? "count"
    : plan.op === "argmax" || plan.op === "argmin" ? `${plan.op} ${plan.groupOp === "count" ? "count" : `sum(${name(plan.measure)})`} by ${name(plan.groupBy)}`
    : `${plan.op}(${name(plan.measure)})`
  const equals = plan.equals.map((filter) => `${name(filter.column)}=${filter.values.join("/")}`)
  const date = plan.date === undefined ? [] : [`${name(plan.date.column)}=${[plan.date.year ?? "????", plan.date.month, plan.date.day].filter((part) => part !== undefined).join("-")}${plan.date.yearInferred ? "*" : ""}`]
  return [core, ...equals, ...date].join(" | ")
}

function read(question: string, profile: TableProfile, title?: string): string {
  const reading = readAggregateQuestion(question, profile, title === undefined ? {} : { title })
  return reading.kind === "plan" ? planText(profile, reading.plan) : reading.kind === "skip" ? `skip:${reading.reason}` : "none"
}

// The fixtures carry an `id` column because a header is detected only when the first row differs in type from the rows
// below (`describeSheet` in `tables/model.ts`); an all-text table has no header. `id` is a sequence and not a number
// column.

const ORDERS = profileOf(ordersCsv())

const ORDERS_EN = profileOf([
  "date,channel,region,sku,units",
  "2026-10-01,Online,Singapore,A-1,10", "2026-10-02,Retail,Singapore,B-2,20", "2026-09-30,Online,Singapore,A-1,5",
  "2026-10-03,Online,Johor,A-1,7", "2026-10-04,Retail,Jakarta,C-3,9", "2026-11-01,Retail,Johor,B-2,11",
].join("\n"))

describe("readable questions in Chinese", () => {
  test.each([
    ["2026 年 10 月新加坡一共卖了多少台？", "sum(units) | region=新加坡 | date=2026-10"],
    ["2026年10月新加坡总共卖出多少台", "sum(units) | region=新加坡 | date=2026-10"],
    ["新加坡 2026-10 的 units 总和", "sum(units) | region=新加坡 | date=2026-10"],
    ["新加坡 2026/10 合计销量", "sum(units) | region=新加坡 | date=2026-10"],
    ["10 月新加坡卖了多少台", "sum(units) | region=新加坡 | date=2026-10*"],
    ["十月份新加坡的销量合计是多少", "sum(units) | region=新加坡 | date=2026-10*"],
    ["2026 年新加坡 10 月卖了多少台", "sum(units) | region=新加坡 | date=2026-10"],
    ["2026 年新加坡一共卖了多少台", "sum(units) | region=新加坡 | date=2026"],
    ["2026-10-05 新加坡卖了多少台", "sum(units) | region=新加坡 | date=2026-10-5"],
    ["10 月 5 日新加坡卖了多少台", "sum(units) | region=新加坡 | date=2026-10-5*"],
    ["新加坡和柔佛 10 月合计多少台", "sum(units) | region=新加坡/柔佛 | date=2026-10*"],
    ["新加坡地区一共卖了多少台", "sum(units) | region=新加坡"],
    ["Merlion渠道一共卖了多少台", "sum(units) | channel=merlion 渠道"],
    ["merlion 渠道在新加坡一共卖了多少台", "sum(units) | channel=merlion 渠道 | region=新加坡"],
    ["LH-01-雾白一共卖了多少台", "sum(units) | sku=lh-01-雾白"],
    ["一共卖了多少台", "sum(units)"],
    ["请问这张表里总共卖出了多少台？", "sum(units)"],
    ["新加坡 10 月有多少笔订单", "count | region=新加坡 | date=2026-10*"],
    ["新加坡一共几条记录", "count | region=新加坡"],
    ["新加坡有多少个订单", "count | region=新加坡"],
    ["柔佛的订单数", "count | region=柔佛"],
    ["10 月新加坡平均卖了多少台", "average(units) | region=新加坡 | date=2026-10*"],
    ["新加坡的平均销量", "average(units) | region=新加坡"],
    ["新加坡单笔最多卖了多少台", "max(units) | region=新加坡"],
    ["柔佛单笔最少卖了多少台", "min(units) | region=柔佛"],
    ["最高销量是多少", "max(units)"],
    ["哪个 SKU 卖得最多", "argmax sum(units) by sku"],
    ["哪个SKU总销量最高？", "argmax sum(units) by sku"],
    ["新加坡哪个渠道卖得最少", "argmin sum(units) by channel | region=新加坡"],
    ["10 月哪个地区销量最高", "argmax sum(units) by region | date=2026-10*"],
    ["哪个产品卖得最多", "argmax sum(units) by sku"],
    ["哪一天卖得最多", "argmax sum(units) by date"],
    ["哪个 SKU 订单数最多", "argmax count by sku"],
  ])("%s", (question, expected) => {
    expect(read(question, ORDERS)).toBe(expected)
  })

  test("the file's own name in a question only refers to the table", () => {
    expect(read("orders-2026.csv 里新加坡一共卖了多少台", ORDERS, "orders-2026.csv")).toBe("sum(units) | region=新加坡")
    expect(read("orders-2026 里新加坡一共卖了多少台", ORDERS, "orders-2026.csv")).toBe("sum(units) | region=新加坡")
    expect(read("orders-2026.csv 里新加坡一共卖了多少台", ORDERS)).toBe("skip:unrecognized_words")
  })
})

describe("readable questions in English", () => {
  test.each([
    ["How many units were sold in Singapore in October 2026?", "sum(units) | region=singapore | date=2026-10"],
    ["how many units did we sell in Singapore in Oct 2026", "sum(units) | region=singapore | date=2026-10"],
    ["Total units in Singapore", "sum(units) | region=singapore"],
    ["What is the sum of units for Johor in October?", "sum(units) | region=johor | date=2026-10*"],
    ["total sales in Singapore in 2026-10", "sum(units) | region=singapore | date=2026-10"],
    ["units sold in Singapore and Johor in total", "sum(units) | region=singapore/johor"],
    ["total units on October 2, 2026", "sum(units) | date=2026-10-2"],
    ["How many orders in Singapore in October", "count | region=singapore | date=2026-10*"],
    ["number of orders in Jakarta", "count | region=jakarta"],
    ["average units in Singapore", "average(units) | region=singapore"],
    ["max units in Johor", "max(units) | region=johor"],
    ["what is the lowest units in Johor", "min(units) | region=johor"],
    ["Which SKU sold the most?", "argmax sum(units) by sku"],
    ["which region has the highest total units", "argmax sum(units) by region"],
    ["what sku sold the least units in Singapore", "argmin sum(units) by sku | region=singapore"],
    ["which channel has the most orders", "argmax count by channel"],
    ["which day sold the most units", "argmax sum(units) by date"],
  ])("%s", (question, expected) => {
    expect(read(question, ORDERS_EN)).toBe(expected)
  })
})

describe("non-aggregation questions produce nothing", () => {
  test.each([
    "units on 2026-10-05 in 柔佛", "新加坡的渠道有哪些", "订单表的负责人是谁", "LH-01-雾白是什么颜色", "新加坡 10 月 5 日那一单是哪个渠道", "",
  ])("%s", (question) => {
    expect(read(question, ORDERS)).toBe("none")
  })

  test("detects aggregation words in the question alone", () => {
    for (const question of ["一共卖了多少台", "哪个 SKU 最多", "平均销量", "how many units", "total revenue", "the top sku", "几笔订单"]) expect(questionHasAggregateWords(question), question).toBe(true)
    for (const question of ["订单表的负责人是谁", "units on 2026-10-05", "summary of the meeting", "the totality", "accounting", "总结一下这次会议", "公共区域几乎没人"]) expect(questionHasAggregateWords(question), question).toBe(false)
  })
})

describe("unrecognized words are not computed", () => {
  test.each([
    "除了新加坡一共卖了多少台", "不含新加坡一共卖了多少台", "新加坡超过 50 台的订单有多少笔", "上个月新加坡一共卖了多少台", "今年新加坡一共卖了多少台",
    "新加坡每个渠道各卖了多少台", "新加坡和柔佛分别卖了多少台", "吉隆坡一共卖了多少台", "新加坡退货一共多少台", "1 号到 15 号新加坡一共卖了多少台",
    "新加坡第三季度一共卖了多少台", "销量前三的 SKU 一共卖了多少台", "新加坡占总销量的比例是多少", "新加坡比柔佛多卖多少台", "新加坡一共卖了多少个",
    "新加坡或柔佛一共卖了多少台",
  ])("%s", (question) => {
    expect(read(question, ORDERS)).toBe("skip:unrecognized_words")
  })

  test.each([
    "total units by region", "total units per sku", "total units in Singapore or Johor", "top 3 skus by total units", "total units not in Singapore",
    "total units in Singapore excluding Online", "total units over 10 in Singapore", "total units since October", "total units in Kuala Lumpur",
    "how many customers in Singapore", "total units in Singapore last month", "may I have the total units in Singapore",
  ])("%s", (question) => {
    expect(read(question, ORDERS_EN)).toBe("skip:unrecognized_words")
  })
})

describe("ambiguous readings and mismatched tables are not computed", () => {
  const TWO_NUMBERS = profileOf(["region,sku,units,amount", "新加坡,A,10,100.50", "新加坡,B,20,200.25", "柔佛,A,5,50"].join("\n"))

  test("refuses when two number columns could be the measure", () => {
    expect(read("新加坡一共是多少", TWO_NUMBERS)).toBe("skip:ambiguous_measure")
    expect(read("新加坡一共卖了多少", TWO_NUMBERS)).toBe("skip:ambiguous_measure")
    expect(read("新加坡合计", TWO_NUMBERS)).toBe("skip:ambiguous_measure")
    expect(read("哪个 SKU 卖得最多", TWO_NUMBERS)).toBe("skip:ambiguous_measure")
    expect(read("total sales in 新加坡", TWO_NUMBERS)).toBe("skip:ambiguous_measure")
  })

  test("computes when the column is named", () => {
    expect(read("新加坡一共卖了多少台", TWO_NUMBERS)).toBe("sum(units) | region=新加坡")
    expect(read("新加坡一共卖了多少钱", TWO_NUMBERS)).toBe("sum(amount) | region=新加坡")
    expect(read("新加坡的 amount 合计", TWO_NUMBERS)).toBe("sum(amount) | region=新加坡")
    expect(read("新加坡销售额一共多少", TWO_NUMBERS)).toBe("sum(amount) | region=新加坡")
    expect(read("哪个 SKU 销售额最高", TWO_NUMBERS)).toBe("argmax sum(amount) by sku")
    expect(read("新加坡的 units amount 合计", TWO_NUMBERS)).toBe("skip:ambiguous_measure")
    // A conjunction joins only two values of one column; between two headers it marks two questions.
    expect(read("新加坡的 units 和 amount 合计", TWO_NUMBERS)).toBe("skip:unrecognized_words")
  })

  test("refuses a word that is a value in two columns", () => {
    const table = profileOf(["ship_city,bill_city,units", "新加坡,柔佛,10", "柔佛,新加坡,20", "雅加达,雅加达,5"].join("\n"))
    expect(read("新加坡一共卖了多少台", table)).toBe("skip:ambiguous_filter")
  })

  test("refuses a value that is also a lexicon word", () => {
    const table = profileOf(["region,status,units", "Singapore,sold,10", "Singapore,returned,2", "Johor,sold,5"].join("\n"))
    expect(read("how many units were sold in Singapore", table)).toBe("skip:ambiguous_value")
    expect(read("total units in Singapore", table)).toBe("sum(units) | region=singapore")
  })

  test("refuses when there is no number column or the measure matches no column", () => {
    const noNumbers = profileOf(["id,date,region,sku", "1,2026-10-01,新加坡,A", "2,2026-10-02,柔佛,B", "3,2026-10-03,新加坡,C"].join("\n"))
    expect(read("新加坡一共卖了多少台", noNumbers)).toBe("skip:no_measure_column")
    expect(read("新加坡合计是多少", noNumbers)).toBe("skip:no_measure_column")
    expect(read("新加坡有多少笔", noNumbers)).toBe("count | region=新加坡")
    expect(read("新加坡一共多少钱", ORDERS)).toBe("skip:no_measure_column")
    expect(read("新加坡的利润合计", ORDERS)).toBe("skip:no_measure_column")
    // The header names no measure class and the question asks for units: no guess is made.
    const temperature = profileOf(["region,温度", "新加坡,31", "柔佛,30", "雅加达,29"].join("\n"))
    expect(read("新加坡一共卖了多少台", temperature)).toBe("skip:no_measure_column")
  })

  test("matches the measure by the unit written in the cells", () => {
    const shipped = profileOf(["id,region,出货", "1,新加坡,88 台", "2,新加坡,76 台", "3,柔佛,12 台"].join("\n"))
    expect(read("新加坡一共卖了多少台", shipped)).toBe("sum(出货) | region=新加坡")
    expect(read("新加坡一共卖了多少箱", shipped)).toBe("skip:no_measure_column")
  })

  test("a malformed measure column is not replaced by a neighboring column", () => {
    const dirty = profileOf(["region,units,amount", "新加坡,10,100", "新加坡,N/A,200", "柔佛,5,50", "柔佛,6,60"].join("\n"))
    expect(read("新加坡一共卖了多少台", dirty)).toBe("skip:malformed_column")
    expect(read("新加坡合计是多少", dirty)).toBe("skip:ambiguous_measure")
    expect(read("新加坡一共卖了多少钱", dirty)).toBe("sum(amount) | region=新加坡")
    const mixedUnits = profileOf(["id,region,数量", "1,新加坡,88 台", "2,新加坡,5 箱", "3,柔佛,12 台"].join("\n"))
    expect(read("新加坡的数量合计", mixedUnits)).toBe("skip:malformed_column")
    const percent = profileOf(["id,region,数量", "1,新加坡,88%", "2,新加坡,5%", "3,柔佛,12%"].join("\n"))
    // A column of percentages is not a number column, so naming it leaves the header unused.
    expect(read("新加坡的数量合计", percent)).toBe("skip:unused_column")
  })

  test("a sequence column is not a number column, but an unmarked integer column is", () => {
    const withId = profileOf(["id,region,units", "1,新加坡,10", "2,新加坡,20", "3,柔佛,5"].join("\n"))
    expect(read("新加坡的 id 合计", withId)).toBe("skip:malformed_column")
    const withCode = profileOf(["code,region,units", "1,新加坡,10", "2,新加坡,20", "3,柔佛,5"].join("\n"))
    expect(read("新加坡的 code 合计", withCode)).toBe("sum(code) | region=新加坡")
    // No measure is named, so the single number column is not summed.
    expect(read("新加坡合计是多少", withId)).toBe("skip:ambiguous_measure")
  })

  test("unit prices and ratios are not summed, but average and maximum are computed", () => {
    const prices = profileOf(["region,单价", "新加坡,10.5", "新加坡,20", "柔佛,5"].join("\n"))
    expect(read("新加坡合计是多少", prices)).toBe("skip:ambiguous_measure")
    expect(read("新加坡的单价合计", prices)).toBe("skip:non_additive_column")
    expect(read("新加坡的平均单价", prices)).toBe("average(单价) | region=新加坡")
    expect(read("新加坡最高单价是多少", prices)).toBe("max(单价) | region=新加坡")
  })

  test("refuses dates with no date column, two date columns, unreadable dates or a month present in two years", () => {
    const noDate = profileOf(["region,units", "新加坡,10", "柔佛,5", "新加坡,7"].join("\n"))
    expect(read("10 月新加坡一共卖了多少台", noDate)).toBe("skip:no_date_column")
    const twoDates = profileOf(["order_date,ship_date,region,units", "2026-10-01,2026-10-03,新加坡,10", "2026-10-02,2026-11-01,柔佛,5"].join("\n"))
    expect(read("10 月新加坡一共卖了多少台", twoDates)).toBe("skip:ambiguous_date_column")
    expect(read("新加坡一共卖了多少台", twoDates)).toBe("sum(units) | region=新加坡")
    // With ambiguous day and month order the column does not read as dates, so there is no date column.
    const slashDates = profileOf(["date,region,units", "03/10/2026,新加坡,10", "04/10/2026,柔佛,5", "05/11/2026,新加坡,7"].join("\n"))
    expect(read("10 月新加坡一共卖了多少台", slashDates)).toBe("skip:no_date_column")
    const someBad = profileOf(["date,region,units", "2026-10-01,新加坡,10", "2026-10-02,柔佛,5", "待定,新加坡,7", "2026-10-04,新加坡,1"].join("\n"))
    expect(read("10 月新加坡一共卖了多少台", someBad)).toBe("skip:unparseable_dates")
    const twoYears = profileOf(["date,region,units", "2025-10-01,新加坡,10", "2026-10-02,新加坡,5", "2026-11-03,新加坡,7"].join("\n"))
    expect(read("10 月新加坡一共卖了多少台", twoYears)).toBe("skip:ambiguous_year")
    expect(read("11 月新加坡一共卖了多少台", twoYears)).toBe("sum(units) | region=新加坡 | date=2026-11*")
    expect(read("2025 年 10 月新加坡一共卖了多少台", twoYears)).toBe("sum(units) | region=新加坡 | date=2025-10")
    const monthly = profileOf(["month,region,units", "2026-09,新加坡,10", "2026-10,新加坡,5", "2026-10,柔佛,7"].join("\n"))
    expect(read("10 月新加坡一共卖了多少台", monthly)).toBe("sum(units) | region=新加坡 | month=2026-10*")
    expect(read("10 月 5 日新加坡一共卖了多少台", monthly)).toBe("skip:unparseable_dates")
    expect(read("9 月和 10 月新加坡一共卖了多少台", ORDERS)).toBe("skip:multiple_dates")
    // The month is not in the table: the result is zero rows and no year is guessed.
    expect(read("3 月新加坡一共卖了多少台", ORDERS)).toBe("sum(units) | region=新加坡 | date=????-3")
  })

  test("refuses headers that are unused or not found", () => {
    expect(read("新加坡的渠道一共卖了多少台", ORDERS)).toBe("skip:unused_column")
    expect(read("新加坡各 sku 一共卖了多少台", ORDERS)).toBe("skip:unrecognized_words")
    expect(read("sku 一共卖了多少台", ORDERS)).toBe("skip:unused_column")
    expect(read("哪个客户销量最高", ORDERS)).toBe("skip:unknown_column")
    expect(read("哪个门店卖得最多", ORDERS)).toBe("skip:unknown_column")
    expect(read("新加坡有多少个客户", ORDERS)).toBe("skip:unknown_column")
    const twoProducts = profileOf(["sku,product,units", "A,手机,10", "B,手机,20", "C,平板,5"].join("\n"))
    expect(read("哪个商品卖得最多", twoProducts)).toBe("skip:ambiguous_column")
    expect(read("哪个 sku 卖得最多", twoProducts)).toBe("argmax sum(units) by sku")
  })

  test("refuses a which-question with no groupable column or with two", () => {
    expect(read("哪个卖得最多", ORDERS)).toBe("skip:no_group_column")
    expect(read("哪个 SKU 哪个渠道卖得最多", ORDERS)).toBe("skip:ambiguous_group")
    expect(read("哪个 units 最多", ORDERS)).toBe("skip:no_group_column")
  })

  test("refuses nested operations and ambiguous phrasings", () => {
    expect(read("新加坡平均最高卖了多少台", ORDERS)).toBe("skip:ambiguous_operation")
    expect(read("哪个 SKU 平均卖得最多", ORDERS)).toBe("skip:ambiguous_operation")
    expect(read("哪个 SKU 最多最少", ORDERS)).toBe("skip:ambiguous_operation")
    expect(read("新加坡一共最多卖了多少台", ORDERS)).toBe("skip:ambiguous_operation")
    expect(read("新加坡有多少笔 units", ORDERS)).toBe("skip:ambiguous_operation")
    expect(read("how many sales in Singapore", ORDERS_EN)).toBe("skip:ambiguous_operation")
    expect(read("what sold the most in Singapore", ORDERS_EN)).toBe("skip:ambiguous_operation")
    expect(read("新加坡卖得最多", ORDERS)).toBe("skip:ambiguous_operation")
  })
})

// Natural phrasings that name every row ("across all months", "所有月份") or the table itself ("of refunds" in
// refunds.csv) are read; anything that could group, compare or filter by something unknown still is not.
describe("natural phrasings over every row", () => {
  const LOAD = profileOf(["run,date,checkouts_per_min,p95_ms", "1,2026-10-02,1800,240", "2,2026-10-16,2600,275", "3,2026-10-30,4200,310", "4,2026-11-13,3900,290"].join("\n"))
  const REFUNDS = profileOf(["month,refunds,amount_usd,disputes", "2026-08,310,18200,12", "2026-09,280,16900,9", "2026-10,355,21400,15", "2026-11,290,17300,8"].join("\n"))
  const VOLUME = profileOf(["月份,租户数,消息量_百万,失败率", "2026-08,120,840,0.4", "2026-09,135,910,0.3", "2026-10,150,1180,0.5", "2026-11,162,1320,0.2"].join("\n"))
  /** Months repeat: a row is not one month. */
  const MONTHLY = profileOf(["month,region,units", "2026-09,新加坡,10", "2026-10,新加坡,5", "2026-10,柔佛,7"].join("\n"))

  test.each([
    ["What is the maximum checkouts_per_min across the load test runs?", LOAD, "load-test.csv", "max(checkouts_per_min)"],
    ["What is the peak p95_ms over all runs?", LOAD, "load-test.csv", "max(p95_ms)"],
    ["Across all runs, what is the lowest checkouts_per_min?", LOAD, undefined, "min(checkouts_per_min)"],
    ["average p95_ms across the runs", LOAD, undefined, "average(p95_ms)"],
    ["What is the total amount_usd of refunds across all months?", REFUNDS, "refunds.csv", "sum(amount_usd)"],
    ["What is the total amount_usd for all months?", REFUNDS, undefined, "sum(amount_usd)"],
    ["sum of disputes throughout all the months", REFUNDS, undefined, "sum(disputes)"],
    ["total amount_usd across all rows", REFUNDS, undefined, "sum(amount_usd)"],
    ["grand total of amount_usd in 2026", REFUNDS, undefined, "sum(amount_usd) | month=2026"],
    ["what is the total of refunds", REFUNDS, "refunds.csv", "sum(refunds)"],
    ["所有月份的消息量_百万一共是多少？", VOLUME, "接入量.csv", "sum(消息量_百万)"],
    ["全部月份消息量_百万加总", VOLUME, undefined, "sum(消息量_百万)"],
    ["在所有月份中，消息量_百万最大值是多少", VOLUME, undefined, "max(消息量_百万)"],
    ["租户数的峰值是多少", VOLUME, undefined, "max(租户数)"],
    ["消息量_百万的最小值", VOLUME, undefined, "min(消息量_百万)"],
    ["所有行的消息量_百万合计", VOLUME, undefined, "sum(消息量_百万)"],
    ["全部记录中租户数的最大值", VOLUME, undefined, "max(租户数)"],
    // A number column whose values differ on every row is the measure when nothing else is named: `all` stays a stop
    // word, as before row scopes were read.
    ["what is the total of all refunds", REFUNDS, undefined, "sum(refunds)"],
    ["total of all amount_usd", REFUNDS, undefined, "sum(amount_usd)"],
    ["maximum of all checkouts_per_min", LOAD, undefined, "max(checkouts_per_min)"],
    // Next to another named number column, it names the rows.
    ["total amount_usd of all refunds", REFUNDS, undefined, "sum(amount_usd)"],
  ] as const)("%s", (question, profile, title, expected) => {
    expect(read(question, profile, title)).toBe(expected)
  })

  test.each([
    // The header does not name the row (months and regions repeat): one number per group, or the largest group, may be meant.
    ["total units across all months", MONTHLY, undefined, "skip:unrecognized_words"],
    ["max units across all regions", MONTHLY, undefined, "skip:unrecognized_words"],
    ["所有地区的销量一共多少", ORDERS, undefined, "skip:unused_column"],
    // Grouping, comparison, exclusion and unknown qualifiers stay unrecognized.
    ["total amount_usd for each month", REFUNDS, undefined, "skip:unrecognized_words"],
    ["total amount_usd per month across all months", REFUNDS, undefined, "skip:unrecognized_words"],
    ["total amount_usd across all months except October", REFUNDS, undefined, "skip:unrecognized_words"],
    ["total amount_usd over 10000 across all months", REFUNDS, undefined, "skip:unrecognized_words"],
    ["maximum checkouts_per_min across the last two runs", LOAD, "load-test.csv", "skip:unrecognized_words"],
    ["maximum checkouts_per_min across the stress test runs", LOAD, "load-test.csv", "skip:unrecognized_words"],
    ["每个月份的消息量_百万一共是多少", VOLUME, undefined, "skip:unrecognized_words"],
    ["各月份消息量_百万合计", VOLUME, undefined, "skip:unrecognized_words"],
    // `refunds` is the table only in refunds.csv, and only next to another named measure.
    ["What is the total amount_usd of refunds across all months?", REFUNDS, undefined, "skip:ambiguous_measure"],
    ["What is the total amount_usd of refunds across all months?", REFUNDS, "chargebacks.csv", "skip:ambiguous_measure"],
    ["total amount_usd and refunds", REFUNDS, "refunds.csv", "skip:unrecognized_words"],
  ] as const)("not computed: %s", (question, profile, title, expected) => {
    expect(read(question, profile, title)).toBe(expected)
  })
})
