import "@typespec/http";
import "@typespec/openapi";
import "./common.tsp";

using Http;
using OpenAPI;

namespace MirabaseDev {
  /** The client a request came from, recognized from its `User-Agent`. The header itself is not kept. */
  union DevRequestClient {
    /** The TypeScript SDK (`mirabase-node/<version>`). */
    "sdk-typescript",
    /** The Python SDK (`mirabase-python/<version>`). */
    "sdk-python",
    /** The Mirabase CLI. */
    "cli",
    /** A tool call through `/mcp`; `client_version` is the first product in the MCP client's `User-Agent`. */
    "mcp",
    /** The developer console, signed in. */
    "console",
    "curl",
    /** Another browser page. */
    "browser",
    "postman",
    /** A Python HTTP library such as `requests` or `httpx`. */
    "python",
    /** Node's built-in `fetch` or another Node HTTP library. */
    "node",
    "go",
    /** A `User-Agent` this service does not recognize. */
    "other",
    /** No `User-Agent`. */
    "unknown",
  }

  /**
   * One API request, metadata only: no request or response body, no query string, no key. Requests that were not
   * authenticated are not logged, because they belong to no account.
   */
  @example(#{
    id: "rql_7f3a91c2d4e5b6a7",
    created_at: utcDateTime.fromISO("2026-11-17T08:02:00.123456Z"),
    method: "POST",
    route: "POST /v2/retrieval/search",
    status: 200,
    duration_ms: 182,
    auth: "api_key",
    principal_id: "principal-alice",
    key_id: "key_01JD2M7Q",
    key_name: "Production",
    key_prefix: "mb_live_3f9a",
    request_id: "req_01JD2M7Q",
    trace_id: "trc_01JD2M7R",
    client: "sdk-typescript",
    client_version: "0.2.0",
  })
  model DevRequestLog {
    id: DevId;

    /** When the request arrived. */
    created_at: utcDateTime;

    method: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS";

    /** The method and route template, such as `GET /v2/spaces/:space_id/files`. Ids and paths in the URL are not kept. */
    route: string;

    status: int32;

    /** The error `code` the caller received. On a streamed answer that failed after the stream opened, the code of its `error` event (with status 200). */
    error_code?: string;

    /** From arrival to the response; for a streamed answer, to the end of the stream. */
    duration_ms: int32;

    /** How the request authenticated: an API key, the console session, or a sign-in token. */
    auth: "api_key" | "console" | "token";

    principal_id: DevId;

    /** The key that made the request. */
    key_id?: DevId;

    /** The key's name and prefix as they are now. Absent once the key is deleted. */
    key_name?: string;

    key_prefix?: string;

    /** The Space in the path, when there is one. */
    space_id?: DevId;

    /** The same as the `X-Request-Id` response header. */
    request_id: string;

    /** On retrieval calls: `trace_id` of a search, `pack_id` of a context pack or an answer. Read it with `GET /v2/retrieval/traces/{trace_id}`. */
    trace_id?: string;

    client: DevRequestClient;

    /** The client's version: for `mcp`, the version the client gave in `initialize`; otherwise from its `User-Agent`. */
    client_version?: string;

    /**
     * For `mcp`: the name the client gave in `initialize` (`clientInfo.name`), lowercased with words joined by `-`, such
     * as `claude-code`. Present when the client sends back the `Mcp-Session-Id` it was given.
     */
    client_name?: string;
  }

  model DevRequestLogPage {
    ...DevPage<DevRequestLog>;

    /** How many days requests are kept. */
    retention_days: int32;
  }

  model DevTraceCitation {
    entry_id: DevId;
    version_id: DevId;
    citation_id?: string;
    source?: string;
  }

  model DevTraceStage {
    /** The stage, such as `embed`, `lexical`, `dense`, `rerank` or `authorize`. */
    stage: string;

    status: "succeeded" | "failed" | "cancelled" | "skipped";

    /** Only for a `tenant_admin` with `knowledge:manage`. */
    duration_ms?: int32;
  }

  model DevTraceSource {
    source: string;
    budget?: int32;
    used?: int32;
    picked?: int32;
    omitted?: int32;
    why?: string;
  }

  model DevTraceCandidates {
    lexical?: int32;
    dense?: int32;
    dense_document?: int32;
    memory?: int32;
    relation?: int32;
  }

  /** Counts and decisions recorded for the retrieval. Which fields are present depends on `kind`. */
  model DevTraceSummary {
    /** Search: candidates per branch, counting only those the caller could read. `fused_count` counts the same way. Both are absent on traces recorded before readable counting. */
    candidates?: DevTraceCandidates;

    fused_count?: int32;
    ranked_count?: int32;
    final_count?: int32;
    rerank_applied?: boolean;
    partial?: boolean;
    duration_ms?: int32;

    /** Search: time spent in each stage. */
    stages?: DevTraceStage[];

    /** Context and answer: the routing decision, as `route` on the response. */
    purpose?: string;

    tier?: string;
    rules_fired?: string[];
    sources?: DevTraceSource[];
    tokens_used?: int32;
    budget_tokens?: int32;
  }

  /**
   * What a retrieval call recorded. The query text is kept for a search only, and only as long as the request log
   * (14 days by default); a context or answer trace has none.
   */
  model DevRetrievalTrace {
    id: DevId;
    kind: "search" | "context" | "answer";
    created_at: utcDateTime;
    principal_id?: DevId;

    /** The key that ran the call. Absent on traces recorded before attribution was added. */
    key_id?: DevId;

    /** The client that ran the call, as in the request log. */
    client?: DevRequestClient;

    /** For `mcp`: the client's name from `initialize`, as in the request log. */
    client_name?: string;

    client_version?: string;

    /** Search only: the query as it was sent. Absent once the retention has passed. */
    query?: string;

    /** The Entries and versions the call returned or gave the model. */
    citations: DevTraceCitation[];

    summary: DevTraceSummary;
  }

  @tag("Request logs")
  interface RequestLogs {
    @get
    @route("/v2/request-logs")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:manage")
    @doc("Recent API requests of the account, newest first: method, route, status, error code, latency, key, principal, request id, trace id and client. Metadata only. Kept for `retention_days` days (14 by default; the deployment can set 1 to 90). Requests appear within about a second. Responses with status 429 are logged once per key (or principal), route and minute; the rest are only counted. An account logs at most a set number of requests per UTC day (100,000 by default); requests past it are counted, not logged. Requires `tenant_admin`, and a key without Space or metadata restrictions. Needs `knowledge:manage`.")
    @summary("List request logs")
    list(
      ...DevPageQuery,

      /** Only responses in this class. */
      @query status_class?: "2xx" | "3xx" | "4xx" | "5xx",

      /** Only this route, as written in `route`: `POST /v2/retrieval/search`. */
      @query route?: string,

      /** Only requests made with this key. */
      @query key_id?: DevId,

      /** Only requests that returned this error code. */
      @query error_code?: string,

      /** Only requests from this client. */
      @query client?: DevRequestClient,

      /** Only requests made with this credential: `api_key` leaves out the console's own requests. */
      @query auth?: "api_key" | "console" | "token",

      /** Only requests that arrived at or after this time. */
      @query since?: utcDateTime,

      /** Only requests that arrived before this time. */
      @query until?: utcDateTime,

      /** The request with this `X-Request-Id`. */
      @query request_id?: string,

      /** The requests with this trace or pack id. */
      @query trace_id?: string,

      ...DevRequestHeaders,
    ): { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevRequestLogPage; } | DevReadErrors;

    @get
    @route("/v2/request-logs/{log_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:manage")
    @doc("One request log. 404 `not_found` once it is past the retention period. Requires `tenant_admin`, and a key without Space or metadata restrictions. Needs `knowledge:manage`.")
    @summary("Read a request log")
    get(@path log_id: DevId, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevRequestLog; } | DevReadErrors;

    @get
    @route("/v2/retrieval/traces/{trace_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("What a search, context or answer call recorded, by its `trace_id` or `pack_id`: what it returned, candidate counts, stage times and the routing decision. A search trace includes its query. Candidate counts cover only what the caller of that search could read. A `tenant_admin` with `knowledge:manage` reads every trace of the account and sees how long each stage took; anyone else reads only the traces of their own principal, without stage times, and another principal's trace is 404 `not_found`. A key with Space or metadata restrictions cannot read traces. Needs `knowledge:read`.")
    @summary("Read a retrieval trace")
    trace(@path trace_id: DevId, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevRetrievalTrace; } | DevReadErrors;
  }
}
