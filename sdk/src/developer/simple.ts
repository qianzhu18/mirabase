/**
 * The short path: `mb.remember`, `mb.recall`, `mb.forget`. Each is one request to an operation that also has a
 * full method (`memories.create`, `conversations.add`, `context`, `memories.forget`); reach for those when you need
 * an option these leave out.
 */
import { defined, type SpaceOption, spaceOf } from "./context.js";
import type {
  ContextResponse,
  ConversationMessage,
  IngestReceipt,
  Memory,
  MemoryForgetReceipt,
  MemoryScope,
} from "./generated/operations.js";
import type { RequestOptions } from "./http.js";
import type { ContextOptions, MemoriesResource } from "./knowledge.js";
import { contextOf } from "./llm.js";
import type { ConversationAddOptions, ConversationsResource } from "./resources.js";

export interface RememberOptions extends SpaceOption {
  /** For messages: your id for the conversation. One is made for this call when you give none. */
  readonly sessionId?: string | undefined;
  /** For one sentence: `preference`, `decision` (also a fact to rely on, the default) or `progress`. */
  readonly kind?: string | undefined;
  /** For one sentence: whose memory it is. Default `project`, the memory of the Space. */
  readonly scope?: MemoryScope | undefined;
  /** For one sentence: list it first in what `recall` returns. */
  readonly pinned?: boolean | undefined;
  /** For messages: replace what looks like a credential before the batch is stored. Default true. */
  readonly redactSecrets?: boolean | undefined;
  /** For messages: hold the response up to this many seconds (at most 30) until memories are distilled. */
  readonly waitForMemoriesSeconds?: number | undefined;
}

/** What `remember` stored: one memory, or a conversation batch whose memories are distilled afterwards. */
export type Remembered =
  | { readonly kind: "memory"; readonly id: string; readonly memory: Memory }
  | { readonly kind: "conversation"; readonly id: string; readonly sessionId: string; readonly receipt: IngestReceipt };

export interface RecallOptions extends SpaceOption {
  /** Read these Spaces, or `"all"` for every Space the key can read. */
  readonly spaces?: ContextOptions["spaces"] | undefined;
  /** Another spelling of `spaces`, as the REST field `space_ids` names it. */
  readonly spaceIds?: ContextOptions["spaces"] | undefined;
  /** The size of `text` in tokens, 500 to 16000. Default 2500. */
  readonly budgetTokens?: number | undefined;
}

export interface RecallCitation {
  /** The mark the text uses for this source, such as `c1`. */
  readonly id: string;
  readonly title: string;
  readonly entryId: string;
  readonly versionId: string;
  /** For a file. */
  readonly path?: string;
  readonly url?: string;
}

export interface Recalled {
  /**
   * Ready for a system prompt: the context inside `<mirabase_context>` tags, with every `<` of the stored content
   * escaped so nothing in it can close the block. Empty when nothing was found.
   */
  readonly text: string;
  /** The sources `text` cites as `[c1]`, `[c2]`. */
  readonly citations: readonly RecallCitation[];
  /** Tokens `text` was measured at by the service. */
  readonly tokens: number;
  /** The whole context pack, for `route`, `omitted` and `mb.context.feedback(pack.pack_id, ...)`. */
  readonly pack: ContextResponse;
}

interface Backend {
  readonly memories: Pick<MemoriesResource, "create" | "forget">;
  readonly conversations: Pick<ConversationsResource, "add">;
  context(task: string, options?: ContextOptions): Promise<ContextResponse>;
}

const RECALL_BUDGET_TOKENS = 2500;
/** `task` is limited to 1000 characters by the service; the end of a long query says what is being asked. */
const QUERY_MAX = 1000;

export async function remember(
  backend: Backend,
  input: string | readonly ConversationMessage[],
  options: RememberOptions = {},
): Promise<Remembered> {
  const { sessionId, kind, scope, pinned, redactSecrets, waitForMemoriesSeconds, space: _space, spaceId: _spaceId, ...request } = options;
  const space = spaceOf(options);
  if (typeof input === "string") {
    const memoryScope = scope ?? "project";
    const memory = await backend.memories.create(
      {
        scope: memoryScope,
        kind: kind ?? "decision",
        text: input,
        // Account memory is in no Space; the others default to the client's Space inside `create`.
        ...defined({ space_id: memoryScope === "account" ? undefined : space, pinned }),
      },
      request,
    );
    return { kind: "memory", id: memory.id, memory };
  }
  const session = sessionId ?? `remember-${crypto.randomUUID()}`;
  const add: ConversationAddOptions = {
    ...request,
    sessionId: session,
    redactSecrets: redactSecrets ?? true,
    ...defined({ space, waitForMemoriesSeconds }),
  };
  const receipt = await backend.conversations.add(input, add);
  return { kind: "conversation", id: receipt.entry_id, sessionId: session, receipt };
}

export async function recall(backend: Backend, query: string, options: RecallOptions = {}): Promise<Recalled> {
  const { budgetTokens, spaces, spaceIds, ...rest } = options;
  const task = Array.from(query).slice(-QUERY_MAX).join("");
  const pack = await backend.context(task, {
    ...rest,
    ...defined({ spaces, spaceIds }),
    render: "compact",
    budget_tokens: budgetTokens ?? RECALL_BUDGET_TOKENS,
  });
  const kept = contextOf(pack);
  return {
    text: kept.block ?? "",
    citations:
      kept.block === undefined
        ? []
        : pack.items.map((item) =>
            ({
              id: item.citation_id,
              title: item.title,
              entryId: item.entry_id,
              versionId: item.version_id,
              ...defined({ path: item.path, url: item.url }),
            }),
          ),
    tokens: kept.block === undefined ? 0 : (pack.rendered?.tokens ?? pack.tokens_used),
    pack,
  };
}

export function forget(backend: Backend, memoryId: string, options?: RequestOptions): Promise<MemoryForgetReceipt> {
  return backend.memories.forget(memoryId, options);
}
