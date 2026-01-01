import type { AgentInputItem, Session } from "@openai/agents";
import type { Mirabase } from "@mirabase/sdk/developer";

import { ConversationStore, type Role, type SkippedBatch } from "./shared/conversation.js";

export interface MirabaseSessionOptions {
  /** The Mirabase client. Give each end user a Space: `await mb.spaceFor(userId)`. */
  readonly client: Mirabase;
  /** Your id for the conversation. */
  readonly sessionId: string;
  /** Ask Mirabase to replace what looks like a credential before anything is stored. Default true. */
  readonly redactSecrets?: boolean | undefined;
  /** Store the conversation without distilling memories from it. Default false. */
  readonly memoryExclude?: boolean | undefined;
  /** Guidance for what to remember, up to 2000 characters. */
  readonly memoryInstructions?: string | undefined;
  /**
   * How many of the session's most recent turns are read back. Default 20. Reading costs one request per turn on
   * every new session object, and each counts against the key's rate limit.
   */
  readonly maxBatches?: number | undefined;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part: { type?: string; text?: string; refusal?: string }) =>
      part.type === "input_text" || part.type === "output_text" ? (part.text ?? "") : "",
    )
    .join("");
}

/** The text messages of a turn; tool calls, their results and reasoning are not stored. */
function messagesOf(items: readonly AgentInputItem[]): { role: Role; content: string }[] {
  const out: { role: Role; content: string }[] = [];
  for (const item of items) {
    if (!("role" in item)) continue;
    if (item.type !== undefined && item.type !== "message") continue;
    const role = item.role as string;
    if (role !== "user" && role !== "assistant" && role !== "system") continue;
    const content = textOf(item.content);
    if (content.trim() !== "") out.push({ role, content });
  }
  return out;
}

function itemOf(role: Role, content: string): AgentInputItem {
  if (role === "assistant") {
    return { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: content }] };
  }
  if (role === "system") return { type: "message", role: "system", content };
  return { type: "message", role: "user", content };
}

/**
 * Session memory for the OpenAI Agents SDK, kept as a Mirabase conversation: each run's new messages are stored
 * as one batch (searchable at once, and Mirabase distills memories from it), and the next run starts from them.
 *
 * Kept: user, assistant and system text. Not kept: tool calls and their results, reasoning, images. The next run
 * therefore sees what was said, not how tools were used, which is also what keeps a replayed history valid. A new
 * session object reads the most recent `maxBatches` turns (20 by default), not the whole session.
 *
 * @example
 * const session = new MirabaseSession({ client: await mb.spaceFor("user-42"), sessionId: "chat-1" });
 * await run(agent, "What do I like to eat?", { session });
 */
export class MirabaseSession implements Session {
  private readonly store: ConversationStore;
  private cache: { role: Role; content: string; entryId?: string }[] | undefined;
  /** Messages not stored yet: a user message waits for the reply it gets, so a turn is stored as one batch. */
  private pending: { role: Role; content: string }[] = [];

  constructor(options: MirabaseSessionOptions) {
    this.store = new ConversationStore(options);
  }

  async getSessionId(): Promise<string> {
    return this.store.sessionId;
  }

  /**
   * The stored turns the last read left out, and why: `no_mark` (written by other code, such as
   * `mb.conversations.add` called directly) or `mark_mismatch` (its text no longer parses as the messages recorded).
   */
  get skipped(): readonly SkippedBatch[] {
    return this.store.skipped;
  }

  private async loaded() {
    this.cache ??= await this.store.messages();
    return this.cache;
  }

  async getItems(limit?: number): Promise<AgentInputItem[]> {
    const messages = await this.loaded();
    const kept = limit === undefined || limit <= 0 ? messages : messages.slice(-limit);
    return kept.map((message) => itemOf(message.role, message.content));
  }

  /**
   * Stores a turn as one batch. When the input and the reply arrive in separate calls, messages without an
   * assistant reply wait for it (they are part of `getItems` meanwhile).
   */
  async addItems(items: AgentInputItem[]): Promise<void> {
    const messages = messagesOf(items);
    const cache = await this.loaded();
    this.pending.push(...messages);
    if (!messages.some((message) => message.role === "assistant")) {
      cache.push(...messages);
      return;
    }
    const batch = this.pending;
    this.pending = [];
    const entryId = await this.store.add(batch);
    this.cache = [
      ...cache.filter((message) => message.entryId !== undefined),
      ...batch.map((message) => ({ ...message, ...(entryId === undefined ? {} : { entryId }) })),
    ];
  }

  /**
   * Removes the last message. A stored batch cannot lose one message, so the batch is moved to the trash and the
   * rest of it stored again as a new batch.
   */
  async popItem(): Promise<AgentInputItem | undefined> {
    const messages = await this.loaded();
    const last = messages.pop();
    if (last === undefined) return undefined;
    if (last.entryId === undefined) {
      this.pending.pop();
    } else {
      const rest = messages.filter((message) => message.entryId === last.entryId);
      await this.store.client.entries.delete(last.entryId);
      const entryId = await this.store.add(rest);
      for (const message of rest) {
        if (entryId === undefined) delete message.entryId;
        else message.entryId = entryId;
      }
    }
    return itemOf(last.role, last.content);
  }

  /** Moves the session's batches to the trash; `mb.entries.restore` brings them back. */
  async clearSession(): Promise<void> {
    await this.store.clear();
    this.cache = [];
    this.pending = [];
  }
}
