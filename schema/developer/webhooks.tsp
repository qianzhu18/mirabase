import "@typespec/http";
import "@typespec/openapi";
import "@typespec/openapi3";
import "./common.tsp";
import "./files.tsp";

using TypeSpec.Http;
using TypeSpec.OpenAPI;

namespace MirabaseDev {
  union DevWebhookStatus {
    "active",
    "disabled",
  }

  /**
   * Why a webhook stopped. `failing`: 20 failed attempts in a row. `receiver_gone`: the receiver
   * answered 410. `cursor_expired`: its position fell out of the 90-day change feed. `credential_revoked`:
   * the API key that created it was revoked or expired, or the developer account was suspended.
   * `access_lost`: its creator no longer owns the Space or lost `knowledge:read` or `knowledge:manage`.
   * `manual`: someone set `status` to `disabled`.
   */
  union DevWebhookDisabledReason {
    "failing",
    "receiver_gone",
    "cursor_expired",
    "credential_revoked",
    "access_lost",
    "manual",
  }

  /**
   * A subscription to one Space's change feed (main only, not branches). Mirabase POSTs batches of up to 100 events in
   * order, at least once, one batch in flight at a time. Each request carries
   * `Mirabase-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.body" keyed by the secret>`, `Mirabase-Webhook-Id`,
   * and `Mirabase-Delivery-Id`; a retry resends the same batch with the same delivery id. The body is a
   * `DevWebhookPayload`. Any 2xx within 10 seconds is success. Any other status, a redirect (redirects are not followed),
   * or no answer within 10 seconds is a failure, and the batch is retried after 30 seconds, doubling each time up to an
   * hour. Verify the signature in constant time, and reject a `t` more than 5 minutes from your clock.
   */
  model DevWebhook {
    id: DevId;
    space_id: DevId;

    /** `https` on port 443. */
    url: url;

    /** Event kinds to send. Events of other kinds are skipped, not queued. */
    ops: DevChangeOp[];

    /** A note for people. */
    description?: string;
    /** `active`, or `disabled` when deliveries have stopped; `disabled_reason` says why. */
    status: DevWebhookStatus;

    /** Present when `status` is `disabled`. */
    disabled_reason?: DevWebhookDisabledReason;

    /** The change-feed position after the last batch delivered or skipped. */
    cursor: DevCursor;

    /** Failed attempts since the last success. */
    consecutive_failures: int32;

    /** When a batch was last delivered. */
    last_success_at?: utcDateTime;
    /** When an attempt last failed. */
    last_failure_at?: utcDateTime;

    /** When the next attempt may start. Absent when disabled. */
    next_attempt_at?: utcDateTime;

    created_by_principal_id: DevId;
    /** When the webhook was created. */
    created_at: utcDateTime;
    /** When the webhook's settings or state last changed. */
    updated_at: utcDateTime;
  }

  /** The created webhook with its signing secret, returned once. A replay with the same `Idempotency-Key` omits it. */
  model DevCreatedWebhook {
    ...DevWebhook;

    /** `whsec_` then 43 base64url characters. The HMAC key is this whole string. */
    secret?: string;
  }

  model DevCreateWebhookRequest {
    /**
     * `https`, port 443, no username or password, no fragment, and a fully qualified hostname or public IP address.
     * Every delivery resolves the host again and refuses to connect when any address is private, loopback, link-local,
     * unique-local, carrier-grade NAT, benchmarking, documentation, multicast, or reserved, including mapped and NAT64
     * forms.
     */
    @maxLength(2048)
    url: string;

    /**
     * The event kinds to deliver; defaults to the five content kinds. No repeats. The three processing kinds
     * (`searchable`, `processed`, `processing_failed`) are accepted only where the deployment enables processing events,
     * and only when listed.
     */
    @minItems(1)
    @maxItems(8)
    ops?: DevChangeOp[];

    /** A note for people, at most 256 characters. */
    @maxLength(256)
    description?: string;

    /** Start after this `changes` cursor. Defaults to now. An expired cursor returns 410 `cursor_expired`. */
    cursor?: DevCursor;
  }

  model DevUpdateWebhookRequest {
    /** A new receiver URL, under the same rules as on create. */
    @maxLength(2048)
    url?: string;

    /** The event kinds to send from now on. No repeats. The processing kinds need processing events enabled. */
    @minItems(1)
    @maxItems(8)
    ops?: DevChangeOp[];

    /** `null` clears it. */
    @maxLength(256)
    description?: string | null;

    /**
     * `disabled` stops deliveries (with reason `manual`). `active` reopens a disabled webhook, clears
     * `consecutive_failures`, and tries right away; the batch in flight is resent as it was.
     */
    status?: DevWebhookStatus;

    /**
     * Skip everything not yet delivered and continue from now. Required to reopen a webhook disabled
     * with `cursor_expired`.
     */
    reset_cursor?: true;
  }

  model DevRotatedWebhookSecret {
    webhook_id: DevId;

    /** The new secret, effective at once with no overlap. Absent on an `Idempotency-Key` replay. */
    secret?: string;
  }

  union DevWebhookOutcome {
    "delivered",
    "failed",
  }

