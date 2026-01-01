import "@typespec/http";
import "@typespec/openapi";
import "@typespec/openapi3";
import "./common.tsp";

using TypeSpec.Http;
using TypeSpec.OpenAPI;

namespace MirabaseDev {
  /**
   * Whether offline memory consolidation ("dreams") runs for a Space. `propose`, the default, lets it run; `off` stops it.
   * A dream only reorganizes memories that already exist: it generates nothing, every action carries its evidence, and it
   * can be undone. `auto` is not available yet.
   */
  union DevMemoryDreamingMode {
    "off",
    "propose",
  }

  /**
   * What a dream does with distilled memories nobody used for a long time (dormancy). `report`, the default, only
   * counts them in the dream's report and lists them as `reported` actions; `apply` marks them `dormant` with reason
   * `unused`. A dormant memory leaves `RECENT.md` but stays listed and searchable, and the first time it is served
   * again (`GET /v2/memories/{memory_id}`, a search, a context pack, or an answer that hands it back) it wakes up.
   * Rules and preferences are never marked `unused`, though a rule whose quote is gone can still be marked
   * `quote_missing`. Memories a person confirmed are never marked at all, so nothing in `MEMORY.md` goes dormant.
   */
  union DevMemoryDormancyMode {
    "report",
    "apply",
  }

  /**
   * Whether a dream asks a model to compare pairs of distilled memories (D4). `off`, the default, never asks; `shadow`
   * asks and records the judgments without proposing anything; `propose` writes `open` proposals from judgments that pass
   * validation. The model never writes text that lands in memory: it only says how two memories relate and quotes the
   * source verbatim. A deployment where `d4_available` is false never asks a model, whatever this says.
   */
  union DevMemoryD4Mode {
    "off",
    "shadow",
    "propose",
  }

  /** A Space's memory consolidation setting. A Space nobody configured reports the defaults and no `updated_*` fields. */
  model DevMemorySettings {
    space_id: DevId;
    /** Whether dreams run: `propose` (the default) or `off`. */
    memory_dreaming: DevMemoryDreamingMode;
    /** What a dream does with unused memories: `report` (the default) or `apply`. */
    dormancy: DevMemoryDormancyMode;
    /** Whether a dream asks a model to compare memories: `off` (the default), `shadow`, or `propose`. */
    d4: DevMemoryD4Mode;

    /**
     * Whether this deployment can ask a model for D4 at all (the operator enabled it and configured a model). It describes
     * how the deployment is set up, so it is present only for a key of a `tenant_admin` or one holding `knowledge:manage`
     * that is not limited to Spaces or to a metadata scope.
     */
    d4_available?: boolean;

    /** When the settings were last changed. Absent while nobody has configured the Space. */
    updated_at?: utcDateTime;
    updated_by_principal_id?: DevId;
  }

  /** Give at least one field; a field left out keeps its value. */
  model DevUpdateMemorySettingsRequest {
    /** `auto` returns 422 until it is available. */
    memory_dreaming?: DevMemoryDreamingMode;

    /** What a dream does with unused memories: `report` (the default) or `apply`. */
    dormancy?: DevMemoryDormancyMode;

    /** Whether a dream asks a model to compare memories: `off` (the default), `shadow`, or `propose`. */
    d4?: DevMemoryD4Mode;
  }


  /** Which memory a dream reorganizes: the Space's project memory, or one Agent's private memory. */
  union DevDreamScope {
    "project",
    "agent",
  }

  union DevDreamStatus {
    "queued",
    "running",
    "succeeded",
    "failed",
  }

  union DevDreamTrigger {
    "manual",
    "schedule",
  }

  model DevStartDreamRequest {
    /**
     * Default: `agent` for an Agent key (its own private memory), `project` otherwise. Only an Agent key has an `agent`
     * scope; anyone else naming it returns 422.
     */
    scope?: DevDreamScope;
  }

