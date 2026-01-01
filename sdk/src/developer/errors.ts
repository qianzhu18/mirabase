import type { MergeConflict, WriteStatus } from "./generated/operations.js";

/**
 * What a log line needs to be actionable: most callers print only `error.message`, so the code, the HTTP status,
 * the offending field and the request id ride along with the service's sentence. Local errors (nothing was sent,
 * or no response came back) keep their message as it is.
 */
function describe(details: {
  status: number;
  code: string;
  message: string;
  field?: string | undefined;
  requestId?: string | undefined;
}): string {
  if (details.status <= 0) return details.message;
  const parts = [details.code, `HTTP ${details.status}`];
  if (details.field !== undefined) parts.push(`field ${details.field}`);
  if (details.requestId !== undefined) parts.push(`request ${details.requestId}`);
  return `${details.message} [${parts.join(", ")}]`;
}

/** One problem in a request body, as `errors` on a 422 lists them. */
export interface MirabaseFieldError {
  /** A dotted path such as `messages.0.role`. Absent when the problem is the body as a whole. */
  readonly field?: string;
  readonly code: string;
  readonly message: string;
}

/**
 * Every failure from the API. Branch on `code` or `action`; `message` may change: it is the service's sentence
 * followed by the code, the HTTP status, the field and the request id, so a log line that prints only it is enough.
 *
 * A failed request throws the subclass that matches its HTTP status (`MirabaseNotFoundError` for 404 and so on), so
 * `instanceof` can pick a class of failure; any other status is a plain `MirabaseError`.
 *
 * On a deployment that requires account approval, every call answers 403 `account_pending_approval`
 * (`action` `wait_for_approval`) until the account is approved, and 403 `account_rejected` after a rejection. Neither is
 * retried.
 */
export class MirabaseError extends Error {
  readonly status: number;
  readonly code: string;
  /** Stable name of what to do next, such as `check_api_key`, when the service gives one. */
  readonly action: string | undefined;
  readonly docUrl: string | undefined;
  readonly requestId: string | undefined;
  readonly retryable: boolean | undefined;
  /** First offending field on a 422. */
  readonly field: string | undefined;
  /** Present on 412 `precondition_failed`: the version to rebase on. */
  readonly currentVersionId: string | undefined;
  /** Present on 409 `job_in_flight`: the job to wait for. */
  readonly jobId: string | undefined;
  /** Present on 409 `merge_conflict`: the paths main changed under the branch. */
  readonly conflicts: readonly MergeConflict[] | undefined;
  readonly retryAfterSeconds: number | undefined;
  /** The operation that failed, such as `Files_write`. */
  readonly operation: string | undefined;
  /** True when this operation is declared but the deployment does not serve it yet. */
  readonly notLive: boolean;
  /**
   * The broad class of the failure: `invalid_request`, `authentication`, `permission`, `not_found`, `conflict`,
   * `rate_limit` or `server`. New values can be added.
   */
  readonly type: string | undefined;
  /** On a 429, which limit was hit: `request_rate`, `concurrency` or `task_records`. */
  readonly limit: string | undefined;
  /**
   * On 429 `quota_exceeded`, which stored quota is used up: `writes`, `storage_bytes`, `model_tokens` or
   * `model_spend_micro_usd`.
   */
  readonly quota: string | undefined;
  /** On a 422, every problem in the request body; `field` is the first. */
  readonly errors: readonly MirabaseFieldError[] | undefined;
  /** The response body, when it was a JSON object. */
  readonly body: unknown;

