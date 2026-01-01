import "@typespec/http";
import "@typespec/openapi";
import "@typespec/openapi3";
import "./common.tsp";
import "./entries.tsp";

using TypeSpec.Http;
using TypeSpec.OpenAPI;

namespace MirabaseDev {
  /**
   * Where a branch is. `active`: open for writes. `merged`: written into main, and read-only. `abandoned`: closed
   * without a merge. A merged or abandoned branch is reclaimed `branch_reclaim_days` after it ends.
   */
  union DevBranchState {
    "active",
    "merged",
    "abandoned",
  }

  /**
   * A copy-on-write layer over a Space. Reads check the branch first and fall through to the latest main version, so a
   * path the branch never touched shows main as it is now, not as it was when the branch opened. Content on a branch is
   * not parsed, indexed, or turned into memories, and `search` and `context` do not see it until it is merged.
   */
  model DevBranch {
    id: DevId;
    space_id: DevId;
    /** The branch's name. While the branch is active, paths and `?branch=` take it in place of the id. */
    name: string;

    /** `abandoned` also covers a branch past `expires_at` that the sweep has not reached yet. */
    state: DevBranchState;

    /** Absent when the branch started from main. Nodes were copied: there is no parent chain. */
    parent_branch_id?: DevId;

    /** Main's change sequence when the branch opened. */
    base_change_seq: int64;

    /**
     * How many paths main changed since `base_change_seq`. Paths the branch did not touch drift with
     * main; this is how you see that. Events are kept 90 days, so the number can undercount.
     */
    main_changed_paths: int32;

    created_by: DevId;
    /** How many days each write pushes `expires_at` out by. */
    ttl_days: int32;

    /** When the branch expires. Past this time the branch is abandoned, then reclaimed. */
    expires_at: utcDateTime;

    /** When the branch was opened. */
    created_at: utcDateTime;
    /** When the branch was last changed. */
    updated_at: utcDateTime;
  }

  /**
   * `from` copies another active branch, `checkpoint_id` a checkpoint; omit both to start from main. If you send both,
   * `checkpoint_id` must be a checkpoint of the branch in `from`, otherwise it returns 404 `checkpoint_not_found`.
   */
  model DevCreateBranchRequest {
    /** The branch's name, 1 to 255 characters. */
    @minLength(1)
    @maxLength(255)
    name: string;

    /** The id of an active branch to copy. */
    from?: DevId;

    /** The id of a checkpoint to copy. */
    checkpoint_id?: DevId;

    /** How many days each write pushes `expires_at` out by, 1 to 365. Omit it for the service default. */
    @minValue(1)
    @maxValue(365)
    ttl_days?: int32;
  }

  /** Setting `ttl_days` also renews: `expires_at` becomes now plus that many days. */
  model DevUpdateBranchRequest {
    /** A new name, 1 to 255 characters. */
    @minLength(1)
    @maxLength(255)
    name?: string;

    /** 1 to 365. Setting it also renews the branch: `expires_at` becomes now plus that many days. */
    @minValue(1)
    @maxValue(365)
    ttl_days?: int32;
  }

  /**
   * Stored and returned as sent, at most 4 MiB. The keys belong to the client that wrote them, the
   * `mirabase` CLI. One rule applies: a top-level `remote_url` must not contain credentials.
   */
  model DevCheckpointGit {
    ...Record<unknown>;
  }

  /** The branch's own changes at one moment. Paths read through to main are not pinned. Listed newest first. */
  model DevCheckpoint {
    id: DevId;
    branch_id: DevId;
    /** The name it was given when it was created. */
    name: string;
    git?: DevCheckpointGit;

    /** Changed paths this checkpoint holds. */
    node_count: int32;

    created_by: DevId;
    /** When the checkpoint was taken. */
    created_at: utcDateTime;
  }

  model DevCreateCheckpointRequest {
    /** A name for the checkpoint, 1 to 255 characters. */
    @minLength(1)
    @maxLength(255)
    name: string;

    git?: DevCheckpointGit;
  }

  model DevRollbackRequest {
    /** The id of the checkpoint to roll back to. */
    checkpoint_id: DevId;
  }

  union DevBranchNodeKind {
    "dir",
    "file",
    "symlink",
  }

