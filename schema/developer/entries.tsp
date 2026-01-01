import "@typespec/http";
import "@typespec/openapi";
import "./common.tsp";

using TypeSpec.Http;
using TypeSpec.OpenAPI;

namespace MirabaseDev {
  /**
   * `readable` after commit. `searchable` means lexical search already finds it: text in the request body, up to 64
   * KiB. `indexed` once processing is done. `failed` when it gives up; the bytes stay readable.
   */
  union DevKnowledgeState {
    "readable",
    "searchable",
    "indexed",
    "failed",
  }

  /**
   * Whose memory it is. `project`: one Space's memory; creating one needs `space_id`. `agent`: one Agent's private
   * memory, written only with that Agent's key; it has no path and no change events. `account`: the account's own
   * memory, listed for its owner only and in no Space.
   */
  union DevMemoryScope {
    "project",
    "agent",
    "account",
  }

  model DevEntryFile {
    path: DevPath;
    /** Size of the latest version in bytes. */
    size: int64;
    /** Media type of the latest version. */
    media_type: string;
    /** The latest version's ETag. Send it in `If-Match` to change the file only if nobody else has. */
    etag: string;

    /** When the content last changed: when the latest version was written. The same value a `tree` listing reports. */
    modified_at?: utcDateTime;
  }

  model DevEntryKnowledge {
    state: DevKnowledgeState;
    indexed_version_id?: DevId;

    /**
     * What the indexed version was parsed into. Present on `GET /v2/entries` and `GET /v2/entries/{entry_id}` once the
     * Entry has an indexed version; absent before that, when parsing failed, and on write receipts.
     */
    parsed?: DevParsedSummary;

    /**
     * Why processing failed: the same `error` that `GET /v2/entries/{entry_id}/processing` returns. Present on
     * `GET /v2/entries` and `GET /v2/entries/{entry_id}` when `state` is `failed`; absent otherwise and on write receipts.
     */
    error?: DevProcessingFailure;
  }

  /** A few counts that say what parsing produced. Which ones appear depends on the kind of content. */
  model DevParsedSummary {
    /** Passages the content was split into for retrieval. */
    passages: int32;

    /** Characters of text extracted, including text read from images and transcribed from audio. */
    characters: int32;

    /** Audio and video: length of the recording in milliseconds. */
    duration_ms?: int64;

    /**
     * Audio and video: the number of distinct speakers the transcript tells apart. Absent when it does not tell them
     * apart.
     */
    speakers?: int32;

    /** Spreadsheets and CSV: number of sheets. */
    sheets?: int32;

    /** Spreadsheets and CSV: rows across all sheets. */
    rows?: int64;

    /** Spreadsheets and CSV: columns of the widest sheet. */
    columns?: int32;
  }

  model DevEntryMemory {
    /** Whose memory it is: `project`, `agent`, or `account`. */
    scope: DevMemoryScope;
    /** The kind of memory, such as `preference` or `decision`. */
    kind: string;
    /** Pinned memories come first in the memory context. */
    pinned: boolean;
    /** The Entry's `memory_exclude` setting: true keeps it out of memory distillation. */
    exclude: boolean;
  }

  model DevEntryAccess {
    /** Your role in the Entry's Space. */
    role: DevSpaceRole;
    /** The capabilities this request acts with. */
    capabilities: DevCapability[];
  }

  /**
   * The source record behind a file, a URL, or a conversation, with a chain of immutable versions. `file` and `memory`
   * appear when they apply; `knowledge` is its processing state. Facts distilled from an Entry are not Entries: they
   * live in memory and point back here.
   */
  model DevEntry {
    /** Starts with `ent_`. Stable across versions, renames, and moves. */
    id: DevId;

    /** The Space the Entry is in. */
    space_id: DevId;

    /** For a file, its name. Otherwise the title you gave, or one derived from the content. */
    title: string;

    /** The newest version written. Reads by path or id return it by default. */
    latest_version_id: DevId;

    /**
     * The version search and context read from. It equals `latest_version_id` once that version is indexed and trails
     * it while a newer version is still processing. Absent until the first version finishes processing.
     */
    current_version_id?: DevId;

    /**
     * What you set on ingest, with a file write, or with `PATCH`, plus any `mirabase.` keys the service added. Empty
     * when none.
     */
    metadata: DevMetadata;

    /**
     * When the source itself happened: the `occurred_at` you sent on ingest or with a file write, or the time
     * of a conversation's messages. Absent when unknown; retrieval's time filter then goes by when it was written.
     */
    occurred_at?: utcDateTime;

    /**
     * What kind of source this is: `file`, `note` (ingested text), `web` (an ingested URL), `agent-conversation`
     * (an ingested conversation). The same value a search hit reports and `filter.source_types` matches.
     */
    source_type?: DevSourceType;

    /** On an Entry ingested from a URL: that URL. Use it to link a search hit or a citation back to the page. */
    url?: string;

    /** When the Entry was first written. */
    created_at: utcDateTime;

    /**
     * When the Entry last changed: a new version, new metadata, a move. This is the Entry's own clock,
     * not the modification time of a file's content; that is the `created_at` of its latest version.
     */
    updated_at: utcDateTime;

    /**
     * A short summary of the indexed text (`current_version_id`), generated after processing. Only on
     * `GET /v2/entries`, `GET /v2/entries/{entry_id}` and `view=meta` reads, and only once one exists: absent for text too short to
     * summarize, on deployments that do not summarize, and after an edit until the new text is summarized. Withheld for
     * a conversation with forget requests in effect, whose summary was written from the unmasked text (the File Card
     * reports `state.summary: withheld` for the same case). Not on write receipts.
     */
    summary?: string;

    /** Null for an Entry without a path, such as a URL or a conversation. */
    file: DevEntryFile | null;

    /** How far processing has progressed, and which version search is serving. */
    knowledge: DevEntryKnowledge;

    /** Null unless the Entry was written as a memory. */
    memory: DevEntryMemory | null;

    /** True when this Entry is kept out of memory distillation. Any Entry can have it, so it is not under `memory`. */
    memory_exclude: boolean;

    /** Your role in the Entry's Space and the capabilities of the key you are using. */
    access: DevEntryAccess;

    /** Only in the trash listing (`GET /v2/entries?trashed=true`). */
    trash?: DevEntryTrash;
  }

  /** Where a trashed Entry was. Its path is free again while it is in the trash, so `file` is null. */
  model DevEntryTrash {
    /** When it went to the trash. For an Entry without a path, when its cleanup finished, moments later. */
    deleted_at: utcDateTime;

    /** The path a file had. `POST /v2/entries/{id}/restore` puts it back there. Absent for an Entry without a path. */
    path?: DevPath;

    /** The delete that trashed a file. `restore` in `tree/operations` takes it and brings back everything that delete removed. */
    delete_batch_id?: DevId;

    /** Who moved a file to the trash: a principal id. Absent for an Entry without a path. */
    deleted_by?: DevId;

    /** Size in bytes of its latest version, the same as `file.size` had. Absent when it has no stored size. */
    size?: int64;
  }

