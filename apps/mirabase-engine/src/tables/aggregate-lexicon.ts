/**
 * Words recognized by table aggregation. Every character of a question must fall into one of these classes or match a
 * header or value of the table; one unrecognized character means no computation. Keep this lexicon small: a missing
 * word costs a refusal, an extra word misreads the question.
 *
 * All entries are lower case and NFKC-normalized. English matches whole words; Chinese matches substrings, longest
 * first.
 *
 * A single Chinese character is never a word on its own, because substring matching would split other words: `总部` would
 * read as `总` plus `部`, `本月` as `本` plus `月`. Classifiers therefore count only after `多少` or `几` (`CLASSIFIERS`), `总`
 * and `共` count only directly before a measure (`WEAK_SUM_WORDS`), and the single-character stop words are ones that
 * form no other meaning. Before adding a word, check whether it combines with other entries or common table values into
 * something else.
 */

export type Operation = "sum" | "count" | "average" | "max" | "min"

/** Class of the measure asked for. Maps phrases such as `多少台` or `多少钱` to a header. */
export type MeasureConcept = "quantity" | "amount" | "cost" | "profit"

/**
 * Phrases that count rows, such as `多少笔` or `几条`. `个`, `张` and `份` alone after `多少` are not accepted, since they may
 * count orders or goods; they count rows only when followed by an explicit record word.
 */
const COUNT_PHRASES_ZH: readonly string[] = ["多少", "几"].flatMap((many) => [
  ...["笔", "条", "行", "单", "次"].map((unit) => `${many}${unit}`),
  ...["", "个", "张", "份", "条", "笔"].flatMap((unit) => ["订单", "记录"].map((noun) => `${many}${unit}${noun}`)),
])

export const OPERATION_WORDS: Readonly<Record<Operation, readonly string[]>> = {
  sum: [
    "一共", "总共", "合计", "总计", "共计", "总和", "总数", "总量", "总额", "加起来", "累计", "共有", "加总", "求和",
    "total", "totals", "sum", "in total", "altogether", "overall", "combined", "grand total", "summed", "summed up", "added up", "add up",
  ],
  count: [
    ...COUNT_PHRASES_ZH, "笔数", "条数", "行数", "单数", "订单数", "记录数",
    "how many orders", "how many rows", "how many records", "how many entries", "how many transactions", "how many times",
    "number of orders", "number of rows", "number of records", "number of entries", "number of transactions", "count",
  ],
  average: ["平均", "平均值", "平均数", "均值", "average", "avg", "mean", "on average"],
  max: ["最多", "最高", "最大", "最好", "最大值", "最高值", "峰值", "max", "maximum", "highest", "largest", "biggest", "greatest", "most", "top", "best", "peak"],
  min: ["最少", "最低", "最小", "最差", "最小值", "最低值", "min", "minimum", "lowest", "smallest", "least", "fewest", "worst"],
}

/** "Which X": group by X and pick one. `what` counts only directly before a header (`aggregate-question.ts`). */
export const WHICH_WORDS: readonly string[] = ["哪个", "哪一个", "哪种", "哪一种", "哪款", "哪一款", "哪家", "哪一家", "哪类", "哪一类", "哪位", "which"]
export const WHICH_DAY_WORDS: readonly string[] = ["哪天", "哪一天", "which day", "which date", "what day", "what date"]
export const HOW_MANY_WORDS: readonly string[] = ["多少", "how many", "how much"]
/** `几` is not a word on its own (`几乎`, `几何`); it counts only with a classifier, as in `几台`. */
export const HOW_MANY_PREFIXES: readonly string[] = ["多少", "几"]

/**
 * Single-character sum words. They count only directly before a measure (`总销量`, `共多少台`), see `aggregate-question.ts`.
 * Accepted alone, the characters in `总部` or `公共` would read as a total.
 */
export const WEAK_SUM_WORDS: readonly string[] = ["总", "共"]

/**
 * Measure words. They appear in questions and in headers (`units`, `金额`); the two match when they fall in the same
 * class. Chinese classifiers are used only in questions and to match units written in cells (`88 台`).
 */
export const MEASURE_WORDS: Readonly<Record<MeasureConcept, readonly string[]>> = {
  quantity: [
    "数量", "销量", "销售量", "件数", "台数", "出货量", "订货量",
    "units", "unit", "quantity", "qty", "pieces", "pcs", "volume",
  ],
  amount: ["金额", "销售额", "营业额", "收入", "营收", "块钱", "revenue", "amount", "income", "turnover", "gmv"],
  cost: ["成本", "费用", "支出", "花费", "cost", "costs", "expense", "expenses", "spend"],
  profit: ["利润", "毛利", "净利", "profit"],
}

