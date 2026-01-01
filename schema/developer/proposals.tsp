import "@typespec/http";
import "@typespec/openapi";
import "./common.tsp";
import "./entries.tsp";

using TypeSpec.Http;
using TypeSpec.OpenAPI;

namespace MirabaseDev {
  /**
   * `Prefer: handling=proposal` on a write that would otherwise return 403 `proposal_required`: an Agent in `proposal`
   * mode changing a file it does not own. A reviewer decides whether to apply it. Poll
   * `GET /v2/proposals/{proposal_id}` to learn the outcome.
   */
  model DevProposalReceipt {
    /** Always false: the write became a proposal and the file did not change. */
    applied: false;
    proposal_id: DevId;
    entry_id: DevId;

    /** The file's latest version when the proposal was made. Approval needs it to still be the latest. */
    base_version_id: DevId;

    /** The proposed content. It is not a version of the file until approved. */
    proposed_version_id: DevId;
  }

  /**
   * Where a file proposal stands. `open`: waiting for a reviewer. `approved`: written as the file's new version.
   * `rejected`: closed by a reviewer. `withdrawn`: closed by its author.
   */
  union DevProposalStatus {
    "open",
    "approved",
    "rejected",
    "withdrawn",
  }

  /**
   * A proposed change to a file. Visible to its author and to reviewers: the Space owner, and editors who
   * can change the file directly (people, and Agents in `direct` mode, with the file inside their `write_root`).
   * Anyone else gets 404.
   */
  model DevProposal {
    id: DevId;
    space_id: DevId;
    entry_id: DevId;

    /** Where the file is now. Absent while it is in the trash. */
    path?: DevPath;

    /** `open` until a reviewer approves or rejects it, or its author withdraws it. */
    status: DevProposalStatus;
    base_version_id: DevId;
    proposed_version_id: DevId;

    /** The version approval wrote. */
    approved_version_id?: DevId;

    author_principal_id?: DevId;

    /** Who approved or rejected it. */
    reviewed_by_principal_id?: DevId;

    /** Size of the proposed content in bytes. */
    size_bytes: int64;
    /** Media type of the proposed content. */
    media_type: string;

    /** Hex SHA-256 of the proposed bytes. */
    sha256?: string;

    /** When the proposal was made. */
    created_at: utcDateTime;

    /** When it was approved or rejected. */
    reviewed_at?: utcDateTime;

    /** When it stopped being open, for any reason. */
    closed_at?: utcDateTime;
  }

  model DevApproveProposalRequest {
    /** Becomes the new version's `message`. At most 120 characters. */
    @maxLength(120)
    message?: string;
  }

  model DevEmptyRequest {}

  @tag("Proposals")
  interface Proposals {
    @get
    @route("/v2/spaces/{space_id}/proposals")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("""
      List the proposals in this Space that you can see, oldest first. Needs `knowledge:read`.
      """)
    @summary("List proposals")
    list(
      @path space_id: DevSpaceRef,

      /** Keep the proposals with this status. Defaults to `open`. */
      @query status?: DevProposalStatus = "open",

      /** Keep the proposals about this file, by its Entry id. */
      @query entry_id?: DevId,

      /** Keep the proposals this principal made. */
      @query author_id?: DevId,
      ...DevPageQuery,
      ...DevRequestHeaders,
    ): { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevPage<DevProposal>; } | DevReadErrors;

    @get
    @route("/v2/proposals/{proposal_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("Read one proposal. Only its author and the Space's reviewers can see it; for anyone else it returns 404 `not_found`. Needs `knowledge:read`.")
    @summary("Read a proposal")
    read(@path proposal_id: DevId, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevProposal; } | DevReadErrors;

    @get
    @route("/v2/proposals/{proposal_id}/diff")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("""
      Compare the proposed content with `base` (the default: the version the proposal was made from) or with the file's
      `latest`, to see what is left after the file moved on. Same shape as an Entry's `diff`. A file in the trash
      returns 404. Needs `knowledge:read`.
      """)
    @summary("Diff a proposal")
    diff(
      @path proposal_id: DevId,

      /**
       * Version to compare the proposed content against: `base` (default, the version the proposal was made from) or
       * `latest` (the current version of the file).
       */
      @query against?: "base" | "latest" = "base",

      ...DevRequestHeaders,
    ):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevVersionDiff; } | DevReadErrors;

    @post
    @route("/v2/proposals/{proposal_id}/approve")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("""
      Write the proposed content as the file's new version, authored by the Agent. Reviewers only, and only inside their
      `write_root`. If the file has changed since the proposal was made, or is in the trash, it returns 409
      `proposal_conflict` with `current_version_id` and the proposal stays open, so the Agent must submit a new one. A
      proposal that is no longer open returns 409 `proposal_closed`. Needs `knowledge:write`.
      """)
    @summary("Approve a proposal")
    approve(@path proposal_id: DevId, @body body?: DevApproveProposalRequest, ...DevWriteHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevProposal; } | DevWriteErrors;

    @post
    @route("/v2/proposals/{proposal_id}/reject")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("Close the proposal without changing the file. Reviewers only. A proposal that is no longer open returns 409 `proposal_closed`. Needs `knowledge:write`.")
    @summary("Reject a proposal")
    reject(@path proposal_id: DevId, @body body?: DevEmptyRequest, ...DevWriteHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevProposal; } | DevWriteErrors;

    @post
    @route("/v2/proposals/{proposal_id}/withdraw")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("Close a proposal you authored. A proposal that is no longer open returns 409 `proposal_closed`. Needs `knowledge:write`.")
    @summary("Withdraw a proposal")
    withdraw(@path proposal_id: DevId, @body body?: DevEmptyRequest, ...DevWriteHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevProposal; } | DevWriteErrors;
  }
}
