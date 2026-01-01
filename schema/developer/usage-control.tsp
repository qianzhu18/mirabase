import "@typespec/http";
import "@typespec/openapi";
import "./common.tsp";
import "./billing.tsp";

using Http;
using OpenAPI;

namespace MirabaseDev {
  /**
   * What a request cost in prepaid tokens. `tokens_charged` is final. `tokens_reserved` is held for model calls of this
   * request that settle moments after the response (the ledger then shows the final amount, with this request's id as
   * `reference`). `tokens_remaining` is the account's spendable balance (open tokens minus tokens held by calls in
   * flight) after this request's last charge or hold; absent when the request charged and held nothing, and for a caller
   * that may not read the balance (a Space-bound or metadata-scoped key, a key without `tenant_admin` and
   * `knowledge:manage`).
   */
  model DevRequestUsage {
    tokens_charged: int64;
    tokens_reserved: int64;
    tokens_remaining?: int64;
  }

  /** The operations of one category of the usage breakdown. */
  model DevTokenUsageCategory {
    /** `writes`, `retrieval`, `context`, `answers`, `model_stages` or `storage`. */
    category: "writes" | "retrieval" | "context" | "answers" | "model_stages" | "storage";

    /** The ledger operations in it. */
    operations: string[];
  }

  /** The price sheet, and how the ledger's operations group into the categories of `GET /v2/billing/usage`. */
  model DevPublicPriceSheet {
    ...DevPriceSheet;
    categories: DevTokenUsageCategory[];
  }

