import { BaseListChatMessageHistory } from "@langchain/core/chat_history";
import { AIMessage, type BaseMessage, HumanMessage, SystemMessage } from "@langchain/core/messages";
import type { Mirabase } from "@mirabase/sdk/developer";

import { ConversationStore, type Role, type SkippedBatch } from "./shared/conversation.js";

export interface MirabaseChatMessageHistoryInput {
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
   * How many of the session's most recent batches (`addMessages` calls) are read back. Default 20. Reading costs one
   * request per batch on every new history object, and each counts against the key's rate limit.
   */
  readonly maxBatches?: number | undefined;
}

/**
 * Tool messages are not stored: the AI message that called the tool has no text and is not kept either, and a tool
 * result without its call is rejected by chat models when the history is replayed.
 */
function roleOf(message: BaseMessage): Role | undefined {
  switch (message.type) {
    case "human":
      return "user";
    case "ai":
      return "assistant";
    case "system":
      return "system";
    default:
      return undefined;
  }
}

function messageOf(role: Role, content: string): BaseMessage {
  if (role === "user") return new HumanMessage(content);
  if (role === "assistant") return new AIMessage(content);
  return new SystemMessage(content);
}

/**
 * Chat history kept as a Mirabase conversation: every `addMessages` call is one batch, searchable at once, and
 * Mirabase distills memories from it. Reading returns the messages of the session's most recent `maxBatches`
 * batches (20 by default), oldest first, by role and text.
 *
 * Kept: human, AI and system messages as text. Not kept: tool calls and their results (stored, a result without its
 * call would make the replayed history invalid), images, message ids (the API has no structured read of a
 * conversation yet). Only batches written by this class (or `MirabaseSession`) are read back; see
 * `shared/conversation.ts`.
 *
 * @example
 * const history = new MirabaseChatMessageHistory({ client: await mb.spaceFor("user-42"), sessionId: "chat-1" });
 * const chain = new RunnableWithMessageHistory({ runnable, getMessageHistory: () => history, ... });
 */
export class MirabaseChatMessageHistory extends BaseListChatMessageHistory {
  lc_namespace = ["mirabase", "chat_history"];

  private readonly store: ConversationStore;
  private cache: BaseMessage[] | undefined;

  constructor(options: MirabaseChatMessageHistoryInput) {
    super();
    this.store = new ConversationStore(options);
  }

  get sessionId(): string {
    return this.store.sessionId;
  }

  /**
   * The stored batches the last read left out, and why: `no_mark` (written by other code, such as
   * `mb.conversations.add` called directly) or `mark_mismatch` (its text no longer parses as the messages recorded).
   */
  get skipped(): readonly SkippedBatch[] {
    return this.store.skipped;
  }

  /** The messages, read from Mirabase once and then kept in step with what this instance adds. */
  async getMessages(): Promise<BaseMessage[]> {
    this.cache ??= (await this.store.messages()).map((message) => messageOf(message.role, message.content));
    return [...this.cache];
  }

  async addMessage(message: BaseMessage): Promise<void> {
    await this.addMessages([message]);
  }

  override async addMessages(messages: BaseMessage[]): Promise<void> {
    const kept: { role: Role; content: string }[] = [];
    for (const message of messages) {
      const role = roleOf(message);
      if (role !== undefined) kept.push({ role, content: message.text });
    }
    await this.store.add(kept);
    if (this.cache !== undefined) this.cache.push(...kept.filter((m) => m.content.trim() !== "").map((m) => messageOf(m.role, m.content)));
  }

  /** Moves the session's batches to the trash; `mb.entries.restore` brings them back. */
  override async clear(): Promise<void> {
    await this.store.clear();
    this.cache = [];
  }
}