/**
 * Classifiers. They count only after `多少` or `几` (`多少台`, `多少钱`), where they say both that a quantity is asked and which
 * class. Also matched against units written in cells (`88 台`). Not accepted alone: the characters in `台中` or `本月` are
 * not classifiers.
 */
export const CLASSIFIERS: Readonly<Record<string, MeasureConcept>> = {
  台: "quantity", 件: "quantity", 只: "quantity", 箱: "quantity", 套: "quantity", 部: "quantity", 辆: "quantity", 本: "quantity", 瓶: "quantity", 包: "quantity", 支: "quantity", 双: "quantity",
  钱: "amount", 元: "amount",
}

/**
 * Sales words that do not say whether units or amount is meant; they resolve only when the table has exactly one column
 * of those classes. A verb (`卖了`, `sold`) with "how many" asks for a quantity. A noun (`销售`, `sales`) with "how many"
 * may ask for a row count, so a noun also needs a word such as "total".
 */
export const SALES_VERB_WORDS: readonly string[] = ["卖了", "卖出了", "卖出", "卖掉", "卖得", "卖", "售出", "出货", "sold", "sell", "sells", "selling", "shipped"]
export const SALES_NOUN_WORDS: readonly string[] = ["销售", "sales", "sale"]
export const SALES_CONCEPTS: readonly MeasureConcept[] = ["quantity", "amount"]

/**
 * Columns with these header words are never summed: unit prices, ratios and ages do not add up. Average, maximum and
 * minimum are still computed.
 */
export const NON_ADDITIVE_HEADER_WORDS: readonly string[] = [
  "单价", "价格", "售价", "均价", "比例", "比率", "占比", "折扣", "年龄", "评分", "得分", "温度", "汇率", "税率", "利率", "增长率",
  "price", "rate", "ratio", "percent", "percentage", "discount", "age", "rating", "score", "temperature", "year",
]

/**
 * Synonyms for dimension columns: "which area" matches a `region` header through its group. A header's own name always
 * wins over a synonym.
 */
export const DIMENSION_GROUPS: readonly (readonly string[])[] = [
  ["region", "地区", "区域", "地域", "大区", "area", "market", "市场"],
  ["country", "国家", "国别"],
  ["city", "城市"],
  ["channel", "渠道"],
  ["sku", "型号", "款式", "货号", "product", "产品", "商品", "货品", "品名", "item", "product name", "产品名称"],
  ["category", "类别", "品类", "分类", "类型", "type"],
  ["customer", "客户", "顾客", "买家", "client"],
  ["store", "门店", "店铺", "shop"],
  ["salesperson", "销售员", "业务员", "销售人员", "sales rep", "seller"],
  ["date", "日期", "day"],
]
/**
 * Words that do not change the meaning of a question. Do not add negation (`不`, `除了`, not, except), comparison (`超过`,
 * over, more than), grouping (`每个`, by, per, each), ranges (`到`, `之前`, from, before, after, since) or relative time and
 * reference (`上个月`, `本月`, last, this, that, month). Left out, such a word is an unrecognized character and the question
 * is not computed; listed here, a conditional question would be read as an unfiltered total.
 */
export const STOP_WORDS: readonly string[] = [
  "的", "了", "是", "在", "有", "里", "吗", "呢", "啊", "呀", "吧", "请问", "请", "帮我", "帮忙", "告诉我", "我们", "我", "算一下", "算算", "算", "统计一下", "统计",
  "查一下", "看一下", "看看", "这张", "这个", "这份", "该", "表格", "表里", "表中", "表", "数据", "所有", "全部", "都", "一下", "期间",
  "the", "a", "an", "of", "in", "for", "on", "at", "during", "were", "was", "is", "are", "did", "do", "does", "we", "our", "i", "there", "have", "has", "had", "been",
  "what", "whats", "what's", "please", "tell", "me", "show", "give", "calculate", "compute", "find", "get", "table", "sheet", "data", "file",
  "from the table", "from this table", "from the sheet", "from this sheet", "from the data", "from the file", "from this file",
  "all", "it", "where", "with",
]

/**
 * Row scope (`claimRowScopes` in `aggregate-question.ts`): a phrase that names every row, such as "across all months" or
 * "所有月份", where the header names the row. These words count only in that phrase, directly before `all`, `the` or the
 * row's header; elsewhere they stay unrecognized (`over 10` is a comparison). `each`, `every`, `per`, `每个` and `各` are
 * not here: they ask for one number per group.
 */