  /**
   * What a dream did. `dormant_marked`, `dormancy_candidates`, `dormant_unused`, `superseded`, `merged`, `undone`, and
   * `conflict_skipped` count only actions on memories whose source you can see. The other counts are for the whole
   * scope and are absent for a member with a `read_root` in the Space.
   */
  model DevDreamCounts {
    /** Memories set aside as dormant because their quotes are gone (`quote_missing`). */
    dormant_marked: int32;

    /**
     * Present once the dream reached its dormancy step: distilled memories it found unused, that is not served for 90
     * days and through three dreams of the scope in a row, outside the 20 most used of their kind, and not rules,
     * preferences, or memories a person confirmed. With the Space setting `dormancy: "report"` they are only listed as
     * `reported` actions.
     */
    dormancy_candidates?: int32;

    /** Present with `dormancy_candidates`: those marked `dormant` with reason `unused` (Space setting `dormancy: "apply"`). */
    dormant_unused?: int32;

    /** Memories replaced by a newer one when a `supersede` proposal of this dream was approved. Present once there are any. */
    superseded?: int32;

    /** Memories folded into another when a `merge` proposal of this dream was approved. Present once there are any. */
    merged?: int32;

    /** After an undo: actions taken back. */
    undone?: int32;

    /** After an undo: actions left alone because the memory changed since (forgotten, confirmed, re-distilled, or taken over by a later dream). */
    conflict_skipped?: int32;

    /** Distilled memories checked. */
    checked?: int32;

    /**
     * Memories a person confirmed, never changed by a dream: approved candidates, and memories distilled from a
     * conversation ingested with `memory:confirm`.
     */
    skipped_confirmed?: int32;

    /** Memories whose source has a newer version still processing. */
    skipped_not_ready?: int32;

    /** Memories without a quote to check. */
    skipped_no_quote?: int32;

    /** Memories that changed between the check and the write and were left for the next dream. */
    stale_skipped?: int32;

    /** Memories an earlier undo said not to touch again. */
    vetoed?: int32;

    /** Memories already dormant from an earlier dream. */
    already_dormant?: int32;

    /** Groups of two or more memories that say the same thing. */
    groups?: int32;

    /** Distilled memories that share their statement with at least one other. */
    grouped_facts?: int32;

    /**
     * Memories left unchecked because one dream checks at most 10000. The next dream of the scope, started by hand or on
     * its own, goes on after the last one checked; once a dream reaches the end, the next one starts over.
     */
    remaining?: int32;
  }

  /**
   * The active memories of the scope before and after: a dream never makes them more or longer. Absent for a member with
   * a `read_root` in the Space.
   */
  model DevDreamView {
    /** Active memories in the scope before the dream. */
    live_before: int32;
    /** Their size in tokens before the dream. */
    tokens_before: int32;
    /** Active memories in the scope after the dream. Present once it has finished. */
    live_after?: int32;
    /** Their size in tokens after the dream. Present once it has finished. */
    tokens_after?: int32;
  }

  /**
   * Why D4 did not run, or stopped early.
   *
   * `deployment_off`, `model_not_configured`, `distill_disabled` (how the deployment is set up) and `distill_paused`,
   * `rate_limited`, `token_budget` (the account's usage) are shown only to a key of a `tenant_admin` or one holding
   * `knowledge:manage` that is not limited to Spaces or to a metadata scope. Any other caller sees `unavailable` for all
   * six. `space_off`, `group_limit` and `too_many_open_proposals` are about the Space and are shown to everyone who can read
   * the report.
   */
  union DevDreamD4SkipReason {
    "unavailable",
    "deployment_off",
    "model_not_configured",
    "space_off",
    "distill_disabled",
    "distill_paused",
    "rate_limited",
    "token_budget",
    "group_limit",
    "too_many_open_proposals",
  }

  /** The model comparison (D4) of a dream. Counts cover the whole scope; absent for a member with a `read_root` in the Space. */
  model DevDreamD4Report {
    /** `skipped`: it asked the model nothing this run; `skipped` then says why. */
    status: "ran" | "skipped";

    /** Set whenever D4 was skipped or stopped before running out of pairs. `remaining` counts what it left. */
    skipped?: DevDreamD4SkipReason;

    /** Pairs of memories it found worth comparing. */
    nominated: int32;

    /** Pairs it asked the model about. */
    judged: int32;

    /** Pairs answered from a judgment already made within 30 days. */
    cached: int32;

    /** Judgments written as `open` proposals. */
    proposed: int32;

    /** Judgments recorded only (the `shadow` setting). */
    shadow: int32;

    /** Judgments that failed validation or that the model could not answer; they keep no text. */
    discarded: int32;

    /** Pairs whose memories changed before the judgment could be written. */
    stale_skipped: int32;

    /** Pairs where the model call failed. */
    failed: int32;

    /** Pairs left unjudged because of `skipped`. */
    remaining: int32;
  }