  union DevBranchDiffOp {
    "added",
    "modified",
    "deleted",
  }

  /** One changed path, compared with the version main had when this branch first touched it. */
  model DevBranchDiffItem {
    path: DevPath;
    /** Whether the branch added, modified, or deleted the path. */
    change: DevBranchDiffOp;
    /** What the path is on the branch: a directory, a file, or a symlink. */
    kind: DevBranchNodeKind;
    /** For a file: the size of the branch's content in bytes. */
    size?: int64;
    /** For a file: `644` or `755`. */
    mode?: "644" | "755";
    /** For a file: hex SHA-256 of the branch's content. */
    sha256?: string;
    base_version_id?: DevId;

    /** Text files only. Empty when the bytes differ only in a way line comparison cannot see. */
    unified_diff?: string;

    /** Set when a text file's diff was too large to compute. */
    diff_omitted?: "too_large";
  }

  union DevMergeConflictPolicy {
    "abort",
    "keep_main",
    "keep_branch",
  }

  /**
   * `paths` merges just those paths, directories with everything under them, and the branch stays
   * active; without it the branch ends `merged`. `on_conflict` applies to paths whose main latest is
   * no longer the version the branch started from: `abort` fails the whole merge, `keep_main` skips
   * them, `keep_branch` overwrites main. There is no content merge.
   */
  model DevMergeRequest {
    /** 1 to 1000 characters. Recorded as the message of every version the merge writes to main. */
    @minLength(1)
    @maxLength(1000)
    message: string;

    /** Merge only these paths, 1 to 1000 of them; a directory brings everything under it. Omit it to merge the whole branch. */
    @minItems(1)
    @maxItems(1000)
    paths?: DevPath[];

    /** What to do with a path main changed after the branch started from it: `abort`, `keep_main`, or `keep_branch`. */
    on_conflict?: DevMergeConflictPolicy = "abort";
  }

  union DevMergedOp {
    "create",
    "update",
    "delete",
    "mkdir",
  }

  model DevMergedPath {
    path: DevPath;
    /** What the merge did on main: `create`, `update`, `delete`, or `mkdir`. */
    `op`: DevMergedOp;
    entry_id?: DevId;
    version_id?: DevId;
  }

  union DevMergeSkipReason {
    "symlink",
    "unchanged",
    "kept_main",
  }

  model DevMergeSkipped {
    path: DevPath;
    /** `symlink`: symlinks are not merged. `unchanged`: main already has the same content. `kept_main`: main changed and `on_conflict` was `keep_main`. */
    reason: DevMergeSkipReason;
  }

  model DevMergeResult {
    branch_id: DevId;
    /** The branch's state after the merge: `merged`, or still `active` when only `paths` were merged. */
    state: "active" | "merged";

    /** Paths written to main. `merged_items` has the versions. */
    merged: DevPath[];

    /** Paths left out. `skipped_items` has the reasons. */
    skipped: DevPath[];

    /** One item per path written to main: what was done and the resulting version. */
    merged_items: DevMergedPath[];
    /** One item per path left out, with the reason. */
    skipped_items: DevMergeSkipped[];

    /**
     * With `Prefer: handling=proposal`: files the merging Agent does not own, proposed instead of written.
     * They leave the branch like merged paths. Absent when there are none.
     */
    proposed_items?: DevMergeProposed[];
  }

  model DevMergeProposed {
    path: DevPath;
    entry_id: DevId;
    proposal_id: DevId;
  }

  /** An object stored in a branch. */
  model DevBranchObject {
    branch_id: DevId;
    /** Hex SHA-256 of the object, which is also the name it is stored under. */
    sha256: string;
    /** Size in bytes. */
    size: int64;
    /** False when this branch already held the object. */
    created: boolean;
  }

  /** Result of writing a file to a branch. Its `etag` is a content hash, not a version. */
  model DevBranchFileWrite {
    branch_id: DevId;
    path: DevPath;
    /** Hex SHA-256 of the bytes written. */
    sha256: string;
    /** Size in bytes. */
    size: int64;
    /** The media type stored with the file. */
    media_type: string;

    /** `644` or `755`. */
    mode: "644" | "755";

    /** The file's ETag on the branch, with quotes. Send it in `If-Match` on the next write. */
    etag: string;

    /** The `etag` without quotes. `changes?branch=` reports this write under the same `version_id`. */
    version_id: string;

    /** True when nothing was at the path before this write, false when it replaced a file. */
    created: boolean;

    /** False when the bytes, media type, and mode are unchanged. */
    changed: boolean;
  }

