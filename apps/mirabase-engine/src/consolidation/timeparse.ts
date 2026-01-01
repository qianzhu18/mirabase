// Time-aware queries: "上周讨论的方案" should not surface something from half a year ago just because it is semantically
// closer. When the caller did not pass an explicit scope.time_range, a relative time hint is parsed out of the query
// text and pushed down as a filter.

export type TimeHint = {
  readonly from?: string
  readonly to?: string
  readonly matched: string
}

function startOfDay(base: Date, offsetDays = 0): Date {
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() + offsetDays)
}

function startOfWeek(base: Date, offsetWeeks = 0): Date {
  // Weeks start on Monday.
  const weekday = (base.getDay() + 6) % 7
  return startOfDay(base, -weekday + offsetWeeks * 7)
}

function startOfMonth(base: Date, offsetMonths = 0): Date {
  return new Date(base.getFullYear(), base.getMonth() + offsetMonths, 1)
}

function startOfYear(base: Date, offsetYears = 0): Date {
  return new Date(base.getFullYear() + offsetYears, 0, 1)
}

function span(matched: string, from: Date, to?: Date): TimeHint {
  return {
    from: from.toISOString(),
    ...(to === undefined ? {} : { to: to.toISOString() }),
    matched,
  }
}

const CJK_DIGITS: Record<string, number> = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }

function parseCount(raw: string): number | undefined {
  const numeric = Number.parseInt(raw, 10)
  if (Number.isFinite(numeric) && numeric > 0) return numeric
  if (raw === "半") return undefined // handled by callers that support halves
  let total = 0
  for (const char of raw) {
    const digit = CJK_DIGITS[char]
    if (digit === undefined) return undefined
    total = digit === 10 && total > 0 ? total * 10 : total + digit
  }
  return total > 0 ? total : undefined
}

type Rule = {
  readonly pattern: RegExp
  readonly resolve: (match: RegExpMatchArray, now: Date) => TimeHint | undefined
}

// Adjacency guards: Chinese has no word boundaries, so the first character of a time word is often the last character
// of another word (`目前天气`, `早上周报`, `日本周刊`, `last weekly`). A false match restricts candidates to a narrow window and
// returns nothing.
//
// A character enters a negative lookbehind set only if no valid reading exists when it precedes the time word (`目前天`,
// `早上周` and `日本周` never mean a date). If a valid reading exists the character stays out, even when it would block a
// mismatch. Do not add:
// - `当`, `至`, `现` before `今天`/`今年` (`截至今天的进度`, `我发现今天的会议记录`, `实现今年的目标`);
// - `过`, `失`, `回`, `不` before `去年` (`找回去年的笔记`, `错过去年的活动`, `丢失去年的文件`);
// - `跟`, `从` before `前天` (`跟前天说的一样`, `从前天开始下雨`).
// Some mismatches such as `当今天下` therefore remain. That is deliberate: a false rejection hides the user's own content
// without any sign.
//
// The sets are heuristic and cover only frequent combinations; `实际上周报`, `基本上个月` and similar still match. Deliberately
// not done: a lookahead such as `前天(?![天气])`, which would reject the valid `前天天气怎么样`, and adding `如` to the set for
// `今`, which would reject `比如今天的会`.
const RULES: readonly Rule[] = [
  {
    pattern: /最近\s*([0-9０-９一两二三四五六七八九十]+)\s*(天|日|周(?!年)|星期|个月|月|年)/,
    resolve: (match, now) => {
      const count = parseCount(match[1] ?? "")
      if (count === undefined) return undefined
      const unit = match[2] ?? "天"
      const from =
        unit === "周" || unit === "星期"
          ? startOfDay(now, -count * 7)
          : unit === "个月" || unit === "月"
            ? new Date(now.getFullYear(), now.getMonth() - count, now.getDate())
            : unit === "年"
              ? new Date(now.getFullYear() - count, now.getMonth(), now.getDate())
              : startOfDay(now, -count)
      return span(match[0], from)
    },
  },
  { pattern: /今天|today/i, resolve: (match, now) => span(match[0], startOfDay(now)) },
  { pattern: /昨天|yesterday/i, resolve: (match, now) => span(match[0], startOfDay(now, -1), startOfDay(now)) },
  {
    pattern: /(?<![目当之以此先眼睡面生年婚赛餐临午饭])前天/,
    resolve: (match, now) => span(match[0], startOfDay(now, -2), startOfDay(now, -1)),
  },
  {
    pattern: /(?<![早晚路马网线身桌台手墙楼车街])上{1,3}(?:周(?!末)|个?星期)|last week(?!end|ly)/i,
    resolve: (match, now) => {
      const weeksBack = (match[0].match(/上/g) ?? ["上"]).length
      return span(match[0], startOfWeek(now, -weeksBack), startOfWeek(now, -weeksBack + 1))
    },
  },
  {
    pattern: /(?<![日成样剧资文基版脚课标])本周(?!末)|这周(?![末围边])|这个星期(?!末)|这一周(?!末)|this week(?!end|ly)/i,
    resolve: (match, now) => span(match[0], startOfWeek(now)),
  },
  { pattern: /上{1,3}个月|last month(?!ly)/i, resolve: (match, now) => {
      const monthsBack = (match[0].match(/上/g) ?? ["上"]).length
      return span(match[0], startOfMonth(now, -monthsBack), startOfMonth(now, -monthsBack + 1))
    },
  },
  {
    pattern: /(?<![日成样剧资文基版脚课标])本月|这个月|this month(?!ly)/i,
    resolve: (match, now) => span(match[0], startOfMonth(now)),
  },
  {
    pattern: /去年|last year(?!ly)/i,
    resolve: (match, now) => span(match[0], startOfYear(now, -1), startOfYear(now)),
  },
  { pattern: /今年|this year(?!ly)/i, resolve: (match, now) => span(match[0], startOfYear(now)) },
]

export function parseTimeHint(query: string, now = new Date()): TimeHint | undefined {
  for (const rule of RULES) {
    const match = query.match(rule.pattern)
    if (match !== null) {
      const hint = rule.resolve(match, now)
      if (hint !== undefined) return hint
    }
  }
  return undefined
}

// Time normalization at write time: relative times in content (`上周`, `去年`, `last year`) are converted to absolute
// intervals against the entry's `occurred_at`. Unlike `parseTimeHint` on the query side, the anchor is when the content
// happened, not when the question is asked, and all matches are collected instead of the first. The rules and adjacency
// guards are those of `RULES`.
//
// Conservative by design, since a wrong conversion is worse than none: counts that cannot be parsed and rules that
// resolve to undefined are skipped, a repeated expression is recorded once, and a cap guards against pathological
// input.
export type TimeAnchor = {
  readonly matched: string
  readonly from: string
  readonly to?: string
}

const MAX_TIME_ANCHORS = 20

export function parseTimeAnchors(text: string, anchor: Date): TimeAnchor[] {
  const anchors: TimeAnchor[] = []
  const seen = new Set<string>()
  for (const rule of RULES) {
    const global = new RegExp(rule.pattern.source, rule.pattern.flags.includes("g") ? rule.pattern.flags : `${rule.pattern.flags}g`)
    for (const match of text.matchAll(global)) {
      const hint = rule.resolve(match, anchor)
      if (hint === undefined || hint.from === undefined) continue
      if (seen.has(hint.matched)) continue
      seen.add(hint.matched)
      anchors.push({ matched: hint.matched, from: hint.from, ...(hint.to === undefined ? {} : { to: hint.to }) })
      if (anchors.length >= MAX_TIME_ANCHORS) return anchors
    }
  }
  return anchors
}
