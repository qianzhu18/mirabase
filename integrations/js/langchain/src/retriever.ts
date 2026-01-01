import { Document } from "@langchain/core/documents";
import { BaseRetriever, type BaseRetrieverInput } from "@langchain/core/retrievers";
import type { ContextItem, Mirabase, SearchHit } from "@mirabase/sdk/developer";

import { fit, REQUEST_LIMITS } from "./shared/limits.js";

export interface MirabaseRetrieverInput extends BaseRetrieverInput {
  /** The Mirabase client. Pin it to a Space (`mb.space(id)`) to read that Space only. */
  readonly client: Mirabase;
  /**
   * `"search"` (default): the best passages by meaning, up to `k`. `"context"`: the pack `mb.context` assembles for
   * the query within `budgetTokens`, files, knowledge and memory together.
   */
  readonly mode?: "search" | "context" | undefined;
  /** How many passages in `"search"` mode. Default 8. */
  readonly k?: number | undefined;
  /** Only passages under this folder, such as `/notes` (`"search"` mode). */
  readonly path?: string | undefined;
  /** Include memories in `"search"` mode. Default false. */
  readonly includeMemory?: boolean | undefined;
  /** Token budget in `"context"` mode, 500 to 16000. */
  readonly budgetTokens?: number | undefined;
  /** Read these Spaces instead of the client's own; `"all"` reads every Space the key can read. */
  readonly spaces?: string[] | "all" | undefined;
}

/** The metadata every Mirabase document carries: enough to cite it and to open the exact version. */
export interface MirabaseDocumentMetadata extends Record<string, unknown> {
  readonly source: "mirabase";
  readonly citation_id: string;
  readonly entry_id: string;
  readonly version_id: string;
  readonly title: string;
  readonly space_id?: string;
  readonly path?: string;
  readonly url?: string;
  readonly score?: number;
  readonly modified_at?: string;
}

export function documentOf(item: SearchHit | ContextItem): Document<MirabaseDocumentMetadata> {
  const optional = (key: string, value: unknown) => (value === undefined ? {} : { [key]: value });
  return new Document<MirabaseDocumentMetadata>({
    pageContent: item.text,
    id: `${item.version_id}#${item.citation_id}`,
    metadata: {
      source: "mirabase",
      citation_id: item.citation_id,
      entry_id: item.entry_id,
      version_id: item.version_id,
      title: item.title,
      ...optional("space_id", item.space_id),
      ...optional("path", item.path),
      ...optional("url", item.url),
      ...optional("score", "score" in item ? item.score : undefined),
      ...optional("modified_at", item.modified_at),
      ...optional("source_type", "source_type" in item ? item.source_type : item.source),
    },
  });
}

/**
 * A LangChain retriever over Mirabase: each document is one cited passage, with the file path and the version it
 * came from in `metadata`.
 *
 * @example
 * const retriever = new MirabaseRetriever({ client: new Mirabase(), k: 5 });
 * const docs = await retriever.invoke("when do we ship?");
 */
export class MirabaseRetriever extends BaseRetriever {
  static override lc_name() {
    return "MirabaseRetriever";
  }

  override lc_namespace = ["mirabase", "retrievers"];

  // Private, and kept out of LangChain's serialised constructor arguments, so that logging or serialising the
  // retriever never reaches the client.
  readonly #options: MirabaseRetrieverInput;

  constructor(options: MirabaseRetrieverInput) {
    const { client: _client, ...serialisable } = options;
    super(serialisable);
    this.#options = options;
  }

  override async _getRelevantDocuments(query: string): Promise<Document<MirabaseDocumentMetadata>[]> {
    const { client, spaces } = this.#options;
    const scope = spaces === undefined ? {} : { spaces };
    // A chain hands over the user's whole message as the query. One longer than the service takes is cut to its
    // end, where a long message usually asks, instead of failing the chain with a 422.
    if (this.#options.mode === "context") {
      const pack = await client.context(fit(query, REQUEST_LIMITS.contextTaskChars), {
        ...scope,
        ...(this.#options.budgetTokens === undefined ? {} : { budget_tokens: this.#options.budgetTokens }),
      });
      return pack.items.map(documentOf);
    }
    const hits = await client.search(fit(query, REQUEST_LIMITS.searchQueryChars), {
      ...scope,
      limit: this.#options.k ?? 8,
      ...(this.#options.path === undefined ? {} : { path: this.#options.path }),
      ...(this.#options.includeMemory === true ? { include: ["memory" as const] } : {}),
    });
    return hits.map(documentOf);
  }
}