  model DevBranchFileDeletion {
    branch_id: DevId;
    path: DevPath;
    /** Always true: the path is now hidden on the branch. */
    deleted: true;
  }

  /** `view=meta` on a path the branch changed. Paths read through to main return the Entry. */
  model DevBranchFileMeta {
    branch_id: DevId;
    path: DevPath;
    /** Whether the path is a file or a symlink on the branch. */
    kind: "file" | "symlink";
    /** Files only: size in bytes. */
    size?: int64;
    /** Files only: the media type the file was written with. */
    media_type?: string;
    /** Files only: `644` or `755`. */
    mode?: "644" | "755";
    /** Files only: hex SHA-256 of the content. */
    sha256?: string;
    /** Files only: send it in `If-Match` on the next write. It is a content hash, not a version. */
    etag?: string;
    /** Symlinks only: where the link points. */
    link_target?: string;
    /** When the branch last changed this path. */
    updated_at: utcDateTime;
  }

  /** `view=text` on a path the branch changed. Only text files have it: branches are not parsed. */
  model DevBranchFileText {
    branch_id: DevId;
    path: DevPath;
    /** Always `text`. */
    view: "text";
    /** The file's content as UTF-8 text. With `offset` or `max_chars`, that window of it. */
    text: string;
    /** Only when read with `offset` or `max_chars`: where `text` sits in the whole text. */
    content_window?: DevContentWindow;
  }

  /**
   * The branch's view of what changed. `source: branch` entries are compacted, one per path with the
   * latest write, so treat them as paths to re-read. `source: main` entries are main changes this
   * branch reads through. `seq` is per source.
   */
  model DevBranchChange {
    /** `branch`: a change made on this branch. `main`: a change on main that this branch reads through. */
    source: "branch" | "main";
    /** Sequence number within its `source`. */
    seq: int64;
    /** The kind of change: `create`, `update`, `move`, `delete` or `restore`. */
    `op`: DevChangeOp;
    path?: DevPath;
    /** On a `branch` change: whether the path is a directory, a file, or a symlink. */
    kind?: DevBranchNodeKind;
    entry_id?: DevId;
    version_id?: DevId;
    actor_principal_id?: DevId;
    /** When the change was made. */
    created_at: utcDateTime;
  }

  model DevBranchChangeFeed {
    /** The events of this page. */
    data: DevBranchChange[];

    /** Pass back to continue. */
    cursor: DevCursor;
    /** True when more events are ready: call again with `cursor` right away. */
    has_more: boolean;
  }

  /** `code` is `range_not_satisfiable`: the range starts past the end of the object. */
  model DevObjectRangeError {
    @statusCode _: 416;
    @header("Content-Range") contentRange: string;
    @header("Accept-Ranges") acceptRanges: "bytes";
    @body body: DevErrorResponse;
  }

  @route("/v2/spaces/{space_id}/branches")
  @tag("Branches")
  interface Branches {
    @post
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("""
      Open a branch. Needs write access to the Space and nothing more: `write_mode` applies when you merge, not here.
      Returns 409 `branch_name_taken` when an active branch already has the name, or 409 `branch_limit_reached` when the
      Space holds as many active branches as it may. A member with a `read_root` in this Space gets 403
      `outside_read_root` here and on every branch endpoint. Copying a branch or a checkpoint that holds more than
      `branch_paths` paths (`GET /v2/limits`) returns 409 `branch_too_large`. Needs `knowledge:write`.
      """)
    @summary("Open a branch")
    create(@path space_id: DevSpaceRef, @body body: DevCreateBranchRequest, ...DevWriteHeaders):
      { @statusCode _: 201; ...DevRateLimitHeaders; @body body: DevBranch; } | DevWriteErrors;