  constructor(details: {
    status: number;
    code: string;
    message: string;
    action?: string | undefined;
    docUrl?: string | undefined;
    requestId?: string | undefined;
    retryable?: boolean | undefined;
    field?: string | undefined;
    currentVersionId?: string | undefined;
    jobId?: string | undefined;
    conflicts?: readonly MergeConflict[] | undefined;
    retryAfterSeconds?: number | undefined;
    operation?: string | undefined;
    notLive?: boolean | undefined;
    type?: string | undefined;
    limit?: string | undefined;
    quota?: string | undefined;
    errors?: readonly MirabaseFieldError[] | undefined;
    body?: unknown;
  }) {
    super(describe(details));
    this.name = "MirabaseError";
    this.status = details.status;
    this.code = details.code;
    this.action = details.action;
    this.docUrl = details.docUrl;
    this.requestId = details.requestId;
    this.retryable = details.retryable;
    this.field = details.field;
    this.currentVersionId = details.currentVersionId;
    this.jobId = details.jobId;
    this.conflicts = details.conflicts;
    this.retryAfterSeconds = details.retryAfterSeconds;
    this.operation = details.operation;
    this.notLive = details.notLive === true;
    this.type = details.type;
    this.limit = details.limit;
    this.quota = details.quota;
    this.errors = details.errors;
    this.body = details.body;
  }
}

type ErrorDetails = ConstructorParameters<typeof MirabaseError>[0];

/** 400 or 422: the request is malformed. `field` names the first problem and `errors` lists all. */
export class MirabaseValidationError extends MirabaseError {
  constructor(details: ErrorDetails) {
    super(details);
    this.name = "MirabaseValidationError";
  }
}

/** 401: the key is missing, wrong, expired or revoked. */
export class MirabaseAuthenticationError extends MirabaseError {
  constructor(details: ErrorDetails) {
    super(details);
    this.name = "MirabaseAuthenticationError";
  }
}

/**
 * The `code` of every 402 the API sends, on deployments that sell prepaid tokens. Reads of existing data keep working
 * while a write, model call or answer is refused for one of these.
 */
export const PAYMENT_REQUIRED_CODES = ["balance_insufficient", "key_token_limit_reached", "budget_exceeded"] as const;

/**
 * 402, on deployments that sell prepaid tokens: `balance_insufficient` (the account's balance cannot pay for this;
 * `action` is `top_up_balance`), `key_token_limit_reached` (this key's token limit) or `budget_exceeded` (the account's
 * monthly budget; `action` is `raise_budget`). Never retried: it does not change until someone acts in the console.
 */
export class MirabasePaymentRequiredError extends MirabaseError {
  constructor(details: ErrorDetails) {
    super(details);
    this.name = "MirabasePaymentRequiredError";
  }
}

/** 403: the key is valid but may not do this. */
export class MirabasePermissionError extends MirabaseError {
  constructor(details: ErrorDetails) {
    super(details);
    this.name = "MirabasePermissionError";
  }
}

/** 404 or 410: no such thing, or none the caller can see. */
export class MirabaseNotFoundError extends MirabaseError {
  constructor(details: ErrorDetails) {
    super(details);
    this.name = "MirabaseNotFoundError";
  }
}

/** 409 or 412: the request does not fit the current state, such as a failed `If-Match`. */
export class MirabaseConflictError extends MirabaseError {
  constructor(details: ErrorDetails) {
    super(details);
    this.name = "MirabaseConflictError";
  }
}

/** 410: it existed and is gone for good, such as an expired change-feed cursor (`cursor_expired`: resync from the tree). */
export class MirabaseGoneError extends MirabaseNotFoundError {
  constructor(details: ErrorDetails) {
    super(details);
    this.name = "MirabaseGoneError";
  }
}

/**
 * 412: a precondition failed, such as `If-Match` against a file that changed (`currentVersionId` is the version to
 * rebase on) or a create-only write to a path that exists. Separate from a 409 such as `job_in_flight`.
 */
export class MirabasePreconditionFailedError extends MirabaseConflictError {
  constructor(details: ErrorDetails) {
    super(details);
    this.name = "MirabasePreconditionFailedError";
  }
}

/** 429: too many requests. `limit` says which limit and `retryAfterSeconds` how long to wait. */
export class MirabaseRateLimitError extends MirabaseError {
  constructor(details: ErrorDetails) {
    super(details);
    this.name = "MirabaseRateLimitError";
  }
}

/** 500 and above: the service failed. */
export class MirabaseServerError extends MirabaseError {
  constructor(details: ErrorDetails) {
    super(details);
    this.name = "MirabaseServerError";
  }
}

