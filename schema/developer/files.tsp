import "@typespec/http";
import "@typespec/openapi";
import "@typespec/openapi3";
import "./common.tsp";
import "./entries.tsp";
import "./branches.tsp";
import "./proposals.tsp";

using TypeSpec.Http;
using TypeSpec.OpenAPI;

namespace MirabaseDev {
  /**
   * Which form of a file to read. `raw`: the original bytes, with `Range` support. `meta`: the Entry as JSON
   * (`DevEntry`). `text`: the text extracted from the file. `table`: the rows of a spreadsheet. `recognized`: text
   * recognized from an image or a recording. `text`, `table`, and `recognized` return a `DevEntryContent`.
   */
  union DevFileView {
    "raw",
    "meta",
    "text",
    "table",
    "recognized",
  }

  /**
   * `ETag` is the version id in quotes. Send it back in `If-Match`. `/.mirabase/memory/MEMORY.md` (and, with
   * memory dreaming, `/.mirabase/memory/RECENT.md`) is generated, so its `ETag` is a content hash and the
   * `Mirabase-*` headers are absent. On a path a branch changed, `ETag` is `"sha256:<hex>"` of the bytes on the
   * branch, and the Entry, version, and knowledge-state headers are absent.
   */
  model DevFileReadHeaders {
    ...DevRateLimitHeaders;
    @header("ETag") etag: string;
    @header("Mirabase-Entry-Id") entryId?: DevId;
    @header("Mirabase-Version-Id") versionId?: DevId;
    @header("Mirabase-Knowledge-State") knowledgeState?: DevKnowledgeState;

    /** When the content last changed, as an HTTP date. Only when the latest version is served. */
    @header("Last-Modified") lastModified?: string;
  }

  // Headers that only reads by path send (`GET` and `HEAD files`). An alias, not a model: a header-only model is
  // emitted as an empty schema.
  alias DevFilePathReadHeaders = {
    /** With `snapshot`: the id of the snapshot the file was read from. */
    @header("Mirabase-Snapshot-Id") snapshotId?: DevId;

    /** With `as_of`: the moment the file was read at, in UTC. */
    @header("Mirabase-As-Of") asOf?: utcDateTime;

    /** With `branch`: the id of the branch the read went through. */
    @header("Mirabase-Branch-Id") branchId?: DevId;

    /**
     * With `snapshot` or `as_of`, and with `branch` on a path the branch did not change: the path of the file that was
     * served, percent-encoded.
     */
    @header("Mirabase-Path") servedPath?: string;

    /** With `branch`, on a file the branch changed: hex SHA-256 of its bytes on the branch. */
    @header("Mirabase-Sha256") branchSha256?: string;

    /** With `branch`, on a path the branch changed: its mode, `644` or `755`. */
    @header("Mirabase-Mode") branchMode?: "644" | "755";
  };

  /** `/.mirabase/memory/MEMORY.md` is generated, and so is `RECENT.md` with memory dreaming. `code` is `virtual_file`. */
  model DevVirtualFileError {
    @statusCode _: 405;
    @header("Allow") allow: string;
    @body body: DevErrorResponse;
  }

  model DevFilePutHeaders {
    ...DevWriteHeaders;
    ...DevFileIfMatchHeader;
    ...DevPreferWaitHeader;

    /** `*` creates only; an existing file fails with 412 `precondition_failed`. */
    @header("If-None-Match") ifNoneMatch?: string;
  }

  model DevFilePatchHeaders {
    ...DevWriteHeaders;
    ...DevFileIfMatchHeader;
    ...DevPreferWaitHeader;
  }

  model DevFileDeleteHeaders {
    ...DevRequestHeaders;
    ...DevFileIfMatchHeader;
  }

  /**
   * A committed, readable write. `knowledge.state` reports indexing progress: text up to 64 KiB is
   * `searchable` at once, everything else is `readable` until it is `indexed`. If processing a replaced
   * file's new version fails for good, the path falls back to the last version that worked and
   * `changes` reports it. The failed version stays listed in `versions`, with status `discarded`:
   * its bytes are readable with `version=` and `revert` brings it back.
   */
  model DevFileWrite {
    /** The Entry as it is after the write. */
    entry: DevEntry;

    /** The version that now holds the content. It is the `ETag`, without the quotes. */
    version_id: DevId;

    /** The version this write replaced. Absent on a new file and when no version was created. */
    previous_version_id?: DevId;

    /** False when the content was unchanged, so no version was created. */
    version_created: boolean;

    /**
     * The processing status of `version_id`, read when this response was built. Poll its `status_url`, or send
     * `Prefer: wait`, to follow it.
     */
    status?: DevWriteStatus;
  }

  model DevFileEdit {
    /** Must appear exactly once, unless `replace_all` is set. */
    @minLength(1)
    old_text: string;

    /** What replaces `old_text`. An empty string deletes it. */
    new_text: string;
    /** Replace every occurrence of `old_text` instead of requiring exactly one. */
    replace_all?: boolean = false;
  }

  /**
   * UTF-8 text files only: anything else returns 415 `unsupported_media_type`. A file over 1 MiB returns 413
   * `patch_base_too_large`, so replace it with `PUT`. Edits apply in order, each to the result of the one before. A
   * baseline that moves during the request retries once, then returns 412 `precondition_failed`. With `If-Match` it
   * does not retry.
   */
  model DevFilePatchRequest {
    /** 1 to 100 edits, applied in order. */
    @minItems(1)
    @maxItems(100)
    edits: DevFileEdit[];
  }