  /**
   * One dream's report. A dream only reorganizes memories that already exist: it generates nothing, every action carries
   * its evidence, and it can be undone.
   */
  model DevDream {
    id: DevId;
    space_id: DevId;
    scope: DevDreamScope;

    /** For an `agent` dream: whose private memory. */
    agent_principal_id?: DevId;

    /** `queued`, `running`, then `succeeded` or `failed`. */
    status: DevDreamStatus;
    /** `manual`: someone started it. `schedule`: the Space's dreaming schedule did. */
    trigger: DevDreamTrigger;

    /** For a `manual` dream. */
    started_by_principal_id?: DevId;

    /** When the dream was queued. */
    created_at: utcDateTime;
    /** When it began to run. Absent while it is queued. */
    started_at?: utcDateTime;
    /** When it ended, whether it succeeded or failed. */
    finished_at?: utcDateTime;
    /** When it was undone. Absent if it never was. */
    undone_at?: utcDateTime;
    undone_by_principal_id?: DevId;

    /**
     * While `undoable`: the latest moment an undo is accepted, unless three later dreams of the scope finish first. Counted
     * from when the dream finished, or from the last approval of one of its proposals if that is later.
     */
    undo_expires_at?: utcDateTime;

    /** Whether an undo would be accepted right now. */
    undoable: boolean;
    counts: DevDreamCounts;
    view?: DevDreamView;

    /** Present once the dream reached its comparison step. */
    d4?: DevDreamD4Report;

    /** Estimated model tokens spent on this dream; 0 for a member with a `read_root` in the Space. */
    model_tokens: int32;

    error?: DevJobFailure;
  }

  /** `reported`: a dormancy candidate under `dormancy: "report"`; nothing was changed, so there is nothing to undo. */
  union DevDreamActionState {
    "applied",
    "undone",
    "conflict_skipped",
    "reported",
  }

  /** `dormant` sets a memory aside; `supersede` and `merge` closed it when a proposal of this dream was approved. */
  union DevDreamActionKind {
    "dormant",
    "supersede",
    "merge",
  }

  /** `proposal`: a person approved the change. */
  union DevDreamActionReason {
    "quote_missing",
    "unused",
    "proposal",
  }

  /** One change a dream made to one memory, or (`reported`) one it would make under `dormancy: "apply"`. */
  model DevDreamAction {
    /** Order within the dream; actions are listed by it. */
    seq: int32;

    memory_id: DevId;
    entry_id: DevId;
    action: DevDreamActionKind;
    reason: DevDreamActionReason;
    state: DevDreamActionState;

    /** For `supersede` and `merge`: the approved proposal. */
    proposal_id?: DevId;

    /** For `supersede` and `merge`: the memory that stayed. Absent when you cannot see its source. */
    target_memory_id?: DevId;

    /** When the action was taken. */
    created_at: utcDateTime;
  }

  /**
   * What a memory proposal suggests. `merge`: two memories say the same thing, and one absorbs the other. `supersede`:
   * a newer memory replaces an older one. `conflict`: two memories contradict each other; shown to a person only, and
   * cannot be approved. `promote`: an Agent's private memory moves to the project; cannot be approved.
   */
  union DevMemoryProposalKind {
    "merge",
    "supersede",
    "conflict",
    "promote",
  }

  /**
   * Where a memory proposal stands. `open`: waiting for a person. `approved`: carried out. `rejected`: closed without a
   * change; the same members are not proposed for the same change again. `stale`: a member changed before the proposal
   * was approved. `withdrawn`: its dream was undone while it was open.
   */
  union DevMemoryProposalStatus {
    "open",
    "approved",
    "rejected",
    "stale",
    "withdrawn",
  }