  /**
   * A new title is a new version: the title is part of what gets indexed, and versions do not change. The same title
   * does nothing. A file's title is its name, so `title` on a file returns 422: rename it with `tree/operations`. Send
   * at least one field.
   */
  model DevUpdateEntryRequest {
    /** A new title, 1 to 512 characters. Not supported on a file: rename it with `tree/operations`. */
    @minLength(1)
    @maxLength(512)
    title?: string;

    /**
     * Replaces the Entry's metadata as a whole: send every key you want to keep, or `{}` to clear it. It does not
     * create a version. Works on any Entry, a file included. Filters see the change once the Entry is reindexed,
     * usually within seconds.
     */
    metadata?: DevMetadata;

    /**
     * Changes metadata key by key instead of replacing it: a key with a value is set, a key with `null` is
     * removed, and the keys you do not mention stay. Two callers changing different keys do not overwrite each
     * other. Not together with `metadata`. The result still holds at most 32 values.
     */
    metadata_patch?: Record<string | string[] | null>;

    /**
     * `true` retires the facts distilled from this Entry and stops distilling it; search and reading are unaffected.
     * `false` distills it again, without restoring facts you previously forgot or corrected.
     */
    memory_exclude?: boolean;

    /**
     * When the source itself happened. `null` clears it, and retrieval's time filter goes back to when the Entry
     * was written. It does not make a version; filters see the change once the Entry is reindexed, usually within
     * seconds. Memories already distilled keep the time they were given.
     */
    occurred_at?: utcDateTime | null;
  }

  union DevContentView {
    "text",
    "table",
    "recognized",
  }

  /** The first sheet and at most its first 200 rows; `row_count` is the whole sheet. */
  model DevTableContent {
    /** Column headers, in order. */
    columns: string[];
    /** At most the first 200 rows, each a list of cell texts in column order. */
    rows: string[][];
    /** Rows in the whole sheet, which can be more than `rows` holds. */
    row_count: int32;
  }

  /** One heading of the text a window was cut from. */
  model DevContentWindowHeading {
    /** ATX heading level, 1 to 6. */
    @minValue(1) @maxValue(6) level: int32;
    title: string;
    /** Where the heading line starts, in Unicode code points: usable as `offset`. */
    offset: int32;
  }

  /** Where a window of `view=text` sits in the whole text. All counts are Unicode code points. */
  model DevContentWindow {
    /** Where `text` starts in the whole text. An `offset` past the end is brought back to the end. */
    offset: int32;
    /** How many characters `text` holds. */
    returned_chars: int32;
    /** How many characters the whole text holds. */
    total_chars: int32;
    /** Whether more text follows this window. */
    truncated: boolean;
    /** The `offset` of the next window. Present only when `truncated`. */
    next_offset?: int32;
    /** Headings of the whole text, at most 60, when the response is not the whole text. */
    outline?: DevContentWindowHeading[];
  }

  /**
   * Read a part of `view=text` instead of the whole text. Both are counted in Unicode code points, the unit of
   * `anchor.char_start` on a File Card and of `char_start` on evidence. With either one the response carries
   * `content_window`; with neither it is the whole text. Other views return 422.
   */
  model DevTextWindowQuery {
    /** Where the window starts: 0, a `content_window.next_offset`, or a heading's offset. */
    @minValue(0)
    @maxValue(2000000)
    @query
    offset?: int32;

    /**
     * How many characters the window holds at most: 1 to 100,000, and 16,000 when only `offset` is given. A window
     * that does not reach the end stops at a line break where it can, so it may hold fewer.
     */
    @minValue(1)
    @maxValue(100000)
    @query
    max_chars?: int32;
  }

  model DevEntryContent {
    entry_id: DevId;
    version_id: DevId;
    /** The view this is: `text`, `table`, or `recognized`. */
    view: DevContentView;
    /** The content as text. Absent on the `table` view. With `offset` or `max_chars` on `view=text`, that window of it. */
    text?: string;
    /** Only when `view=text` was read with `offset` or `max_chars`: where `text` sits in the whole text. */
    content_window?: DevContentWindow;
    /** The content as a table. Only on the `table` view. */
    table?: DevTableContent;
  }

  /**
   * How far processing of one version has progressed. `accepted`: stored, not yet picked up. `processing`: being parsed
   * and indexed. `published`: done and serving search. `no_recallable_content`: done, and there was nothing to index
   * (an empty file, an image without text); not an error. `failed`: processing gave up; `POST .../reprocess` retries
   * it. `discarded`: an edit whose processing failed, set aside while the previous version keeps serving search. On the
   * Entry these read as `knowledge.state`: `published` and `no_recallable_content` are `indexed`, `failed` is `failed`,
   * and the rest are `readable`, or `searchable` while the freshness buffer already finds the text.
   */
  union DevVersionStatus {
    "accepted",
    "processing",
    "published",
    "no_recallable_content",
    "failed",
    "discarded",
  }

  /** One immutable version of an Entry. Its content never changes; only `status` moves while it is processed. */
  model DevVersion {
    /** Starts with `ver_`. */
    id: DevId;

    /** The Entry this is a version of. */
    entry_id: DevId;

    /** How far processing has progressed. */
    status: DevVersionStatus;

    /** The version this one replaced. Absent on the first version. */
    updated_from?: DevId;

    /** The note its author attached, like a commit message. */
    message?: string;

    /** Who wrote it. */
    author_principal_id?: DevId;

    /** When it was written. For a file this is the modification time of that content. */
    created_at: utcDateTime;

    /**
     * How the version's bytes were written: a partial edit (`PATCH files`) or a whole new original. Recorded since
     * 2026-12-04; absent on versions written before.
     */
    edit?: DevVersionEdit;
  }

  /**
   * How a version's bytes were written. `create`: the first version of an Entry (a new path, an upload, a copy).
   * `patch`: `PATCH files` replaced text in the previous version. `rewrite`: the whole original was replaced
   * (`PUT files`, an upload over a path, a revert, a branch merge). An accepted proposal reports how the proposal was
   * written.
   * Import keeps what the exported version recorded.
   */
  union DevVersionEditKind {
    "create",
    "patch",
    "rewrite",
  }

  model DevVersionEdit {
    kind: DevVersionEditKind;

    /** `patch`: the number of places replaced. */
    edits?: int32;

    /**
     * Bytes changed against the previous version. `patch`: the UTF-8 bytes the edits removed plus the bytes they added,
     * counted edit by edit. `create`: the size. Absent on `rewrite`, where it is not measured.
     */
    bytes_changed?: int64;

    /** Size of this version's original, in bytes. */
    size_bytes?: int64;

    /** Size of the previous version's original, in bytes, when it was recorded. `patch` and `rewrite` only. */
    previous_size_bytes?: int64;
  }