    @get
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("Branches of a Space, in every state, ordered by id. For a member limited to a `read_root`, every branch endpoint returns 403 `outside_read_root`. Needs `knowledge:read`.")
    @summary("List branches")
    list(@path space_id: DevSpaceRef, ...DevPageQuery, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevPage<DevBranch>; } | DevReadErrors;

    @get
    @route("/{branch_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("Read one branch. `main_changed_paths` is the number of paths changed on main since `base_change_seq`. Needs `knowledge:read`.")
    @summary("Read a branch")
    read(@path space_id: DevSpaceRef, @path branch_id: DevBranchRef, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevBranch; } | DevReadErrors;

    @patch
    @route("/{branch_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("Rename a branch, or renew it by setting `ttl_days`. Send at least one field. Needs `knowledge:write`.")
    @summary("Rename or renew a branch")
    update(@path space_id: DevSpaceRef, @path branch_id: DevBranchRef, @body body: DevUpdateBranchRequest, ...DevWriteHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevBranch; } | DevWriteErrors;

    @delete
    @route("/{branch_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("Abandon a branch. It stays readable for 7 days, then is reclaimed. Abandoning it again returns 200 with the branch; a merged branch returns 409 `branch_not_active`. Needs `knowledge:write`.")
    @summary("Abandon a branch")
    abandon(@path space_id: DevSpaceRef, @path branch_id: DevBranchRef, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevBranch; } | DevWriteErrors;

    @post
    @route("/{branch_id}/checkpoints")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("Save the branch's own changes under a name, so `POST .../rollback` can return to them. `git` is an opaque object kept as sent, at most 4 MiB, and a `remote_url` in it must not carry credentials (422). A branch holds at most `branch_checkpoints` checkpoints (`GET /v2/limits`); one more returns 409 `checkpoint_limit_reached`. Needs `knowledge:write`.")
    @summary("Create a checkpoint")
    createCheckpoint(
      @path space_id: DevSpaceRef,
      @path branch_id: DevBranchRef,
      @body body: DevCreateCheckpointRequest,
      ...DevWriteHeaders,
    ): { @statusCode _: 201; ...DevRateLimitHeaders; @body body: DevCheckpoint; } | DevWriteErrors;

    @get
    @route("/{branch_id}/checkpoints")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("Checkpoints of a branch, newest first. Needs `knowledge:read`.")
    @summary("List checkpoints")
    listCheckpoints(@path space_id: DevSpaceRef, @path branch_id: DevBranchRef, ...DevPageQuery, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevPage<DevCheckpoint>; } | DevReadErrors;

    @post
    @route("/{branch_id}/rollback")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("Return to a checkpoint of this branch. Later checkpoints stay, so a rollback can be undone. Older `changes` cursors for this branch then return 410 `cursor_expired`. Needs `knowledge:write`.")
    @summary("Roll back to a checkpoint")
    rollback(@path space_id: DevSpaceRef, @path branch_id: DevBranchRef, @body body: DevRollbackRequest, ...DevWriteHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevBranch; } | DevWriteErrors;

    @get
    @route("/{branch_id}/diff")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("Paths this branch changed, text files with a unified diff. `path` narrows to a file or a directory. Order is stable, not alphabetical. Needs `knowledge:read`.")
    @summary("Diff a branch")
    diff(
      @path space_id: DevSpaceRef,
      @path branch_id: DevBranchRef,
      @query path?: DevPath,
      ...DevPageQuery,
      ...DevRequestHeaders,
    ): { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevPage<DevBranchDiffItem>; } | DevReadErrors;

    @put
    @route("/{branch_id}/objects/{sha256}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("""
      Store an opaque object, at most 16 MiB. Objects hold Git bundles and overlays: they are not paths, do not appear
      in `tree` or `changes`, are not merged, parsed, or indexed, and count toward `storage_bytes`. A body that does not
      hash to `sha256` returns 422 `checksum_mismatch`. Returns 201 with `created: true` for a new object, or 200 with
      `created: false` if the branch already has it. An inactive branch returns 409 `branch_not_active`. Needs
      `knowledge:write`.
      """)
    @summary("Write a branch object")
    putObject(
      @path space_id: DevSpaceRef,
      @path branch_id: DevBranchRef,

      /** Lowercase hex SHA-256 of the body, 64 characters. The object is stored under it. */
      @path sha256: string,

      @header contentType?: string,
      @body body: bytes,
      ...DevRequestHeaders,
    ):
      | { @statusCode _: 201; ...DevRateLimitHeaders; @body body: DevBranchObject; }
      | { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevBranchObject; }
      | DevWriteErrors;

    @head
    @route("/{branch_id}/objects/{sha256}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("Check whether the branch holds an object without reading its bytes. Returns 200 with `Content-Length` when it does, or returns 404 `object_not_found` when it does not. Works on merged and abandoned branches until they are reclaimed. Needs `knowledge:read`.")
    @summary("Check a branch object")
    headObject(
      @path space_id: DevSpaceRef,
      @path branch_id: DevBranchRef,

      /** Lowercase hex SHA-256 of the object, 64 characters: the name it was stored under. */
      @path sha256: string,

      ...DevRequestHeaders,
    ):
      { @statusCode _: 200; ...DevRateLimitHeaders; @header("Content-Length") contentLength: int64; } | DevReadErrors;

    @get
    @route("/{branch_id}/objects/{sha256}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("Read the object's bytes. Supports `Range` requests. Works on merged and abandoned branches until they are reclaimed. Needs `knowledge:read`.")
    @summary("Read a branch object")
    getObject(
      @path space_id: DevSpaceRef,
      @path branch_id: DevBranchRef,

      /** Lowercase hex SHA-256 of the object, 64 characters: the name it was stored under. */
      @path sha256: string,

      /** One byte range (`bytes=0-99`, `bytes=100-`, or `bytes=-100`). Returns 206 with that slice of the object. */
      @header("Range") range?: string,

      ...DevRequestHeaders,
    ):
      | { @statusCode _: 200; ...DevRateLimitHeaders; @header contentType: "application/octet-stream"; @body body: bytes; }
      | {
        @statusCode _: 206;
        ...DevRateLimitHeaders;
        @header contentType: "application/octet-stream";
        @header("Content-Range") contentRange: string;
        @header("Accept-Ranges") acceptRanges: "bytes";
        @body body: bytes;
      }
      | DevObjectRangeError
      | DevReadErrors;

    @post
    @route("/{branch_id}/merge")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("""
      Write the branch into main, all paths or none, each as a new version with `message`. Requires `Idempotency-Key`.
      Each path counts as one write. Conflicts return 409 `merge_conflict` with `error.conflicts`. A merge over 1000
      paths returns 409 `merge_too_large`; use `paths`, or send `Prefer: respond-async` to run it as a job of up to
      10,000 paths (returns 202 with `job_id`). A job plans every path first and fails with `merge_conflict` and
      `result.conflicts` without writing anything; then it merges 200 paths at a time, so a conflict that appears midway
      stops it with the merged paths already gone from the branch: merge again for the rest. A branch has one merge job
      at a time, and while it is queued or running, any merge of that branch and any write that changes the branch's
      files (file writes, tree operations, uploads, rollback) returns 409 `merge_in_progress`; renaming the branch,
      creating checkpoints, and abandoning it still work, and abandoning stops the job. An Agent merging a file it does
      not own needs `write_mode: direct`, or the request returns 403 `proposal_required`; with
      `Prefer: handling=proposal` its changes to such files become proposals, listed in `proposed_items`, while deleting
      one still returns 403 `proposal_required` without writing anything. Symlinks do not reach main and are listed in
      `skipped`. Mode `755` is kept as the metadata key `mirabase.mode`. Needs `knowledge:write`.
      """)
    @summary("Merge a branch")
    merge(
      @path space_id: DevSpaceRef,
      @path branch_id: DevBranchRef,
      @body body: DevMergeRequest,

      /** Required here: a merge that was sent twice must not run twice. Reuse the key when you retry. */
      @header("Idempotency-Key") idempotencyKey: DevIdempotencyKey,
      ...DevRequestHeaders,
      ...DevPreferMergeHeader,
    ):
      | { @statusCode _: 200; ...DevRateLimitHeaders; ...DevPreferenceAppliedHeader; @body body: DevMergeResult; }
      | { @statusCode _: 202; ...DevRateLimitHeaders; ...DevJobAcceptedHeaders; @body body: DevJobReceipt; }
      | DevWriteErrors;
  }
}
