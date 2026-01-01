import "@typespec/http";
import "@typespec/openapi";
import "./common.tsp";

using Http;
using OpenAPI;

namespace MirabaseDev {
  /** One token pack: how many tokens, for how much (in the smallest currency unit, cents for USD). */
  model DevTokenPack {
    /** `starter`, `builder` or `scale`. */
    id: string;

    tokens: int64;
    price_minor: int64;
    currency: string;
  }

  /** A flat charge per request, on top of model work. */
  model DevRequestCharge {
    /** `write`, `search`, `context.fast`, `context.standard`, `context.deep` or `answer`. */
    operation: string;

    tokens: int64;
  }

  /** Tokens charged per 1,000 units of model work. */
  model DevModelRate {
    /** The ledger's name for it, such as `index`, `summary`, `answer`, `ocr`, `transcription`. */
    operation: string;

    per_1k_input_tokens?: int64;
    per_1k_output_tokens?: int64;

    /** Tokens per counted unit, such as `pages`, `images`, `seconds` or `calls`. */
    per_unit?: Record<int64>;
  }

  /** What things cost, in tokens. The same for every account on prepaid tokens. */
  model DevPriceSheet {
    version: string;
    unit: "token";
    packs: DevTokenPack[];
    /** Given once per account, on its first billable request. */
    signup_grant: {
      tokens: int64;
      valid_days: int32;
    };

    /**
     * Given in each calendar month (UTC) after the account's first, on its first billable request of the month. Valid
     * until the end of that month; unused tokens are not carried over.
     */
    monthly_grant: {
      tokens: int64;
    };

    /** How long purchased tokens stay valid. Tokens are spent oldest expiry first. */
    purchased_valid_days: int32;

    requests: DevRequestCharge[];
    model_work: DevModelRate[];
    storage: {
      /** Stored bytes up to this are free, for good. */
      free_bytes: int64;

      /** Charged once a day for the bytes above `free_bytes`. */
      tokens_per_gib_day: int64;
    };
  }

  /** A recent purchase and what became of it. */
  model DevBillingCheckout {
    checkout_id: DevId;
    pack: string;
    tokens: int64;

    /**
     * `paid`, `partially_refunded`, `refunded`, `disputed`, `failed`, `awaiting_settlement` (paid in another currency;
     * the payment provider has not reported what it settles yet) or `refused` (paid, but not credited: see `reason`;
     * the operator has been told and refunds or credits it).
     */
    status: string;

    /** Why a payment was refused: `amount`, `currency`, `discount`, `product`, `zero_total`, `settlement_missing`, `session`, `second_payment`. */
    reason?: string;

    /** The pack's list price in the smallest currency unit (cents), before tax. */
    price_minor?: int64;

    currency?: string;

    /**
     * The invoice of a paid order (also for one refunded or disputed later), issued by the payment provider as the
     * Merchant of Record, which also emails it to the buyer. A PDF; open it in a browser.
     */
    receipt_url?: url;

    created_at: utcDateTime;
  }