  /**
   * What a file write can record on the file's Entry along with the bytes. Each field is optional and only the ones you
   * send change: replacing a file keeps the metadata, time, and switch it already has. They apply even when the bytes
   * are unchanged and no version is created. Main only: on a branch or on a write that becomes a proposal, setting any
   * of them returns 422, because the Entry belongs to the file's owner.
   */
  model DevFileAttributes {
    /**
     * When the file's content occurred, such as when a recording was captured. Retrieval's `occurred_from` and
     * `occurred_to` filters use it, and passages report it; without it, they use the time the file was written.
     */
    occurred_at?: utcDateTime;

    /**
     * Replaces the Entry's metadata as a whole, as `metadata` does on `PATCH /v2/entries/{id}`. Retrieval's
     * `filter.metadata` matches it.
     */
    metadata?: DevMetadata;

    /**
     * `true` keeps the file out of memory distillation: it is stored, indexed, and searchable, and nothing is distilled
     * from it. `false` distills it again. The same switch as `memory_exclude` on `PATCH /v2/entries/{id}`.
     */
    memory_exclude?: boolean;
  }

  model DevFileBatchPut {
    /** Always `put`. */
    `op`: "put";
    path: DevPath;

    /** UTF-8 text, at most 64 KiB. */
    content: string;

    /** Defaults to `text/plain`. */
    media_type?: string;

    /** The file's `etag`. */
    if_match?: string;

    /**
     * Only `*`: write the file only if nothing is at the path yet, as `If-None-Match: *` does on `PUT`. An existing
     * file returns 412 `precondition_failed` for this item and the rest of the batch continues. Not with `if_match`.
     */
    if_none_match?: "*";

    ...DevFileAttributes;
  }

  model DevFileBatchDelete {
    /** Always `delete`. */
    `op`: "delete";
    path: DevPath;
    /** The file's `etag`: delete only if it is still current; otherwise this item returns 412 `precondition_failed`. */
    if_match?: string;
  }

