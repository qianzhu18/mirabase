import { ChangesResource } from "./changes.js";
import { ProfileResource } from "./memory-graph.js";
import { KnowledgeResource } from "./knowledge-map.js";
import { type ClientContext, spaceOf } from "./context.js";
import { MirabaseConfigError, MirabaseError, MirabaseNotFoundError } from "./errors.js";
import { FilesResource } from "./files.js";
import { MemoryResource } from "./memory.js";
import { ProcessingResource } from "./processing.js";
import {
  forget,
  recall,
  type RecallOptions,
  type Recalled,
  remember,
  type Remembered,
  type RememberOptions,
} from "./simple.js";
import {
  type ConversationMessage,
  DeveloperOperations,
  type MemoryForgetReceipt,
  type Whoami,
} from "./generated/operations.js";
import {
  DEFAULT_BASE_URL,
  HttpClient,
  type HttpConfig,
  type RequestOptions,
  type ResponseMeta,
  usableApiKey,
} from "./http.js";
import {
  type AnswerResource,
  BranchesResource,
  type ContextResource,
  createAnswer,
  createContext,
  createSearch,
  MemoriesResource,
  type SearchResource,
} from "./knowledge.js";
import {
  AuditResource,
  ConversationsResource,
  createTree,
  createUsage,
  EntriesResource,
  JobsResource,
  KeysResource,
  PrincipalsResource,
  ProposalsResource,
  RequestLogsResource,
  BillingResource,
  SnapshotsResource,
  TransfersResource,
  WebhooksResource,
  SpacesResource,
  type TreeResource,
  type UsageResource,
  VersionsResource,
} from "./resources.js";

export interface MirabaseOptions {
  /** Defaults to the `MIRABASE_API_KEY` environment variable. */
  readonly apiKey?: string | undefined;
  /** Defaults to the `MIRABASE_API_URL` environment variable, then to `https://api.mirabase.io`. */
  readonly baseUrl?: string | undefined;
  /**
   * Pins this client to a Space: calls that address a Space use it, and calls that filter by Space (`search`,
   * `context`, `answer`, `entries.list`, `memories.list`, `audit.events`) read only it unless a call names `space`,
   * or `spaces: "all"`. Without it, calls use the default Space, and the filtering calls cover every Space the key
   * can read.
   */
  readonly space?: string | undefined;
  /** Another spelling of `space`, as the REST field `space_id` names it. */
  readonly spaceId?: string | undefined;
  /** Per attempt, default 60 seconds. */
  readonly timeoutMs?: number | undefined;
  /** Default 3. */
  readonly maxRetries?: number | undefined;
  /** A longer `Retry-After` is returned as the error, not waited out. Default 60 seconds. */
  readonly maxRetryAfterMs?: number | undefined;
  readonly fetch?: typeof fetch | undefined;
  readonly sleep?: HttpConfig["sleep"] | undefined;
  /**
   * Called with the headers of every HTTP response, retried attempts included: request id, `RateLimit-*` state and,
   * on deployments that sell prepaid tokens, `Mirabase-Tokens-*` usage. Keep it fast; an exception from it is ignored.
   * For one result, `responseMeta(result)` gives the same.
   */
  readonly onResponse?: ((meta: ResponseMeta) => void) | undefined;
  /**
   * `http://` is accepted on loopback, private addresses and one-label service names. Set this to send to a public
   * host name over plain HTTP, which puts the API key on the wire unencrypted.
   */
  readonly allowInsecureHttp?: boolean | undefined;
  /**
   * A client made in a web page is refused, because the API key would be readable by everyone who loads the page. Set
   * this only when the key in the page is meant to be seen, such as a short-lived key scoped to one user's Space.
   */
  readonly dangerouslyAllowBrowser?: boolean | undefined;
}

/** A web page, as opposed to a server, a worker or an edge function: those have no `window.document`. */
function inBrowserPage(): boolean {
  const runtime = globalThis as { window?: { document?: unknown }; navigator?: unknown };
  return runtime.window !== undefined && runtime.window.document !== undefined && runtime.navigator !== undefined;
}

function environment(name: "MIRABASE_API_KEY" | "MIRABASE_API_URL"): string | undefined {
  const runtime = globalThis as { process?: { env?: Record<string, string | undefined> } };
  return runtime.process?.env?.[name];
}

