import type { TableGrid } from "@mirabase/document-parsing"

/**
 * Size and time limits for table aggregation.
 *
 * Reading the table, reading the question and computing are synchronous and block other requests in the process. Both
 * the table and the question come from the caller, so every step has a cap that does not depend on what a normal table
 * looks like:
 *
 * - A cell: at most `MAX_SCALAR_CELL_CHARS` characters when read as a number or date, at most `MAX_FILTER_VALUE_CHARS`
 *   when used as a filter value or total label. Longer cells are skipped by length alone, without normalization or
 *   regular expressions.
 * - A question: not read beyond `MAX_AGGREGATE_QUESTION_CHARS` (`question_too_long`).
 * - A request (all tables together): rows, cells and total characters are each capped; a table that does not fit is not
 *   computed (`row_cap`, `cell_cap`).
 * - Backstop: when the synchronous time of a request still exceeds `AGGREGATE_TIME_BUDGET_MS`, computation stops
 *   (`time_budget`) and the matching rows are returned without an aggregate.
 */

export const MAX_AGGREGATE_ROWS_PER_REQUEST = 10_000
/** Maximum cells scanned per request. Wide tables hit this cap before the row cap. */
export const MAX_AGGREGATE_CELLS_PER_REQUEST = 60_000
/** Maximum characters of display text scanned per request. Tables with long text in every cell hit this cap first. */
export const MAX_AGGREGATE_CHARS_PER_REQUEST = 2_000_000
/**
 * Maximum question length in UTF-16 units. An aggregation question is one sentence; longer input is pasted material and
 * is not read by the rules.
 */
export const MAX_AGGREGATE_QUESTION_CHARS = 400
/**
 * Maximum length of a cell used as a filter value or total label. Longer cells are notes or descriptions that a
 * question does not repeat verbatim.
 */
export const MAX_FILTER_VALUE_CHARS = 80
/**
 * Maximum synchronous aggregation time per request in milliseconds. Set several times above the cost of a table at the
 * size caps so a loaded machine does not reject normal tables.
 */
export const AGGREGATE_TIME_BUDGET_MS = 400

export type BudgetSkip = "row_cap" | "cell_cap" | "time_budget"

/** Thrown when the time budget is spent. Thrown and caught only inside this module (`aggregateTable`). */
export class AggregateTimeBudgetExceeded extends Error {
  constructor() { super("table aggregation time budget exceeded") }
}

const TICKS_PER_CLOCK_READ = 256

/** One per request, shared by all its tables. `now` is replaced only in tests. */
export class AggregateBudget {
  private rows = MAX_AGGREGATE_ROWS_PER_REQUEST
  private cells = MAX_AGGREGATE_CELLS_PER_REQUEST
  private chars = MAX_AGGREGATE_CHARS_PER_REQUEST
  private spentMs = 0
  private startedAt: number | undefined
  private ticks = 0

  constructor(private readonly now: () => number = () => performance.now(), private readonly limitMs: number = AGGREGATE_TIME_BUDGET_MS) {}

  /**
   * Admits a table if it still fits and returns `undefined`; otherwise returns the reason without charging the budget,
   * so a later, smaller table can still be computed. Counting is O(cells) and does not read cell contents.
   */
  admit(grid: TableGrid): BudgetSkip | undefined {
    if (this.spentMs > this.limitMs) return "time_budget"
    const rows = grid.rows.length
    if (rows > this.rows) return "row_cap"
    let cells = 0, chars = 0
    for (const row of grid.rows) {
      cells += row[1].length
      if (cells > this.cells) return "cell_cap"
      for (const cell of row[1]) chars += cell[2].length
      if (chars > this.chars) return "cell_cap"
    }
    this.rows -= rows
    this.cells -= cells
    this.chars -= chars
    return undefined
  }

  /**
   * Mark the start and end of a synchronous stretch. Only the time between them is charged; time spent waiting on the
   * database is not.
   */
  begin(): void { this.startedAt = this.now() }
  end(): void {
    if (this.startedAt !== undefined) this.spentMs += this.now() - this.startedAt
    this.startedAt = undefined
  }

  /** Called once per row or value processed. Checks the clock periodically and throws when the budget is exceeded. */
  tick(): void {
    this.ticks += 1
    if (this.ticks % TICKS_PER_CLOCK_READ !== 0 || this.startedAt === undefined) return
    if (this.spentMs + (this.now() - this.startedAt) > this.limitMs) throw new AggregateTimeBudgetExceeded()
  }
}