  /** One verbatim quote backing a proposal, from the version of the source it was read from. */
  model DevMemoryProposalEvidence {
    memory_id: DevId;
    entry_id: DevId;
    version_id: DevId;
    /** The quote, word for word. */
    quote: string;
  }

  /** What approving would do: the memory that stays, and the ones it replaces or absorbs. */
  model DevMemoryProposalPlan {
    /** The memory that stays. */
    keep: DevId;

    /** The memories that approving closes: the ones `keep` replaces or absorbs. */
    close: DevId[];
  }

  /** A date backing a proposal: verbatim from the source, or the date of the source itself. */
  model DevMemoryProposalTime {
    memory_id: DevId;
    entry_id: DevId;
    /** The date, as the source states it or as the source itself is dated. */
    date: string;
    /** The words in the source that the date was read from. */
    quote: string;
  }

  /**
   * How a dream treats a distilled memory, worked out from its `kind` and validity date. `rule`: rules and preferences
   * (`preference`, `profile`, `workflow`, `lesson`, `commitment`), never marked dormant for being unused. `decision`:
   * decisions and progress (`decision`, `progress`, `task`, `outcome`). `event`: events (`experience`, `failure`, and
   * other memories with `valid_from`), never compared or merged, so the timeline stays. `knowledge`: every other
   * distilled fact.
   */
  union DevMemoryLayer {
    "rule",
    "decision",
    "event",
    "knowledge",
  }

  /**
   * A change a dream suggests but does not make on its own, waiting for a person: merge memories that say the same
   * thing, let a newer memory supersede an older one, flag two that contradict each other, or promote an Agent's
   * private memory to the project. Visible only when you can see the source of every member; otherwise returns 404. A
   * dream writes proposals only when the Space's `d4` setting is `propose` and this deployment has a model for it. The
   * model never writes text that lands in memory, so `proposed_text` is always absent for now.
   */
  model DevMemoryProposal {
    id: DevId;
    space_id: DevId;
    scope: DevDreamScope;

    /** For an `agent` proposal: whose private memory. */
    agent_principal_id?: DevId;

    /** The dream that proposed it. */
    dream_id: DevId;

    /** What it suggests: `merge`, `supersede`, `conflict`, or `promote`. */
    kind: DevMemoryProposalKind;

    /** The memories it is about, sorted. */
    member_ids: DevId[];

    /** The statement it proposes. Absent for now; always absent for `conflict`. */
    proposed_text?: string;

    /** The verbatim quotes that back the proposal. */
    evidence?: DevMemoryProposalEvidence[];

    /** What `approve` would do. Absent for `conflict`, which has nothing to apply. */
    plan?: DevMemoryProposalPlan;

    /** The memory layer of its members: `rule`, `decision`, `event`, or `knowledge`. */
    layer?: DevMemoryLayer;

    /** Dates that decided which memory is newer. */
    times?: DevMemoryProposalTime[];

    /**
     * `withdrawn` when its dream was undone while it was open; `stale` when its members changed before it was approved;
     * `rejected` ones are not proposed again for the same members. `approved` stays `approved` after its dream is undone:
     * look at the dream's actions to see whether the change still stands.
     */
    status: DevMemoryProposalStatus;

    /** Who approved or rejected it. */
    reviewed_by_principal_id?: DevId;

    /** When it was approved or rejected. */
    reviewed_at?: utcDateTime;

    /** When it stopped being open, for any reason. */
    closed_at?: utcDateTime;

    /** When the dream wrote the proposal. */
    created_at: utcDateTime;
  }

  /** Open and later states are the proposal's status; `shadow` and `discarded` exist only here. */
  union DevDreamJudgmentOutcome {
    "open",
    "approved",
    "rejected",
    "stale",
    "withdrawn",
    "shadow",
    "discarded",
  }

  union DevDreamJudgmentDiscardReason {
    "too_large",
    "model_output",
    "model_failed",
    "unrelated",
    "both_confirmed",
    "quote_unverified",
    "quote_not_in_sources",
    "time_unverified",
    "guard_number",
    "guard_negation",
    "guard_entity",
    "suppressed",
  }

