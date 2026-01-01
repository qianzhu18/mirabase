import "@typespec/http";
import "@typespec/openapi";
import "@typespec/openapi3";
import "./common.tsp";

using TypeSpec.Http;
using TypeSpec.OpenAPI;

namespace MirabaseDev {
  model DevCreateExportRequest {
    /** A snapshot id or name: export the files as they were then. Without it, the live tree at the moment the job starts. */
    snapshot?: DevSnapshotRef;

    /** Only this directory (or file) and what is under it. */
    path?: DevPath;

    /** The only format. */
    format?: "tar";
  }

  union DevImportConflict {
    /** Keep the file already at the path; the member counts as `skipped`. */
    "skip",

    /** Write the member as a new version of the file at the path (the last write wins). */
    "overwrite",
  }

  model DevCreateImportRequest {
    /**
     * An Entry you can read whose latest version is a tar or gzip-compressed tar archive. Put the archive in any
     * Space first with `PUT .../files` or `uploads`. The version is pinned when the job is created.
     */
    source_entry_id: DevId;

    /** The directory to import into, created as needed. Default `/`. */
    path?: DevPath;

    /** What to do when a file is already at a member's path: `skip` (the default) or `overwrite`. */
    on_conflict?: DevImportConflict = "skip";
  }

  /** The answer when a request always becomes a job. */
  model DevJobLocationHeader {
    /** `/v2/jobs/{job_id}`: poll it until `status` is `succeeded` or `failed`. */
    @header("Location") location: string;
  }

  /**
   * A short-lived signed URL for an export's archive. Anyone holding it can fetch it until `expires_at`, and revoking
   * the key does not stop that: treat it like the key.
   */
  model DevArchiveUrl {
    /** The signed URL. Fetch it with a plain `GET`. */
    url: url;
    /** Always `GET`. */
    `method`: "GET";

    /** UTC. At most 5 minutes after the request. */
    expires_at: utcDateTime;

    job_id: DevId;
    /** Size of the archive in bytes. */
    size_bytes: int64;

    /** `application/x-tar`. The response carries it with `Content-Disposition: attachment` and `Cache-Control: private, no-store`. */
    media_type: string;

    /** Hex SHA-256 of the archive. */
    sha256: string;
  }

  /** A fork of a Space into a new Space you own. Planned. */
  model DevCreateForkRequest {
    /** The new Space's name. */
    name: string;

    /** Fork the files as a snapshot pinned them. Without it, the live tree. */
    snapshot?: DevSnapshotRef;
  }

  @tag("Transfers")
  interface Transfers {
    @post
    @route("/v2/spaces/{space_id}/exports")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("""
      Export the Space's files as a tar archive, always as a job: returns 202 with `job_id` and `Location`. Needs
      `knowledge:read` and a Space you can see; a member with a `read_root` exports only what is under it, and a `path`
      outside it returns 404. The file list is fixed when the job starts, so the archive is consistent at that moment;
      with `snapshot`, at the snapshot's. The archive holds `manifest.json` (`format: "mirabase-export/1"`, each file's
      `path`, `entry_id`, `version_id`, `size_bytes`, `media_type`, `sha256`), then each file at `files/<path>`. Only
      files are exported: content without a path, memories, and version history are not. An export over 10,000 files or
      the deployment's byte limit returns 409 `export_too_large` (export one `path` at a time). A Space runs at most 4
      exports at a time, counted apart from jobs that change the tree (429 `too_many_jobs`). Download with
      `GET /v2/jobs/{job_id}/content-url` for 7 days; purging any file in the Space makes its exports unavailable (410
      `artifact_expired`, or the running job fails with `export_invalidated`), and so does setting or changing the
      `read_root` of the member who started the export. The body can be left out: that exports the whole Space, the same
      as `{}`.
      """)
    @summary("Export a Space")
    createExport(@path space_id: DevSpaceRef, @body body?: DevCreateExportRequest, ...DevWriteHeaders):
      | { @statusCode _: 202; ...DevRateLimitHeaders; ...DevJobLocationHeader; @body body: DevJobReceipt; }
      | DevWriteErrors;

    @post
    @route("/v2/spaces/{space_id}/imports")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write knowledge:read")
    @doc("""
      Import a tar or gzip-compressed tar archive into this Space, always as a job: returns 202 with `job_id` and
      `Location`. Needs `knowledge:write`, `knowledge:read`, editor, and a target directory inside your `write_root`. An
      archive exported by this API imports its `files/` members under `path` with their recorded media types from
      `manifest.json`, so export and import round-trip; any other archive imports every member under `path`, with the
      media type inferred from the file name. Each file is written like `PUT .../files`: the same path rules, write
      roots, `write_mode`, quotas, and change events, and the same bytes make no new version. A member that cannot be
      written (bad or reserved path, a link or special file, over 16 MiB, a conflict, an Agent in `proposal` mode
      changing a file it does not own) counts in `result.failed` and the job goes on; `result.failures` gives the first
      100 by member index and error code, never by path. The job is not atomic: it commits 200 members at a time, and a
      quota running out stops it with what was already imported kept. A non-tar archive returns 422
      `unsupported_archive`; an archive over the deployment's size limit or over 10,000 members returns 413
      `archive_too_large`.
      """)
    @summary("Import an archive")
    createImport(@path space_id: DevSpaceRef, @body body: DevCreateImportRequest, ...DevWriteHeaders):
      | { @statusCode _: 202; ...DevRateLimitHeaders; ...DevJobLocationHeader; @body body: DevJobReceipt; }
      | DevWriteErrors;

    @get
    @route("/v2/jobs/{job_id}/content-url")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("""
      A signed URL for an export's archive. Only whoever started the export and the Space owner can get it. An export
      still running returns 409 `artifact_not_ready`; one that failed, expired after 7 days, or was invalidated by a
      purge returns 410 `artifact_expired`. Any other job returns 404. Needs `knowledge:read`.
      """)
    @summary("Get an export's archive URL")
    archiveUrl(
      @path job_id: DevId,

      /** How long the URL stays valid, in seconds: 60 to 300, 300 by default. */
      @query @minValue(60) @maxValue(300) expires_in?: int32 = 300,
      ...DevRequestHeaders,
    ):
      | { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevArchiveUrl; }
      | DevReadErrors
      | { @statusCode _: 409; @body body: DevErrorResponse; }
      | { @statusCode _: 410; @body body: DevErrorResponse; };

    @post
    @route("/v2/spaces/{space_id}/forks")
    @extension("x-mirabase-stage", "planned")
    @doc("""
      Planned: copy this Space into a new Space you own. Until then, take a snapshot, export it with `snapshot`, create
      a Space, and import the archive there.
      """)
    @summary("Fork a Space")
    createFork(@path space_id: DevSpaceRef, @body body: DevCreateForkRequest, ...DevWriteHeaders):
      | { @statusCode _: 202; ...DevRateLimitHeaders; ...DevJobLocationHeader; @body body: DevJobReceipt; }
      | DevWriteErrors;
  }
}
