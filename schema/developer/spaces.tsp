import "@typespec/http";
import "@typespec/openapi";
import "./common.tsp";

using TypeSpec.Http;
using TypeSpec.OpenAPI;

namespace MirabaseDev {
  /** Entries of a Space by where their latest version is. Each Entry is counted once. */
  model DevSpaceProcessingCounts {
    /** Stored; no step has started. */
    queued: int32;
    /** Text extraction or indexing has started. */
    processing: int32;
    /** Search finds them; enrichment (relations, summary, memories) is still running. */
    searchable: int32;
    /** Every step has finished. */
    ready: int32;
    /** Processing gave up. `GET /v2/entries/{id}/processing` says why. */
    failed: int32;
  }

  /** Entries that are not ready yet, by step. `enriching` equals `counts.searchable`. */
  model DevSpaceProcessingStages {
    queued: int32;
    extracting: int32;
    indexing: int32;
    enriching: int32;
  }

  /** Memory extraction of a Space: a separate lane that starts once an Entry is searchable. */
  model DevSpaceMemoryProgress {
    /** Entries whose memory extraction is queued or running. They are already counted as searchable or processing. */
    pending: int32;

    /** Upper bound in seconds for the pending extractions, from the account's hourly memory-extraction rate. Absent when nothing is pending. */
    eta_seconds?: int32;

    /**
     * Whether files written by path are distilled into memories on this deployment. `index_only`: files are indexed and
     * searchable, and memories come from conversations and ingested text. `distill`: files are distilled too.
     */
    files: "index_only" | "distill";
  }

