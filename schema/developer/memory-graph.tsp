import "@typespec/http";
import "@typespec/openapi";
import "@typespec/openapi3";
import "./common.tsp";
import "./memories.tsp";

using TypeSpec.Http;
using TypeSpec.OpenAPI;

namespace MirabaseDev {
  /**
   * How two memories relate. `updates`: the memory replaced the related one (a newer value of the same attribute, or a
   * supersede a person approved). `merged_from`: the related memory was folded into this one by an approved merge.
   * `supports`: both rest on the same quote of the same source. `extends`, `derives` and `contradicts` are part of the
   * vocabulary; this version of the service writes none of them yet.
   */
  union DevMemoryRelation {
    "updates",
    "extends",
    "derives",
    "contradicts",
    "supports",
    "merged_from",
  }

  /**
   * Where a relation comes from. `rule`: a fixed rule with no model (an attribute's newer value, a shared quote).
   * `dream`: a consolidation proposal a person approved.
   */
  union DevMemoryRelationOrigin {
    "rule",
    "dream",
  }

  /** Which way to follow relations from a memory. `out`: relations in which the memory points at the other one. */
  union DevMemoryRelationDirection {
    "out",
    "in",
    "both",
  }

  /**
   * One source row an end of a relation rests on now. Pass `memory_id` to `GET /v2/memories/{memory_id}/provenance`
   * for the quote itself.
   */
  model DevMemoryRelationEvidence {
    /** The end of the relation this row belongs to. */
    memory_id: DevId;

    entry_id: DevId;
    version_id: DevId;
  }

  model DevRelatedMemory {
    relation: DevMemoryRelation;

    /**
     * `out`: the nearer memory (the one asked about, or `via`) points at this one, so for `updates` this one is the
     * older value. `in`: this one points at the nearer memory. `supports` has no direction; it is reported as `out`
     * or `in` by id order only.
     */
    direction: "out" | "in";

    origin: DevMemoryRelationOrigin;

    /** Hops from the memory asked about, from 1. */
    @minValue(1)
    @maxValue(3)
    depth: int32;

    /** The memory this one was reached from. Absent at depth 1, where that is the memory asked about. */
    via?: DevId;

    memory: DevMemory;

    /** When the relation was recorded. */
    created_at?: utcDateTime;

    /** With `include=evidence`: source rows the two ends rest on now, at most 4 per end, located quotes first. */
    evidence?: DevMemoryRelationEvidence[];
  }

  model DevRelatedMemories {
    memory_id: DevId;

    /** Nearest first, then by memory id. */
    data: DevRelatedMemory[];

    /** True when more memories you can read are related than `limit` allowed. Narrow `relation` or lower `depth` to see the rest. */
    has_more: boolean;
  }

  /** Where a walk starts: memories by id, or the memories that mention an entity by name. Give exactly one. */
  model DevMemoryGraphStart {
    /** 1 to 50 memory ids. Ids you cannot read, or outside the Space or scope, are ignored. */
    @minItems(1)
    @maxItems(50)
    memory_ids?: DevId[];

    /** The name of a person, place, product or term, compared after normalization. A name nothing you can read mentions gives an empty graph. */
    @minLength(1)
    @maxLength(200)
    entity?: string;
  }

  model DevMemoryGraphRequest {
    start: DevMemoryGraphStart;

    /** Follow only these relations. Default: all. */
    @minItems(1)
    relations?: DevMemoryRelation[];

    /** Default `both`. */
    direction?: DevMemoryRelationDirection;

    /** Hops to follow, 1 to 3. Default 1. */
    @minValue(1)
    @maxValue(3)
    depth?: int32;

    /** Memories returned at most, the start included. Default 100. */
    @minValue(1)
    @maxValue(500)
    max_nodes?: int32;

    /**
     * `project` (default) or `agent`: Agents' private memories you can read (an Agent reads its own, the Space owner
     * every Agent's). Relations never cross from one to the other, nor between two Agents.
     */
    scope?: "project" | "agent";

    /** `evidence` adds to each edge the source rows its two ends rest on. */
    @maxItems(1)
    include?: "evidence"[];
  }

  model DevMemoryGraphEdge {
    /** For `updates`, the newer memory; for `merged_from`, the memory that was kept. */
    from: DevId;

    to: DevId;
    relation: DevMemoryRelation;
    origin: DevMemoryRelationOrigin;
    created_at?: utcDateTime;
    evidence?: DevMemoryRelationEvidence[];
  }

  model DevMemoryGraph {
    /** The start memories first, then by distance and id. */
    nodes: DevMemory[];

    /** Every relation between two of `nodes`. */
    edges: DevMemoryGraphEdge[];

    /** True when `max_nodes`, or the bound of 2,000 edges per response, cut the answer short. */
    truncated: boolean;
  }

  @tag("Memories")
  interface MemoryRelations {
    @get
    @route("/v2/memories/{memory_id}/related")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @extension("x-mirabase-feature", "memory-linking")
    @doc("""
      The memories related to one memory: the value it replaced or was replaced by, what was merged into it, and what
      rests on the same quote. No model is called and nothing is stored: a relation holds only while both memories are
      ones you can read now, so editing, trashing, purging or forgetting a source removes it from the next answer, and
      restoring the source brings it back. Every hop is checked like `GET /v2/memories/{memory_id}`; a memory you cannot
      read is never returned, counted or walked through. Relations stay inside one Space and one scope. Candidates and
      rejected memories have no relations, and neither do account memories or memories written as Entries: for those
      `data` is empty. 404 `not_found` for a memory you cannot read. A console session may read related memories; it
      counts against the plan's read rate and takes a retrieval slot. Needs `knowledge:read`; a key with a
      `metadata_scope` gets 403 `scoped_key_route_unavailable`. Only on deployments with memory linking enabled;
      elsewhere 404.
      """)
    @summary("List related memories")
    related(
      @path memory_id: DevId,

      /** Keep these relations: one or more of `DevMemoryRelation`, comma-separated. Default: all. */
      @query relation?: string,

      /** Default `both`. */
      @query direction?: DevMemoryRelationDirection,

      /** Hops to follow, 1 to 3. Default 1. */
      @query
      @minValue(1)
      @maxValue(3)
      depth?: int32,

      /** Related memories returned at most, 1 to 200. Default 50. */
      @query
      @minValue(1)
      @maxValue(200)
      limit?: int32,

      /** `evidence` adds the source rows each relation's two ends rest on. */
      @query include?: "evidence",
      ...DevRequestHeaders,
    ): { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevRelatedMemories; } | DevReadErrors;

    @post
    @route("/v2/spaces/{space_id}/memory/graph")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @extension("x-mirabase-feature", "memory-linking")
    @doc("""
      Walk the relations between a Space's memories from the memories you name and get the subgraph back: the memories
      reached and every relation between two of them. The rules are those of
      `GET /v2/memories/{memory_id}/related`: no model, nothing stored, every hop checked for what you can read, and no
      relation across Spaces or scopes. A walk that takes too long returns 504 `deadline_exceeded`: lower `depth` or
      `max_nodes`. To start from a question, run `POST /v2/retrieval/search` with
      `output: "memories"` and pass the ids. Needs `knowledge:read` and a Space you can see; a key with a
      `metadata_scope` gets 403 `scoped_key_route_unavailable`. Only on deployments with memory linking enabled;
      elsewhere 404.
      """)
    @summary("Walk the memory graph")
    graph(@path space_id: DevSpaceRef, @body body: DevMemoryGraphRequest, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevMemoryGraph; } | DevReadErrors;
  }
}