/** The option, else `MIRABASE_API_URL` (as the CLI and `pnpm dev:stack` use it; empty counts as unset), else the default. */
export function resolveBaseUrl(option: string | undefined): string {
  if (option !== undefined) return option;
  const fromEnvironment = environment("MIRABASE_API_URL")?.trim();
  return fromEnvironment === undefined || fromEnvironment === "" ? DEFAULT_BASE_URL : fromEnvironment;
}

export class Mirabase {
  /** Generated, one method per operation. Reach for it when a resource method does not fit. */
  readonly raw: DeveloperOperations;
  readonly files: FilesResource;
  readonly tree: TreeResource;
  readonly entries: EntriesResource;
  /** Chat history in, memories out: `mb.conversations.add(messages, { sessionId })`. */
  readonly conversations: ConversationsResource;
  readonly versions: VersionsResource;
  readonly changes: ChangesResource;
  readonly search: SearchResource;
  readonly context: ContextResource;
  readonly answer: AnswerResource;
  readonly memories: MemoriesResource;
  /** Memory consolidation (dreams), on deployments that enable it. */
  readonly memory: MemoryResource;
  /** The profile of a Space, on deployments that enable memory profiles. */
  readonly profile: ProfileResource;
  /** The knowledge map, knowledge items and table aggregates, on deployments that enable the knowledge layer. */
  readonly knowledge: KnowledgeResource;
  readonly spaces: SpacesResource;
  readonly keys: KeysResource;
  readonly principals: PrincipalsResource;
  readonly usage: UsageResource;
  readonly audit: AuditResource;
  /** Recent API requests and retrieval traces. */
  readonly requestLogs: RequestLogsResource;
  /** Prepaid tokens: balance and ledger, on deployments that sell them. */
  readonly billing: BillingResource;
  readonly jobs: JobsResource;
  /**
   * What became of a write: `processing.wait(receipt)` until its version is processed (or searchable),
   * `processing.waitAll(receipts)`, and the status reads `status` and `batchStatus`.
   */
  readonly processing: ProcessingResource;
  readonly branches: BranchesResource;
  readonly proposals: ProposalsResource;
  readonly snapshots: SnapshotsResource;
  readonly webhooks: WebhooksResource;
  readonly transfers: TransfersResource;

  private readonly http: HttpClient;
  private readonly pinnedSpace: string | undefined;
  private defaultSpace: Promise<string> | undefined;

  /** @param shared Internal: how `space()` reuses this client's connection. */
  constructor(options: MirabaseOptions = {}, shared?: { http: HttpClient; defaultSpace: () => Promise<string> }) {
    if (shared === undefined) {
      if (inBrowserPage() && options.dangerouslyAllowBrowser !== true) {
        throw new MirabaseConfigError(
          "browser_not_allowed",
          "A Mirabase client in a web page would expose the API key to everyone who loads the page. Call Mirabase " +
            "from your server; pass dangerouslyAllowBrowser: true only for a key that is meant to be seen.",
          "call_from_server",
        );
      }
      // Refused here, before anything is sent, when there is no key or it could not go into a header.
      this.http = new HttpClient({
        apiKey: usableApiKey(options.apiKey ?? environment("MIRABASE_API_KEY")),
        baseUrl: resolveBaseUrl(options.baseUrl),
        implicitDefaultBaseUrl: options.baseUrl === undefined && !environment("MIRABASE_API_URL")?.trim(),
        timeoutMs: options.timeoutMs,
        maxRetries: options.maxRetries,
        maxRetryAfterMs: options.maxRetryAfterMs,
        fetch: options.fetch,
        sleep: options.sleep,
        onResponse: options.onResponse,
        allowInsecureHttp: options.allowInsecureHttp,
      });
    } else {
      this.http = shared.http;
    }
    this.pinnedSpace = spaceOf(options);
    this.raw = new DeveloperOperations(this.http.send);
    const resolveDefault = shared?.defaultSpace ?? (() => this.resolveDefaultSpace());
    const context: ClientContext = {
      ops: this.raw,
      http: this.http,
      spaceId: async (override) => override ?? this.pinnedSpace ?? resolveDefault(),
      pinnedSpace: this.pinnedSpace,
    };
    this.scoped = (space) =>
      new Mirabase({ space }, { http: this.http, defaultSpace: resolveDefault });
    this.ownSpace = () => context.spaceId(undefined);
    this.files = new FilesResource(context);
    this.tree = createTree(context);
    this.entries = new EntriesResource(context);
    this.conversations = new ConversationsResource(context);
    this.versions = new VersionsResource(context);
    this.changes = new ChangesResource(context);
    this.search = createSearch(context);
    this.context = createContext(context);
    this.answer = createAnswer(context);
    this.memories = new MemoriesResource(context);
    this.memory = new MemoryResource(context);
    this.profile = new ProfileResource(context);
    this.knowledge = new KnowledgeResource(context);
    this.spaces = new SpacesResource(context);
    this.keys = new KeysResource(context);
    this.principals = new PrincipalsResource(context);
    this.usage = createUsage(context);
    this.audit = new AuditResource(context);
    this.requestLogs = new RequestLogsResource(context);
    this.billing = new BillingResource(context);
    this.jobs = new JobsResource(context);
    this.processing = new ProcessingResource(context);
    this.branches = new BranchesResource(context);
    this.proposals = new ProposalsResource(context);
    this.snapshots = new SnapshotsResource(context);
    this.webhooks = new WebhooksResource(context);
    this.transfers = new TransfersResource(context);
  }

