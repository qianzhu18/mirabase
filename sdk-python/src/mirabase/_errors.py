from __future__ import annotations

from typing import TYPE_CHECKING, Any, Sequence

if TYPE_CHECKING:
    from ._generated.types import WriteStatus


class MirabaseError(Exception):
    """Every failure from the API. Branch on ``code`` or ``action``; ``message`` may change.

    A failed request raises the subclass that matches its HTTP status (``MirabaseNotFoundError`` for 404 and
    so on), so ``except`` can pick a class of failure; any other status is a plain ``MirabaseError``.

    On a deployment that requires account approval, every call answers 403
    ``account_pending_approval`` (``action`` ``wait_for_approval``) until the account is approved,
    and 403 ``account_rejected`` after a rejection. Neither is retried.
    """

    def __init__(
        self,
        *,
        status: int,
        code: str,
        message: str,
        action: str | None = None,
        doc_url: str | None = None,
        request_id: str | None = None,
        retryable: bool | None = None,
        field: str | None = None,
        current_version_id: str | None = None,
        job_id: str | None = None,
        conflicts: list[dict[str, Any]] | None = None,
        retry_after_seconds: float | None = None,
        operation: str | None = None,
        not_live: bool = False,
        type: str | None = None,
        limit: str | None = None,
        quota: str | None = None,
        errors: list[dict[str, Any]] | None = None,
        body: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.action = action
        self.doc_url = doc_url
        self.request_id = request_id
        self.retryable = retryable
        self.field = field
        self.current_version_id = current_version_id
        self.job_id = job_id
        self.conflicts = conflicts
        self.retry_after_seconds = retry_after_seconds
        self.operation = operation
        self.not_live = not_live
        # The broad class of the failure: ``invalid_request``, ``authentication``, ``permission``, ``not_found``,
        # ``conflict``, ``rate_limit`` or ``server``.
        self.type = type
        # On a 429, which limit was hit: ``request_rate``, ``concurrency`` or ``task_records``.
        self.limit = limit
        # On 429 ``quota_exceeded``, which stored quota is used up: ``writes``, ``storage_bytes``, ``model_tokens`` or
        # ``model_spend_micro_usd``.
        self.quota = quota
        # On a 422, every field that failed, each ``{field, code, message}``.
        self.errors = errors
        # The response body as parsed JSON, when it was a JSON object.
        self.body = body

    def __str__(self) -> str:
        """What a log line needs: the service's sentence, then the code, the HTTP status, the offending
        field and the request id. Local errors (nothing sent, or no response) are just their message."""
        if self.status <= 0:
            return self.message
        parts = [self.code, f"HTTP {self.status}"]
        if self.field:
            parts.append(f"field {self.field}")
        if self.request_id:
            parts.append(f"request {self.request_id}")
        return f"{self.message} [{', '.join(parts)}]"


class MirabaseConnectionError(MirabaseError):
    """The request never produced a response: network failure or timeout."""

    def __init__(self, message: str, operation: str | None) -> None:
        super().__init__(
            status=0,
            code="connection_error",
            message=message,
            action="wait_and_retry",
            retryable=True,
            operation=operation,
        )


class MirabaseConfigError(MirabaseError):
    """A mistake in how the client was set up or called; nothing was sent."""

    def __init__(self, code: str, message: str, action: str) -> None:
        super().__init__(status=0, code=code, message=message, action=action, retryable=False)


class MirabaseAuthenticationError(MirabaseError):
    """401: the key is missing, wrong, expired or revoked."""


# The ``code`` of every 402 the API sends, on deployments that sell prepaid tokens.
PAYMENT_REQUIRED_CODES = ("balance_insufficient", "key_token_limit_reached", "budget_exceeded")


class MirabasePaymentRequiredError(MirabaseError):
    """402, on deployments that sell prepaid tokens: ``balance_insufficient`` (the balance cannot pay for this;
    ``action`` is ``top_up_balance``), ``key_token_limit_reached`` (this key's token limit) or ``budget_exceeded`` (the
    account's monthly budget; ``action`` is ``raise_budget``). Reads of existing data keep working. Never retried: it
    does not change until someone acts in the console."""


class MirabasePermissionError(MirabaseError):
    """403: the key is valid but may not do this."""


class MirabaseNotFoundError(MirabaseError):
    """404 or 410: no such thing, or none the caller can see."""


class MirabaseConflictError(MirabaseError):
    """409 or 412: the request does not fit the current state, such as a failed ``If-Match``."""


class MirabaseGoneError(MirabaseNotFoundError):
    """410: it existed and is gone for good, such as an expired change-feed cursor (``cursor_expired``: resync from
    the tree)."""


class MirabasePreconditionFailedError(MirabaseConflictError):
    """412: a precondition failed, such as ``If-Match`` against a file that changed (``current_version_id`` is the
    version to rebase on) or a create-only write to a path that exists. Separate from a 409 such as ``job_in_flight``."""


class MirabaseValidationError(MirabaseError):
    """400 or 422: the request is malformed. ``field`` names the first problem and ``errors`` lists all."""


class MirabaseRateLimitError(MirabaseError):
    """429: too many requests. ``limit`` says which limit and ``retry_after_seconds`` how long to wait."""


class MirabaseServerError(MirabaseError):
    """500 and above: the service failed."""


_BY_STATUS: dict[int, type[MirabaseError]] = {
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
}


def error_class(status: int) -> type[MirabaseError]:
    """The class an HTTP status is raised as."""
    if status >= 500:
        return MirabaseServerError
    return _BY_STATUS.get(status, MirabaseError)


class ProcessingError(MirabaseError):
    """``processing.wait`` and ``wait_all``: a version reached a state the wait cannot end well from.

    ``code`` is ``processing_failed``, ``processing_discarded``, ``processing_superseded`` or
    ``processing_no_content`` (the last only without ``allow_no_content=True``). ``last_status`` is the status that
    ended the wait: read ``last_status["error"]`` for why a version failed and ``last_status["successor_version_id"]``
    for the version that superseded it. From ``wait_all``, ``statuses`` holds the last status known for each write,
    in the order given, ``None`` where none was read."""

    def __init__(
        self,
        last_status: WriteStatus,
        *,
        statuses: Sequence[WriteStatus | None] | None = None,
        operation: str = "Versions_status",
    ) -> None:
        state = str(last_status["state"])
        version_id = last_status["version_id"]
        if state == "superseded":
            message = f"Version {version_id} was superseded by {last_status.get('successor_version_id') or 'a later version'}"
        elif state == "no_content":
            message = f"Version {version_id} has no content to index"
        else:
            failure = last_status.get("error")
            reason = f": {failure['message']}" if failure is not None else ""
            message = f"Processing of version {version_id} ended {state}{reason}"
        retryable = state == "failed" and last_status.get("retryable") is True
        super().__init__(
            status=0,
            code=f"processing_{state}",
            message=message,
            action="reprocess" if retryable else None,
            retryable=retryable,
            operation=operation,
        )
        self.last_status = last_status
        self.version_id = version_id
        self.state = state
        self.statuses = list(statuses) if statuses is not None else None


class ProcessingTimeout(MirabaseError):
    """``processing.wait`` and ``wait_all`` ran out of time; processing continues. Code ``wait_timeout``, retryable.

    ``last_status`` is the last status read for the version still pending (the first such write for ``wait_all``), or
    ``None`` when no status could be read. From ``wait_all``, ``statuses`` holds the last status known for each
    write."""

    def __init__(
        self,
        message: str,
        *,
        version_id: str,
        last_status: WriteStatus | None,
        statuses: Sequence[WriteStatus | None] | None = None,
        operation: str = "Versions_status",
    ) -> None:
        super().__init__(
            status=0,
            code="wait_timeout",
            message=message,
            action="wait_and_retry",
            retryable=True,
            operation=operation,
        )
        self.last_status = last_status
        self.version_id = version_id
        self.statuses = list(statuses) if statuses is not None else None
