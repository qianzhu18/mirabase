import {
  BaseStore,
  type GetOperation,
  type Item,
  type ListNamespacesOperation,
  type MatchCondition,
  type Operation,
  type OperationResults,
  type PutOperation,
  type SearchItem,
  type SearchOperation,
  validateNamespace,
} from "@langchain/langgraph-checkpoint";
import { type Mirabase, MirabaseNotFoundError, type TreeNode } from "@mirabase/sdk/developer";

import { checkRoot, DEFAULT_ROOT, itemPath, namespaceDir, namespaceOf, SUFFIX } from "./paths.js";
import { fit, REQUEST_LIMITS } from "./shared/limits.js";

/** The service's limit on hits for one search. */
const SEARCH_MAX_HITS = 50;
const FORMAT = "mirabase.langgraph.item/1";

export interface MirabaseStoreInput {
  /** The Mirabase client. Pin it to a Space (`mb.space(id)`, `await mb.spaceFor("user-42")`) to keep users apart. */
  readonly client: Mirabase;
  /** The directory items live under. Default `/langgraph`. */
  readonly root?: string | undefined;
  /** The Space to use instead of the client's own. */
  readonly space?: string | undefined;
  /** Let Mirabase distill memories from the item files too. Default false: they are the graph's own memory. */
  readonly distillMemories?: boolean | undefined;
}

interface StoredItem {
  readonly format: typeof FORMAT;
  readonly namespace: string[];
  readonly key: string;
  readonly value: Record<string, unknown>;
  readonly created_at: string;
  readonly updated_at: string;
  /** False when the item was put with `index: false`: it is left out of query searches. */
  readonly searchable?: false;
}

