import type { ClientContext, SpaceOption } from "./context.js";
import { defined, requestOptions, spaceOf } from "./context.js";
import type {
  MemoryGraph,
  MemoryRelation,
  MemoryRelationDirection,
  Profile,
  ProfileSectionName,
  RelatedMemories,
} from "./generated/operations.js";
import type { RequestOptions } from "./http.js";

/**
 * Relations between memories and the profile of a Space. Both are reads with no model call, and both exist only on
 * deployments that enable them (memory linking, memory profiles); elsewhere the calls are 404.
 */

export interface RelatedOptions extends RequestOptions {
  /** Keep these relations. Default: all. */
  readonly relations?: readonly MemoryRelation[];
  /** `out`: relations in which the memory points at the other one. Default `both`. */
  readonly direction?: MemoryRelationDirection;
  /** Hops to follow, 1 to 3. Default 1. */
  readonly depth?: number;
  /** Related memories returned at most, 1 to 200. Default 50. */
  readonly limit?: number;
  /** Adds, for each relation, the Entry and version both ends rest on. */
  readonly evidence?: boolean;
}

/**
 * The memories related to one memory: the value it replaced or was replaced by (`updates`), what was merged into it
 * (`merged_from`), what rests on the same quote (`supports`). A relation holds only while both memories are ones you
 * can read now. Needs `knowledge:read`.
 */
export function relatedMemories(context: ClientContext, memoryId: string, options?: RelatedOptions): Promise<RelatedMemories> {
  const { relations, direction, depth, limit, evidence, ...rest } = options ?? {};
  const query = defined({
    relation: relations === undefined ? undefined : relations.join(","),
    direction,
    depth,
    limit,
    include: evidence === true ? ("evidence" as const) : undefined,
  });
  return context.ops.memoryRelationsRelated({ pathParams: { memory_id: memoryId }, query }, rest);
}

/** Where a graph walk starts. `query` runs a search first and starts from the memories it returns. */
export type GraphStart =
  | { readonly memoryIds: readonly string[] }
  | { readonly entity: string }
  | { readonly query: string; readonly limit?: number };

export interface GraphOptions extends SpaceOption {
  readonly start: GraphStart;
  readonly relations?: readonly MemoryRelation[];
  readonly direction?: MemoryRelationDirection;
  /** Hops to follow, 1 to 3. Default 1. */
  readonly depth?: number;
  /** Memories returned at most, the start included, up to 500. Default 100. */
  readonly maxNodes?: number;
  /** `project` (default) or `agent`: Agents' private memories you can read. */
  readonly scope?: "project" | "agent";
  readonly evidence?: boolean;
}

/**
 * Walks the relations between a Space's memories and returns the subgraph: `nodes` and `edges`. With
 * `start: { query }` this is two requests: `POST /v2/retrieval/search` with `output: "memories"` (charged and limited
 * like any search), then the walk from the memories it found. Needs `knowledge:read`.
 */
export async function memoryGraph(context: ClientContext, options: GraphOptions): Promise<MemoryGraph> {
  const { start, relations, direction, depth, maxNodes, scope, evidence, space: _space, spaceId: _spaceId, ...request } = options;
  const space = spaceOf(options);
  const space_id = await context.spaceId(space);
  let from: { memory_ids: string[] } | { entity: string };
  if ("query" in start) {
    const found = await context.ops.retrievalSearch(
      { body: { query: start.query, output: "memories", space_ids: [space_id], limit: start.limit ?? 5 } },
      request,
    );
    const ids = [...new Set((found.memories ?? []).map((memory) => memory.id))].slice(0, 50);
    if (ids.length === 0) return { nodes: [], edges: [], truncated: false };
    from = { memory_ids: ids };
  } else if ("entity" in start) {
    from = { entity: start.entity };
  } else {
    from = { memory_ids: [...start.memoryIds] };
  }
  return context.ops.memoryRelationsGraph(
    {
      pathParams: { space_id },
      body: defined({
        start: from,
        relations: relations === undefined ? undefined : [...relations],
        direction,
        depth,
        max_nodes: maxNodes,
        scope,
        include: evidence === true ? ["evidence" as const] : undefined,
      }),
    },
    request,
  );
}

export interface ProfileOptions extends SpaceOption {
  /** `project` (default) or `agent`: Agents' private memories you can read (an Agent its own, the owner every Agent's). */
  readonly scope?: "project" | "agent";
  /** Keep these sections. Default: all. */
  readonly sections?: readonly ProfileSectionName[];
  /** Token budget of the Markdown form, 1 to 2000. Default 600. */
  readonly maxTokens?: number;
  /** Also list distilled memories nobody reviewed yet. */
  readonly candidates?: boolean;
}

/**
 * The profile of a Space: its standing memories about the person, in sections. Every line is a memory:
 * `mb.memories.correct(item.id, …)`, `forget` and `review` change it, `mb.memories.provenance(item.id)` shows where it
 * came from.
 */
export class ProfileResource {
  constructor(private readonly context: ClientContext) {}

  /** Needs `knowledge:read`. */
  async get(options?: ProfileOptions): Promise<Profile> {
    const { scope, sections, maxTokens, candidates, ...rest } = options ?? {};
    const space_id = await this.context.spaceId(spaceOf(rest));
    const query = defined({
      scope,
      sections: sections === undefined ? undefined : sections.join(","),
      max_tokens: maxTokens,
      include: candidates === true ? ("candidates" as const) : undefined,
    });
    return this.context.ops.profilesRead({ pathParams: { space_id }, query }, requestOptions(rest));
  }
}