  /**
   * One pair of memories a dream asked a model to compare, with the outcome. Visible only when you can see the source of
   * every member; a `discarded` judgment keeps no quote and no text.
   */
  model DevDreamJudgment {
    id: DevId;
    dream_id: DevId;
    outcome: DevDreamJudgmentOutcome;

    /** What it concluded. Absent for a `discarded` judgment. */
    kind?: DevMemoryProposalKind;

    /** The memories that were compared. */
    member_ids: DevId[];
    /** The memory layer of the pair: `rule`, `decision`, `event`, or `knowledge`. */
    layer: DevMemoryLayer;

    /** Why this pair was compared: `entity`, `predicate`, `kind`. */
    signals: string[];

    /** On a `discarded` judgment: why it was thrown out. */
    discard_reason?: DevDreamJudgmentDiscardReason;
    plan?: DevMemoryProposalPlan;

    /** The verbatim quotes the judgment rests on. Absent on a `discarded` judgment, which keeps no quote. */
    evidence?: DevMemoryProposalEvidence[];

    /** Dates that decided which memory is newer. */
    times?: DevMemoryProposalTime[];

    /** The model that was asked. */
    `model`?: string;
    /** Version of the prompt the judgment was made with. A new version stops older judgments from being reused. */
    prompt_version: int32;

    /** True when this judgment reused an earlier one instead of asking the model. */
    cached: boolean;

    /** When the judgment was recorded. */
    created_at: utcDateTime;
  }

  /**
   * Operations marked `x-mirabase-feature: memory-dreaming` exist only on deployments that enable memory consolidation;
   * elsewhere they are 404.
   */
  @tag("Memory dreaming")
  interface MemorySettings {
    @get
    @route("/v2/spaces/{space_id}/memory/settings")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @extension("x-mirabase-feature", "memory-dreaming")
    @doc("""
      The Space's memory consolidation setting. Needs `knowledge:read` and a Space you can see. Only on deployments with
      memory dreaming enabled; elsewhere 404.
      """)
    @summary("Read the consolidation setting")
    read(@path space_id: DevSpaceRef, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevMemorySettings; } | DevReadErrors;

    @patch
    @route("/v2/spaces/{space_id}/memory/settings")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:manage")
    @extension("x-mirabase-feature", "memory-dreaming")
    @doc("""
      Only the Space owner, with `knowledge:manage`; a delegated grant returns 403. `off` stops dreams for the Space and
      undoes nothing already done. `dormancy` decides whether unused memories are only reported or marked dormant;
      switching back to `report` leaves existing marks (undo the dream to clear them). `d4` decides whether a dream
      compares memories with a model (`off`, the default, `shadow`, `propose`); `shadow` records judgments without
      proposing anything, and switching to `propose` proposes from recorded judgments without asking the model again. An
      empty body returns 422. Only on deployments with memory dreaming enabled; elsewhere 404.
      """)
    @summary("Change the consolidation setting")
    update(@path space_id: DevSpaceRef, @body body: DevUpdateMemorySettingsRequest, ...DevWriteHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevMemorySettings; } | DevWriteErrors;
  }

  @tag("Memory dreaming")
  interface MemoryDreams {
    @post
    @route("/v2/spaces/{space_id}/memory/dreams")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @extension("x-mirabase-feature", "memory-dreaming")
    @doc("""
      Start a dream now, always as a job: returns 202 with `job_id` (the dream id) and `Location`; follow it with
      `GET /v2/jobs/{job_id}`. Dreams also run on their own when a scope has new memories. A dream checks each distilled
      memory's quotes against the current version of its source and marks the ones whose quotes are all gone as
      `dormant` (`quote_missing`); it never marks a memory a person confirmed this way (an approved candidate, or one
      distilled from a conversation ingested with `memory:confirm`), never brings back forgotten ones, and never crosses
      scopes. `status: "confirmed"` also covers distilled memories that took effect without review; only those get
      `quote_missing`. Then it looks for unused distilled memories (counted in `counts.dormancy_candidates`): under the
      Space setting `dormancy: "report"`, the default, it only reports them; under `apply` it marks them `dormant`
      (`unused`), and they wake up when served again. Rules and preferences are never marked `unused` (`quote_missing`
      still applies to them); memories a person confirmed are never marked. The `project` scope needs `knowledge:write`,
      `memory:confirm`, and editor, not an Agent in `proposal` mode (403 `proposal_required`), and no `write_root` or
      `read_root` in the Space (403 `outside_write_root`); an Agent key's own `agent` scope needs `knowledge:write` and
      editor. A delegated grant returns 403. One dream per scope runs at a time (409 `dream_run_in_flight`); with the
      Space setting `off`, returns 409 `dreaming_disabled`. Only on deployments with memory dreaming enabled; elsewhere
      404. The body can be left out, the same as `{}`.
      """)
    @summary("Start a dream")
    start(@path space_id: DevSpaceRef, @body body?: DevStartDreamRequest, ...DevWriteHeaders):
      | { @statusCode _: 202; ...DevRateLimitHeaders; ...DevJobLocationHeader; @body body: DevJobReceipt; }
      | DevWriteErrors;