function instant(value: unknown): Date {
  const date = typeof value === "string" ? new Date(value) : new Date(0);
  return Number.isNaN(date.getTime()) ? new Date(0) : date;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** LangGraph's filter: exact match, nested objects, and `$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`. */
export function matches(value: unknown, condition: unknown): boolean {
  if (isRecord(condition)) {
    const names = Object.keys(condition);
    if (names.some((name) => name.startsWith("$"))) return names.every((name) => compare(value, name, condition[name]));
    return isRecord(value) && names.every((name) => matches(value[name], condition[name]));
  }
  if (Array.isArray(condition)) {
    return Array.isArray(value) && value.length === condition.length && condition.every((wanted, index) => matches(value[index], wanted));
  }
  return value === condition;
}

function compare(value: unknown, operator: string, wanted: unknown): boolean {
  if (operator === "$eq") return matches(value, wanted);
  if (operator === "$ne") return !matches(value, wanted);
  const left = Number(value);
  const right = Number(wanted);
  if (value === null || value === undefined || Number.isNaN(left) || Number.isNaN(right)) return false;
  switch (operator) {
    case "$gt":
      return left > right;
    case "$gte":
      return left >= right;
    case "$lt":
      return left < right;
    case "$lte":
      return left <= right;
    default:
      throw new Error(`unsupported filter operator ${operator}`);
  }
}

function namespaceMatches(namespace: readonly string[], condition: MatchCondition): boolean {
  const pattern = condition.path;
  if (namespace.length < pattern.length) return false;
  const labels = condition.matchType === "prefix" ? namespace.slice(0, pattern.length) : namespace.slice(-pattern.length);
  return pattern.every((wanted, index) => wanted === "*" || labels[index] === wanted);
}

function sameNamespace(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((label, index) => label === b[index]);
}

/**
 * LangGraph's long-term memory store (`BaseStore`) on Mirabase files.
 *
 * Each item is a JSON file at `<root>/<namespace...>/<key>.json` in the client's Space. `get`, `put` and `delete`
 * read, write and delete that file; `search` with a `query` uses Mirabase's search inside the namespace's directory,
 * so items are found by meaning without an embedder of your own; without a query it lists the directory, newest
 * first. Every version of an item is kept (`mb.files.versions(path)`).
 *
 * Cost: `put` is a read and a write (the read keeps `createdAt`); `search` is one request plus one read per item it
 * returns or filters out. No TTL. `index: false` on `put` is recorded in the file, and the item is left out of query
 * searches (`get` and a search without a query still return it).
 */
export class MirabaseStore extends BaseStore {
  readonly root: string;
  readonly space: string | undefined;
  readonly distillMemories: boolean;
  // Private, so that logging or serialising the store never reaches the client.
  readonly #client: Mirabase;

  constructor(input: MirabaseStoreInput) {
    super();
    this.#client = input.client;
    this.root = checkRoot(input.root ?? DEFAULT_ROOT);
    this.space = input.space;
    this.distillMemories = input.distillMemories ?? false;
  }

  async batch<Op extends Operation[]>(operations: Op): Promise<OperationResults<Op>> {
    const results: unknown[] = [];
    for (const operation of operations) {
      if ("namespacePrefix" in operation) {
        validateNamespace(operation.namespacePrefix, { allowEmpty: true, allowReservedRoot: true });
        results.push(await this.searchOperation(operation));
      } else if ("value" in operation) {
        validateNamespace(operation.namespace);
        await this.putOperation(operation);
        results.push(undefined);
      } else if ("key" in operation) {
        validateNamespace(operation.namespace);
        results.push(await this.getOperation(operation));
      } else {
        results.push(await this.listNamespacesOperation(operation));
      }
    }
    // One result per operation, in order, each the type `OperationResults` gives for its kind.
    return results as OperationResults<Op>;
  }

  private get spaceOption(): { space: string } | Record<string, never> {
    return this.space === undefined ? {} : { space: this.space };
  }

  private async load(path: string): Promise<StoredItem | undefined> {
    let text: string;
    try {
      text = (await this.#client.files.read(path, this.spaceOption)).text();
    } catch (error) {
      if (error instanceof MirabaseNotFoundError) return undefined;
      throw error;
    }
    let document: unknown;
    try {
      document = JSON.parse(text);
    } catch {
      return undefined;
    }
    if (!isRecord(document) || document["format"] !== FORMAT || !isRecord(document["value"])) return undefined;
    if (typeof document["key"] !== "string" || !Array.isArray(document["namespace"])) return undefined;
    return document as unknown as StoredItem;
  }

  private static item(document: StoredItem): Item {
    return {
      namespace: [...document.namespace],
      key: document.key,
      value: document.value,
      createdAt: instant(document.created_at),
      updatedAt: instant(document.updated_at),
    };
  }

  private async getOperation(operation: GetOperation): Promise<Item | null> {
    const document = await this.load(itemPath(this.root, operation.namespace, operation.key));
    // A long key is stored under its hash: the file says which key it holds.
    if (document === undefined || document.key !== operation.key || !sameNamespace(document.namespace, operation.namespace)) {
      return null;
    }
    return MirabaseStore.item(document);
  }

  private async putOperation(operation: PutOperation): Promise<void> {
    const path = itemPath(this.root, operation.namespace, operation.key);
    if (operation.value === null) {
      try {
        await this.#client.tree.delete(path, this.spaceOption);
      } catch (error) {
        if (!(error instanceof MirabaseNotFoundError)) throw error;
      }
      return;
    }
    const previous = await this.load(path);
    const now = new Date().toISOString();
    const document: StoredItem = {
      format: FORMAT,
      namespace: [...operation.namespace],
      key: operation.key,
      value: operation.value,
      created_at: previous?.created_at ?? now,
      updated_at: now,
      // LangGraph's `index: false`: readable by `get` and by listing, never returned by a query search.
      ...(operation.index === false ? { searchable: false as const } : {}),
    };
    await this.#client.files.write(path, `${JSON.stringify(document)}\n`, {
      contentType: "application/json",
      ...this.spaceOption,
      ...(this.distillMemories ? {} : { memoryExclude: true }),
    });
  }

  private async filesUnder(directory: string): Promise<TreeNode[]> {
    try {
      const nodes = await this.#client.tree(directory, { recursive: true, ...this.spaceOption }).toArray();
      return nodes.filter((node) => node.kind === "file" && node.path.endsWith(SUFFIX));
    } catch (error) {
      if (error instanceof MirabaseNotFoundError) return [];
      throw error;
    }
  }

  private async candidates(directory: string, query: string | undefined, wanted: number, filtered: boolean) {
    if (query !== undefined && query.trim() !== "") {
      // One passage per file, and room for the ones a filter drops.
      const limit = Math.min(SEARCH_MAX_HITS, Math.max(1, wanted * (filtered ? 3 : 1)));
      const hits = await this.#client.search(fit(query, REQUEST_LIMITS.searchQueryChars), {
        path: directory,
        limit,
        max_per_entry: 1,
        ...this.spaceOption,
      });
      const seen = new Set<string>();
      const out: { path: string; score: number | undefined }[] = [];
      for (const hit of hits) {
        if (hit.path === undefined || seen.has(hit.path) || !hit.path.endsWith(SUFFIX)) continue;
        seen.add(hit.path);
        out.push({ path: hit.path, score: hit.score });
      }
      return out;
    }
    const nodes = await this.filesUnder(directory);
    const time = (node: TreeNode) => node.modified_at ?? node.updated_at;
    nodes.sort((a, b) => (time(a) < time(b) ? 1 : time(a) > time(b) ? -1 : 0));
    return nodes.map((node) => ({ path: node.path, score: undefined }));
  }

  private async searchOperation(operation: SearchOperation): Promise<SearchItem[]> {
    const prefix = operation.namespacePrefix;
    const offset = operation.offset ?? 0;
    const wanted = offset + (operation.limit ?? 10);
    const filter = operation.filter;
    const byQuery = operation.query !== undefined && operation.query.trim() !== "";
    const found: SearchItem[] = [];
    for (const { path, score } of await this.candidates(namespaceDir(this.root, prefix), operation.query, wanted, filter !== undefined)) {
      const document = await this.load(path);
      if (document === undefined || !sameNamespace(document.namespace.slice(0, prefix.length), prefix)) continue;
      if (byQuery && document.searchable === false) continue;
      if (filter !== undefined && !Object.entries(filter).every(([name, condition]) => matches(document.value[name], condition))) continue;
      found.push(score === undefined ? MirabaseStore.item(document) : { ...MirabaseStore.item(document), score });
      if (found.length >= wanted) break;
    }
    return found.slice(offset, wanted);
  }

  private async listNamespacesOperation(operation: ListNamespacesOperation): Promise<string[][]> {
    const seen = new Map<string, string[]>();
    for (const node of await this.filesUnder(this.root)) {
      const namespace = namespaceOf(this.root, node.path);
      if (namespace === undefined) continue;
      if (operation.matchConditions !== undefined && !operation.matchConditions.every((c) => namespaceMatches(namespace, c))) continue;
      const kept = operation.maxDepth === undefined ? namespace : namespace.slice(0, operation.maxDepth);
      seen.set(JSON.stringify(kept), kept);
    }
    const sorted = [...seen.values()].sort((a, b) => compareNamespaces(a, b));
    return sorted.slice(operation.offset, operation.offset + operation.limit);
  }
}

/** Python's tuple order, so both stores list namespaces the same way. */
function compareNamespaces(a: readonly string[], b: readonly string[]): number {
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const left = a[index] ?? "";
    const right = b[index] ?? "";
    if (left !== right) return left < right ? -1 : 1;
  }
  return a.length - b.length;
}