  @oneOf
  @discriminated(#{ envelope: "none", discriminatorPropertyName: "op" })
  union DevFileBatchItem {
    put: DevFileBatchPut,
    delete: DevFileBatchDelete,
  }

  /**
   * At most 50 items and 1 MiB in total. Each item commits in its own transaction, in order. One
   * failing does not stop the rest: the response is 200 and each result has its own `status`. With
   * `Idempotency-Key`, sending the request again finishes it: committed items replay, the rest run.
   * An item whose Entry was purged since replays as 410 `gone` with `path` set to `/`: the write
   * happened, and its receipt was erased with the Entry. Match results to items by position.
   */
  model DevFileBatchRequest {
    /** 1 to 50 writes and deletes, applied in order. */
    @minItems(1)
    @maxItems(50)
    items: DevFileBatchItem[];

    /**
     * Your id for the conversation these changes came from, as on `PUT files?session_id=`: it is recorded on the
     * version each `put` creates and shown by `lineage`. Main only: with `branch` it returns 422.
     */
    @minLength(1)
    @maxLength(256)
    session_id?: string;
  }

  model DevFileBatchResult {
    path: DevPath;
    /** The HTTP status this item would have had as a request of its own, such as 200, 201, 404, or 412. */
    status: int32;
    write?: DevFileWrite;

    /** Instead of `write`, with status 202, when `Prefer: handling=proposal` turned this item into a proposal. */
    proposal?: DevProposalReceipt;

    /** On a `delete` that succeeded. */
    deletion?: DevFileDeletion;

    /** Instead of `write` when the request named a `branch`. */
    branch_write?: DevBranchFileWrite;

    /** Instead of `deletion` when the request named a `branch`. */
    branch_deletion?: DevBranchFileDeletion;

    /** On an item that failed: the error body a single request would have returned. */
    error?: DevErrorBody;
  }

  model DevFileBatchResponse {
    /** One result per item, in the order the items were sent. */
    data: DevFileBatchResult[];

    /** How many items went on the processing queue, and roughly how long the account's queue needs. */
    queue?: DevQueueEstimate;
  }

  union DevTreeNodeKind {
    "dir",
    "file",
    "symlink",
  }

  model DevProposalLocationHeader {
    /** `/v2/proposals/{proposal_id}`: where to read the proposal this write became. */
    @header("Location") location?: string;
  }

  model DevWrittenEtagHeader {
    /** The `ETag` of what was just written: send it in `If-Match` on the next write without reading it again. */
    @header("ETag") etag?: string;
  }

  /**
   * One node of a Space's directory tree: a directory, a file, or, on a branch listing, a symlink. A file carries
   * what a client needs to read it or write it conditionally: its Entry, version, size, media type, and `etag`.
   */
  @example(#{ path: "/notes", name: "notes", kind: "dir", updated_at: utcDateTime.fromISO("2026-11-17T08:00:00Z") })
  model DevTreeNode {
    path: DevPath;
    /** The last segment of `path`, as it was written. */
    name: string;
    /** `dir` or `file`; a branch listing also has `symlink`. */
    kind: DevTreeNodeKind;
    entry_id?: DevId;

    /**
     * On files: the latest version. Through a `snapshot`, the version the snapshot pinned; with `as_of`, the version of
     * that moment. Not on a branch listing.
     */
    version_id?: DevId;

    /** On files. On a branch listing, only on the paths the branch changed. */
    size_bytes?: int64;

    /**
     * On files, except through a `snapshot`. Send back in `If-Match`, or compare with the one you hold to tell
     * whether the content changed. On a branch listing, only on the files the branch changed.
     */
    etag?: string;

    /** On files a branch changed, and on files listed through a `snapshot` when known. */
    sha256?: string;

    /** On files. On a branch listing, only on the files the branch changed. */
    media_type?: string;

    /**
     * On files of the main listing: when the content last changed, which is when the latest version was written.
     * `updated_at` also moves on a rename or a move.
     */
    modified_at?: utcDateTime;

    /** `644` or `755`. On paths a branch changed. */
    mode?: "644" | "755";

    /** On a symlink. */
    link_target?: string;

    /** When the node last changed, including renames and moves. */
    updated_at: utcDateTime;
  }

  /**
   * One page of a directory. With `recursive`, every descendant in a stable order that is not
   * alphabetical; without it, the direct children sorted by name. A path that names a file returns
   * that file. `/` or no `path` is the root.
   */
  model DevTreePage {
    ...DevPage<DevTreeNode>;

    /**
     * Pass to `changes`, not back to this listing: `next_cursor` is the page cursor. Taken before this
     * page was read, so the feed continues from here without a gap. Keep the one from the first page:
     * events may repeat what the listing already showed, never the reverse. With `as_of` it is the
     * feed's position at that moment: `changes` from it returns what happened since (for a member with a `read_root`,
     * the present position instead).
     */
    changes_cursor: DevCursor;

    /** Only with `as_of`. */
    as_of?: DevTreeAsOf;
  }

  /** What a listing at a moment covers. */
  model DevTreeAsOf {
    /** The moment the tree was read at, in UTC. */
    time: utcDateTime;

    /** False when `unresolved_entries` is not zero: the listing lacks those files. */
    complete: boolean;

    /**
     * Files you can read that existed at that moment but whose path then is no longer on record (moved or renamed
     * since, with nothing earlier in the change history). They are in no directory of this listing; read them by Entry
     * id with `as_of`.
     */
    unresolved_entries: int32;
  }

  /** Creates missing parents too. A directory that already exists is a success. */
  model DevTreeMkdir {
    /** Always `mkdir`. */
    `op`: "mkdir";
    path: DevPath;
  }

  /**
   * Move or rename a file or directory. `to` is the complete new path; missing parents are created. An occupied `to`
   * returns 409 `path_conflict`: nothing is overwritten or merged. A rename counts its whole subtree toward the
   * request's node limit, the same as a move. Moving a directory inside itself returns 409 `move_into_descendant`.
   */
  model DevTreeMove {
    /** Always `move`. */
    `op`: "move";
    from: DevPath;
    to: DevPath;
  }

  /**
   * Copy a file or a whole directory inside this Space. `to` is the complete new path; missing parents are created. An
   * occupied `to` returns 409 `path_conflict`, and copying a directory into itself returns 409 `copy_into_descendant`.
   * Each copied file is a new Entry whose first version shares the source's latest bytes; the history is not copied.
   * The copy is processed like a new file and counts one `writes` and its full size in `storage_bytes`. An Agent in
   * `proposal` mode may copy files it does not own. Counts toward the request's 200-node limit. With `branch` it
   * returns 422.
   */
  model DevTreeCopy {
    /** Always `copy`. */
    `op`: "copy";
    from: DevPath;
    to: DevPath;
  }

  model DevTreeDelete {
    /** Always `delete`. */
    `op`: "delete";
    path: DevPath;

    /** Required for a non-empty directory; otherwise returns 409 `directory_not_empty`. */
    recursive?: boolean = false;
  }

  /**
   * Restore one file by `path`, or everything a request deleted by `delete_batch_id`: send exactly one. Missing parents
   * are recreated. A name collision returns 409 `path_conflict`; nothing is renamed.
   */
  model DevTreeRestore {
    /** Always `restore`. */
    `op`: "restore";
    path?: DevPath;
    delete_batch_id?: DevId;
  }

  /** Valid only with `branch`, and returns 422 without it: main has no symlinks. Merging skips them. */
  model DevTreeSymlink {
    /** Always `symlink`. */
    `op`: "symlink";
    path: DevPath;

    /** Where the link points, 1 to 4096 characters. */
    @minLength(1)
    @maxLength(4096)
    target: string;
  }

  /** Valid only with `branch`; returns 422 without it. On a merge `755` becomes the metadata key `mirabase.mode`. */
  model DevTreeChmod {
    /** Always `chmod`. */
    `op`: "chmod";
    path: DevPath;
    /** `644`, or `755` for an executable file. */
    mode: "644" | "755";
  }

  @oneOf
  @discriminated(#{ envelope: "none", discriminatorPropertyName: "op" })
  union DevTreeOperation {
    mkdir: DevTreeMkdir,
    move: DevTreeMove,
    copy: DevTreeCopy,
    delete: DevTreeDelete,
    restore: DevTreeRestore,
    symlink: DevTreeSymlink,
    chmod: DevTreeChmod,
  }

  /**
   * Atomic: all operations apply in order, or none do. One request deletes, restores, or copies at most 200 nodes and
   * moves at most 1000. With `branch`, `restore` and `copy` return 422 (roll back to a checkpoint instead).
   */
  @example(#{ operations: #[#{ `op`: "mkdir", path: "/notes/drafts" }] })
  model DevTreeOperationsRequest {
    /** 1 to 200 operations, applied in order. */
    @minItems(1)
    @maxItems(200)
    operations: DevTreeOperation[];
  }

  model DevTreeCopied {
    /** Where the copy is. */
    path: DevPath;

    entry_id: DevId;
    source_entry_id: DevId;
  }

  model DevTreeOperationsResponse {
    /** Present when the request deleted anything; restores the batch as one unit. */
    delete_batch_id?: DevId;

    /** Present when the request copied anything: one item per copied file. */
    copies?: DevTreeCopied[];
  }

  /**
   * For files over 16 MiB; smaller ones go through `PUT`. A file over this deployment's size limit returns 413. A file
   * too large to process is still stored and readable; its `knowledge.state` ends at `failed`.
   */
  model DevCreateUploadRequest {
    /** Resolved when the upload completes, so the file may appear or change in between. */
    path: DevPath;

    /** Size of the whole file in bytes. */
    @minValue(1)
    size: int64;
    /** The file's media type, such as `application/pdf`. */
    media_type: string;

    /** Base64 SHA-256 of the whole file, checked on completion. */
    @pattern("^[A-Za-z0-9+/]{43}=$")
    checksum_sha256: string;
  }

  model DevUpload {
    id: DevId;
    path: DevPath;

    /** Every part is exactly this long except the last. */
    part_size: int64;

    /** When the session ends. It is not extended. */
    expires_at: utcDateTime;
  }

  model DevUploadPartsRequest {
    /** Numbered from 1. */
    @minItems(1)
    @maxItems(128)
    part_numbers: int32[];
  }

  model DevUploadPartTarget {
    /** The part this URL is for, numbered from 1. */
    part_number: int32;

    /** `PUT` the part here. */
    url: url;
  }

  /** Send these on every part. */
  model DevUploadPartHeaders {
    /** The `Content-Type` every part's `PUT` must carry. */
    `content-type`: string;
  }

  /** Parts already received are left out of `data`, so asking again resumes an upload. */
  model DevUploadParts {
    /** One upload target per part that is still to be uploaded. */
    data: DevUploadPartTarget[];

    /**
     * The parts you asked about that are already uploaded, each with the `etag` that `complete` takes. A client
     * that lost its own record (a crash, another machine) resumes with these instead of uploading the file again.
     */
    received: DevCompletedPart[];

    /** At most five minutes away. */
    expires_at: utcDateTime;

    required_headers: DevUploadPartHeaders;
  }

  model DevCompletedPart {
    /** The part's number, from 1. */
    @minValue(1)
    part_number: int32;

    /** The `ETag` header from that part's `PUT`. */
    etag: string;
  }

  model DevCompleteUploadRequest {
    /** Every part of the file, each with the `ETag` its `PUT` returned. */
    @minItems(1)
    parts: DevCompletedPart[];

    /**
     * Your id for the conversation this file came from, as on `PUT files?session_id=`: it is recorded on the version
     * this completion creates and shown by `lineage`. Main only: returns 422 on a branch upload.
     */
    @minLength(1)
    @maxLength(256)
    session_id?: string;

    ...DevFileAttributes;
  }

  model DevUploadCompleteHeaders {
    ...DevRequestHeaders;
    ...DevFileIfMatchHeader;
    ...DevPreferProposalHeader;

    /** `*` creates only; an existing file fails with 412 `precondition_failed`. */
    @header("If-None-Match") ifNoneMatch?: string;
  }

  /**
   * What changed. `create`: a new Entry. `update`: a new version, or a return to the previous version after an edit
   * failed processing. `move`: a new path; `path` is the new one. `delete`: moved to the trash or erased. `restore`:
   * brought back from the trash.
   *
   * Processing events, only where the deployment enables them and only when asked for (`ops` on `changes`, or a
   * webhook's `ops`): `searchable`: `version_id` is now what search serves. `processed`: every step after indexing has
   * ended for `version_id` (`degraded`, `memory_count`), or `state` is `no_content`. `processing_failed`: processing
   * gave up (`state` `failed` or `discarded`, `error_code`). A version can be `processed` more than once, for example
   * when parked distillation runs later; apply them by `version_id`.
   */
  union DevChangeOp {
    "create",
    "update",
    "move",
    "delete",
    "restore",
    "searchable",
    "processed",
    "processing_failed",
  }

  /**
   * One change to a file or other Entry. Directories produce no events of their own: moving one gives
   * one `move` per file inside it. `path` is where the Entry was at the time, and is absent when it has
   * none or after a purge. Events can repeat, so apply them by `entry_id`.
   */
  model DevChange {
    /** The event's position in the Space's change feed. Numbers follow commit order with no gaps. */
    seq: int64;
    /** The kind of change: `create`, `update`, `move`, `delete` or `restore`. */
    `op`: DevChangeOp;
    entry_id: DevId;
    path?: DevPath;
    version_id?: DevId;
    actor_principal_id?: DevId;
    /** When the change was committed. */
    created_at: utcDateTime;

    /** Processing events only: `<space_id>:<seq>`, the same across webhook retries. */
    event_id?: string;

    /** Processing events only: `searchable`, `processed`, `no_content`, `failed` or `discarded`. */
    state?: "searchable" | "processed" | "no_content" | "failed" | "discarded";

    /** `processed` only: a step after indexing failed or was parked. */
    degraded?: boolean;

    /** `processed` only, once the Entry was distilled: how many memories it produced. Read them with the memories API. */
    memory_count?: int32;

    /** `processing_failed` only: the stable failure code. */
    error_code?: string;
  }

  /** One page of the change feed. It uses `cursor` rather than `next_cursor`. */
  model DevChangeFeed {
    /** The events of this page, in commit order. */
    data: DevChange[];

    /** Pass back to continue. Sequence numbers follow commit order with no gaps. */
    cursor: DevCursor;

    /** True when more events are ready: call again with `cursor` right away. */
    has_more: boolean;
  }

  @route("/v2/spaces/{space_id}/files")
  @tag("Files")
  interface Files {
    @put
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("""
      Create or replace a file, at most 16 MiB. Returns 201 on create and 200 on update, both committed and readable.
      Without `If-Match`, the last write wins. The same bytes and media type return 200 with `version_created: false`.
      An Agent changing a file it does not own needs `write_mode: direct`, or the request returns 403
      `proposal_required`; with `Prefer: handling=proposal`, the write becomes a proposal instead and returns 202 with
      `Preference-Applied: handling=proposal`, and the file does not change until a reviewer approves it. `If-Match`
      still applies, and identical content still returns 200. A member with a `write_root` gets 403 `outside_write_root`
      for a path outside it. A busy Space returns 409 `space_busy` with `Retry-After`. With `branch` the bytes land on
      the branch: no version, no processing, no `writes` until a merge, and the response is `DevBranchFileWrite`. A
      write that becomes a proposal cannot carry `occurred_at`, `metadata`, or `memory_exclude` (returns 422). An author
      holds at most 100 open proposals in a Space; one more returns 409 `too_many_open_proposals`. A branch holds at
      most `branch_paths` paths (`GET /v2/limits`); a write that would exceed it returns 409 `branch_too_large`. Needs
      `knowledge:write`.
      """)
    @summary("Write a file")
    write(
      @path space_id: DevSpaceRef,
      @query path: DevPath,
      ...DevBranchQuery,

      /**
       * The file mode, `644` or `755` (executable). With `branch` only. Without it a new file is `644` and a changed
       * file keeps its mode.
       */
      @query mode?: "644" | "755",

      /**
       * Your id for the conversation this change came from, 1 to 256 characters: the same `session_id` you ingest the
       * conversation with. It is recorded on the version the write creates and shown by `lineage`, so a later reader
       * can tell which conversation changed the file and look it up. Main only: with `branch` it returns 422.
       */
      @query @minLength(1) @maxLength(256) session_id?: string,

      /**
       * When the file's content happened, such as when a recording was captured: RFC 3339 with an offset, URL-encoded.
       * Retrieval's `occurred_from` / `occurred_to` go by it and passages report it. Only changes when sent. Main only:
       * with `branch` it returns 422.
       */
      @query occurred_at?: utcDateTime,

      /**
       * The Entry's metadata as a URL-encoded JSON object, such as `{"device":"cam-01"}`: the same shape and limits as
       * `metadata` in a request body. It replaces the Entry's metadata as a whole; leave it out to keep what is there.
       * Main only: with `branch` it returns 422.
       */
      @query metadata?: string,

      /**
       * `true` keeps the file out of memory distillation; `false` distills it again. The same switch as
       * `memory_exclude` on `PATCH /v2/entries/{id}`. Only changes when sent. Main only: with `branch` it returns 422.
       */
      @query memory_exclude?: boolean,

      @header contentType?: string,
      @body body: bytes,
      ...DevFilePutHeaders,
    ):
      | { @statusCode _: 201; ...DevRateLimitHeaders; ...DevPreferenceAppliedHeader; ...DevWrittenEtagHeader; @body body: DevFileWrite | DevBranchFileWrite; }
      | { @statusCode _: 200; ...DevRateLimitHeaders; ...DevPreferenceAppliedHeader; ...DevWrittenEtagHeader; @body body: DevFileWrite | DevBranchFileWrite; }
      | { @statusCode _: 202; ...DevRateLimitHeaders; ...DevPreferenceAppliedHeader; ...DevProposalLocationHeader; @body body: DevProposalReceipt; }
      | DevVirtualFileError
      | DevWriteErrors;

    @patch
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("Apply text edits. An `old_text` that matches nowhere returns 422 `edit_no_match`, and one that matches more than once without `replace_all` returns 422 `edit_ambiguous`; neither creates a version. `Prefer: handling=proposal` works as on `PUT`: the edits apply to the latest version and the whole result is proposed. Needs `knowledge:write`.")
    @summary("Edit a file's text")
    patch(
      @path space_id: DevSpaceRef,
      @query path: DevPath,
      ...DevBranchQuery,

      /**
       * Your id for the conversation this change came from, 1 to 256 characters: the same `session_id` you ingest the
       * conversation with. It is recorded on the version the write creates and shown by `lineage`, so a later reader
       * can tell which conversation changed the file and look it up. Main only: with `branch` it returns 422.
       */
      @query @minLength(1) @maxLength(256) session_id?: string,
      @body body: DevFilePatchRequest,
      ...DevFilePatchHeaders,
    ):
      | { @statusCode _: 200; ...DevRateLimitHeaders; ...DevPreferenceAppliedHeader; ...DevWrittenEtagHeader; @body body: DevFileWrite | DevBranchFileWrite; }
      | { @statusCode _: 202; ...DevRateLimitHeaders; ...DevPreferenceAppliedHeader; ...DevProposalLocationHeader; @body body: DevProposalReceipt; }
      | DevVirtualFileError
      | DevWriteErrors;

    @get
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("""
      `view=raw` (default) returns bytes, `meta` the Entry, the rest a content view. `version` picks an older version,
      except with `meta`. A directory returns 404: use `tree`. `text` on a text file works right after the write; other
      views return 404 `content_not_ready` until processing finishes. With `view=raw`, `Range` returns one byte range as
      206; a range outside the file returns 416 `range_not_satisfiable`. Several ranges or a `Range` the server cannot
      parse are ignored and return 200 with the whole file. With `branch`, a path the branch changed is served from the
      branch and everything else from main's latest; changed paths have `raw`, `meta`, and, for text files, `text`, and
      take no `version`.

      With `snapshot`, the file is read as the snapshot pinned it, even if it has since changed, moved, or gone to the
      trash; every view except `meta` works (`meta` returns 422 `view_not_available`), and the response carries
      `Mirabase-Snapshot-Id`.

      With `as_of`, the file that was at this path at that moment is read, at the version it had then; the response
      carries `Mirabase-As-Of` and `Mirabase-Path`. The version comes from the Entry's version history; the path and
      whether the file was in the trash come from the Space's change history, which is kept for 90 days, so an earlier
      `as_of` returns 422 `as_of_out_of_range` (by Entry id there is no such limit). 404 means nothing was at the path
      then, or what was there is not readable now (it is in the trash, purged, or outside your `read_root`). 409
      `as_of_unresolved` means a file that existed then has been moved or renamed since and its earlier path is not on
      record, so the answer for this path is unknown: read the Entry by id. Every view except `meta` works. The
      generated memory files are views of the present and do not take it.

      `/.mirabase/memory/MEMORY.md` is a generated, read-only view of this Space's memory for an Agent starting work.
      The same memories give the same bytes, so it is safe as a prompt-cache prefix. It only has `view=raw`, has no
      versions, is not listed in `tree`, and answers `If-None-Match` with 304. Writing to it returns 405 `virtual_file`.

      On deployments with memory dreaming enabled, `MEMORY.md` has sections (rules and preferences, decisions and
      progress, facts), one memory per line ending in a reference such as `[m1]`, and a `References` table mapping each
      reference to a memory id; it holds what people wrote and confirmed distilled memories, up to 2,000 tokens, and its
      `ETag` starts with `mf2.`. A second generated file, `/.mirabase/memory/RECENT.md`, lists the memories written in
      this Space in the last 7 days, candidates included, newest first, with `[r1]` references (`ETag` prefix `rf1.`);
      it follows the same rules. Both show only memories you can see, so two callers can get different bytes. Elsewhere
      `RECENT.md` is a reserved path.

      503 `original_unavailable` means the stored bytes could not be read right now: retry later. Needs
      `knowledge:read`.
      """)
    @summary("Read a file")
    read(
      @path space_id: DevSpaceRef,
      @query path: DevPath,
      ...DevBranchQuery,
      ...DevSnapshotQuery,
      ...DevAsOfQuery,

      /**
       * Which form of the file to return: `raw` (the default) for its bytes, `meta` for the Entry, or `text`, `table`,
       * or `recognized` for a processed view.
       */
      @query view?: DevFileView,

      /**
       * The id of a version of this file: read that version instead of the latest. `view=meta` does not take it and
       * returns 422.
       */
      @query version?: DevId,
      ...DevTextWindowQuery,

      /** One range: `bytes=0-99`, `bytes=100-`, or `bytes=-100`. Applies to `view=raw` only; other views ignore it. */
      @header("Range") range?: string,

      /** An `ETag`. If the file has a newer version, the response is 200 with the whole file instead of a range. */
      @header("If-Range") ifRange?: string,

      /**
       * An `ETag` you already hold. With `view=raw` (the default), unchanged bytes return 304 with no body. Other views
       * are not conditional: `meta` and the processed views change while the version stays the same.
       */
      @header("If-None-Match") ifNoneMatch?: string,
      ...DevRequestHeaders,
    ):
      | {
        @statusCode _: 200;
        @header contentType: string;
        ...DevFileReadHeaders; ...DevFilePathReadHeaders;
        @body body: bytes;
      }
      | {
        @statusCode _: 206;
        @header contentType: string;
        ...DevFileReadHeaders; ...DevFilePathReadHeaders;
        @header("Content-Range") contentRange: string;
        @header("Accept-Ranges") acceptRanges: "bytes";
        @body body: bytes;
      }
      | { @statusCode _: 200; ...DevFileReadHeaders; ...DevFilePathReadHeaders; @body body: DevEntry | DevEntryContent | DevBranchFileMeta | DevBranchFileText; }
      | {
        @statusCode _: 416;
        @header("Content-Range") contentRange: string;
        @header("Accept-Ranges") acceptRanges: "bytes";
        @body body: DevErrorResponse;
      }
      | { @statusCode _: 200; ...DevFileReadHeaders; ...DevFilePathReadHeaders; @body body: DevEntry | DevEntryContent; }
      | { @statusCode _: 304; @header("ETag") etag: string; }
      | DevReadErrors;

    @head
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("The headers of the latest version, of the file on a `branch`, of the version a `snapshot` pinned, or of the file that was at the path at `as_of`, with `Content-Type` and `Content-Length`. No body. Needs `knowledge:read`.")
    @summary("Read a file's headers")
    head(@path space_id: DevSpaceRef, @query path: DevPath, ...DevBranchQuery, ...DevSnapshotQuery, ...DevAsOfQuery, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevFileReadHeaders; ...DevFilePathReadHeaders; } | DevReadErrors;

    @delete
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("""
      Move a file to the trash: the editor role and `knowledge:write` are enough. `restore` in `tree/operations` brings
      it back. A second delete returns 404; `files/batch` takes `Idempotency-Key` when a retry must tell the two apart.
      A directory returns 404: use `tree/operations`. With `branch` the file is hidden on that branch and main is
      untouched.
      """)
    @summary("Delete a file")
    delete(@path space_id: DevSpaceRef, @query path: DevPath, ...DevBranchQuery, ...DevFileDeleteHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevFileDeletion | DevBranchFileDeletion; } | DevVirtualFileError | DevWriteErrors;

    @get
    @route("/diff")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("`GET /v2/entries/{entry_id}/diff` for the file at `path`. A branch has its own `diff`, so `branch` here returns 422. Needs `knowledge:read`.")
    @summary("Diff versions by path")
    diff(
      @path space_id: DevSpaceRef,
      @query path: DevPath,

      /** The id of the version to compare from. */
      @query from: DevId,

      /** The id of the version to compare to. Defaults to the latest. */
      @query to?: DevId,

      ...DevRequestHeaders,
    ): { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevVersionDiff; } | DevReadErrors;

    @get
    @route("/lineage")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("`GET /v2/entries/{entry_id}/lineage` for the file at `path`. Needs `knowledge:read`.")
    @summary("Read lineage by path")
    lineage(@path space_id: DevSpaceRef, @query path: DevPath, ...DevPageQuery, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevLineage; } | DevReadErrors;

    @get
    @route("/card")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("`GET /v2/entries/{entry_id}/card` for the file at `path`: its summary, outline, memories, table shape and related files, without reading it. Main only: `branch` returns 422 because branch content is not processed. Needs `knowledge:read`.")
    @summary("Read a file's card")
    card(@path space_id: DevSpaceRef, @query path: DevPath, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevFileCard; } | DevReadErrors;

    @get
    @route("/versions")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("`GET /v2/entries/{entry_id}/versions` for the file at `path`: its versions, newest first. Main only: `branch` returns 422 because a branch has no versions. Needs `knowledge:read`.")
    @summary("List a file's versions")
    versions(@path space_id: DevSpaceRef, @query path: DevPath, ...DevPageQuery, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevPage<DevVersion>; } | DevReadErrors;

    @post
    @route("/revert")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("`POST /v2/entries/{entry_id}/revert` for the file at `path`: write the content of an older version as a new version. Without `If-Match`, the last write wins; reverting to the latest version creates no new version. The response carries the new `ETag`. Needs `knowledge:write`.")
    @summary("Revert a file to an older version")
    revert(@path space_id: DevSpaceRef, @query path: DevPath, @body body: DevRevertRequest, ...DevWriteHeaders, ...DevFileIfMatchHeader, ...DevPreferWaitHeader):
      { @statusCode _: 200; ...DevRateLimitHeaders; ...DevWrittenEtagHeader; ...DevPreferenceAppliedHeader; @body body: DevEntry; } | DevWriteErrors;

    @get
    @route("/content-url")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("`GET /v2/entries/{entry_id}/content-url` for the file at `path`, for the version a `snapshot` pinned, or for the file that was at the path at `as_of` (same rules as `GET files`). `branch` returns 422: branch bytes have no direct download yet. Needs `knowledge:read`.")
    @summary("Get a file's download URL")
    contentUrl(
      @path space_id: DevSpaceRef,
      @query path: DevPath,

      /** The id of the version to sign a URL for. Defaults to the latest. */
      @query version?: DevId,

      ...DevSnapshotQuery,
      ...DevAsOfQuery,

      /** How long the URL stays valid, in seconds: 60 to 300, 60 by default. A URL issued before a key or member is revoked keeps working until it expires. */
      @query @minValue(60) @maxValue(300) expires_in?: int32 = 60,
      ...DevRequestHeaders,
    ): { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevContentUrl; } | DevContentUrlErrors;

    @post
    @route("/batch")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("Write and delete several text files in one request: 1 to 50 items, each `put` at most 64 KiB of UTF-8 text, and at most 1 MiB in total (413 `payload_too_large` over that). Each item commits on its own, in order, and the response has one result per item. `Prefer: handling=proposal` applies to every `put`: an item that becomes a proposal has status 202 and `proposal`. Deletes are never proposals. Needs `knowledge:write`.")
    @summary("Write and delete in a batch")
    batch(@path space_id: DevSpaceRef, ...DevBranchQuery, @body body: DevFileBatchRequest, ...DevWriteHeaders, ...DevPreferProposalHeader):
      { @statusCode _: 200; ...DevRateLimitHeaders; ...DevPreferenceAppliedHeader; @body body: DevFileBatchResponse; } | DevWriteErrors;
  }

  @route("/v2/spaces/{space_id}/tree")
  @tag("Tree")
  interface Tree {
    @get
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("""
      List a directory, or return one file. A member with a `read_root` only sees that directory and what is under it:
      any other path, including `/` and the directories above the root, returns 404 `not_found`.
      `GET /v2/spaces/{space_id}` shows your `read_root`.

      With `snapshot` the listing is the snapshot's: directories are the ones its files were in, `changes_cursor` is the
      snapshot's, and a page cursor from one kind of listing does not work in the other.

      With `as_of` the listing is the tree as it was at that moment, rebuilt from the Space's change history (kept for
      90 days; an earlier moment returns 422 `as_of_out_of_range`): files with the version they had then, and the
      directories they were in (an empty directory leaves no trace). Files that are in the trash or purged now are not
      listed. `as_of.complete` is false when a file that existed then cannot be placed (`unresolved_entries`).
      `changes_cursor` is the change feed's position at that moment. A Space with too much recent history returns 422
      `as_of_history_too_large`. Needs `knowledge:read`.
      """)
    @summary("List a directory")
    list(
      @path space_id: DevSpaceRef,
      @query path?: DevPath,

      /** `true` lists every descendant of `path` instead of its direct children. */
      @query recursive?: boolean,
      ...DevBranchQuery,
      ...DevSnapshotQuery,
      ...DevAsOfQuery,
      ...DevPageQuery,
      ...DevRequestHeaders,
    ): { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevTreePage; } | DevReadErrors;

    @post
    @route("/operations")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("""
      Create directories and move, copy, delete, and restore paths in one request: 1 to 200 operations, applied in
      order, all of them or none. One request deletes, restores, or copies at most 200 nodes and moves at most 1000;
      larger subtrees return 409 `subtree_too_large`. With `Prefer: respond-async`, a request of one `move`, `copy`,
      recursive `delete`, or `restore` by `delete_batch_id` over the limit runs as a job instead, up to 10,000 nodes,
      and returns 202 with `job_id`, `Location`, and `Preference-Applied: respond-async`. Everything that can be checked
      up front is checked before the job exists; each chunk checks permissions again, so revoking a key or a membership
      stops the job. A job `move` is one transaction; `delete`, `restore`, and `copy` run in chunks of 200 nodes and are
      not atomic. A Space runs at most 4 jobs that change the tree at a time, and 4 exports on top of those; the next
      returns 429 `too_many_jobs`. `copy` returns the new Entries in `copies`. A member with a `write_root` can only
      change nodes under it (403 `outside_write_root`); deleting a directory that is, or contains, any member's
      `write_root` returns 409 `directory_is_write_root`, for the Space owner too. A member with a `read_root` gets 404
      for a `from` or `path` outside it and 403 `outside_write_root` for a target outside its write root, whether or not
      something is there; deleting a directory that is, or contains, a member's `read_root` returns 409
      `directory_is_read_root`. Needs `knowledge:write`.
      """)
    @summary("Run tree operations")
    operations(
      @path space_id: DevSpaceRef,
      ...DevBranchQuery,
      @body body: DevTreeOperationsRequest,
      ...DevWriteHeaders,
      ...DevPreferAsyncHeader,
    ):
      | { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevTreeOperationsResponse; }
      | { @statusCode _: 202; ...DevRateLimitHeaders; ...DevJobAcceptedHeaders; @body body: DevJobReceipt; }
      | DevWriteErrors;
  }

  @tag("Uploads")
  interface Uploads {
    @post
    @route("/v2/spaces/{space_id}/uploads")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("Start a multipart upload. Get part URLs from `POST /v2/uploads/{upload_id}/parts`, `PUT` each part, then call `POST /v2/uploads/{upload_id}/complete`. The same `Idempotency-Key` returns the same upload. With `branch`, completing the upload writes to that branch. Needs `knowledge:write`.")
    @summary("Start a large upload")
    create(
      @path space_id: DevSpaceRef,
      ...DevBranchQuery,

      /** The file mode, `644` or `755` (executable). With `branch` only. */
      @query mode?: "644" | "755",

      @body body: DevCreateUploadRequest,
      ...DevWriteHeaders,
    ):
      { @statusCode _: 201; ...DevRateLimitHeaders; @body body: DevUpload; } | DevWriteErrors;

    @post
    @route("/v2/uploads/{upload_id}/parts")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("Get signed URLs for up to 128 parts of an upload, good for five minutes. `PUT` each part to its URL with the returned `required_headers` and keep the `ETag`. Parts already received are left out, so calling it again resumes. An upload that is completed or aborted returns 409 `upload_not_open`, and one past its `expires_at` returns 422 `upload_expired`: start a new upload. Needs `knowledge:write`.")
    @summary("Get part upload URLs")
    parts(@path upload_id: DevId, @body body: DevUploadPartsRequest, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevUploadParts; } | DevWriteErrors;

    @post
    @route("/v2/uploads/{upload_id}/complete")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("Join the parts and write the file at its path, the same as `PUT /v2/spaces/{space_id}/files`. Identical content returns `version_created: false`. Completing again returns the same version or the same proposal. An aborted upload returns 409 `upload_not_open`, and one past its `expires_at` returns 422 `upload_expired`: start a new upload. A stored object whose size or media type differs from what the upload declared returns 422 `upload_size_mismatch` or 415 `upload_media_type_mismatch`, and bytes that do not hash to `checksum_sha256` return 422 `validation_error`. Needs `knowledge:write`.")
    @summary("Complete an upload")
    complete(@path upload_id: DevId, @body body: DevCompleteUploadRequest, ...DevUploadCompleteHeaders):
      | { @statusCode _: 200; ...DevRateLimitHeaders; ...DevWrittenEtagHeader; ...DevPreferenceAppliedHeader; @body body: DevFileWrite | DevBranchFileWrite; }
      | { @statusCode _: 202; ...DevRateLimitHeaders; ...DevPreferenceAppliedHeader; ...DevProposalLocationHeader; @body body: DevProposalReceipt; }
      | DevWriteErrors;

    @post
    @route("/v2/uploads/{upload_id}/abort")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("Discard the uploaded parts. Aborting an aborted upload again returns 204; aborting a completed upload returns 409 `upload_not_open`. Needs `knowledge:write`.")
    @summary("Abort an upload")
    abort(@path upload_id: DevId, ...DevRequestHeaders):
      { @statusCode _: 204; ...DevRateLimitHeaders; } | DevWriteErrors;
  }

  /** One Entry a principal changed in the period, as its latest change left it. */
  model DevActivityFile {
    /** The Entry that changed. */
    entry_id: DevId;

    /** Where it was at its latest change. Absent for an Entry without a path. */
    path?: DevPath;

    /** The latest change: `create`, `update`, `move`, `delete`, or `restore`. */
    `op`: DevChangeOp;

    /** The version the latest change wrote, when it wrote one. */
    version_id?: DevId;

    /** When the latest change was committed. */
    changed_at: utcDateTime;

    /** How many times this principal changed the Entry in the period. */
    change_count: int32;
  }

  /** What one principal changed in the period. */
  model DevActivityActor {
    /** Who made the changes. Absent for changes the service made itself. */
    principal_id?: DevId;

    /** When this principal last changed something. */
    last_changed_at: utcDateTime;

    /** How many changes this principal made in the period. */
    change_count: int32;

    /** The Entries changed, most recently changed first, at most 50. */
    files: DevActivityFile[];

    /** Present and true when the principal changed more than 50 Entries: `files` has the 50 latest. */
    files_truncated?: true;
  }

  /** Recent changes of a Space, grouped by who made them. Principals are listed most recently active first. */
  model DevSpaceActivity {
    /** The start of the period. */
    since: utcDateTime;

    /** True when the period held more than the 1000 changes this looks back over: older ones are not counted. */
    truncated: boolean;

    /** One item per principal that changed something. */
    data: DevActivityActor[];
  }

  @tag("Changes")
  interface Changes {
    @get
    @route("/v2/spaces/{space_id}/changes")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("Read the ordered change feed, kept for 90 days. An expired cursor returns 410 `cursor_expired`; use `tree` to resync. With `branch`, the response is `DevBranchChangeFeed` and takes that branch's own cursors from `tree?branch=`. For a member with a `read_root`, only events under it appear: a file moved in is `create`, and a file moved out is `delete` without `path`. A page reads at most `limit` events before filtering, so `data` can be shorter or empty while `has_more` is `true`; with `wait`, a page emptied by filtering keeps waiting. Needs `knowledge:read`.")
    @summary("Read the change feed")
    list(
      @path space_id: DevSpaceRef,
      ...DevBranchQuery,

      /**
       * Where to continue from: the `cursor` of the previous response, or a `changes_cursor` from `tree` or from a
       * snapshot. Omit it to start from now.
       */
      @query cursor?: DevCursor,

      /**
       * Long-poll timeout in seconds when no events are ready. A key can hold at most 4 waiting requests at once; one
       * more returns 429 `too_many_waiters`.
       */
      @minValue(0)
      @maxValue(30)
      @query
      wait?: int32,

      /** How many events to read at most: 1 to 100, 100 by default. */
      @minValue(1)
      @maxValue(100)
      @query
      limit?: int32 = 100,

      /**
       * Only where the deployment enables processing events: a comma-separated list of the event kinds to return, such as
       * `create,update,processed`. Without it the feed returns the five content kinds; processing events appear only
       * when listed. Not with `branch`. Elsewhere this parameter returns 422 like any unknown one.
       */
      @query ops?: string,

      ...DevRequestHeaders,
    ):
      | { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevChangeFeed | DevBranchChangeFeed; }
      | { @statusCode _: 410; @body body: DevErrorResponse; }
      | DevReadErrors;

    @get
    @route("/v2/spaces/{space_id}/activity")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("""
      Summarize the change feed of the last `days` days per principal and per Entry. Read it before planning work in a
      shared Space to see what others are doing and avoid editing the same file. It scans at most the last 1000 changes
      (`truncated` is `true` when the period held more) and lists at most 50 Entries per principal. It shows only what
      `changes` would show you: a member with a `read_root` sees only changes under it. Main only. Needs
      `knowledge:read`.
      """)
    @summary("Summarize recent activity")
    activity(
      @path space_id: DevSpaceRef,

      /** How many days to look back, 1 to 30. */
      @minValue(1)
      @maxValue(30)
      @query
      days?: int32 = 7,

      ...DevRequestHeaders,
    ): { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevSpaceActivity; } | DevReadErrors;
  }
}
