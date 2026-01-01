import "@typespec/http";
import "@typespec/openapi";
import "@typespec/openapi3";
import "./common.tsp";

using TypeSpec.Http;
using TypeSpec.OpenAPI;

namespace MirabaseDev {
  /** What a tool call did: read a file, edited one, ran a command, searched, or something else. */
  union DevTraceCallKind {
    "read",
    "edit",
    "run",
    "search",
    "other",
  }

  /** One tool call of a trace. Only these fields are accepted: a call carries no file contents and no tool output. */
  model DevTraceCall {
    /** The tool's name, 1 to 64 letters, digits, `_`, `.`, `:` or `-`. */
    @pattern("^[A-Za-z0-9_.:-]{1,64}$")
    tool: string;

    kind: DevTraceCallKind;

    /** `run` only, and required there: the command line, at most 1,000 characters. Secrets are redacted on arrival. */
    @minLength(1)
    @maxLength(1000)
    command?: string;

    /**
     * `read`, `edit` and `search` only: the file or directory, relative to the project root. An absolute path, `~`, a
     * drive letter, a backslash or a `..` segment returns 422.
     */
    @minLength(1)
    @maxLength(1024)
    path?: string;

    /** False when the call failed. Default true. */
    ok?: boolean;

    /** `run` only: the exit code, 0 to 255. */
    @minValue(0)
    @maxValue(255)
    exit_code?: int32;
  }

  model DevTraceVerify {
    /** The command that checked the work, such as the test suite. */
    @minLength(1)
    @maxLength(1000)
    command: string;

    @minValue(0)
    @maxValue(255)
    exit_code: int32;
  }

  /** Your own judgement of the outcome, used only when there is no `verify`. */
  model DevTraceOutcome {
    status: "succeeded" | "failed" | "partial" | "abandoned" | "unknown";
    verified_by: "human" | "agent_self" | "none";
  }

  model DevTaskTrace {
    /** What the agent was asked to do, at most 4,000 characters. Secrets are redacted on arrival. */
    @minLength(1)
    @maxLength(4000)
    prompt: string;

    /** RFC 3339 with an offset. */
    started_at: utcDateTime;

    /** RFC 3339 with an offset, not before `started_at`. Its month (UTC) names the directory of the record. */
    ended_at: utcDateTime;

    /** The client that captured the trace, such as `claude-code`: 1 to 32 lowercase letters, digits, `.`, `_` or `-`. */
    @pattern("^[a-z0-9][a-z0-9._-]{0,31}$")
    client?: string;

    /** The tool calls in the order they ran, at most 500. */
    @maxItems(500)
    tool_calls: DevTraceCall[];

    /** The verify command and its exit code. With it the outcome is decided by the exit code. */
    verify?: DevTraceVerify;

    outcome?: DevTraceOutcome;
  }

  model DevTaskTraceRequest {
    trace: DevTaskTrace;

    /** Such as `coding` or `research`: 1 to 32 lowercase letters, digits, `.`, `_` or `-`. */
    @pattern("^[a-z0-9][a-z0-9._-]{0,31}$")
    task_kind?: string;

    /** At most 10, each like `task_kind`. */
    @maxItems(10)
    tags?: string[];

    /** Where the project's root is in the Space, default `/`. Touched paths are looked up under it. */
    project_root?: DevPath;
  }

  model DevTaskOutcome {
    /** `succeeded` or `failed` from `verify`'s exit code; otherwise `trace.outcome`, or `unknown`. */
    status: "succeeded" | "failed" | "partial" | "abandoned" | "unknown";

    /** `test` when `verify` decided it. */
    verified_by: "test" | "human" | "agent_self" | "none";
  }

  model DevTaskRecord {
    /** `task_` and 24 hex digits. With an `Idempotency-Key` it is derived from the key. */
    task_id: string;

    /**
     * The record's file: `/.mirabase/tasks/<yyyy-mm>/<task_id>.md`, or
     * `<root>/.mirabase/tasks/<yyyy-mm>/<task_id>.md` when you have a `write_root` (or only a `read_root`) in the Space.
     */
    path: DevPath;

    entry_id: DevId;

    /** The version that holds the record. It is the `ETag`, without the quotes. */
    version_id: DevId;

    /** Steps kept after dead ends were removed. */
    steps: int32;

    /** Tool calls removed as dead ends: failed, reverted, repeated, or reads after the verify run. */
    dead_ends_removed: int32;

    /** Distinct files on the kept path. */
    files_touched: int32;

    /** Of those, the ones matched to a Space file you can read, recorded with its `entry_id` and `version_id`. */
    files_resolved: int32;

    /** Secrets redacted from the prompt, commands and paths. */
    secrets_redacted: int32;

    outcome: DevTaskOutcome;
  }

  @tag("Tasks")
  interface Tasks {
    @post
    @route("/v2/spaces/{space_id}/tasks")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @extension("x-mirabase-feature", "experience")
    @doc("""
      Record how a task was done, from a structured trace. The steps are derived without a model and the same trace
      always gives the same steps: failed calls, edits that a later `git checkout --`, `git restore` or `rm` reverted, and
      earlier runs of a command that ran again later are removed as dead ends, and reads after the verify run are dropped.
      Each step has preconditions (files that must exist, files written before it) and postconditions (files written, the
      exit code). The record is written as `/.mirabase/tasks/<yyyy-mm>/<task_id>.md`, an ordinary versioned file: read,
      list, diff, trash and purge it with the file endpoints. A member with a `write_root` (or only a `read_root`) in the
      Space gets the record inside that directory, at `<root>/.mirabase/tasks/<yyyy-mm>/<task_id>.md`; `path` in the
      response is where it is. Who can read a record follows from its path, as for any file. Files below a
      `.mirabase/tasks/` directory are not used as knowledge by `POST /v2/retrieval/context` and are not distilled into
      memories; search still finds them. Touched files are matched to the Space file under `project_root` and recorded
      with their version when you can read them. Only the fields of the request are accepted (anything else is 422);
      never send file contents or tool output. Secrets in the prompt, commands and paths are redacted before anything is
      stored. The write follows the rules of `PUT /v2/spaces/{space_id}/files` at that path, including `write_root`
      (403 `outside_write_root`), quotas and 409 `space_busy`; a key with a `metadata_scope` gets 403
      `scoped_key_route_unavailable`. A record is at most 262,144 bytes (413 `payload_too_large`: send fewer or shorter
      tool calls). A key writes at most 200 records an hour; beyond that, 429 `rate_limited` with `limit: task_records`
      and `Retry-After`. With `Idempotency-Key`, a retry returns the same record. Needs `knowledge:write`. Only on
      deployments with task records enabled; elsewhere 404.
      """)
    @summary("Record a task from a trace")
    recordTask(@path space_id: DevSpaceRef, @body body: DevTaskTraceRequest, ...DevWriteHeaders):
      | {
        @statusCode _: 201;
        ...DevRateLimitHeaders;

        /** The version that holds the record. */
        @header("ETag") etag: string;

        @body body: DevTaskRecord;
      }
      | DevWriteErrors;
  }
}
