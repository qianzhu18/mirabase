/**
 * The per-request charge of prepaid tokens, as open code sees it. The hosted billing middleware puts a handle on a
 * prepaid account's request (`context.get("billing")`); retrieval routes that report their cost in the body take the
 * flat request charge through it right before they write the body. Without the hosted build (or with prepaid tokens off)
 * there is never a handle, and nothing here does anything.
 */
export const REQUEST_OPERATIONS = ["write", "search", "context.fast", "context.standard", "context.deep", "answer"] as const
export type RequestOperation = (typeof REQUEST_OPERATIONS)[number]

/** What a request has cost so far (`usage` in the body of search, context and answer). */
export type RequestUsageView = {
  readonly tokens_charged: number
  readonly tokens_reserved: number
  readonly tokens_remaining?: number
}

/**
 * A retried billable read: the flat charge is taken
 * once per `retryKey` within 24 hours. The route derives it from the tenant's API key, the `Idempotency-Key` header, the
 * operation and the request body, so the same key with a different request is a new charge.
 */
export type RequestChargeOptions = { readonly retryKey?: string | undefined }

export type RequestBilling = {
  /** Take the flat request charge now (once per request; never throws: a failed debit is logged and the read is served). */
  readonly charge: (operation: RequestOperation, options?: RequestChargeOptions) => Promise<void>
  /** What this request has cost so far. */
  readonly usage: () => RequestUsageView
  /**
   * For a response that outlives the handler (an answer stream): the route, not the end of the handler, says how the
   * request ended. Call the returned function once when the stream settles, with `true` when it ended in a server-side
   * error.
   */
  readonly defer: () => (failed: boolean) => void
}
