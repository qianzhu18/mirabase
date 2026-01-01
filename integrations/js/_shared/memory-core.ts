/**
 * Recall before a model call, retain after it: the framework-neutral half of a Mirabase memory integration.
 *
 * It follows the rules of the SDK's own `wrapOpenAI` (`@mirabase/sdk/developer`, `llm.ts`): the context pack is
 * rendered as text and put inside `<mirabase_context>` tags with every `<` escaped, so stored content cannot close
 * the block; a failed or slow read never fails the model call; three failed reads in a row pause reading for 30
 * seconds; a stored turn has the pack's citation marks removed; storing is not awaited, `flush()` waits for it.
 *
 * Copied from `integrations/js/_shared/` by `node integrations/scripts/sync-shared.mjs`; edit it there. It lives in
 * each package until the SDK exports this layer itself (integrations/README.md, "SDK changes").
 */
import type { ContextResponse, Mirabase } from "@mirabase/sdk/developer";

import { fit, REQUEST_LIMITS } from "./limits.js";

/** Which half failed. */
export type MemoryStage = "recall" | "retain";

export interface MemoryOptions {
  /** The Mirabase client. Pin it to a Space (`mb.space(id)`, `await mb.spaceFor("user-42")`) to keep users apart. */
  readonly client: Mirabase;
  /** The conversation turns are stored under. Defaults to an id made once for this memory. */
  readonly sessionId?: string | undefined;
  /** Read context from these Spaces instead of the client's own; `"all"` reads every Space the key can read. */
  readonly recallSpaces?: string[] | "all" | undefined;
  /** False: never read context. */
  readonly recall?: boolean | undefined;
  /** False: never store turns. */
  readonly retain?: boolean | undefined;
  /** Size of the context pack, 500 to 16000 tokens. Defaults to the service's. */
  readonly budgetTokens?: number | undefined;
  /** How long a call waits for context before going out without it. Default 3000 ms. */
  readonly recallTimeoutMs?: number | undefined;
  /** Ask Mirabase to replace what looks like a credential before a turn is stored. Default true. */
  readonly redactSecrets?: boolean | undefined;
  /** Guidance for what to remember from these conversations, up to 2000 characters. */
  readonly memoryInstructions?: string | undefined;
  /** Every failure of the memory layer. Without it, the first failure of each stage goes to `console.warn`. */
  readonly onError?: ((error: unknown, stage: MemoryStage) => void) | undefined;
}

/** What recall found: the block to put in front of the model, and the citation ids it carries. */
export interface Recalled {
  readonly block: string;
  readonly citationIds: readonly string[];
  readonly packId: string | undefined;
}

export const NOTHING: Recalled = { block: "", citationIds: [], packId: undefined };

const ANGLE = /[<＜﹤]/gu;

/** The `<mirabase_context>` block for a pack, or nothing when the pack is empty. */
export function contextBlock(pack: ContextResponse): Recalled {
  const empty = pack.items.length === 0 && (pack.memory_view?.sections ?? []).length === 0
    && (pack.memory_for_task?.sections ?? []).length === 0;
  const text = pack.rendered?.text.trim() ?? "";
  if (empty || text === "") return NOTHING;
  return {
    block: `<mirabase_context>\n${text.replace(ANGLE, "&lt;")}\n</mirabase_context>`,
    citationIds: pack.items.map((item) => item.citation_id),
    packId: pack.pack_id,
  };
}

/** Removes the marks of these citations (`[c1]`, `[c1, c2]`) and the space before them; other text is untouched. */
export function withoutCitationMarks(text: string, citationIds: readonly string[]): string {
  if (citationIds.length === 0) return text;
  const known = new Set(citationIds);
  return text.replace(/(?<![ \t])[ \t]*(?<![\p{L}\p{N}_\]])((?:\[\s*c\d+(?:\s*[,;]\s*c\d+)*\s*\])+)/gu, (whole, marks: string) =>
    (marks.match(/c\d+/gu) ?? []).every((id) => known.has(id)) ? "" : whole,
  );
}