  /** `http_status` is a non-2xx answer; the others failed before one arrived. */
  union DevWebhookErrorCode {
    "timeout",
    "network",
    "blocked_address",
    "http_status",
    "tls",
  }

  /** One attempt. Neither the payload, the URL, nor the response body is kept. Kept 30 days. */
  model DevWebhookDelivery {
    id: DevId;

    /** The batch, the same as `Mirabase-Delivery-Id`. Attempts at one batch share it. */
    delivery_id: DevId;

    /** The first change sequence number of the batch, before filtering. */
    first_seq: int64;

    /** The last change sequence number of the batch, before filtering. */
    last_seq: int64;

    /** Events sent after filtering. */
    event_count: int32;

    /** 1 for the first attempt at this batch. */
    attempt: int32;

    /** `delivered` on any 2xx answer, otherwise `failed`. */
    outcome: DevWebhookOutcome;
    /** The receiver's HTTP status, when it answered. */
    http_status?: int32;
    error_code?: DevWebhookErrorCode;
    /** How long the attempt took, in milliseconds. */
    duration_ms: int32;
    /** When the attempt was made. */
    created_at: utcDateTime;
  }

  /**
   * The JSON body of a webhook request. `events` are filtered by the webhook's `ops`, as the creator
   * would see them on `changes` now. `cursor` is the change-feed position after this batch: pass it to
   * `changes` to catch up from the same point.
   */
  model DevWebhookPayload {
    /** Always `space.changes`. */
    type: "space.changes";
    webhook_id: DevId;
    delivery_id: DevId;
    space_id: DevId;
    events: DevChange[];
    cursor: DevCursor;
  }

  @tag("Webhooks")
  interface Webhooks {
    @post
    @route("/v2/spaces/{space_id}/webhooks")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:manage knowledge:read")
    @doc("""
      Subscribe to this Space's changes. Needs `knowledge:manage`, `knowledge:read` (deliveries carry content and run as
      this credential), and ownership of the Space. A Space holds at most 10 webhooks (returns 409 `too_many_webhooks`).
      An invalid URL returns 422 `invalid_webhook_url`. Returns 503 `webhooks_unavailable` when this deployment has no
      webhook encryption key. The signing secret is returned in this response only; if you lose it, call
      `rotate-secret`.
      """)
    @summary("Create a webhook")
    create(@path space_id: DevSpaceRef, @body body: DevCreateWebhookRequest, ...DevWriteHeaders):
      { @statusCode _: 201; ...DevRateLimitHeaders; @body body: DevCreatedWebhook; } | DevWriteErrors;

    @get
    @route("/v2/spaces/{space_id}/webhooks")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:manage")
    @doc("List this Space's webhooks, newest first. Needs `knowledge:manage` and ownership of the Space.")
    @summary("List webhooks")
    list(@path space_id: DevSpaceRef, ...DevPageQuery, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevPage<DevWebhook>; } | DevReadErrors;

    @get
    @route("/v2/webhooks/{webhook_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:manage")
    @doc("Read one webhook, without its signing secret. Needs `knowledge:manage` and ownership of the webhook's Space.")
    @summary("Read a webhook")
    read(@path webhook_id: DevId, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevWebhook; } | DevReadErrors;

    @patch
    @route("/v2/webhooks/{webhook_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:manage")
    @doc("""
      Change a webhook's URL, event kinds, description, or status, or skip what it has not delivered yet with
      `reset_cursor`. Send at least one field. `status: active` also needs `knowledge:read`. Returns 503
      `webhooks_unavailable` without an encryption key. Needs `knowledge:manage` and ownership of the webhook's Space.
      """)
    @summary("Update a webhook")
    update(@path webhook_id: DevId, @body body: DevUpdateWebhookRequest, ...DevWriteHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevWebhook; } | DevWriteErrors;

    @delete
    @route("/v2/webhooks/{webhook_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:manage")
    @doc("Delete a webhook. Stops deliveries and drops the delivery log. Works without an encryption key. A second delete returns 404 `webhook_not_found`. Needs `knowledge:manage` and ownership of the webhook's Space.")
    @summary("Delete a webhook")
    delete(@path webhook_id: DevId, ...DevRequestHeaders):
      { @statusCode _: 204; ...DevRateLimitHeaders; } | DevWriteErrors;

    @post
    @route("/v2/webhooks/{webhook_id}/rotate-secret")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:manage")
    @doc("Replace a webhook's signing secret. The response carries the new secret, effective at once with no overlap. Needs `knowledge:manage` and ownership of the webhook's Space.")
    @summary("Rotate a webhook secret")
    rotateSecret(@path webhook_id: DevId, ...DevWriteHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevRotatedWebhookSecret; } | DevWriteErrors;

    @get
    @route("/v2/webhooks/{webhook_id}/deliveries")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:manage")
    @doc("Returns delivery attempts from the last 30 days, newest first. Needs `knowledge:manage` and ownership of the webhook's Space.")
    @summary("List deliveries")
    deliveries(@path webhook_id: DevId, ...DevPageQuery, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevPage<DevWebhookDelivery>; } | DevReadErrors;
  }
}