  /** Processing progress of a Space. */
  @example(#{
    space_id: "col_01JD2M7QK3",
    counts: #{ queued: 48, processing: 4, searchable: 60, ready: 8, failed: 0 },
    stages: #{ queued: 48, extracting: 1, indexing: 3, enriching: 60 },
    searchable_per_minute: 42.5,
    eta_seconds: 74,
    oldest_queued_seconds: 21,
    waiting_for_capacity: true,
    queue_position: 0,
    memory: #{ pending: 60, eta_seconds: 90, files: "index_only" },
    as_of: utcDateTime.fromISO("2026-11-17T08:00:00Z"),
  })
  model DevSpaceProcessing {
    space_id: DevId;
    counts: DevSpaceProcessingCounts;
    stages: DevSpaceProcessingStages;

    /** Entries per minute that became searchable over the last five minutes. Absent when none did. */
    searchable_per_minute?: float64;

    /** Estimated seconds until every queued and processing Entry is searchable, from that rate. Absent without a rate or when nothing is pending. */
    eta_seconds?: int32;

    /** Seconds the longest-waiting due step in this Space has been queued. Absent when nothing waits. */
    oldest_queued_seconds?: int32;

    /** True when steps of this Space are due and wait for a free worker. Work from different Spaces and accounts takes turns. */
    waiting_for_capacity: boolean;

    /** Due steps of this account, in other Spaces, that start before this Space's next one. Absent when nothing waits, and for a key limited to some Spaces. */
    queue_position?: int32;

    /** Memory extraction, reported apart: an Entry waiting only for it is searchable, not processing. */
    memory: DevSpaceMemoryProgress;

    /** When the numbers were read. */
    as_of: utcDateTime;
  }

  /**
   * A Space keeps one end user's or one project's files, Entries, and memories apart from the rest of the account.
   * The view also reports the caller's own role in it and the caller's read and write roots.
   */
  @example(#{
    id: "col_01JD2M7QK3",
    name: "Ada Lovelace",
    external_id: "user-42",
    is_default: false,
    access_role: "owner",
    created_at: utcDateTime.fromISO("2026-11-17T08:00:00Z"),
    updated_at: utcDateTime.fromISO("2026-11-17T08:00:00Z"),
  })
  model DevSpace {
    /**
     * Starts with `col_`. `default` is accepted wherever a Space id goes in a path or a query, and in the `space_id`
     * and `space_ids` request fields that say so.
     */
    id: DevId;

    /** The Space's name. */
    name: string;

    /** A note about what the Space is for. */
    description?: string;

    /**
     * Your own id for this Space, such as your user id, when you set one. Unique among the account's Spaces;
     * `GET /v2/spaces?external_id=` finds the Space by it.
     */
    external_id?: string;

    /** True on the Space that `default` resolves to for you. */
    is_default: boolean;

    /** Your role in this Space: `owner`, `editor`, or `viewer`. */
    access_role: DevSpaceRole;

    /**
     * Your own read root in this Space, as its path at the moment of reading. Absent when you can read the whole
     * Space. Start `tree` here: everything outside it answers as if it did not exist.
     */
    read_root?: DevPath;

    /** Your own write root in this Space, as its path at the moment of reading. Absent when your writes are not limited. */
    write_root?: DevPath;

    /** When the Space was created. */
    created_at: utcDateTime;

    /** When its name, description, or `external_id` last changed. */
    updated_at: utcDateTime;
  }

  /** Used only when the Space is created; an existing Space is returned as it is. */
  @example(#{ name: "Ada Lovelace" })
  model DevEnsureSpaceRequest {
    /** Name for a new Space. Defaults to the `external_id`. */
    @minLength(1)
    @maxLength(512)
    name?: string;

    /** Description for a new Space. */
    @minLength(1)
    @maxLength(4096)
    description?: string;
  }

  @example(#{ name: "Ada Lovelace", external_id: "user-42" })
  model DevCreateSpaceRequest {
    /** The Space's name, 1 to 512 characters. */
    @minLength(1)
    @maxLength(512)
    name: string;

    /** What the Space is for, 1 to 4096 characters. */
    @minLength(1)
    @maxLength(4096)
    description?: string;

    /**
     * Your own id for this Space, 1 to 256 characters, such as the id of the end user whose data it keeps. Find the
     * Space later with `GET /v2/spaces?external_id=` or the path `ext:<external_id>` instead of storing its Mirabase
     * id. It is unique among the account's Spaces: one already in use returns 409 `space_external_id_taken`
     * (`field: external_id`). Deleting the Space frees it.
     */
    @minLength(1)
    @maxLength(256)
    external_id?: string;
  }

  /** The receipt of a deleted Space. Its content is erased in the background. */
  model DevSpaceDeletion {
    /** The Space that was deleted. */
    space_id: DevId;

    /** Always true: the Space is gone from every read. */
    deleted: true;

    /** How many Entries the Space held, trashed ones included. They are being erased. */
    entries: int32;
  }

  /** At least one field is required. `null` clears the description or the `external_id`. */
  model DevUpdateSpaceRequest {
    /** A new name, 1 to 512 characters. */
    @minLength(1)
    @maxLength(512)
    name?: string;

    /** A new description, or `null` to clear it. */
    @minLength(1)
    @maxLength(4096)
    description?: string | null;

    /**
     * A new `external_id`, 1 to 256 characters, or `null` to clear it. A value already in use returns 409
     * `space_external_id_taken`.
     */
    @minLength(1)
    @maxLength(256)
    external_id?: string | null;
  }

  /** Only applies to Agents, and only to files they do not own. The Space owner is always `direct`. */
  union DevWriteMode {
    "proposal",
    "direct",
  }

  model DevSpaceMember {
    principal_id: DevId;
    /** `owner`, `editor`, or `viewer`. */
    role: DevSpaceRole;
    write_mode: DevWriteMode;

    /**
     * The directory this member can write under, as its path at the moment of reading. Absent when the member
     * can write anywhere its role allows. It follows the directory through renames and moves.
     */
    write_root?: DevPath;

    /**
     * The directory this member can read under, as its path at the moment of reading. Absent when the member can
     * read the whole Space. When the caller has a `read_root` itself, another member's roots are only shown if they
     * are inside the caller's `read_root`.
     */
    read_root?: DevPath;
  }

  model DevSetSpaceMemberRequest {
    /** `editor` can write; `viewer` can only read. Ownership cannot be granted here. */
    role: "editor" | "viewer";

    /** Defaults to `proposal` for a new member; otherwise the current value stays. */
    write_mode?: DevWriteMode;

    /**
     * Limit this member's writes to the subtree under an existing directory. It only narrows: role, capabilities, and
     * API key bounds still apply, reads are unchanged, and the directory itself cannot be renamed, moved, or deleted by
     * the member. Absent keeps the current value; `null` or `/` removes the limit. A missing directory returns 404
     * `not_found` and a file returns 409 `not_a_directory`, both with `field: write_root`. Writes outside it return 403
     * `outside_write_root`, as do writes to Entries without a path, except the member's own Agent memory.
     */
    @minLength(1)
    @maxLength(8192)
    write_root?: string | null;

    /**
     * Limit what this member can read to an existing directory and everything under it. It only narrows: role,
     * capabilities, and API key bounds still apply. Absent keeps the current value; `null` or `/` removes the limit. A
     * missing directory returns 404 `not_found` and a file returns 409 `not_a_directory`, both with `field: read_root`.
     * Outside it, reads return 404 as if nothing were there, Entries without a path are outside it except the member's
     * own Agent memory, and branches in this Space return 403 `outside_read_root`. Without a `write_root` the member
     * writes under its `read_root`; a `write_root` must be the `read_root` or below it, or the request returns 422
     * `write_root_outside_read_root` (`field: write_root`), including when a new `read_root` leaves the current
     * `write_root` outside.
     */
    @minLength(1)
    @maxLength(8192)
    read_root?: string | null;
  }

  @route("/v2/spaces")
  @tag("Spaces")
  interface Spaces {
    @get
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("Spaces the caller can see, ordered by id, descending. Needs `knowledge:read`. Each Space includes the caller's own `write_root` and `read_root` when they are set. With `external_id` the page holds the one Space with that id, or nothing when there is none or the caller cannot see it.")
    @summary("List Spaces")
    list(
      ...DevPageQuery,

      /** Only the Space with this `external_id` (your own id for it): zero or one result. */
      @query @minLength(1) @maxLength(256) external_id?: string,

      ...DevRequestHeaders,
    ):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevPage<DevSpace>; } | DevReadErrors;

    @post
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:manage")
    @doc("Create a Space. An account holds at most `tenant_spaces` Spaces (`GET /v2/limits`); exceeding the limit returns 409 `tenant_limit_reached`, and deleting a Space frees its slot. Use one Space per end user or per project to keep their data apart. Needs `knowledge:manage`.")
    @summary("Create a Space")
    create(@body body: DevCreateSpaceRequest, ...DevWriteHeaders):
      { @statusCode _: 201; ...DevRateLimitHeaders; @body body: DevSpace; } | DevWriteErrors;

    @get
    @route("/{space_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("Read one Space. Returns 404 `not_found` if the Space does not exist or the caller cannot see it. Needs `knowledge:read`.")
    @summary("Read a Space")
    read(@path space_id: DevSpaceRef, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevSpace; } | DevReadErrors;

    @patch
    @route("/{space_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:manage")
    @doc("Change a Space's name, description, or `external_id`; send at least one, and pass `null` to clear `description` or `external_id`. An `external_id` already in use returns 409 `space_external_id_taken`. Needs `knowledge:manage`. The change is written to the audit log.")
    @summary("Update a Space")
    update(@path space_id: DevSpaceRef, @body body: DevUpdateSpaceRequest, ...DevWriteHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevSpace; } | DevWriteErrors;

    @put
    @route("/{space_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "varies")
    @doc("""
      Return the Space that carries your own id for it, creating it when there is none. The path must be
      `ext:<external_id>`, such as `PUT /v2/spaces/ext:user-42`; any other value returns 422. One call before the first
      write for a new end user is enough: there is no need to create, catch 409, and look up.

      When a Space you can see has that `external_id`, returns 200 with the Space and ignores the request body; this
      requires `knowledge:read`. When none has it, creates the Space and returns 201; this requires `knowledge:manage`
      and counts toward `tenant_spaces`, like `POST /v2/spaces`. Two concurrent calls create one Space and both receive
      it. If a Space you cannot see holds the id, returns 409 `space_external_id_taken`. The body is optional. Sending
      the request again is safe.
      """)
    @summary("Get or create a Space by external id")
    ensure(
      /** Must be `ext:<external_id>`, such as `ext:user-42`; any other value returns 422 `validation_error`. */
      @path space_id: DevSpaceRef,

      @body body?: DevEnsureSpaceRequest,
      ...DevRequestHeaders,
    ):
      | { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevSpace; }
      | { @statusCode _: 201; ...DevRateLimitHeaders; @body body: DevSpace; }
      | DevWriteErrors;

    @delete
    @route("/{space_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:manage")
    @doc("""
      Delete a Space and everything in it: files with all their versions, ingested Entries, memories, branches,
      snapshots, webhooks, and memberships. It cannot be undone. Only the Space owner can, with `knowledge:manage`.

      The Space is removed immediately: it disappears from every read, stops counting toward `tenant_spaces`, and its
      storage is deducted from the account's total. The content itself is erased in the background, each Entry in the
      same way as `POST /v2/entries/{id}/purge`; `entries` reports how many Entries were in the Space.

      Deleting the default Space returns 409 `default_space_protected`. While a job (a tree job, an export, an import,
      or a merge) is queued or running in the Space, the request returns 409 `job_in_flight` with its `job_id`; wait for
      the job to finish. With `Idempotency-Key`, repeating the request returns the first response; without it, a second
      delete returns 404 `not_found`.
      """)
    @summary("Delete a Space")
    delete(@path space_id: DevSpaceRef, ...DevWriteHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevSpaceDeletion; } | DevWriteErrors;

    @get
    @route("/{space_id}/processing")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("""
      Processing progress of a Space: how many Entries are queued, being processed, searchable, ready and failed, the
      rate at which they become searchable, and an estimate of when the rest will be. Poll this during a bulk import
      instead of reading every Entry. Counts only Entries the caller can see. Needs `knowledge:read`.
      """)
    @summary("Read processing progress")
    processing(@path space_id: DevSpaceRef, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevSpaceProcessing; } | DevReadErrors;

    @get
    @route("/{space_id}/members")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("Members of a Space with their role, `write_mode`, `write_root`, and `read_root`, ordered by principal id. Needs `knowledge:read` and a Space the caller can see. A caller limited to a `read_root` does not see other members' roots that lie outside it.")
    @summary("List members")
    listMembers(@path space_id: DevSpaceRef, ...DevPageQuery, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevPage<DevSpaceMember>; } | DevReadErrors;

    @put
    @route("/{space_id}/members/{principal_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:manage")
    @doc("Grant a Space role, write mode, write root, and read root. Only the Space owner can set members; changing the owner's own membership returns 409 `owner_membership_immutable`. Needs `knowledge:manage`.")
    @summary("Set a member")
    setMember(
      @path space_id: DevSpaceRef,
      @path principal_id: DevId,
      @body body: DevSetSpaceMemberRequest,
      ...DevWriteHeaders,
    ): { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevSpaceMember; } | DevWriteErrors;

    @delete
    @route("/{space_id}/members/{principal_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:manage")
    @doc("Remove a member. Only the Space owner can remove a member. Removing a principal who is not a member returns 404 `not_found`. The owner's own membership cannot be removed: that returns 409 `owner_membership_immutable`. Needs `knowledge:manage`.")
    @summary("Remove a member")
    removeMember(@path space_id: DevSpaceRef, @path principal_id: DevId, ...DevRequestHeaders):
      { @statusCode _: 204; ...DevRateLimitHeaders; } | DevWriteErrors;
  }
}