const BY_STATUS: Readonly<Record<number, new (details: ErrorDetails) => MirabaseError>> = {
  400: MirabaseValidationError,
  401: MirabaseAuthenticationError,
  402: MirabasePaymentRequiredError,
  403: MirabasePermissionError,
  404: MirabaseNotFoundError,
  409: MirabaseConflictError,
  410: MirabaseGoneError,
  412: MirabasePreconditionFailedError,
  422: MirabaseValidationError,
  429: MirabaseRateLimitError,
};

/** The error a failed response is thrown as: the class follows the HTTP status. */
export function errorForStatus(details: ErrorDetails): MirabaseError {
  const Class = details.status >= 500 ? MirabaseServerError : (BY_STATUS[details.status] ?? MirabaseError);
  return new Class(details);
}

/** The request never produced a response: network failure or timeout. */
export class MirabaseConnectionError extends MirabaseError {
  constructor(message: string, operation: string | undefined, cause: unknown) {
    super({ status: 0, code: "connection_error", message, action: "wait_and_retry", retryable: true, operation });
    this.name = "MirabaseConnectionError";
    Object.defineProperty(this, "cause", { value: cause });
  }
}

/** A mistake in how the client was set up or called; nothing was sent. */
export class MirabaseConfigError extends MirabaseError {
  constructor(code: string, message: string, action: string) {
    super({ status: 0, code, message, action, retryable: false });
    this.name = "MirabaseConfigError";
  }
}

/**
 * `mb.processing.wait` and `waitAll`: a version reached a state the wait cannot end well from. `code` is
 * `processing_failed`, `processing_discarded`, `processing_superseded` or `processing_no_content` (the last only
 * without `allowNoContent`). `lastStatus` is the status that ended the wait; read `lastStatus.error` for why a version
 * failed and `lastStatus.successor_version_id` for the version that superseded it. From `waitAll`, `statuses` holds
 * the last status known for each write, in the order given, `undefined` where none was read.
 */
export class ProcessingError extends MirabaseError {
  readonly lastStatus: WriteStatus;
  readonly versionId: string;
  readonly state: WriteStatus["state"];
  readonly statuses: readonly (WriteStatus | undefined)[] | undefined;

  constructor(
    lastStatus: WriteStatus,
    statuses?: readonly (WriteStatus | undefined)[] | undefined,
    operation = "Versions_status",
  ) {
    const { state, version_id: versionId } = lastStatus;
    const reason = lastStatus.error === undefined ? "" : `: ${lastStatus.error.message}`;
    const message =
      state === "superseded"
        ? `Version ${versionId} was superseded by ${lastStatus.successor_version_id ?? "a later version"}`
        : state === "no_content"
          ? `Version ${versionId} has no content to index`
          : `Processing of version ${versionId} ended ${state}${reason}`;
    const retryable = state === "failed" ? lastStatus.retryable === true : false;
    super({
      status: 0,
      code: `processing_${state}`,
      message,
      action: retryable ? "reprocess" : undefined,
      retryable,
      operation,
    });
    this.name = "ProcessingError";
    this.lastStatus = lastStatus;
    this.versionId = versionId;
    this.state = state;
    this.statuses = statuses;
  }
}

/**
 * `mb.processing.wait` and `waitAll` ran out of time; processing continues. Code `wait_timeout`, retryable.
 * `lastStatus` is the last status read for the version still pending (the first such write for `waitAll`), or
 * `undefined` when no status could be read. From `waitAll`, `statuses` holds the last status known for each write.
 */
export class ProcessingTimeout extends MirabaseError {
  readonly lastStatus: WriteStatus | undefined;
  readonly versionId: string;
  readonly statuses: readonly (WriteStatus | undefined)[] | undefined;

  constructor(details: {
    message: string;
    versionId: string;
    lastStatus: WriteStatus | undefined;
    statuses?: readonly (WriteStatus | undefined)[] | undefined;
    operation?: string | undefined;
  }) {
    super({
      status: 0,
      code: "wait_timeout",
      message: details.message,
      action: "wait_and_retry",
      retryable: true,
      operation: details.operation ?? "Versions_status",
    });
    this.name = "ProcessingTimeout";
    this.lastStatus = details.lastStatus;
    this.versionId = details.versionId;
    this.statuses = details.statuses;
  }
}