    @get
    @route("/v2/spaces/{space_id}/memory/dreams")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @extension("x-mirabase-feature", "memory-dreaming")
    @doc("""
      Dreams of this Space, newest first. Needs `knowledge:read` and a Space you can see; an `agent` dream is listed only
      for that Agent and the Space owner. Only on deployments with memory dreaming enabled; elsewhere 404.
      """)
    @summary("List dreams")
    list(
      @path space_id: DevSpaceRef,
      ...DevPageQuery,

      /** Keep the dreams of one scope: `project` or `agent`. */
      @query scope?: DevDreamScope,

      /** Keep the dreams with this status. */
      @query status?: DevDreamStatus,
      ...DevRequestHeaders,
    ): { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevPage<DevDream>; } | DevReadErrors;

    @get
    @route("/v2/memory/dreams/{dream_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @extension("x-mirabase-feature", "memory-dreaming")
    @doc("""
      One dream's report. Needs `knowledge:read`; returns 404 for a dream you cannot see. Only on deployments with
      memory dreaming enabled; elsewhere 404.
      """)
    @summary("Read a dream's report")
    read(@path dream_id: DevId, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevDream; } | DevReadErrors;

    @get
    @route("/v2/memory/dreams/{dream_id}/actions")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @extension("x-mirabase-feature", "memory-dreaming")
    @doc("""
      The changes a dream made, in order, limited to memories whose source you can see. Needs `knowledge:read`. Only on
      deployments with memory dreaming enabled; elsewhere 404.
      """)
    @summary("List a dream's actions")
    actions(@path dream_id: DevId, ...DevPageQuery, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevPage<DevDreamAction>; } | DevReadErrors;

    @get
    @route("/v2/memory/dreams/{dream_id}/judgments")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @extension("x-mirabase-feature", "memory-dreaming")
    @doc("""
      Every pair of memories this dream asked a model to compare, oldest first: proposals it wrote, judgments it only
      recorded (the `shadow` setting), and ones it `discarded` (they keep no text, only the reason). Needs
      `knowledge:read`; you see a judgment only when you can see the source of every member. Only on deployments with
      memory dreaming enabled; elsewhere 404.
      """)
    @summary("List a dream's judgments")
    judgments(@path dream_id: DevId, ...DevPageQuery, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevPage<DevDreamJudgment>; } | DevReadErrors;

    @post
    @route("/v2/memory/dreams/{dream_id}/undo")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @extension("x-mirabase-feature", "memory-dreaming")
    @doc("""
      Take back what a finished dream did, action by action, and return its report; its open proposals become
      `withdrawn`, and approved `merge` and `supersede` proposals are reversed. The same rights as starting it. A memory
      that changed since (forgotten, confirmed, corrected, re-distilled, or taken over by a later dream) is left alone
      and counts in `conflict_skipped`; for an approved proposal, so does a change to the memory that stayed. A
      forgotten memory never comes back. Confirming does not block undoing an `unused` mark. `reported` actions changed
      nothing and are not undone. Later dreams do not redo an undone action on the same version of the memory (each
      reason on its own), and do not propose an undone pair again. Allowed until 30 days after the dream finished, or
      after its last approved proposal if that is later, or until three later dreams of the scope succeed after that
      moment, whichever comes first (409 `conflict` after); a dream still running returns 409 `dream_run_in_flight`;
      undoing it again returns the report. Only on deployments with memory dreaming enabled; elsewhere 404. Needs
      `knowledge:write`; the `project` scope also needs `memory:confirm`.
      """)
    @summary("Undo a dream")
    undo(@path dream_id: DevId, @body body?: DevEmptyRequest, ...DevWriteHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevDream; } | DevWriteErrors;
  }

