import { type ClientContext, type SpaceFilterOption, type SpaceOption, spaceFilter, spaceOf } from "./context.js";
import { defined, requestOptions } from "./context.js";
import type {
  KnowledgeAggregateRequest,
  KnowledgeAggregateResult,
  KnowledgeAttentionKind,
  KnowledgeEntityDetail,
  KnowledgeEntityPage,
  KnowledgeItemDetail,
  KnowledgeItemPage,
  KnowledgeMap,
  SourceDossier,
} from "./generated/operations.js";
import type { RequestOptions } from "./http.js";

/**
 * The knowledge layer: what a Space's documents say, read as a map, as items with their evidence, and as exact
 * aggregates over its tables; and the dossier of one source. Every call is a read with no model call (a search by
 * meaning through `items({ query })` counts as a search). They exist only on deployments that enable the knowledge
 * layer; elsewhere they are 404. All need `knowledge:read` and a key without a `metadata_scope` for the dossier.
 */

export interface KnowledgeMapOptions extends SpaceOption {
  /** `compact` (default) lists 10 tables and 5 folders; `full` lists 50 and 20. */
  readonly view?: "compact" | "full";
  /** Token budget of the response, 1 to 4,000. Default 800. */
  readonly budgetTokens?: number;
}

/** Which items to list: facts (default), tables, or documents that need attention (all, or one kind). */
export type KnowledgeItemType = "fact" | "table" | "attention" | `attention:${KnowledgeAttentionKind}`;

export interface KnowledgeItemsOptions extends SpaceOption {
  readonly type?: KnowledgeItemType;
  /** Words the item contains, matched literally. */
  readonly q?: string;
  /**
   * Find items by meaning instead: one search (charged and limited like `mb.search`), mapped to facts, tables and
   * passages in retrieval order. Not paged; not with `q`, `cursor`, `sort` or `type: "attention"`.
   */
  readonly query?: string;
  /** Facts that carry a number. */
  readonly figures?: boolean;
  /** Facts of this kind, such as `fact`. */
  readonly kind?: string;
  /** Facts of one topic of the map (`kt_…`); each fact then also lists its readable source `files`. */
  readonly topic?: string;
  /** `sources` (default): facts stated by more independent sources first. `recent`: newest first. */
  readonly sort?: "sources" | "recent";
  /** The `next_cursor` of the previous page. */
  readonly cursor?: string;
  /** Items per page, 1 to 50. Default 5. */
  readonly limit?: number;
  /** Token budget of `data`, 1 to 8,000. Default 2,000. */
  readonly budgetTokens?: number;
}

export interface KnowledgeGetOptions extends RequestOptions {
  /** Facts only: `evidence` lists every quote with its file, version and place in the text. */
  readonly view?: "summary" | "evidence";
  /** Facts only: characters of text around each quote, 0 to 1,000. Default 300. */
  readonly window?: number;
  /** Token budget of the response, 1 to 8,000. Default 2,000. */
  readonly budgetTokens?: number;
}

export interface KnowledgeEntitiesOptions extends SpaceOption {
  /** The `next_cursor` of the previous page. */
  readonly cursor?: string;
  /** Entities per page, 1 to 100. Default 20. */
  readonly limit?: number;
}

export interface KnowledgeEntityOptions extends SpaceFilterOption, RequestOptions {
  /** The `next_cursor` of the previous page of facts. */
  readonly cursor?: string;
  /** Facts per page, 1 to 100. Default 20. */
  readonly limit?: number;
}

export interface DossierOptions extends RequestOptions {
  /** The usage window in days, 1 to 90. Default 30. */
  readonly days?: number;
}

/** `mb.knowledge`: the knowledge map, items, one item with its evidence, and table aggregates. */
export class KnowledgeResource {
  constructor(private readonly context: ClientContext) {}

  /**
   * The knowledge map of a Space: sources, document facts, tables with their columns, what needs attention, and how far
   * fact extraction has got. Counts cover only what the key can read. `map_id` changes when the map does.
   */
  async map(options?: KnowledgeMapOptions): Promise<KnowledgeMap> {
    const { view, budgetTokens, ...rest } = options ?? {};
    const space_id = await this.context.spaceId(spaceOf(rest));
    return this.context.ops.knowledgeMap(
      { pathParams: { space_id }, query: defined({ view, budget_tokens: budgetTokens }) },
      requestOptions(rest),
    );
  }