function randomId(): string {
  return `session-${globalThis.crypto.randomUUID()}`;
}

export class MemoryCore {
  readonly sessionId: string;
  // Private, so that logging or serialising the memory (or what holds it) never reaches the client.
  readonly #options: MemoryOptions;
  private readonly pending = new Set<Promise<void>>();
  private readonly warned = new Set<MemoryStage>();
  private failures = 0;
  private pausedUntil = 0;

  constructor(options: MemoryOptions) {
    this.#options = options;
    this.sessionId = options.sessionId ?? randomId();
  }

  /** The context for this task, or nothing. Never throws. */
  async recall(task: string, signal?: AbortSignal): Promise<Recalled> {
    return (await this.read(task, signal)) ?? NOTHING;
  }

  /**
   * As `recall`, but tells a read that found nothing (`NOTHING`) from one that did not happen: `undefined` when the
   * read failed or timed out, or reading is paused after three failures. A caller that keeps what a turn recalled
   * must not keep that.
   * Never throws.
   *
   * A task longer than the service takes is cut to its end: the whole user message is the task, and a long one made
   * every read a 422, which paused reading for everybody after three.
   */
  async read(task: string, signal?: AbortSignal): Promise<Recalled | undefined> {
    const asked = fit(task, REQUEST_LIMITS.contextTaskChars);
    if (this.#options.recall === false || asked === "") return NOTHING;
    if (Date.now() < this.pausedUntil) return undefined;
    const timeout = AbortSignal.timeout(this.#options.recallTimeoutMs ?? 3000);
    try {
      const pack = await this.#options.client.context(asked, {
        render: "text",
        signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
        maxRetries: 0,
        ...(this.#options.budgetTokens === undefined ? {} : { budget_tokens: this.#options.budgetTokens }),
        ...(this.#options.recallSpaces === undefined ? {} : { spaces: this.#options.recallSpaces }),
      });
      this.failures = 0;
      return contextBlock(pack);
    } catch (error) {
      this.failures += 1;
      if (this.failures >= 3) {
        this.pausedUntil = Date.now() + 30_000;
        this.failures = 0;
      }
      this.report(error, "recall");
      return undefined;
    }
  }

  /** Stores one turn in the background. A turn without a user message or a reply is not stored. */
  retain(userText: string, replyText: string, recalled: Recalled): void {
    if (this.#options.retain === false) return;
    const user = userText.trim();
    const reply = withoutCitationMarks(replyText, recalled.citationIds).trim();
    if (user === "" || reply === "") return;
    const now = new Date().toISOString();
    const task = this.#options.client.conversations
      .add(
        [
          { role: "user", content: user, timestamp: now },
          { role: "assistant", content: reply, timestamp: now },
        ],
        {
          sessionId: this.sessionId,
          redactSecrets: this.#options.redactSecrets ?? true,
          ...(this.#options.memoryInstructions === undefined ? {} : { memoryInstructions: this.#options.memoryInstructions }),
        },
      )
      .then(
        () => undefined,
        (error: unknown) => this.report(error, "retain"),
      );
    this.pending.add(task);
    void task.finally(() => this.pending.delete(task));
  }

  /** Resolves when every turn handed over so far is stored or has failed: true, or false after `timeoutMs`. */
  async flush(timeoutMs = 30_000): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    const done = Promise.all([...this.pending]).then(() => true);
    try {
      return await Promise.race([done, expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  private report(error: unknown, stage: MemoryStage): void {
    if (this.#options.onError !== undefined) {
      try {
        this.#options.onError(error, stage);
      } catch {
        // A throwing error handler must not reach the model call either.
      }
      return;
    }
    if (this.warned.has(stage)) return;
    this.warned.add(stage);
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[mirabase] ${stage === "recall" ? "reading context" : "storing a turn"} failed: ${message}`);
  }
}