  @tag("Memory dreaming")
  interface MemoryProposals {
    @get
    @route("/v2/spaces/{space_id}/memory/proposals")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @extension("x-mirabase-feature", "memory-dreaming")
    @doc("""
      Proposals of this Space, oldest first; `status` defaults to `open`, `dream_id` narrows to one dream. Needs
      `knowledge:read` and a Space you can see; a proposal is listed only when you can see the source of every member,
      and an `agent` proposal only for that Agent and the Space owner. Only on deployments with memory dreaming enabled;
      elsewhere 404.
      """)
    @summary("List memory proposals")
    list(
      @path space_id: DevSpaceRef,
      ...DevPageQuery,

      /** Keep the proposals with this status. Defaults to `open`. */
      @query status?: DevMemoryProposalStatus,

      /** Keep the proposals this dream wrote. */
      @query dream_id?: DevId,
      ...DevRequestHeaders,
    ): { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevPage<DevMemoryProposal>; } | DevReadErrors;

    @get
    @route("/v2/memory/proposals/{proposal_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @extension("x-mirabase-feature", "memory-dreaming")
    @doc("""
      One proposal. Needs `knowledge:read`; returns 404 for a proposal you cannot see, or one whose members' sources you
      cannot all see. Only on deployments with memory dreaming enabled; elsewhere 404.
      """)
    @summary("Read a memory proposal")
    read(@path proposal_id: DevId, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevMemoryProposal; } | DevReadErrors;

    @post
    @route("/v2/memory/proposals/{proposal_id}/approve")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @extension("x-mirabase-feature", "memory-dreaming")
    @doc("""
      Carry out a `merge` or `supersede` proposal: `plan.close` is closed (status `superseded`), and so is any memory
      saying the same sentence in that scope; `plan.keep` stays, its text unchanged. A merge adds the closed memory's
      quotes to the kept memory's `provenance`; forgetting the kept memory then forgets what was merged into it. The
      sentence closed is not distilled again. Members are checked again first: if a member changed since the proposal
      was written, the proposal becomes `stale` and the request returns 409 `proposal_closed`, as for any proposal no
      longer open. A `conflict` or `promote` proposal returns 422: settle a conflict by correcting or forgetting one
      side, or reject it. The same rights as `reject`. Returns 409 `space_busy` while a source is being written. To take
      an approval back, undo the dream (`POST /v2/memory/dreams/{dream_id}/undo` says how long that is allowed). Only on
      deployments with memory dreaming enabled; elsewhere 404. Needs `knowledge:write`; the `project` scope also needs
      `memory:confirm`.
      """)
    @summary("Approve a memory proposal")
    approve(@path proposal_id: DevId, @body body?: DevEmptyRequest, ...DevWriteHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevMemoryProposal; } | DevWriteErrors;

    @post
    @route("/v2/memory/proposals/{proposal_id}/reject")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @extension("x-mirabase-feature", "memory-dreaming")
    @doc("""
      Close the proposal without changing any memory; the same members are not proposed for the same change again. The
      same rights as undoing a dream of its scope: for the `project` scope `knowledge:write`, `memory:confirm`, and
      editor, not an Agent in `proposal` mode (403 `proposal_required`), and no `write_root` or `read_root` in the Space
      (403 `outside_write_root`); for an `agent` scope only that Agent. A delegated grant returns 403. A proposal that
      is no longer open returns 409 `proposal_closed`. Only on deployments with memory dreaming enabled; elsewhere 404.
      """)
    @summary("Reject a memory proposal")
    reject(@path proposal_id: DevId, @body body?: DevEmptyRequest, ...DevWriteHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevMemoryProposal; } | DevWriteErrors;
  }
}