  private readonly scoped: (space: string) => Mirabase;
  private readonly ownSpace: () => Promise<string>;

  /**
   * A client pinned to one Space, sharing this client's connection settings. Its `search`, `context`, `answer`,
   * `entries.list`, `memories.list` and `audit.events` read that Space only, unless a call names `space`, or
   * `spaces: "all"` for every Space the key can read.
   */
  space(spaceId: string): Mirabase {
    return this.scoped(spaceId);
  }

  /**
   * The id of the Space a call that names none is made in: the one this client is pinned to, else your default
   * Space (looked up once). Calls that filter by Space read the pinned Space; on a client that is not pinned they
   * cover every Space the key can read unless you name some.
   */
  spaceId(): Promise<string> {
    return this.ownSpace();
  }

  /**
   * A client pinned to the Space that carries your own id for it, such as your user id. The Space is created when
   * there is none (`mb.spaces.ensure`), so this is all a new end user needs.
   *
   * @example
   * const user = await mb.spaceFor("user-42", { name: "Ada" });
   * await user.conversations.add(messages, { sessionId: "chat-1" });
   * await user.answer("What does Ada prefer?"); // reads that Space only
   */
  async spaceFor(
    externalId: string,
    options?: RequestOptions & { readonly name?: string | undefined; readonly description?: string | undefined },
  ): Promise<Mirabase> {
    const space = await this.spaces.ensure(externalId, options);
    return this.space(space.id);
  }

  /**
   * Stores something to recall later. A sentence becomes one memory at once (`memories.create`, `kind: "decision"`
   * unless you say otherwise). A list of chat messages is stored as a conversation batch and its memories are
   * distilled afterwards (`conversations.add`, credentials redacted). Both go to this client's Space.
   *
   * @example
   * await mb.remember("Ada prefers short answers.");
   * await mb.remember([{ role: "user", content: "We ship on Friday." }], { sessionId: "chat-42" });
   */
  remember(input: string | readonly ConversationMessage[], options?: RememberOptions): Promise<Remembered> {
    return remember(this, input, options);
  }

  /**
   * What Mirabase knows that bears on `query`, as text ready for a system prompt, with the sources it cites.
   * Reads this client's Space when it is pinned, else every Space the key can read; name `space` or `spaces` to
   * choose. One `context` request with the compact layout.
   *
   * @example
   * const { text, citations } = await mb.recall("when do we ship?");
   */
  recall(query: string, options?: RecallOptions): Promise<Recalled> {
    return recall(this, query, options);
  }

  /** Forgets one memory by id (`memories.forget`); `mb.memories.restore(id)` brings it back. */
  forget(memoryId: string, options?: RequestOptions): Promise<MemoryForgetReceipt> {
    return forget(this, memoryId, options);
  }

  whoami(options?: RequestOptions): Promise<Whoami> {
    return this.raw.identityWhoami({}, options);
  }

  /** Looked up once and remembered; a failed lookup is not remembered. */
  private resolveDefaultSpace(): Promise<string> {
    this.defaultSpace ??= this.findDefaultSpace().catch((error: unknown) => {
      this.defaultSpace = undefined;
      throw error;
    });
    return this.defaultSpace;
  }

  private async findDefaultSpace(): Promise<string> {
    // One request: the service resolves `default`, and a key narrowed to one Space gets that Space.
    try {
      return (await this.spaces.get("default")).id;
    } catch (error) {
      if (!(error instanceof MirabaseNotFoundError)) throw error;
      throw new MirabaseError({
        status: 0,
        code: "space_required",
        message: "This key has no default Space. Name one with { space } or mb.space(id).",
        action: "pass_space",
        retryable: false,
      });
    }
  }
}