export const ROW_SCOPE_LEADS_EN: readonly string[] = ["across", "over", "throughout"]
export const ROW_SCOPE_LEADS_ZH: readonly string[] = ["所有", "全部"]
/** After the row's header in Chinese: `所有月份中`. Only there; `中` alone is part of other words (`中国`). */
export const ROW_SCOPE_TAILS_ZH: readonly string[] = ["之中", "当中", "中", "里"]
/** Nouns that always name the rows of a table. */
export const ROW_SCOPE_NOUNS: readonly string[] = ["rows", "records", "entries", "行", "记录"]

/**
 * Conjunctions. They count only between two values of the same column (`新加坡和柔佛`, meaning both). Anywhere else they are
 * unrecognized: a conjunction between two headers or two clauses marks two questions, not one filter. `或` and `or` are
 * excluded because they may ask for two separate numbers.
 */
export const CONJUNCTION_WORDS: readonly string[] = ["和", "与", "及", "以及", "还有", "and"]

/**
 * Leading particles of a follow-up question (`那柔佛 10 月一共卖了多少台`). They count only at the start, directly before a value
 * or date. Elsewhere `那` refers to a condition that is not in the sentence.
 */
export const LEADING_PARTICLES: readonly string[] = ["那么", "那"]

/**
 * Words that say the comparison is over single rows (`单笔最多`, "largest single order"). Without one, a maximum question
 * does not say whether it means per row, per day or in total.
 */
export const SINGLE_ROW_WORDS: readonly string[] = ["单笔", "单次", "单个订单", "single", "single order", "one order", "per order"]

/**
 * Names for a row of the table. Alone they do not change the meaning, but next to "most" or "total" with no measure
 * named the question may ask for a row count, see `aggregate-question.ts`.
 */
export const RECORD_WORDS: readonly string[] = ["订单", "记录", "orders", "order", "records", "record", "rows", "row", "entries"]

/**
 * Labels of total and subtotal rows. Chinese matches substrings after whitespace is removed (`合 计`, `本页小计`); English
 * matches words (`Grand Total 2026`, `Sub-total`). Only short cells are checked (`summaryLabel` in
 * `aggregate-profile.ts`): a long note containing "total" is not a total row.
 */
export const SUMMARY_LABELS_ZH: readonly string[] = ["合计", "总计", "小计", "共计", "总和", "汇总", "累计", "平均", "均值"]
export const SUMMARY_LABELS_EN: readonly string[] = ["total", "totals", "subtotal", "subtotals", "sum", "average", "avg", "mean"]

/** A cell whose formula uses one of these functions is a summary cell. */
export const SUMMARY_FORMULA = /\b(?:SUM|SUMIF|SUMIFS|SUMPRODUCT|SUBTOTAL|AGGREGATE|AVERAGE|AVERAGEIF|AVERAGEIFS|COUNT|COUNTA|COUNTIF|COUNTIFS|MAX|MIN)\s*\(/iu

/**
 * Headers that name a sequence or id. When all values are distinct integers the column is an identifier, not a measure.
 */
export const IDENTIFIER_HEADER = /^(?:id|no|no\.|#|index|row|序号|编号|行号|订单号|单号|order ?id|order ?no\.?|order ?number)$|(?:_id|编号|号码)$/u

/** Every word in the lexicon. A table value or header that collides with one has two readings in a question. */
export const ALL_LEXICON_WORDS: ReadonlySet<string> = new Set([
  ...Object.values(OPERATION_WORDS).flat(), ...WHICH_WORDS, ...WHICH_DAY_WORDS, ...HOW_MANY_WORDS,
  ...Object.values(MEASURE_WORDS).flat(), ...SALES_VERB_WORDS, ...SALES_NOUN_WORDS, ...RECORD_WORDS, ...STOP_WORDS,
  ...WEAK_SUM_WORDS, ...Object.keys(CLASSIFIERS), ...CONJUNCTION_WORDS, ...SINGLE_ROW_WORDS, ...LEADING_PARTICLES,
])

/**
 * English function words. Two- and three-letter table values such as state or country codes (`MY`, `US`, `OR`, `IN`)
 * share their spelling. Such a value is a filter only when the question writes it exactly as the table does, case
 * included, and never when the table itself writes it in lower case (`claimValues` in `aggregate-question.ts`).
 */
export const ENGLISH_FUNCTION_WORDS: ReadonlySet<string> = new Set([
  "a", "an", "the", "i", "me", "my", "we", "us", "our", "you", "he", "him", "his", "she", "her", "it", "its", "who", "how", "why",
  "am", "is", "are", "was", "be", "do", "did", "has", "had", "can", "may", "to", "of", "in", "on", "at", "by", "for", "as", "up", "off", "out",
  "or", "and", "but", "nor", "not", "no", "so", "if", "all", "any", "per", "vs", "ok", "hi", "oh", "go", "get", "new", "old", "one", "two", "ten",
])