  /**
   * The account's token balance. `billing` is `unmetered` for an account that is not on prepaid tokens (accounts the
   * operator opened); only the price sheet is given then.
   */
  @example(#{
    billing: "prepaid",
    plan: "free",
    tokens: 99812345,
    purchased_tokens: 0,
    grant_tokens: 99812345,
    held_tokens: 54000,
    available_tokens: 99758345,
    debt_tokens: 0,
    writes_blocked: false,
    tier: "grant",
    low_balance: false,
    next_expiry: #{ at: utcDateTime.fromISO("2027-02-28T03:00:00Z"), tokens: 99812345 },
    price_sheet: #{
      version: "2026-11-30.1",
      unit: "token",
      packs: #[#{ id: "starter", tokens: 100000000, price_minor: 1000, currency: "USD" }],
      signup_grant: #{ tokens: 100000000, valid_days: 90 },
      monthly_grant: #{ tokens: 20000000 },
      purchased_valid_days: 365,
      requests: #[#{ operation: "search", tokens: 500 }],
      model_work: #[#{ operation: "index", per_1k_input_tokens: 3000 }],
      storage: #{ free_bytes: 1073741824, tokens_per_gib_day: 666667 },
    },
  })
  model DevBillingBalance {
    billing: "prepaid" | "unmetered";
    plan: "free" | "standard" | "legacy";

    /** Unexpired tokens. */
    tokens?: int64;

    /** Of `tokens`, the ones bought. */
    purchased_tokens?: int64;

    /** Of `tokens`, the sign-up and monthly grants and adjustments. */
    grant_tokens?: int64;

    /** Reserved by model calls in flight; settled to what they used when they finish. */
    held_tokens?: int64;

    /** `tokens` minus `held_tokens`: what a new call can reserve. 0 while `writes_blocked`. */
    available_tokens?: int64;

    /**
     * Tokens the account owes: what a refund or chargeback could not take back because the tokens were already spent,
     * or a request, a model call or a day of storage that ran past the balance. The next purchase pays it first.
     */
    debt_tokens?: int64;

    /**
     * True while a debt blocks the account: writes, model work and answers answer 402 `balance_insufficient`, reads go
     * on. Unpaid storage alone blocks only after a grace period (`storage_grace_until`); any other debt blocks at once.
     * Data is never deleted for want of payment.
     */
    writes_blocked?: boolean;

    /** Only unpaid storage is owed: writes stay open until then. */
    storage_grace_until?: utcDateTime;

    /**
     * Sets the request rates: `paid` (purchased tokens left) the full rates, `grant` (only grant tokens) the starter
     * rates, `empty` a low read rate; writes and model work answer 402 `balance_insufficient`. See `GET /v2/limits`.
     */
    tier?: "paid" | "grant" | "empty";

    low_balance?: boolean;

    /** The first tokens to expire. */
    next_expiry?: {
      at: utcDateTime;
      tokens: int64;
    };

    /** Purchases of the last 400 days that were paid, refunded, disputed, refused or are waiting (at most 50, newest first). */
    recent_checkouts?: DevBillingCheckout[];

    price_sheet: DevPriceSheet;
  }

  /**
   * One change of the balance. Credits (`grant`, `purchase`, positive `adjustment`) are positive and say when they
   * expire; everything else is zero or negative. A debit takes what is there and never makes the balance negative:
   * what it could not take is `shortfall`, and becomes debt (`debt_change`). A `debt` entry pays debt from tokens
   * (`debt_repayment`) or records that the operator forgave it (`debt_forgiven`, amount 0).
   */
  model DevLedgerEntry {
    id: DevId;
    kind: "grant" | "purchase" | "debit" | "refund" | "chargeback" | "adjustment" | "expiry" | "debt";
    amount: int64;
    shortfall?: int64;

    /** How this entry changed the debt: positive when it opened debt, negative when it paid or forgave it. */
    debt_change?: int64;

    /** What it was for: `write`, `search`, `context.standard`, `answer`, `index`, `summary`, `storage`, `purchase_starter`, … */
    operation: string;

    /** How much of `unit` the operation used: model tokens, pages, seconds, writes, requests, MiB-days. */
    quantity?: int64;

    unit?: string;

    /** The request id, job id, payment id or refund id it belongs to. */
    reference?: string;

    /** For a purchase, the payment provider's invoice; for a refund, its credit note (PDFs). */
    receipt_url?: url;

    note?: string;
    expires_at?: utcDateTime;
    created_at: utcDateTime;
  }

  model DevLedgerPage {
    ...DevPage<DevLedgerEntry>;
  }

  /**
   * Prepaid tokens. Operations marked `x-mirabase-feature: billing` exist only on deployments that sell tokens;
   * elsewhere they are 404.
   */
  @tag("Billing")
  interface Billing {
    @get
    @route("/v2/billing/balance")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @extension("x-mirabase-feature", "billing")
    @doc("""
      The account's token balance, debt, rate tier and price sheet. Requires `tenant_admin`, `knowledge:manage` and a
      key without Space or metadata restrictions (in the console: the team's owner or an admin); anything else is 403.
      Only on deployments that sell tokens; elsewhere 404.
      """)
    @summary("Read the token balance")
    balance(...DevRequestHeaders): { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevBillingBalance; } | DevReadErrors;

    @get
    @route("/v2/billing/ledger")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @extension("x-mirabase-feature", "billing")
    @doc("""
      Every change of the balance, newest first. Same access as the balance. Only on deployments that sell tokens;
      elsewhere 404.
      """)
    @summary("List the token ledger")
    ledger(...DevPageQuery, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevLedgerPage; } | DevReadErrors;
  }
}
