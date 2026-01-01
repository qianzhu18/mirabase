"""Python SDK for the Mirabase Developer API (``/v2``).

    from mirabase import Mirabase

    mb = Mirabase()  # MIRABASE_API_KEY
    mb.files.write("/notes/plan.md", "# Plan")
    for node in mb.tree("/notes"):
        print(node["path"])
"""

from ._async import AsyncAnswerStream, AsyncMirabase
from ._changes import ChangeStream
from ._client import Mirabase
from ._errors import (
    MirabaseAuthenticationError,
    MirabaseConfigError,
    MirabaseConflictError,
    MirabaseConnectionError,
    MirabaseError,
    MirabaseGoneError,
    MirabaseNotFoundError,
    MirabasePaymentRequiredError,
    MirabasePermissionError,
    MirabasePreconditionFailedError,
    MirabaseRateLimitError,
    MirabaseServerError,
    MirabaseValidationError,
    PAYMENT_REQUIRED_CODES,
    ProcessingError,
    ProcessingTimeout,
)
from ._files import MAX_PUT_BYTES, FileContent, FileStat
from ._generated import types
from ._http import DEFAULT_BASE_URL, Paginator, RawResponse, RequestOptions
from ._knowledge import SearchHits, SearchMemories
from ._processing import AsyncProcessing, Processing
from ._llm import AutoMemory, MemoryCall, MemoryHandle, auto_memory, wrap_anthropic, wrap_openai
from ._simple import RecallCitation, Recalled, Remembered
from ._meta import RateLimitInfo, ResponseMeta, TokenUsage, response_meta
from ._stream import AnswerStream
from ._version import __version__
from ._webhooks import parse_billing_alert, parse_webhook, verify_standard_webhook, verify_webhook_signature

__all__ = [
    "DEFAULT_BASE_URL",
    "MAX_PUT_BYTES",
    "AnswerStream",
    "AsyncAnswerStream",
    "AsyncMirabase",
    "AsyncProcessing",
    "AutoMemory",
    "ChangeStream",
    "FileContent",
    "FileStat",
    "MemoryCall",
    "MemoryHandle",
    "Mirabase",
    "MirabaseAuthenticationError",
    "MirabaseConfigError",
    "MirabaseConflictError",
    "MirabaseConnectionError",
    "MirabaseError",
    "MirabaseGoneError",
    "MirabaseNotFoundError",
    "MirabasePaymentRequiredError",
    "MirabasePermissionError",
    "MirabasePreconditionFailedError",
    "MirabaseRateLimitError",
    "MirabaseServerError",
    "MirabaseValidationError",
    "PAYMENT_REQUIRED_CODES",
    "Paginator",
    "Processing",
    "ProcessingError",
    "ProcessingTimeout",
    "RateLimitInfo",
    "RawResponse",
    "RecallCitation",
    "Recalled",
    "Remembered",
    "RequestOptions",
    "ResponseMeta",
    "TokenUsage",
    "SearchHits",
    "SearchMemories",
    "__version__",
    "auto_memory",
    "parse_webhook",
    "response_meta",
    "types",
    "verify_webhook_signature",
    "verify_standard_webhook",
    "parse_billing_alert",
    "wrap_anthropic",
    "wrap_openai",
]