  /** What a diff compared: the original bytes of two text files, or the text processing extracted from anything else. */
  union DevDiffBasis {
    "original",
    "text",
  }

  /**
   * Why `unified_diff` is absent. `too_large`: over 1 MiB or too many changed lines. `not_text`: a binary file with no
   * extracted text. `content_not_ready`: one side is still being processed; ask again later.
   */
  union DevDiffOmitted {
    "too_large",
    "not_text",
    "content_not_ready",
  }

  /**
   * A short-lived signed URL for the original bytes. Anyone holding it can fetch them until `expires_at`, and
   * revoking the key does not stop that: treat it like the key. The URL has no file name in it.
   */
  model DevContentUrl {
    /** The signed URL. Fetch it with a plain `GET`. */
    url: url;
    /** Always `GET`. */
    `method`: "GET";

    /** UTC. At most 5 minutes after the request. */
    expires_at: utcDateTime;

    entry_id: DevId;
    version_id: DevId;
    /** Size of the original in bytes. */
    size_bytes: int64;

    /**
     * The response carries this `Content-Type`, `Content-Disposition: attachment`, and
     * `Cache-Control: private, no-store`.
     */
    media_type: string;

    /** Hex SHA-256 of the original bytes, when known. */
    sha256?: string;
  }

  /**
   * `code` is `content_url_unavailable`: this original is kept on the server, not in object storage, so there is no URL
   * to sign. Read `GET .../content?view=raw` instead.
   */
  model DevContentUrlUnavailableError {
    @statusCode _: 409;
    @body body: DevErrorResponse;
  }

  alias DevContentUrlErrors = DevReadErrors | DevContentUrlUnavailableError;

  /**
   * Two versions of one Entry. `identical` compares the bytes' SHA-256 without reading them, and an identical pair has
   * an empty `unified_diff`. Text files of at most 1 MiB compare their original bytes; anything else compares the text
   * processing extracted, once both versions are processed.
   */
  model DevVersionDiff {
    entry_id: DevId;
    from_version_id: DevId;
    to_version_id: DevId;
    /** True when both versions hold the same bytes. */
    identical: boolean;
    basis: DevDiffBasis;
    /** The differences in unified diff format. Empty when `identical`; absent when `diff_omitted` is set. */
    unified_diff?: string;
    diff_omitted?: DevDiffOmitted;
  }

  /**
   * One step up a copy chain. A source you cannot see is `visible: false` with no ids, and the chain stops there. A
   * purged source keeps its ids, with `purged: true`.
   */
  model DevLineageRef {
    /** False when you cannot see the source: it has no ids and the chain stops there. */
    visible: boolean;
    entry_id?: DevId;
    version_id?: DevId;
    /** True when the source has been purged. Its ids are still given. */
    purged?: true;
  }

  union DevLineageOriginKind {
    "created",
    "copy",
    "branch_merge",
  }

  model DevLineageOrigin {
    /** `created`: written directly. `copy`: copied from another Entry. `branch_merge`: first written by a branch merge. */
    kind: DevLineageOriginKind;

    /** For `copy`: the Entry and version it was copied from. */
    source?: DevLineageRef;

    /** For `branch_merge`: the branch, by id only. Branches are reclaimed after they close. */
    branch_id?: DevId;

    /** For `copy`, when the source was itself a copy: further up, nearest first, at most 16. */
    chain?: DevLineageRef[];

    /** The chain goes on past 16 steps. */
    chain_truncated?: true;
  }

  /**
   * How a version came about. Versions merged before branch merges were recorded report `edit`. `title` is a new title
   * over the same bytes.
   */
  union DevVersionKind {
    "create",
    "edit",
    "revert",
    "title",
    "proposal_accept",
    "branch_merge",
    "copy",
  }

  model DevLineageVersion {
    version_id: DevId;

    /** The versions this one was written on top of. Empty on the Entry's first version. */
    parent_version_ids: DevId[];

    /** When the version was written. */
    created_at: utcDateTime;
    author_principal_id?: DevId;
    kind: DevVersionKind;

    /** For `revert`. */
    restored_from?: DevId;

    /** For `proposal_accept`. */
    proposal_id?: DevId;

    /** For `branch_merge`. */
    branch_id?: DevId;

    /** The version's message, when it has one. */
    message?: string;

    /**
     * The conversation this version came from: the `session_id` the file write carried. Look the conversation up with
     * `GET /v2/entries?metadata={"session_id":"…"}`. Absent when the write named none; a revert or a copy does not
     * inherit it.
     */
    session_id?: string;

    /**
     * The key and client that wrote the version, as in the request log. Only for a `tenant_admin` with
     * `knowledge:manage` and a key without Space or metadata restrictions; absent on versions written before attribution
     * was added, or without a request (background work).
     */
    written_by?: DevVersionWriter;

    /** How the version's bytes were written; absent on versions written before 2026-12-04. */
    edit?: DevVersionEdit;
  }

  model DevVersionWriter {
    key_id?: DevId;
    client?: string;
    /** For `mcp`: the name the client gave in `initialize`. */
    client_name?: string;
    client_version?: string;
  }

  /** Where an Entry came from, and one page of its versions, newest first. Who copied it is not listed. */
  /** One heading of a document's outline. */
  model DevFileCardHeading {
    /** ATX heading level, 1 to 6. */
    @minValue(1) @maxValue(6) level: int32;
    title: string;
    /** Where the heading line starts, in Unicode code points of the text view: pass it as `offset` to a text read. */
    anchor: { char_start: int64 };
  }

  /** A memory distilled from this Entry, as `GET /v2/memories?entry_id=` lists it to the caller. */
  model DevFileCardFact {
    memory_id: string;
    text: string;
    kind: string;
    status: "candidate" | "confirmed";
    valid_from?: utcDateTime;
    valid_to?: utcDateTime;
  }

  /** The inferred type of a table column: the cell types the parser recorded on the data rows. */
  union DevFileCardColumnType {
    "text",
    "number",
    "date",
    "boolean",
    /** Cells of more than one type. */
    "mixed",
    /** No non-empty cell. */
    "empty",
  }

  /** The first sheet of a table. */
  model DevFileCardTable {
    /** The sheet's name; null for CSV and TSV. */
    sheet: string | null;
    /** Number of sheets. */
    sheets: int32;
    /** Data rows below the header row. */
    rows: int64;
    columns: { name: string; type: DevFileCardColumnType }[];
    /** The parser stopped before the end of the sheet (size limits). */
    truncated: boolean;
  }

  /**
   * Lineage that already exists. `copied_from`: this file is a copy of that one. `superseded_by` / `supersedes`:
   * near-duplicate detection judged that one the newer version of this one, or the other way round. `derived_from`:
   * this version was generated from that source version.
   */
  union DevFileCardRelation {
    "copied_from",
    "superseded_by",
    "supersedes",
    "derived_from",
  }