  /** The account's monthly budget, alert settings and alert webhook. */
  @example(#{
    monthly_budget_tokens: 500000000,
    alert_thresholds: #[50, 80, 100],
    low_balance_tokens: 2000000,
    email_alerts: true,
    webhook: #{ url: "https://hooks.example.com/mirabase", created_at: utcDateTime.fromISO("2026-11-21T08:00:00Z") },
    month: #{
      period: "2026-11",
      used_tokens: 212000000,
      starts_at: utcDateTime.fromISO("2026-11-01T00:00:00Z"),
      resets_at: utcDateTime.fromISO("2026-12-01T00:00:00Z"),
    },
    budget_reached: false,
  })
  model DevBillingControls {
    /**
     * Hard cap on the tokens the account may use in a calendar month (UTC). Reached, writes, model work and answers are
     * refused with 402 `budget_exceeded` until the month ends or the budget is raised; reading stored data continues at a
     * reduced rate and deleting is never blocked. `null`: no budget.
     */
    monthly_budget_tokens: int64 | null;

    /** Percentages of the budget that raise a `budget_threshold` alert, once each per month and budget. */
    alert_thresholds: int32[];

    /** A `low_balance` alert is raised when the balance falls below this (default 2,000,000). */
    low_balance_tokens: int64;

    /** Alerts are also emailed to the owner's verified address when the deployment can send email. */
    email_alerts: boolean;

    /** Where alerts are posted. `null`: no webhook. */
    webhook: {
      url: url;
      created_at: utcDateTime;
    } | null;

    /** This calendar month (UTC) and what the account used in it. */
    month: {
      /** `YYYY-MM`. */
      period: string;

      used_tokens: int64;
      starts_at: utcDateTime;
      resets_at: utcDateTime;
    };

    /** True while the month's usage is at or above the budget. */
    budget_reached: boolean;

    updated_at?: utcDateTime;
  }

  /** Every field is optional; a field left out is not changed. */
  model DevBillingControlsUpdate {
    /** 1 to 10^15 tokens, or `null` to remove the budget. */
    monthly_budget_tokens?: int64 | null;

    /** 1 to 10 percentages between 1 and 100. */
    alert_thresholds?: int32[];

    /** 0 to 10^15 tokens, or `null` for the default. */
    low_balance_tokens?: int64 | null;

    email_alerts?: boolean;
  }

  model DevAlertWebhookRequest {
    /** An `https` URL on port 443 that does not resolve to a private, loopback, link-local or otherwise reserved address. */
    url: url;
  }

  /** The secret is shown this once. Verify deliveries with any Standard Webhooks implementation and this secret. */
  model DevAlertWebhook {
    url: url;

    /** `whsec_…`. Setting the webhook again issues a new one. */
    secret: string;
  }

  /**
   * A billing alert. Kinds and their `data`: `low_balance` (`balance_tokens`, `threshold_tokens`), `balance_depleted`,
   * `budget_threshold` (`month`, `threshold_percent`, `budget_tokens`, `used_tokens`), `key_limit_reached`
   * (`api_key_id`, `period`, `month` for a monthly limit, `limit_tokens`, `used_tokens`), `debt` (`debt_tokens`).
   * Each is raised once per episode.
   */
  model DevBillingAlert {
    id: DevId;
    kind: "low_balance" | "balance_depleted" | "budget_threshold" | "key_limit_reached" | "debt";
    data: Record<unknown>;
    created_at: utcDateTime;
    acknowledged_at?: utcDateTime;

    /** Per channel: `pending`, `sent`, `skipped` (not configured or turned off) or `failed` (after six attempts). */
    delivery: {
      email: "pending" | "sent" | "skipped" | "failed";
      webhook: "pending" | "sent" | "skipped" | "failed";
    };
  }

  model DevBillingAlertPage {
    data: DevBillingAlert[];
    next_cursor?: string;

    /** Alerts not yet acknowledged, over all pages. */
    unacknowledged: int32;
  }

  model DevAlertTestResult {
    delivered: boolean;

    /** The receiver's HTTP status, when it answered. */
    status?: int32;

    /** `http_status`, `timeout`, `network`, `tls`, `blocked_address` or `secret_unreadable`. */
    error?: string;
  }

  model DevAcknowledged {
    acknowledged: int32;
  }

  /** One row of the usage breakdown: the grouping fields that were asked for, and the tokens charged. */
  model DevTokenUsageRow {
    /** `YYYY-MM-DD` (UTC). */
    day?: string;

    /** `null`: not through an API key (console sessions, storage). */
    api_key_id?: string | null;

    /** `null`: not attributable to one Space (a search across several, storage). */
    space_id?: string | null;

    category?: "writes" | "retrieval" | "context" | "answers" | "model_stages" | "storage";
    operation?: string;

    /** Tokens charged: taken from the balance plus any carried as debt. */
    tokens: int64;

    /** Ledger entries summed into the row. */
    charges: int64;
  }

  model DevTokenUsagePage {
    data: DevTokenUsageRow[];
    next_cursor?: string;
    group_by: ("day" | "api_key" | "space" | "category" | "operation")[];

    /** Inclusive dates (UTC). */
    from: string;

    to: string;

    /** Totals of the whole query, on the first page only. */
    totals?: {
      tokens: int64;
      charges: int64;
    };
  }

  model DevTokenUsageQuery {
    /** Comma-separated: `day`, `api_key`, `space`, `category`, `operation`. Default `day`. */
    @query group_by?: string;

    /** First day, `YYYY-MM-DD` (UTC). Default 29 days before `to`. The range is at most 366 days. */
    @query from?: string;

    /** Last day, inclusive. Default today (UTC). */
    @query to?: string;

    @query api_key_id?: string;
    @query space_id?: string;

    /** `writes`, `retrieval`, `context`, `answers`, `model_stages` or `storage`. */
    @query category?: string;
  }

  /** A key's token limit. */
  model DevKeyTokenLimit {
    /** 1 to 10^15. */
    tokens: int64;

    /** `monthly`: per calendar month (UTC). `total`: over the key's life. */
    period: "monthly" | "total";
  }

  model DevKeyTokenUsage {
    /** Tokens charged to the key this calendar month (UTC). */
    month_tokens: int64;

    /** Tokens charged to the key since it was issued. */
    total_tokens: int64;
  }

  model DevUpdateApiKeyRequest {
    /** The new limit, or `null` to remove it. */
    token_limit: DevKeyTokenLimit | null;
  }

  model DevKeyTokenControl {
    id: DevId;
    token_limit?: DevKeyTokenLimit;
    token_usage: DevKeyTokenUsage;
  }

  /**
   * Usage control for prepaid tokens: the price sheet, the monthly budget and alerts, the usage breakdown and the token
   * limit of a key. Only on deployments that sell tokens; elsewhere 404. Reads need `tenant_admin`, `knowledge:manage`
   * and a key without Space or metadata restrictions (in the console: the team's owner or an admin); changes are made in
   * the console only (`ConsoleUsageControl`); the price sheet needs no credentials.
   */
  @tag("Billing")
  interface UsageControl {
    @get
    @route("/v2/billing/prices")
    @useAuth(NoAuth)
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @extension("x-mirabase-feature", "billing")
    @doc("""
      Every price the service charges by, in tokens, and the categories of the usage breakdown. Needs no credentials;
      cacheable for five minutes. Estimate a request before sending it, or reconcile the ledger after.
      """)
    @summary("Read the price sheet")
    prices(): { @statusCode _: 200; @body body: DevPublicPriceSheet; } | DevReadErrors;

    @get
    @route("/v2/billing/controls")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @extension("x-mirabase-feature", "billing")
    @doc("""
      The monthly budget, alert thresholds, low-balance threshold, email switch and alert webhook, with this month's usage.
      409 `billing_not_applicable` for an account that is not on prepaid tokens.
      """)
    @summary("Read the usage controls")
    controls(...DevRequestHeaders): { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevBillingControls; } | DevReadErrors;

    @get
    @route("/v2/billing/alerts")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @extension("x-mirabase-feature", "billing")
    @doc("The account's billing alerts, newest first, and how many are not acknowledged. `unacknowledged=true` lists only those.")
    @summary("List billing alerts")
    alerts(...DevPageQuery, @query unacknowledged?: boolean, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevBillingAlertPage; } | DevReadErrors;

    @post
    @route("/v2/billing/alerts/acknowledge")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @extension("x-mirabase-feature", "billing")
    @doc("Marks every alert as read.")
    @summary("Acknowledge all alerts")
    acknowledgeAll(...DevRequestHeaders): { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevAcknowledged; } | DevWriteErrors;

    @post
    @route("/v2/billing/alerts/{alert_id}/acknowledge")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @extension("x-mirabase-feature", "billing")
    @doc("Marks one alert as read. 404 for an alert this account does not have.")
    @summary("Acknowledge an alert")
    acknowledge(@path alert_id: DevId, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevAcknowledged; } | DevWriteErrors;

    @get
    @route("/v2/billing/usage")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @extension("x-mirabase-feature", "billing")
    @doc("""
      Tokens charged by day, API key, Space, category and operation (any combination, `group_by`), with filters, for up
      to 366 days. Rows are sorted by the grouping fields; `limit` is 1 to 1000 (default 100). The figures are the
      ledger's: they add up exactly to its usage entries.
      """)
    @summary("Read the usage breakdown")
    usage(...DevTokenUsageQuery, @query limit?: int32, @query cursor?: string, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevTokenUsagePage; } | DevReadErrors;

    @get
    @route("/v2/billing/usage/export")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @extension("x-mirabase-feature", "billing")
    @doc("The same rows as CSV, at most 50,000 (422 beyond: narrow the range or the grouping).")
    @summary("Export the usage breakdown")
    exportUsage(...DevTokenUsageQuery, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @header contentType: "text/csv"; @body body: string; } | DevReadErrors;
  }
}
