import { EngineError } from "../engine-error.js"
import { isModelQuotaExceeded } from "./quota-exceeded.js"

/**
 * The account's prepaid token balance cannot cover this operation (`developer-api/billing/`, only when
 * `MIRABASE_DEVELOPER_BILLING=on`). Thrown **before** the work is done: a write, a model call's reservation, an answer.
 *
 * - In a request it is **402 `balance_insufficient`**, not retryable: waiting does not help, a top-up does. 402 rather
 *   than the 429 of `quota_exceeded` because nothing resets on its own; the remediation is `top_up_balance`. Reads of data
 *   the account already has never get it (they slow down instead, `EMPTY_BALANCE_RATES`).
 * - In background work the job is **parked, not failed** (`jobs/transitions.ts`): it waits without spending attempts and
 *   is woken by the next credit (purchase, grant, adjustment). The stored reason starts with `balance_insufficient:`.
 *
 * The message never says how much is left: it goes back to narrowed keys too, and an end user of an integration should not
 * read the account's balance from an error. The owner reads `GET /v2/billing/balance`.
 */
export class BalanceInsufficientError extends EngineError {
  override readonly name = "BalanceInsufficientError"

  /**
   * `cap`: what refused it. `balance` (the default) is the account's tokens; `key_limit` is the token limit of the API key
   * the request or job runs under (402 `key_token_limit_reached`); `budget` is the account's monthly budget (402
   * `budget_exceeded`); `grant_daily` is the daily cap of an account with only grant tokens (402 `balance_insufficient`).
   * All four refuse the same work (writes, model work, answers) and park background jobs the same way;
   * only the code, the message and the remediation differ.
   */
  constructor(readonly operation: string, readonly cap: SpendCap = "balance", readonly episode?: CapEpisode) {
    super(SPEND_CAP_CODES[cap], 402, spendCapMessage(cap, operation), undefined, false)
  }

  /** The stored reason of a parked background job (prefix is what `wakeParkedJobs` looks for). */
  get jobMessage(): string {
    const reason = this.cap === "key_limit"
      ? "the API key that started this work reached its token limit; it resumes after the limit is raised or its period ends"
      : this.cap === "budget"
        ? "the account reached its monthly token budget; it resumes after the budget is raised or the month ends"
        : this.cap === "grant_daily"
          ? "the account's free tokens reached their daily limit; it resumes after tokens are added or on a later day (UTC)"
          : "the account's token balance cannot cover this step"
    return this.cap === "balance"
      ? `${BALANCE_PARKED_PREFIX} ${reason} (${this.operation}); it resumes after tokens are added.`
      : `${BALANCE_PARKED_PREFIX} ${reason} (${this.operation}).`
  }
}

/**
 * `grant_daily`: an account that holds no purchased tokens reached the daily cap of its free grants
 * (`MIRABASE_DEVELOPER_GRANT_TOKENS_PER_DAY`). Same code as `balance`, because the remedy is the same (buying tokens
 * lifts it); it also lifts at 00:00 UTC.
 */
export type SpendCap = "balance" | "key_limit" | "budget" | "grant_daily"

/** Which limit was reached, for the alert the refusal raises. */
export type CapEpisode = {
  readonly kind: "key_limit_reached" | "budget_threshold"
  readonly key: string
  readonly data: Readonly<Record<string, unknown>>
}

export const SPEND_CAP_CODES = {
  balance: "balance_insufficient",
  key_limit: "key_token_limit_reached",
  budget: "budget_exceeded",
  grant_daily: "balance_insufficient",
} as const satisfies Record<SpendCap, string>

function spendCapMessage(cap: SpendCap, operation: string): string {
  if (cap === "key_limit") return `this API key reached its token limit and cannot pay for this ${operation}; raise the key's limit or use another key`
  if (cap === "budget") return `the account reached its monthly token budget and cannot pay for this ${operation}; raise the budget or wait for the next month (UTC)`
  if (cap === "grant_daily") return `the account's free tokens reached their daily limit and cannot pay for this ${operation}; add tokens to lift the limit, or wait for 00:00 UTC`
  return `the account's token balance cannot cover this ${operation}; add tokens to continue`
}

export const BALANCE_PARKED_PREFIX = "balance_insufficient:"

/**
 * How long a job parked for balance waits before it tries again by itself (`jobs/transitions.ts` `parkForBalance`). A
 * credit wakes it sooner, but only while `run_after` is still exactly
 * `updated_at` plus this: an operator who deferred the job afterwards keeps the time they set.
 */
export const BALANCE_PARK_SECONDS = 86_400

export function isBalanceInsufficient(error: unknown): error is BalanceInsufficientError {
  return error instanceof BalanceInsufficientError
}

/**
 * The account may not spend on this call: the free plan's monthly quota or the prepaid balance. Call sites that degrade
 * instead of failing (web search, plug-in reranker, failover) treat both the same way: switching provider would spend
 * from the same account.
 */
export function isSpendRefused(error: unknown): boolean {
  return isModelQuotaExceeded(error) || isBalanceInsufficient(error)
}
