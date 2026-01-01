import "@typespec/http";
import "@typespec/openapi";
import "@typespec/openapi3";
import "./common.tsp";

using TypeSpec.Http;
using TypeSpec.OpenAPI;

namespace MirabaseDev {
  /**
   * A snapshot id, or the name of a snapshot in this Space. An id starts with `snp_`; a name cannot.
   */
  scalar DevSnapshotRef extends string;

  /**
   * A read-only picture of a whole Space at one moment: every file's path and the version it had. Versions are
   * immutable, so a snapshot copies no bytes. Read it with `snapshot` on `tree`, `files`, and `files/content-url`.
   * Files deleted later stay readable through the snapshot; a purged file leaves it as soon as the purge is requested.
   * Directories come from file paths, so an empty directory is not in a snapshot, and neither is content without a path
   * (memories, ingested URLs, and text).
   */
  model DevSnapshot {
    id: DevId;
    space_id: DevId;
    /** The snapshot's name. `snapshot=` takes it in place of the id. */
    name: string;

    /**
     * Files when the snapshot was taken. A purge does not lower it. For a member with a `read_root`,
     * only the files that were under it.
     */
    file_count: int32;

    /**
     * The change-feed position at the same moment. Pass it to `changes` to follow everything written
     * after the snapshot, with no gap and no overlap.
     */
    changes_cursor: DevCursor;

    created_by_principal_id: DevId;
    /** When the snapshot was taken. */
    created_at: utcDateTime;
  }

  model DevCreateSnapshotRequest {
    /** 1 to 255 bytes, unique in the Space, no control characters, not starting with `snp_`. */
    @minLength(1)
    @maxLength(255)
    name: string;
  }

  @tag("Snapshots")
  interface Snapshots {
    @post
    @route("/v2/spaces/{space_id}/snapshots")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("""
      Take a snapshot of the whole Space. Needs `knowledge:write` and editor; an Agent's `write_mode` does not apply,
      since nothing changes. Counts one write and no bytes. A Space holds at most 100 snapshots (409
      `too_many_snapshots`) and a snapshot at most 10,000 files (409 `snapshot_too_large`, nothing is kept); a name in
      use returns 409 `snapshot_name_taken`. A busy Space returns 409 `space_busy`.
      """)
    @summary("Take a snapshot")
    create(@path space_id: DevSpaceRef, @body body: DevCreateSnapshotRequest, ...DevWriteHeaders):
      { @statusCode _: 201; ...DevRateLimitHeaders; @body body: DevSnapshot; } | DevWriteErrors;

    @get
    @route("/v2/spaces/{space_id}/snapshots")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("List the snapshots of a Space, newest first. Needs `knowledge:read`.")
    @summary("List snapshots")
    list(@path space_id: DevSpaceRef, ...DevPageQuery, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevPage<DevSnapshot>; } | DevReadErrors;

    @get
    @route("/v2/snapshots/{snapshot_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("Read one snapshot's record. To read the files it holds, pass `snapshot=<id>` to `tree`, `files`, and `files/content-url`. Needs `knowledge:read`.")
    @summary("Read a snapshot")
    read(@path snapshot_id: DevId, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevSnapshot; } | DevReadErrors;

    @delete
    @route("/v2/snapshots/{snapshot_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("Delete a snapshot. Only its creator or the Space owner can, with `knowledge:write`. The versions it pinned stay. A second delete returns 404 `snapshot_not_found`.")
    @summary("Delete a snapshot")
    delete(@path snapshot_id: DevId, ...DevRequestHeaders):
      { @statusCode _: 204; ...DevRateLimitHeaders; } | DevWriteErrors;
  }

  /** Read as of a snapshot. Cannot be combined with `branch` or `version` (422). */
  model DevSnapshotQuery {
    /**
     * A snapshot id or name. Paths, versions, and a `read_root` are judged as they were when the snapshot was taken;
     * the file must also still be visible to you now.
     */
    @query snapshot?: DevSnapshotRef;
  }
}