  model DevFileCardRelated {
    entry_id: DevId;
    version_id: DevId;
    path?: DevPath;
    url?: url;
    title: string;
    why: DevFileCardRelation;
  }

  /**
   * How complete the card is. `summary`: `pending` while summarizing is scheduled, `absent` when there is none (text
   * too short, or the deployment does not summarize), `withheld` for a conversation with forget requests in effect.
   * `outline`: `not_parsed` before the version is parsed or when parsing failed, `not_recorded` for documents parsed
   * before outlines were recorded (reprocess the Entry to record one). `memory` is `none` for Entries that are not
   * distilled. `card_complete` is true when no part is still being produced.
   */
  model DevFileCardState {
    knowledge: DevKnowledgeState;
    memory: "pending" | "ready" | "skipped" | "failed" | "none";
    summary: "ready" | "pending" | "absent" | "withheld";
    outline: "recorded" | "not_recorded" | "not_parsed" | "withheld";
    card_complete: boolean;
  }

  /**
   * What an Entry holds, without reading it: the summary, outline, memories distilled from it, the shape of a table,
   * and lineage to other Entries. Read-only and derived from what processing stored; every part is read under the same
   * visibility as the Entry, and a related Entry the caller cannot read is left out. It describes the version search
   * serves (`current_version_id`), or the latest while the first version is processing.
   */
  model DevFileCard {
    entry_id: DevId;
    version_id: DevId;
    space_id: DevId;
    title: string;
    /** Present for files. */
    path?: DevPath;
    /** Present for Entries written from a URL. */
    url?: url;
    media_type: string;
    summary: string | null;
    /** Null when `state.outline` is not `recorded`. Empty when the text has no headings. At most 60, shallow levels first. */
    outline: DevFileCardHeading[] | null;
    /** At most 20; list the rest with `GET /v2/memories?entry_id=`. */
    key_facts: DevFileCardFact[];
    /** There are more than 20 memories. */
    key_facts_truncated?: true;
    /** Null unless the Entry is a table (CSV, TSV, spreadsheet). */
    table: DevFileCardTable | null;
    /** At most 20. */
    related: DevFileCardRelated[];
    state: DevFileCardState;
  }

  model DevLineage {
    entry_id: DevId;
    /** How the Entry came to exist. */
    origin: DevLineageOrigin;
    /** One page of its versions, newest first. */
    data: DevLineageVersion[];
    next_cursor?: DevCursor;
  }

  model DevUpdateVersionMessageRequest {
    /** The version's new message, at most 120 characters. */
    @maxLength(120)
    message: string;
  }

  model DevFileDeletion {
    entry_id: DevId;
    /** Always true: the file is in the trash. */
    deleted: true;
  }

  model DevRevertRequest {
    /** The id of the version to revert to; its content becomes the new latest version. */
    version_id: DevId;
  }

  /**
   * Why processing failed.
   *
   * Codes worth handling: `url_fetch_failed` (the page could not be fetched), `url_no_readable_content` (fetched, but
   * there is no article text on it: ingest the text itself), `unsupported_input`, `document_too_large`, `no_chunks`
   * (nothing searchable came out), `extraction_timeout` (reading the file took longer than its time budget, about 20 s
   * plus 1 s per MiB, and was stopped: the file is stored; convert it to PDF or plain text, or split it, and ingest it
   * again), `upload_integrity_mismatch`, `upload_type_mismatch`, `not_configured` (this
   * deployment has no image or speech recognition, or another step the content needs: the file is stored and readable,
   * and can be reprocessed once that step is enabled), `quota_exceeded` (the account's monthly model quota on the
   * `free` plan cannot cover this step, for example transcribing a long recording, so it was not run: the file is stored;
   * reprocess it next month or after the plan is upgraded). Other failures are `job_failed` or a code of their own; treat a
   * code you do not know as a failed job.
   *
   * `upload_type_mismatch` is a processing failure: the bytes do not look like the media type the file declared. It is
   * not the request error `upload_media_type_mismatch`, which `POST /v2/uploads/{upload_id}/complete` returns when the
   * stored object's media type differs from the one the upload declared.
   */
  model DevProcessingFailure {
    /** Stable failure code. Branch on this. */
    code: string;
    /** English text for people. It may change. */
    message: string;
  }

  /**
   * Why distillation does not run for a version, or waits longer than usual.
   *
   * - `memory_excluded`: the Entry has `memory_exclude`.
   * - `distill_disabled`: this deployment has memory distillation turned off.
   * - `model_not_configured`: this deployment has no model for distillation.
   * - `distill_paused`: distillation is paused for the account until its usage period resets; it resumes by itself.
   * - `processing_failed`: the version failed processing; the processing `error` says why.
   * - `nothing_to_distill`: the version has no text to distill.
   * - `distill_unavailable`: distillation does not run here now. What a caller sees instead of `distill_disabled` and
   *   `model_not_configured` unless its key belongs to a `tenant_admin` or holds `knowledge:manage`, and is not limited
   *   to Spaces or to a metadata scope: those two describe how the deployment is set up. Such a caller sees `pending`
   *   without a reason where an admin sees `distill_paused`, which tells that the account reached its usage limit.
   *
   * More reasons may be added. Treat one you do not know as the state alone.
   */
  union DevMemoryProcessingReason {
    "memory_excluded",
    "distill_disabled",
    "model_not_configured",
    "distill_paused",
    "processing_failed",
    "nothing_to_distill",
    "distill_unavailable",
  }

