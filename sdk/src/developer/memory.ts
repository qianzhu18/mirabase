import { type ClientContext, type SpaceAlias, type SpaceOption, spaceOf } from "./context.js";
import { defined, requestOptions } from "./context.js";
import type {
  Dream,
  DreamAction,
  DreamJudgment,
  DreamScope,
  DreamStatus,
  JobReceipt,
  MemoryD4Mode,
  MemoryDormancyMode,
  MemoryDreamingMode,
  MemoryGraph,
  MemoryProposal,
  MemoryProposalStatus,
  MemorySettings,
} from "./generated/operations.js";
import type { RequestOptions } from "./http.js";
import { memoryGraph, type GraphOptions } from "./memory-graph.js";
import { Paginator } from "./pagination.js";

/**
 * A Space's memory consolidation ("dreams") setting. Dreams only reorganize memories that already exist: they generate
 * nothing, every action carries its evidence, and they can be undone. These calls exist only on deployments that enable
 * memory dreaming; elsewhere they are 404.
 */
export class MemorySettingsResource {
  constructor(private readonly context: ClientContext) {}

  /**
   * `propose` (the default) lets dreams run for the Space, `off` stops them. `dormancy`: `report` (the default) only
   * reports unused memories, `apply` marks them dormant until they are served again. `d4` is whether a dream compares
   * memories with a model (`off` by default; `d4_available` says whether this deployment can). Needs `knowledge:read`.
   */
  async get(options?: SpaceOption): Promise<MemorySettings> {
    const space_id = await this.context.spaceId(spaceOf(options));
    return this.context.ops.memorySettingsRead({ pathParams: { space_id } }, requestOptions(options));
  }

  /**
   * The Space owner, with `knowledge:manage`; `auto` is not available yet. `off` undoes nothing already done. Pass a mode
   * to change `memory_dreaming` only, or `{ memoryDreaming?, dormancy?, d4? }`; a field left out keeps its value.
   */
  async update(
    settings: MemoryDreamingMode | MemorySettingsUpdate,
    options?: SpaceOption,
  ): Promise<MemorySettings> {
    const space_id = await this.context.spaceId(spaceOf(options));
    const update: MemorySettingsUpdate = typeof settings === "string" ? { memoryDreaming: settings } : settings;
    return this.context.ops.memorySettingsUpdate(
      { pathParams: { space_id }, body: defined({ memory_dreaming: update.memoryDreaming, dormancy: update.dormancy, d4: update.d4 }) },
      requestOptions(options),
    );
  }
}

/** The fields `MemorySettingsResource.update` changes; give at least one. */
export interface MemorySettingsUpdate {
  readonly memoryDreaming?: MemoryDreamingMode;
  readonly dormancy?: MemoryDormancyMode;
  readonly d4?: MemoryD4Mode;
}

export interface DreamListOptions extends RequestOptions, SpaceAlias {
  readonly limit?: number;
  readonly scope?: DreamScope;
  readonly status?: DreamStatus;
}

/**
 * Offline memory consolidation runs ("dreams"), on deployments that enable memory dreaming; elsewhere 404. A dream
 * checks each distilled memory's quotes against the current version of its source and marks the memories whose quotes
 * are all gone as dormant (`quote_missing`). It never marks a memory a person confirmed that way (an approved candidate,
 * or one distilled from a conversation ingested with `memory:confirm`), never brings back forgotten ones, and can be
 * undone. `status: "confirmed"` also covers distilled memories that took effect without review; only those get
 * `quote_missing`. It then finds memories unused for 90 days and three dreams (rules and preferences never count): with
 * the Space setting `dormancy: "report"` it only reports them, with `apply` it marks them dormant (`unused`) until they
 * are served again.
 */
export class DreamsResource {
  constructor(private readonly context: ClientContext) {}

  /**
   * Starts a dream now (202): follow `job_id` with `mb.jobs.get`, then read the report with `get`.
   * `scope` defaults to the Agent key's own private memory, otherwise the Space's project memory. The project scope
   * needs `knowledge:write`, `memory:confirm` and editor; 409 `dream_run_in_flight` while one runs, 409
   * `dreaming_disabled` when the Space setting is `off`.
   */
  async start(options?: SpaceOption & { readonly scope?: DreamScope }): Promise<JobReceipt> {
    const space_id = await this.context.spaceId(spaceOf(options));
    return this.context.ops.memoryDreamsStart(
      { pathParams: { space_id }, body: defined({ scope: options?.scope }) },
      requestOptions(options),
    );
  }

  /** Newest first. An `agent` dream is listed only for that Agent and the Space owner. */
  list(options?: DreamListOptions): Paginator<Dream> {
    const { space: _space, spaceId: _spaceId, limit, scope, status, ...rest } = options ?? {};
    const space = spaceOf(options);
    return new Paginator(async (cursor) => {
      const space_id = await this.context.spaceId(space);
      return this.context.ops.memoryDreamsList(
        { pathParams: { space_id }, query: defined({ limit, cursor, scope, status }) },
        rest,
      );
    });
  }

