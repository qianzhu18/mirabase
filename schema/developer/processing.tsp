import "@typespec/http";
import "@typespec/openapi";
import "./common.tsp";
import "./entries.tsp";

using TypeSpec.Http;
using TypeSpec.OpenAPI;

namespace MirabaseDev {
  /**
   * Where the version a write produced is. `accepted`: stored and readable, not searchable yet. `searchable`: search,
   * context and answer find it. `processed`: searchable, and every step after that (relations, a summary, memory
   * distillation) has ended; nothing more happens without an outside action. `no_content`: processed,
   * but nothing in it could be searched; not an error. `failed`: processing gave up; see `error` and `retryable`.
   * `discarded`: an edit failed processing and the previous version keeps serving. `superseded`: a newer version
   * became current before this one finished; see `successor_version_id`.
   */
  union DevWriteState {
    "accepted",
    "searchable",
    "processed",
    "no_content",
    "failed",
    "discarded",
    "superseded",
  }

  /**
   * How one step after indexing ended for this version. `pending`: queued or running. `succeeded`: ended without a
   * failure, including when this version did not need the step. `failed`: the step gave up; a later successful run of
   * the same step for this version clears it. `parked`: postponed, for example until the account's distillation budget
   * renews. `skipped`: the step does not run for this version, for example because a newer write arrived while it
   * waited and the step moved to the newer version (recorded only where the deployment enables processing events).
   */
  union DevEnrichmentState {
    "pending",
    "succeeded",
    "failed",
    "parked",
    "skipped",
  }

  /** The steps that run once a version is searchable. */
  model DevWriteEnrichments {
    relations: DevEnrichmentState;
    /**
     * Always `succeeded`: the developer API runs no classification. Kept so existing clients still parse
     * the receipt; it will be removed in a future major version.
     */
    classification: DevEnrichmentState;
    summary: DevEnrichmentState;
    memory: DevEnrichmentState;
  }

  /**
   * The processing status of one version: the one a write produced, never "the latest". Write receipts carry it as
   * `status`; `GET /v2/versions/{version_id}/status` and `POST /v2/versions/batch-status` return it. It is read when
   * the response is built, also when a request with the same `Idempotency-Key` replays.
   */
  @example(#{
    entry_id: "ent_01JD2M9B2D",
    version_id: "ver_01JD2M9B2E",
    state: "searchable",
    searchable: true,
    searchable_at: utcDateTime.fromISO("2026-11-22T08:30:02Z"),
    is_current: true,
    degraded: false,
    enrichments: #{ relations: "pending", classification: "succeeded", summary: "succeeded", memory: "pending" },
    attempt: 1,
    terminal: false,
    status_url: "/v2/versions/ver_01JD2M9B2E/status",
  })
  model DevWriteStatus {
    entry_id: DevId;

    /** The version this status is about. */
    version_id: DevId;

    state: DevWriteState;

    /** True when search finds this version now: `state` is `searchable` or `processed`. */
    searchable: boolean;

    /** When the version became searchable. Absent while only the write buffer serves it. */
    searchable_at?: utcDateTime;

    /** Only on a conversation batch, or a file, text or web page distilled as document memory: where memory distillation is. */
    memory?: DevMemoryProcessing;

    /** Only when `state` is `failed` or `discarded`. */
    error?: DevProcessingFailure;

    /** True when this version is the one search serves for the Entry now. */
    is_current: boolean;

    /** True when `state` is `processed` but a step after indexing failed, was parked, or was skipped. A distillation skipped by policy (too short, nothing to distill, `memory_exclude`) does not count. Read `enrichments` and `memory` before relying on memories. */
    degraded: boolean;

    /** Once the version is searchable: how each later step ended. */
    enrichments?: DevWriteEnrichments;

    /** How many times this version has been processed: 1, plus one for each `POST /v2/entries/{entry_id}/reprocess` that retried it. */
    attempt: int32;

    /** True for `processed`, `no_content`, `failed`, `discarded` and `superseded`: the state does not change without an outside action. */
    terminal: boolean;

    /** Only when `state` is `failed`: `POST /v2/entries/{entry_id}/reprocess` can help. False when the input itself is the problem. */
    retryable?: boolean;

    /** Only when `state` is `superseded`: the version search serves instead. */
    successor_version_id?: DevId;

    /** `/v2/versions/{version_id}/status`. */
    status_url: string;
  }

  /** A version in a batch that does not exist or that you cannot see. The two are indistinguishable. */
  model DevWriteStatusNotFound {
    version_id: string;
    error: {
      code: "not_found";
    };
  }

  union DevWriteStatusResult {
    status: DevWriteStatus,
    notFound: DevWriteStatusNotFound,
  }

  model DevBatchStatusRequest {
    /** 1 to 100 version ids, such as the `version_id` of each write receipt. Repeats are answered again. */
    @minItems(1)
    @maxItems(100)
    version_ids: string[];
  }

  model DevBatchStatusResponse {
    /** One result per requested id, in the order sent. */
    data: DevWriteStatusResult[];
  }

  @tag("Processing")
  interface Versions {
    @get
    @route("/v2/versions/{version_id}/status")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("Return the processing status of one version: whether search finds it (`searchable`), whether every later step has ended (`processed`), and how. A version you cannot see returns 404 `not_found`, the same as one that does not exist. Poll it with backoff until `terminal` is true, or send `Prefer: wait` on the write. Reading it is never charged. Needs `knowledge:read`.")
    @summary("Read a version's processing status")
    status(@path version_id: DevId, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevWriteStatus; } | DevReadErrors;

    @post
    @route("/v2/versions/batch-status")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("Return the processing status of up to 100 versions in one call, one result per id in the order sent. A version you cannot see is reported as `not_found`, the same as one that does not exist. Counted as a read and never charged. Needs `knowledge:read`.")
    @summary("Read processing status in a batch")
    batchStatus(@body body: DevBatchStatusRequest, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevBatchStatusResponse; } | DevReadErrors;
  }
}