  /**
   * Memory distillation of a version: for a conversation batch, for a text or web page written through `ingest`, and,
   * where files are distilled as document memory (`MIRABASE_DEVELOPER_FILE_MEMORY=distill`), for a file written by
   * path. It runs after the version is indexed, so a processing job can be `succeeded` while this is still `pending`.
   * Memories from a document take effect only when its writer holds `memory:confirm`, is not an agent in `proposal`
   * mode and did not write it through an MCP tool call; otherwise they are candidates for review.
   */
  @example(#{
    state: "skipped",
    reason: "model_not_configured",
    remediation: #{ action: "write_memories_directly", doc_url: "https://api.mirabase.io/llms.txt" },
  })
  model DevMemoryProcessing {
    /**
     * `pending` until distillation has finished. Then `ready`: what it wrote is in `GET /v2/memories`. `failed` when
     * distillation gives up. `skipped` when it does not run for this version; `reason` says why. A skip by policy (no
     * `reason`: the text is too short or has nothing worth distilling; `nothing_to_distill`; `memory_excluded`) does
     * not make the write `degraded`.
     */
    state: "pending" | "ready" | "skipped" | "failed";

    /** Only when `state` is `ready`: how many memories the version wrote, candidates included. 0 means it found nothing to keep. */
    count?: int32;

    /**
     * With `skipped`: why distillation does not run. With `pending`: only `distill_paused`, when the wait is longer than
     * usual, and only for a caller that can see the account's state. Absent on `skipped` only when the service cannot tell. A version distilled before
     * the deployment stopped distilling is still `ready`.
     */
    reason?: DevMemoryProcessingReason;

    /**
     * Only with a `reason` you can act on, in the same shape as on an error. `clear_memory_exclude`: set
     * `memory_exclude` to false with `PATCH /v2/entries/{id}`. `write_memories_directly`: this deployment does not
     * distill, so write the memories yourself with `POST /v2/memories`. `review_usage`: see `GET /v2/usage`.
     * `wait_and_retry`: poll again later.
     */
    remediation?: DevRemediation;
  }

  /**
   * Where the latest version is in processing. `queued`: stored, no step has started. `extracting`: its text is being
   * extracted. `indexing`: its chunks are being embedded and written to the search indexes. `enriching`: search finds
   * it; relations, a summary or memories are still being produced. `ready`: every step has finished.
   * `failed`: processing gave up.
   */
  union DevProcessingStage {
    "queued",
    "extracting",
    "indexing",
    "enriching",
    "ready",
    "failed",
  }

  /** Work that runs after an Entry becomes searchable. Search does not wait for it. */
  union DevEnrichment {
    "relations",
    "summary",
    "memory",
  }

  /** Why the current step has not started yet. */
  model DevProcessingQueue {
    /**
     * Due jobs of this account that start before this one. Jobs of other accounts are not counted. For a key limited
     * to some Spaces or to metadata, only jobs in the same Space count (and, with metadata, only files the key can read).
     */
    position: int32;

    /** Seconds since the step was queued. */
    waited_seconds: int32;

    /**
     * `capacity`: every worker is busy; it starts when one is free. Work from other Spaces and accounts takes turns
     * with it, so a large import elsewhere does not hold it back. `retry`: the previous attempt failed and the step
     * runs again after a short delay. `paused`: the operator paused processing for this account; the step keeps its
     * place and runs after processing resumes. A key limited to some Spaces or to metadata sees `capacity` instead of
     * `paused`.
     */
    waiting_for: "capacity" | "retry" | "paused";
  }

  /** How many of the main steps (extract the text, index it, publish it to search) are done. */
  model DevProcessingProgress {
    done: int32;
    total: int32;
  }

  /** Processing of an Entry's latest version: the one place that says whether a write is searchable yet. */
  model DevEntryProcessing {
    entry_id: DevId;

    /** The latest version, which is the one being reported. */
    version_id: DevId;

    /** Terminal when `published`, `no_recallable_content`, `failed`, or `discarded`. */
    status: DevVersionStatus;

    /** The same value as `knowledge.state` on the Entry. */
    knowledge_state: DevKnowledgeState;

    /** Only when `status` is `failed`. */
    error?: DevProcessingFailure;

    /** Where the latest version is now. Search finds it from `enriching` on. */
    stage: DevProcessingStage;

    /** The main steps done so far. */
    progress: DevProcessingProgress;

    /** Only while the current step waits to start. */
    queue?: DevProcessingQueue;

    /** Only while `stage` is `enriching`: what still runs. */
    enrichments?: DevEnrichment[];

    /** Only on a conversation batch, or a file, text or web page distilled as document memory: where memory distillation is. Wait for it to leave `pending` before reading the memories. */
    memory?: DevMemoryProcessing;

    /** Only with `include=memory_changes`, once `memory.state` is `ready`: what distilling this batch changed. */
    memory_changes?: DevMemoryChange[];

    /** The status of `version_id` in the shape write receipts use (`status` here is the version status). */
    write_status?: DevWriteStatus;

    /**
     * Only when memory distillation covers just the start of this Entry's text: a long text is distilled in windows of
     * about 6,000 characters, and one Entry distills at most a fixed number of them, depending on the plan (20 on the
     * `free` plan). The rest of the text is stored and searchable; it is not distilled into memories. Split the text
     * into smaller Entries to have all of it distilled.
     */
    distill_coverage?: DevDistillCoverage;
  }

  /** How much of a long text memory distillation covers. */
  model DevDistillCoverage {
    /** Always `window_limit`: the plan's limit on windows per Entry was reached. More reasons may be added. */
    reason: string;

    /** Windows distilled, from the start of the text. */
    windows_distilled: int32;

    /** Windows the whole text would take. */
    windows_total: int32;

    /** Characters (UTF-16 code units) from the start of the text that distillation covers. */
    chars_distilled: int32;

    /** Characters of the whole text. */
    chars_total: int32;
  }

  /** The memory an `updated` memory took over from. */
  model DevReplacedMemory {
    id: string;
    text: string;
  }

  /**
   * One memory that distilling a conversation batch or a file touched. Only memories you can read are listed, in the order they
   * were distilled, at most 200.
   */
  @example(#{
    event: "updated",
    id: "distill:ent_01JD2M9B2D:lives_in_hangzhou",
    kind: "profile",
    text: "User moved to Hangzhou.",
    status: "confirmed",
    replaces: #{ id: "distill:ent_01JCZX7Q40:lives_in_shanghai", text: "User lives in Shanghai." },
  })
  model DevMemoryChange {
    /**
     * `added`: a new memory. `updated`: a new memory that is the new value of something already remembered;
     * `replaces` is the value it took over from, which stays readable with `replaced_by`. Reported only where the
     * deployment tracks revisions; elsewhere a new value is `added`. `unchanged`: the Space already had a memory
     * saying the same sentence, from another Entry; `id`, `kind` and `text` are that existing memory's.
     */
    event: "added" | "updated" | "unchanged";

    /** The memory's id, as `GET /v2/memories/{id}` takes it. */
    id: string;

    /** `preference`, `profile`, `decision`, `event` and the like. */
    kind: string;

    /** The remembered sentence. */
    text: string;

    /** `candidate` memories wait for review and stay out of retrieval until confirmed. */
    status: "candidate" | "confirmed";

    /** Only on `updated`. */
    replaces?: DevReplacedMemory;
  }

  /**
   * What a job does. `processing`: parses and indexes a version, from `ingest`, `reprocess`, or a purge. `tree`: a tree
   * operation, merge, export, or import run as a job; ids start with `tjb_`. `dream`: one offline memory consolidation
   * run; ids start with `drm_`.
   */
  union DevJobKind {
    "processing",
    "tree",
    "dream",
  }

  /**
   * Where a job is. `queued`: waiting to start. `running`: in progress. `succeeded`: done; a processing job succeeds
   * only once its version is `published` or `no_recallable_content`. `failed`: done without success; `error` says why.
   * `cancelled`: the service stopped a processing job before it finished; tree jobs and dreams never report it.
   */
  union DevJobStatus {
    "queued",
    "running",
    "succeeded",
    "failed",
    "cancelled",
  }

  /** For a processing job, `code` and `message` are the same as on `GET /v2/entries/{id}/processing`. */
  model DevJobFailure {
    /** Stable failure code. Branch on this. */
    code: string;
    /** English text for people. It may change. */
    message: string;

    /** For a tree job: the request field the error is about, the same as the synchronous error would name. */
    field?: string;
  }

  /** How far a tree job got. `done` counts nodes, merge paths, exported files, or archive members handled so far. */
  model DevJobProgress {
    /** Units of work handled so far. */
    done: int32;

    /** Known once the job has counted its work. */
    total?: int32;
  }

  /** What a tree job did. Only counts and ids, apart from a failed merge's first 100 `conflicts`. */
  model DevTreeJobResult {
    /**
     * A recursive delete: the id to pass to `restore`, which brings back everything the job deleted, including the part
     * done before a failure.
     */
    delete_batch_id?: DevId;

    /** Files copied so far. */
    copies?: int32;

    /** Nodes restored. */
    restored?: int32;

    /** A merge: paths written to main. */
    merged?: int32;

    /** A merge: files proposed instead of written. */
    proposed?: int32;
    /** A merge, an export, or an import: items left out. */
    skipped?: int32;

    /** A merge that failed with `merge_conflict`: the first 100 conflicting paths. */
    @maxItems(100)
    conflicts?: DevMergeConflict[];

    /** An export: files in the archive. `skipped` counts files with no bytes to export. */
    files?: int32;

    /** An export: total bytes of the files in the archive. */
    bytes?: int64;

    /** An export that succeeded: the archive. Download it with `GET /v2/jobs/{job_id}/content-url`. */
    archive?: DevArchive;

    /**
     * An import: new files created. `skipped` counts members left alone (`on_conflict: "skip"`, the same bytes, or
     * outside `files/` in an exported archive).
     */
    created?: int32;

    /** An import: files that already existed and got a new version. */
    updated?: int32;
    /** An import: members that could not be written. */
    failed?: int32;

    /** An import: the first 100 members that could not be written, by index in the archive. Never their paths. */
    @maxItems(100)
    failures?: DevImportFailure[];
  }

  /** An export's archive. Deleted after `expires_at`, or as soon as a file in the Space is purged. */
  model DevArchive {
    /** Size of the archive in bytes. */
    size_bytes: int64;

    /** Hex SHA-256 of the archive. */
    sha256: string;

    /** `application/x-tar`. */
    media_type: string;

    /** When the archive is deleted. */
    expires_at: utcDateTime;
  }

  /** One archive member an import could not write. */
  model DevImportFailure {
    /** The member's position in the archive, from 0, counting every member (`manifest.json` too). */
    index: int32;

    /** Why, as an error code: `invalid_path`, `reserved_path`, `path_conflict`, `unsupported_member`, `payload_too_large`, `proposal_required`… */
    code: string;
  }

  /**
   * Work that outlives the request. Three kinds share this shape.
   *
   * A processing job comes from `ingest` and `reprocess`. It follows the whole chain of its version (`parse`, `index`,
   * `publish`): `stage` is where the chain is now, and `status` is `succeeded` only once the version is indexed,
   * `failed` when processing gives up. `purge` is a job of its own with `stage` `purge`.
   *
   * A tree job (ids starting `tjb_`) comes from `Prefer: respond-async`, exports, and imports. Its `stage` is
   * `tree.move`, `tree.delete`, `tree.restore`, `tree.copy`, `branch.merge`, `space.export`, or `space.import`; its
   * `status` is never `cancelled`. Only whoever started it and the Space owner can read it. Finished tree jobs are kept
   * for 7 days.
   *
   * A dream (ids starting `drm_`, only with memory dreaming enabled) has `stage` `memory.dream`.
   *
   * Poll every second or two; a job has no long poll.
   */
  model DevJob {
    id: DevId;

    /**
     * Which of the three this is: `processing` (from `ingest`, `reprocess`, a purge), `tree` (ids starting `tjb_`), or
     * `dream` (ids starting `drm_`). It tells you which vocabulary `stage` uses and which fields to expect.
     */
    kind: DevJobKind;

    /** `queued`, `running`, then `succeeded`, `failed`, or `cancelled`. */
    status: DevJobStatus;

    /** What the job is doing, as described above. */
    stage: string;

    /** Processing jobs: the Entry being processed. */
    entry_id?: DevId;
    /** Processing jobs: the version being processed. */
    version_id?: DevId;

    /** Only when `status` is `failed`. */
    error?: DevJobFailure;

    /** Processing jobs of a conversation batch, or of a file, text or web page distilled as document memory: where memory distillation is. `status` does not wait for it. */
    memory?: DevMemoryProcessing;

    /** Tree jobs. */
    space_id?: DevId;

    progress?: DevJobProgress;
    result?: DevTreeJobResult;

    /** Imports: how many imported files went on the processing queue, and roughly how long the account's queue needs. */
    queue?: DevQueueEstimate;

    /** When the job was created. */
    created_at: utcDateTime;
    /** When the job last changed state or made progress. */
    updated_at: utcDateTime;
  }

  /** A file copied from this Entry with `tree/operations` `copy`. */
  model DevEntryCopy {
    entry_id: DevId;

    /** The source version the copy started from. */
    source_version_id: DevId;

    space_id: DevId;
    /** When the copy was made. */
    created_at: utcDateTime;
  }

  model DevJobReceipt {
    /** Poll `GET /v2/jobs/{job_id}` until `status` is `succeeded` or `failed`. */
    job_id: DevId;

    /** `reprocess` only: the version being processed. */
    version_id?: DevId;

    /** `reprocess` only: the processing status of `version_id`, read when this response was built. */
    status?: DevWriteStatus;
  }

  model DevPurgeTrashRequest {
    /** Erase only what this one delete removed. Without it, everything in the Space's trash that you can see. */
    delete_batch_id?: DevId;
  }

  /** One Entry that was erased, and the job finishing the erasure. */
  model DevPurgedEntry {
    entry_id: DevId;
    job_id: DevId;
  }

  model DevPurgeTrashReceipt {
    /** The Entries erased by this call, at most 100. */
    purged: DevPurgedEntry[];

    /** True when the trash still holds more: call again. */
    has_more: boolean;
  }

  @route("/v2/spaces/{space_id}/trash")
  @tag("Entries")
  interface Trash {
    @post
    @route("/purge")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:manage")
    @doc("Erase what is in this Space's trash: the same as `POST /v2/entries/{id}/purge` for each trashed Entry you can see, so it needs `knowledge:manage` and the Space owner role, cannot be undone, and frees storage quota immediately. At most 100 Entries a call; `has_more` says to call again, and calling again is always safe. `delete_batch_id` erases only what one delete removed. List the trash first with `GET /v2/entries?trashed=true`.")
    @summary("Empty the trash")
    purge(@path space_id: DevSpaceRef, @body body?: DevPurgeTrashRequest, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevPurgeTrashReceipt; } | DevWriteErrors;
  }

  @route("/v2/entries")
  @tag("Entries")
  interface Entries {
    @get
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("Entries visible to the caller, optionally narrowed to one Space (`space_id`, which also takes `default` or `ext:<external_id>`). Memories and Agent profiles are not listed here. Ordered by id, descending; the order is stable while you page. `trashed=true` lists the trash instead: Entries that were deleted and can still be restored, each with `trash` (when it was trashed, and the path a file had). `q` and `state` narrow either list. A purged Entry is in neither list. A member with a `read_root` sees no trashed Entries. Needs `knowledge:read`.")
    @summary("List Entries")
    list(
      ...DevPageQuery,

      /** Keep the Entries of this Space. Accepts a Space id, `default`, or `ext:<external_id>`, as in a path. */
      @query space_id?: DevSpaceRef,

      /** `true` lists the trash instead of the live Entries. */
      @query trashed?: boolean,

      /**
       * Keep the Entries whose metadata has these values: a JSON object, URL-encoded, such as `{"status":"final"}`.
       * Every key must match exactly; 1 to 8 keys. For a key that holds a list, the value must be one of them.
       */
      @query metadata?: string,

      /**
       * Keep the Entries whose title or file path contains this, ignoring case: 1 to 200 characters, a literal match
       * for browsing, not retrieval. To find Entries by meaning, call `search`.
       */
      @minLength(1)
      @maxLength(200)
      @query
      q?: string,

      /** Keep the Entries whose `knowledge.state` is this, such as `failed` to list what processing gave up on. */
      @query state?: DevKnowledgeState,

      ...DevRequestHeaders,
    ):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevPage<DevEntry>; } | DevReadErrors;

    @get
    @route("/{entry_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("Read one Entry: its `file` (path, size, media type, and ETag) when it has a path, `latest_version_id`, `metadata`, and `occurred_at`. Needs `knowledge:read`. Returns 404 `not_found` if the Entry does not exist or the caller cannot see it.")
    @summary("Read an Entry")
    read(@path entry_id: DevId, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevEntry; } | DevReadErrors;

    @patch
    @route("/{entry_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("Change an Entry's `title`, `metadata`, `metadata_patch`, `memory_exclude`, or `occurred_at`; send at least one. A new `title` writes a new version; the others do not. A file's title is its name: rename or move it with `tree/operations`. Needs `knowledge:write`.")
    @summary("Update an Entry")
    update(@path entry_id: DevId, @body body: DevUpdateEntryRequest, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevEntry; } | DevWriteErrors;

    @delete
    @route("/{entry_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("Move an Entry to the trash. Requires `knowledge:write` and at least the `editor` role, the same as `DELETE files`; if the Entry is a file, its path moves to the trash with it. `restore` brings it back. A second delete returns 404 `not_found`.")
    @summary("Move an Entry to the trash")
    delete(@path entry_id: DevId, ...DevIfMatchRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevFileDeletion; } | DevWriteErrors;

    @get
    @route("/{entry_id}/content")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("The same views as `GET files`, by id: `view=raw` (default) returns bytes, `meta` returns the Entry, and the rest return a content view. An Entry ingested from a URL has no raw bytes: `view=raw` returns 422 `view_not_available`; read `view=text` instead. With `view=raw`, `Range`, `If-Range`, and `If-None-Match` work as on `GET files`. With `as_of`, the version the Entry had at that moment is read (the newest one written by then; a proposal or a discarded edit never counts), for any moment however old, and the response carries `Mirabase-As-Of`; a moment before the Entry existed returns 404, and `view=meta` returns 422 `view_not_available`. Needs `knowledge:read`.")
    @summary("Read an Entry's content")
    content(
      @path entry_id: DevId,

      /**
       * Which form of the content to return: `raw` (the default) for its bytes, `meta` for the Entry, or `text`,
       * `table`, or `recognized` for a processed view.
       */
      @query view?: DevFileView,

      /**
       * The id of a version of this Entry to read instead of the latest. Not supported with `view=meta` (returns 422).
       */
      @query version?: DevId,
      ...DevAsOfQuery,
      ...DevTextWindowQuery,

      /** One range: `bytes=0-99`, `bytes=100-`, or `bytes=-100`. Applies to `view=raw` only; other views ignore it. */
      @header("Range") range?: string,

      /** An `ETag`. If the content has changed, returns the full new content (200) instead of a range (206). */
      @header("If-Range") ifRange?: string,

      /** An `ETag` you already hold. With `view=raw`, returns 304 with no body if the bytes have not changed. */
      @header("If-None-Match") ifNoneMatch?: string,
      ...DevRequestHeaders,
    ):
      | {
        @statusCode _: 200;
        @header contentType: string;
        ...DevFileReadHeaders;
        @body body: bytes;
      }
      | {
        @statusCode _: 206;
        @header contentType: string;
        ...DevFileReadHeaders;
        @header("Content-Range") contentRange: string;
        @header("Accept-Ranges") acceptRanges: "bytes";
        @body body: bytes;
      }
      | { @statusCode _: 200; ...DevFileReadHeaders; @body body: DevEntry | DevEntryContent; }
      | {
        @statusCode _: 416;
        @header("Content-Range") contentRange: string;
        @header("Accept-Ranges") acceptRanges: "bytes";
        @body body: DevErrorResponse;
      }
      | { @statusCode _: 304; @header("ETag") etag: string; }
      | DevReadErrors;

    @get
    @route("/{entry_id}/content-url")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("A signed URL for the original bytes of `version` (default: the latest), valid for `expires_in` seconds (60 to 300, default 60). A signed URL cannot be revoked: one issued before the key is revoked or the member removed keeps working until it expires, so ask for no more time than you need. Same checks as `view=raw`; an Entry ingested from a URL returns 422 `view_not_available`. The access is audited before the URL is signed. An original kept on the server instead of in object storage returns 409 `content_url_unavailable`; read `view=raw` instead. 503 `original_unavailable` means the URL could not be signed right now: retry later. With `as_of`, the URL is for the version the Entry had at that moment. Needs `knowledge:read`.")
    @summary("Get an Entry's download URL")
    contentUrl(
      @path entry_id: DevId,

      /** The id of the version to sign a URL for. Defaults to the latest. */
      @query version?: DevId,

      /** How long the URL stays valid, in seconds: 60 to 300, 60 by default. A URL issued before a key or member is revoked keeps working until it expires. */
      ...DevAsOfQuery,
      @query @minValue(60) @maxValue(300) expires_in?: int32 = 60,
      ...DevRequestHeaders,
    ): { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevContentUrl; } | DevContentUrlErrors;

    @get
    @route("/{entry_id}/versions")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("List the versions of an Entry, newest first. Needs `knowledge:read`.")
    @summary("List versions")
    listVersions(@path entry_id: DevId, ...DevPageQuery, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevPage<DevVersion>; } | DevReadErrors;

    @get
    @route("/{entry_id}/versions/{version_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("Read one version of an Entry. A version's content never changes; its `status` does while it is processed. Returns 404 `not_found` if the version does not exist, belongs to another Entry, or cannot be seen by the caller. Needs `knowledge:read`.")
    @summary("Read a version")
    readVersion(@path entry_id: DevId, @path version_id: DevId, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevVersion; } | DevReadErrors;

    @patch
    @route("/{entry_id}/versions/{version_id}/message")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("Replace the message of one version, at most 120 characters. The message is the only part of a version you can change. Only the Space owner can do this. Needs `knowledge:write`.")
    @summary("Update a version message")
    updateVersionMessage(
      @path entry_id: DevId,
      @path version_id: DevId,
      @body body: DevUpdateVersionMessageRequest,
      ...DevRequestHeaders,
    ): { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevVersion; } | DevWriteErrors;

    @post
    @route("/{entry_id}/revert")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("Write the content of an older version as a new version. Without `If-Match` the last write wins. Reverting to the latest version does nothing. The response carries the new version's `ETag`, as a file write does. Needs `knowledge:write`.")
    @summary("Revert to an older version")
    revert(@path entry_id: DevId, @body body: DevRevertRequest, ...DevWriteHeaders, ...DevFileIfMatchHeader, ...DevPreferWaitHeader):
      { @statusCode _: 200; ...DevRateLimitHeaders; ...DevWrittenEtagHeader; ...DevPreferenceAppliedHeader; @body body: DevEntry; } | DevWriteErrors;

    @get
    @route("/{entry_id}/diff")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("Compare two versions of this Entry. `to` defaults to the latest. Returns 404 `not_found` if the version does not exist or you cannot see it. Needs `knowledge:read`.")
    @summary("Diff versions")
    diff(
      @path entry_id: DevId,

      /** The id of the version to compare from. */
      @query from: DevId,

      /** The id of the version to compare to. Defaults to the latest. */
      @query to?: DevId,

      ...DevRequestHeaders,
    ): { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevVersionDiff; } | DevReadErrors;

    @get
    @route("/{entry_id}/lineage")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("Return where this Entry came from (created, copied, or merged from a branch) and how each version was created, newest first. Needs `knowledge:read`.")
    @summary("Read lineage")
    lineage(@path entry_id: DevId, ...DevPageQuery, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevLineage; } | DevReadErrors;

    @get
    @route("/{entry_id}/card")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("Return the File Card of this Entry: what it holds, without reading it. The summary, the outline with anchors usable as a text `offset`, up to 20 memories distilled from it (`GET /v2/memories?entry_id=`), column names and types of a table, and copies, supersession and derivation that already exist. Nothing is generated on read; `state` says which parts are still being produced. Returns 404 `not_found` if the Entry does not exist or you cannot see it. Needs `knowledge:read`.")
    @summary("Read the file card")
    card(@path entry_id: DevId, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevFileCard; } | DevReadErrors;

    @get
    @route("/{entry_id}/processing")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("Return the processing progress of the Entry's latest version: `status`, `knowledge_state`, the current `stage` with `progress` and, while it waits, `queue`; when it failed, `error`. Search finds the version once `stage` is `enriching` or `ready`. Poll this after a 202 from ingest, or send `Prefer: wait` on the write instead. For many files at once, poll `GET /v2/spaces/{space_id}/processing`. `POST .../reprocess` retries a failed version. For a conversation batch or a file, text or web page distilled as document memory, `include=memory_changes` adds `memory_changes` once `memory.state` is `ready`: what distilling it added, updated or left unchanged. Needs `knowledge:read`.")
    @summary("Read processing status")
    processing(@path entry_id: DevId, @query include?: "memory_changes", ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevEntryProcessing; } | DevReadErrors;

    @post
    @route("/{entry_id}/reprocess")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("Retry the latest version if it failed; otherwise, process it again. If processing is already in flight, returns 409 `job_in_flight` with its `job_id`. Needs `knowledge:write`.")
    @summary("Reprocess")
    reprocess(@path entry_id: DevId, ...DevWriteHeaders, ...DevPreferWaitHeader):
      { @statusCode _: 202; ...DevRateLimitHeaders; ...DevJobLocationHeader; ...DevPreferenceAppliedHeader; @body body: DevJobReceipt; } | DevWriteErrors;

    @post
    @route("/{entry_id}/purge")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:manage")
    @doc("Erase an Entry, live or trashed, with every version and its path. Cannot be undone. Needs `knowledge:manage` and the Space owner role. Storage quota is freed immediately; the job finishes the erasure.")
    @summary("Erase an Entry")
    purge(@path entry_id: DevId, ...DevWriteHeaders):
      { @statusCode _: 202; ...DevRateLimitHeaders; ...DevJobLocationHeader; @body body: DevJobReceipt; } | DevWriteErrors;

    @get
    @route("/{entry_id}/copies")
    @extension("x-mirabase-stage", "planned")
    @doc("Planned: the Entries copied from this one that you can see, newest first.")
    @summary("List copies")
    listCopies(@path entry_id: DevId, ...DevPageQuery, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevPage<DevEntryCopy>; } | DevReadErrors;

    @post
    @route("/{entry_id}/restore")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("Restore a trashed Entry and its path. If the path is occupied, returns 409 `path_conflict` without renaming anything. A purged Entry returns 409. An Entry that is not in the trash is returned unchanged. Needs `knowledge:write`.")
    @summary("Restore an Entry")
    restore(@path entry_id: DevId, ...DevWriteHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevEntry; } | DevWriteErrors;
  }

  @tag("Jobs")
  interface Jobs {
    @get
    @route("/v2/jobs/{job_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("Read a job's status, progress, and result: a processing job from `ingest`, `reprocess`, or a purge, a tree job, or a dream. A tree job (`tjb_`) reports `progress` and `result` as it goes. A failed tree job keeps what it already did: a delete restores with `result.delete_batch_id`, a merge continues with another merge. On deployments with memory dreaming enabled, a dream (`drm_`) has `stage: memory.dream` and no `result`; its report is `GET /v2/memory/dreams/{dream_id}`. Needs `knowledge:read`.")
    @summary("Read a job")
    read(@path job_id: DevId, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevJob; } | DevReadErrors;

    @post
    @route("/v2/jobs/{job_id}/cancel")
    @extension("x-mirabase-stage", "planned")
    @doc("Planned: stop a tree job between chunks. Whether completed chunks stay or are undone is not decided yet.")
    @summary("Cancel a job")
    cancel(@path job_id: DevId, ...DevWriteHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevJob; } | DevWriteErrors;
  }
}