  /**
   * Knowledge items of a Space: by default document facts, each one statement merged across the files that state it;
   * with `topic`, the facts of one topic of the map; with `query`, items found by meaning. Page with `next_cursor`.
   */
  async items(options?: KnowledgeItemsOptions): Promise<KnowledgeItemPage> {
    const { type, q, query, figures, kind, topic, sort, cursor, limit, budgetTokens, ...rest } = options ?? {};
    const space_id = await this.context.spaceId(spaceOf(rest));
    return this.context.ops.knowledgeItems(
      {
        pathParams: { space_id },
        query: defined({ type, q, query, figures, kind, topic, sort, cursor, limit, budget_tokens: budgetTokens }),
      },
      requestOptions(rest),
    );
  }

  /** `items({ ...options, query })`: knowledge items found by meaning. Counts as a search. */
  search(query: string, options?: Omit<KnowledgeItemsOptions, "query" | "q" | "cursor" | "sort">): Promise<KnowledgeItemPage> {
    return this.items({ ...options, query });
  }

  /** One knowledge item by id (`fact:…`, `table:…`, `attention:…`); a fact with `view: "evidence"` lists its quotes. */
  async get(itemId: string, options?: KnowledgeGetOptions): Promise<KnowledgeItemDetail> {
    const { view, window, budgetTokens, ...rest } = options ?? {};
    return this.context.ops.knowledgeGet(
      { pathParams: { item_id: itemId }, query: defined({ view, window, budget_tokens: budgetTokens }) },
      rest,
    );
  }

  /**
   * The entities a Space's facts name (people, places, products), most-named first, each with how many facts you can
   * read name it. Built from what distillation already registered; an entity none of whose facts you can read is never
   * listed.
   */
  async entities(options?: KnowledgeEntitiesOptions): Promise<KnowledgeEntityPage> {
    const { cursor, limit, ...rest } = options ?? {};
    const space_id = await this.context.spaceId(spaceOf(rest));
    return this.context.ops.knowledgeEntities({ pathParams: { space_id }, query: defined({ cursor, limit }) }, requestOptions(rest));
  }

  /**
   * One entity (`ent_…`) with the facts you can read that name it, each with its quote and source. On a client pinned to
   * a Space only that Space's facts; `spaces: "all"` reads every Space the key can.
   */
  async entity(entityId: string, options?: KnowledgeEntityOptions): Promise<KnowledgeEntityDetail> {
    const { cursor, limit, space: _space, spaceId: _spaceId, spaces, ...rest } = options ?? {};
    const space = spaceOf(options);
    const space_id = spaceFilter({ space, spaces }, this.context.pinnedSpace);
    return this.context.ops.knowledgeEntity(
      { pathParams: { entity_id: entityId }, query: defined({ space_id, cursor, limit }) },
      rest,
    );
  }

  /**
   * A sum, count, average, maximum or minimum over a whole table of a document, computed exactly without a model. A table
   * that cannot be computed exactly is `table_not_computable` (422) with the reason.
   */
  async aggregate(entryId: string, body: KnowledgeAggregateRequest, options?: SpaceOption): Promise<KnowledgeAggregateResult> {
    const space_id = await this.context.spaceId(spaceOf(options));
    return this.context.ops.knowledgeAggregate(
      { pathParams: { space_id, entry_id: entryId }, body },
      requestOptions(options),
    );
  }
}

/**
 * The dossier of the Entry: who stored each version, its metadata, how it was processed and what came out, its dates,
 * related sources with the rule that relates them, and how it was used in the last `days`. Needs `knowledge:read`;
 * not for keys with a `metadata_scope`.
 */
export function entryDossier(context: ClientContext, entryId: string, options?: DossierOptions): Promise<SourceDossier> {
  const { days, ...rest } = options ?? {};
  return context.ops.dossiersEntry({ pathParams: { entry_id: entryId }, query: defined({ days }) }, rest);
}

/** The dossier of the file at `path` (main only). Needs `knowledge:read`; not for keys with a `metadata_scope`. */
export async function fileDossier(
  context: ClientContext,
  path: string,
  options?: SpaceOption & { readonly days?: number },
): Promise<SourceDossier> {
  const { days, ...rest } = options ?? {};
  const space_id = await context.spaceId(spaceOf(rest));
  return context.ops.dossiersFile({ pathParams: { space_id }, query: { path, ...defined({ days }) } }, requestOptions(rest));
}