  /** The report: counts, active memories before and after, and whether it is still `undoable`. */
  get(dreamId: string, options?: RequestOptions): Promise<Dream> {
    return this.context.ops.memoryDreamsRead({ pathParams: { dream_id: dreamId } }, options);
  }

  /** Each change, in order, limited to memories whose source you can see. */
  actions(dreamId: string, options?: RequestOptions & { readonly limit?: number }): Paginator<DreamAction> {
    const { limit, ...rest } = options ?? {};
    return new Paginator((cursor) =>
      this.context.ops.memoryDreamsActions({ pathParams: { dream_id: dreamId }, query: defined({ limit, cursor }) }, rest),
    );
  }

  /**
   * Every pair this dream asked a model to compare, oldest first: proposals, judgments only recorded (`shadow`), and ones
   * `discarded` (they keep no text). Limited to judgments whose members' sources you can all see.
   */
  judgments(dreamId: string, options?: RequestOptions & { readonly limit?: number }): Paginator<DreamJudgment> {
    const { limit, ...rest } = options ?? {};
    return new Paginator((cursor) =>
      this.context.ops.memoryDreamsJudgments({ pathParams: { dream_id: dreamId }, query: defined({ limit, cursor }) }, rest),
    );
  }

  /**
   * Takes a finished dream back and returns its report; its open proposals become `withdrawn`. Memories that changed
   * since are left alone (`conflict_skipped`). Allowed for 30 days or until three later dreams of the scope succeed
   * (409 `conflict` after).
   */
  undo(dreamId: string, options?: RequestOptions): Promise<Dream> {
    return this.context.ops.memoryDreamsUndo({ pathParams: { dream_id: dreamId }, body: {} }, options);
  }
}

export interface MemoryProposalListOptions extends RequestOptions, SpaceAlias {
  readonly limit?: number;
  /** Defaults to `open`. */
  readonly status?: MemoryProposalStatus;
  readonly dreamId?: string;
}

/**
 * Changes a dream suggests and leaves to a person (merge, supersede, conflict, promote), on deployments that enable
 * memory dreaming; elsewhere 404. A dream writes them when the Space's `d4` setting is `propose`. You see a proposal only
 * when you can see the source of every member.
 */
export class MemoryProposalsResource {
  constructor(private readonly context: ClientContext) {}

  /** Oldest first; `status` defaults to `open`. */
  list(options?: MemoryProposalListOptions): Paginator<MemoryProposal> {
    const { space: _space, spaceId: _spaceId, limit, status, dreamId, ...rest } = options ?? {};
    const space = spaceOf(options);
    return new Paginator(async (cursor) => {
      const space_id = await this.context.spaceId(space);
      return this.context.ops.memoryProposalsList(
        { pathParams: { space_id }, query: defined({ limit, cursor, status, dream_id: dreamId }) },
        rest,
      );
    });
  }

  /** One proposal: `kind`, `member_ids`, `proposed_text` and verbatim `evidence`. */
  get(proposalId: string, options?: RequestOptions): Promise<MemoryProposal> {
    return this.context.ops.memoryProposalsRead({ pathParams: { proposal_id: proposalId } }, options);
  }

  /**
   * Closes it without changing any memory; the same members are not proposed for the same change again. The same
   * rights as undoing a dream of its scope; 409 `proposal_closed` when it is no longer open.
   */
  reject(proposalId: string, options?: RequestOptions): Promise<MemoryProposal> {
    return this.context.ops.memoryProposalsReject({ pathParams: { proposal_id: proposalId }, body: {} }, options);
  }

  /**
   * Carries out a `merge` or `supersede` after checking its members again: `plan.close` becomes `superseded`, `plan.keep`
   * stays with its text unchanged, and a merge adds the closed memory's quotes to the kept memory's provenance. If a member
   * changed the proposal becomes `stale` and this is 409 `proposal_closed`; a `conflict` or `promote` is 422. The same rights
   * as `reject`. Undo the dream to take it back.
   */
  approve(proposalId: string, options?: RequestOptions): Promise<MemoryProposal> {
    return this.context.ops.memoryProposalsApprove({ pathParams: { proposal_id: proposalId }, body: {} }, options);
  }
}

/**
 * Offline memory consolidation, on deployments that enable it. Governed memories themselves are `mb.memories`.
 */
export class MemoryResource {
  readonly settings: MemorySettingsResource;
  readonly dreams: DreamsResource;
  readonly proposals: MemoryProposalsResource;
  /** Walks the relations between memories; on deployments with memory linking enabled (`memory-graph.ts`). */
  readonly graph: (options: GraphOptions) => Promise<MemoryGraph>;

  constructor(context: ClientContext) {
    this.settings = new MemorySettingsResource(context);
    this.dreams = new DreamsResource(context);
    this.proposals = new MemoryProposalsResource(context);
    this.graph = (options) => memoryGraph(context, options);
  }
}
