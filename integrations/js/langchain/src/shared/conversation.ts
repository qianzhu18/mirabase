/**
 * A conversation in Mirabase, read back and written as messages: the storage behind the LangChain chat history and
 * the OpenAI Agents session.
 *
 * Writing is `mb.conversations.add` (one batch, one Entry; memories are distilled from it). Reading lists the
 * session's Entries (`metadata.session_id`) and parses the text view of the most recent ones. The API has no
 * structured read of a conversation yet (integrations/README.md, "SDK and API changes"), and the text view renders
 * each message as `[<time>] <role>: <content>`, separated by a blank line, without escaping anything. A message's own
 * text can therefore contain a line that looks like the head of another message, and splitting the text on such lines
 * is how a user's message used to come back as a `system` message. So this store reads only what it
 * wrote itself, in an encoding it can check:
 *
 * - **Writing.** Line breaks are normalised to `\n` and NUL is removed, as the service does when it processes the
 *   text. Then every line of a message that starts with `[` after any number of `\` gets one more `\`
 *   (`encodeContent`). No line inside a message starts with `[` any more, so a line that starts with a message head
 *   in the service's own format (the time as the service writes it, a role, `: `) right after a blank line is one.
 *   The batch is marked with `metadata.mirabase_transcript`: the format, the number of messages and a digest of
 *   their roles.
 * - **Reading.** A batch without that mark is left out: it was written by other code (or by a version of this
 *   package without the encoding), and where its messages begin cannot be told from the text. A batch whose
 *   messages do not match the count and the roles recorded is left out too, never guessed at. The service redacts
 *   each message on its own, so this should not happen to a batch this store wrote; the check stays as a defence.
 *   Both kinds are listed in `skipped`.
 *
 * The text view is read in two states: as stored (before a worker has processed the batch) and normalised (after:
 * runs of four or more line breaks become three, and the ends are trimmed). Everything on the read path is linear
 * in the length of the text: a stored message may hold two million characters of anything.
 *
 * Reading costs one request per batch, so only the most recent `maxBatches` are read.
 *
 * Only text messages are kept, by role: user, assistant and system. Tool calls and their results are not stored, so
 * a history read back never holds a tool result without the call that produced it.
 *
 * Copied from `integrations/js/_shared/` by `node integrations/scripts/sync-shared.mjs`; edit it there.
 */
import type { Entry, Mirabase } from "@mirabase/sdk/developer";

export type Role = "user" | "assistant" | "system";

export interface StoredMessage {
  readonly role: Role;
  readonly content: string;
  /** The Entry (batch) the message is stored in. */
  readonly entryId?: string;
}

/** The metadata key that marks a batch written in this store's encoding. */
export const TRANSCRIPT_METADATA_KEY = "mirabase_transcript";
const TRANSCRIPT_FORMAT = "1";

/** Session ids longer than this are not recorded on the batch by the service, so they could not be read back. */
const SESSION_ID_MAX_BYTES = 256;

/** How many of a session's most recent batches are read back unless `maxBatches` says otherwise. */
export const DEFAULT_MAX_BATCHES = 20;
/** The most the API lists per request. */
const LIST_PAGE_SIZE = 100;
/** Text views read at the same time. */
const READ_CONCURRENCY = 4;

/**
 * The head of a message as the service renders it: at the start of the text or after a blank line, the time
 * (`YYYY-MM-DD (ddd) HH:mm` in UTC, or `message time unknown`), the role, then `: `.
 */
const HEAD =
  /(?:^|\n\n)\[(?:\d{4}-\d{2}-\d{2} \((?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\) \d{2}:\d{2}|message time unknown)\] (user|assistant|system): /gu;

/** A line inside a message that starts with `[` after any number of `\`. */
const ESCAPABLE_LINE = /\n(?=\\*\[)/gu;
const ESCAPED_LINE = /\n\\(?=\\*\[)/gu;

/** A message's text as this store sends it: line breaks normalised, NUL removed, line-leading `[` escaped. */
export function encodeContent(content: string): string {
  return content.replace(/\r\n?/gu, "\n").replaceAll("\0", "").replace(ESCAPABLE_LINE, "\n\\");
}

/** The inverse of `encodeContent` for the text the service gives back. */
export function decodeContent(content: string): string {
  return content.replace(ESCAPED_LINE, "\n");
}

/** `1:<count>:<digest of the roles>`: what a batch of these roles is marked with. */
export async function transcriptMark(roles: readonly Role[]): Promise<string> {
  const bytes = new TextEncoder().encode(roles.join(","));
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  const hex = [...digest.slice(0, 8)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${TRANSCRIPT_FORMAT}:${roles.length}:${hex}`;
}

const LINE_BREAK = 10;

/**
 * `text` from `start` to `end` without the line breaks at its end. A loop, not `/\n+$/`: the regex is tried again
 * from every line break of a run that is not at the end, so one message holding a long run of them took time
 * quadratic in its length, on the event loop.
 */
function withoutTrailingLineBreaks(text: string, start: number, end: number): string {
  let cut = end;
  while (cut > start && text.charCodeAt(cut - 1) === LINE_BREAK) cut -= 1;
  return text.slice(start, cut);
}

/**
 * The messages of a batch this store wrote, from its text view and its mark. `undefined` when the text does not
 * parse as exactly the messages the mark records: such a batch is skipped, never guessed at.
 */
export async function parseConversationText(text: string, mark: string): Promise<StoredMessage[] | undefined> {
  if (!mark.startsWith(`${TRANSCRIPT_FORMAT}:`)) return undefined;
  const heads = [...text.matchAll(HEAD)];
  if (heads.length === 0 || heads[0]?.index !== 0) return undefined;
  const messages = heads.map((head, index): StoredMessage => {
    const start = head.index + head[0].length;
    const end = heads[index + 1]?.index ?? text.length;
    return { role: head[1] as Role, content: decodeContent(withoutTrailingLineBreaks(text, start, end)) };
  });
  return (await transcriptMark(messages.map((message) => message.role))) === mark ? messages : undefined;
}

/** A batch of the session the last read left out, and why. */
export interface SkippedBatch {
  readonly entryId: string;
  /**
   * `no_mark`: written by other code, such as `mb.conversations.add` called directly. `mark_mismatch`: written by
   * this store, but its text no longer parses as the messages it recorded.
   */
  readonly reason: "no_mark" | "mark_mismatch";
}

export interface ConversationStoreOptions {
  readonly client: Mirabase;
  readonly sessionId: string;
  /** Ask Mirabase to replace what looks like a credential before anything is stored. Default true. */
  readonly redactSecrets?: boolean | undefined;
  /** Store without distilling memories from it. Default false. */
  readonly memoryExclude?: boolean | undefined;
  /** Guidance for what to remember from this conversation, up to 2000 characters. */
  readonly memoryInstructions?: string | undefined;
  /**
   * How many of the session's most recent batches are read back, 1 or more. Default 20. A batch is one `add`: with
   * the chat history and the session, one turn. Reading costs one request per batch, so a larger number makes every
   * new history or session object slower and counts against the key's rate limit.
   */
  readonly maxBatches?: number | undefined;
}

export class ConversationStore {
  // Private, so that logging or serialising the store (or the history or session holding it) never reaches the client.
  readonly #options: ConversationStoreOptions;
  readonly #sessionId: string;
  readonly #maxBatches: number;
  #skipped: SkippedBatch[] = [];

  constructor(options: ConversationStoreOptions) {
    // The service stores the id without the white space at its ends. Listing by the id as given then found
    // nothing, and the session read back empty.
    const sessionId = options.sessionId.trim();
    if (sessionId === "") throw new RangeError("sessionId is empty");
    if (new TextEncoder().encode(sessionId).byteLength > SESSION_ID_MAX_BYTES) {
      throw new RangeError(`sessionId is longer than ${SESSION_ID_MAX_BYTES} bytes, so its messages could not be read back`);
    }
    const maxBatches = options.maxBatches ?? DEFAULT_MAX_BATCHES;
    if (!Number.isInteger(maxBatches) || maxBatches < 1) throw new RangeError("maxBatches is a whole number, 1 or more");
    this.#options = options;
    this.#sessionId = sessionId;
    this.#maxBatches = maxBatches;
  }

  /** The id the session is stored under: the one given, without white space at its ends. */
  get sessionId(): string {
    return this.#sessionId;
  }

  /** The batches the last `messages()` left out, oldest first. */
  get skipped(): readonly SkippedBatch[] {
    return [...this.#skipped];
  }

  /** The Mirabase client the store reads and writes with. */
  get client(): Mirabase {
    return this.#options.client;
  }

  /**
   * The session's batches, oldest first, from the client's own Space only: the Space is named in the request, so
   * the same session id of two end users never reads as one conversation, whatever the client is pinned to. The
   * API lists in no order of time, so every batch of the session is listed (100 a request) and sorted here.
   */
  async entries(): Promise<Entry[]> {
    const entries: Entry[] = [];
    const space = await this.client.spaceId();
    const listed = this.client.entries.list({ space, metadata: { session_id: this.sessionId }, limit: LIST_PAGE_SIZE });
    for await (const entry of listed) {
      if (entry.source_type === undefined || entry.source_type.includes("conversation")) entries.push(entry);
    }
    return entries.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  }

  /**
   * The messages of the session's most recent `maxBatches` batches this store wrote, oldest first. What was left
   * out, and why, is in `skipped`; batches older than the most recent `maxBatches` are not read and not listed there.
   */
  async messages(): Promise<StoredMessage[]> {
    const skipped: SkippedBatch[] = [];
    const marked: { readonly id: string; readonly mark: string }[] = [];
    for (const entry of await this.entries()) {
      const mark = entry.metadata[TRANSCRIPT_METADATA_KEY];
      if (typeof mark === "string") marked.push({ id: entry.id, mark });
      else skipped.push({ entryId: entry.id, reason: "no_mark" });
    }
    const recent = marked.slice(-this.#maxBatches);
    // A few at a time: one request per batch, in order of time whatever order the replies arrive in.
    const texts = new Array<string>(recent.length);
    let next = 0;
    let failed = false;
    const reader = async (): Promise<void> => {
      while (!failed && next < recent.length) {
        const index = next;
        next += 1;
        const batch = recent[index];
        if (batch === undefined) return;
        try {
          texts[index] = (await this.client.entries.content(batch.id, { view: "text" })).text ?? "";
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, recent.length) }, reader));
    const messages: StoredMessage[] = [];
    for (const [index, batch] of recent.entries()) {
      const parsed = await parseConversationText(texts[index] ?? "", batch.mark);
      if (parsed === undefined) skipped.push({ entryId: batch.id, reason: "mark_mismatch" });
      for (const message of parsed ?? []) messages.push({ ...message, entryId: batch.id });
    }
    this.#skipped = skipped;
    return messages;
  }

  /** Stores these messages as one batch. Empty messages are left out; nothing is sent when none are left. */
  async add(messages: readonly { role: Role; content: string }[]): Promise<string | undefined> {
    const kept = messages
      .map((message) => ({ role: message.role, content: encodeContent(message.content) }))
      .filter((message) => message.content.trim() !== "");
    if (kept.length === 0) return undefined;
    const now = Date.now();
    const options = this.#options;
    const receipt = await this.client.conversations.add(
      kept.map((message, index) => ({
        role: message.role,
        content: message.content,
        timestamp: new Date(now + index).toISOString(),
      })),
      {
        sessionId: this.sessionId,
        metadata: { [TRANSCRIPT_METADATA_KEY]: await transcriptMark(kept.map((message) => message.role)) },
        redactSecrets: options.redactSecrets ?? true,
        ...(options.memoryExclude === undefined ? {} : { memoryExclude: options.memoryExclude }),
        ...(options.memoryInstructions === undefined ? {} : { memoryInstructions: options.memoryInstructions }),
      },
    );
    return receipt.entry_id;
  }

  /** Moves every batch of the session to the trash (restorable with `mb.entries.restore`). */
  async clear(): Promise<void> {
    for (const entry of await this.entries()) await this.client.entries.delete(entry.id);
  }
}
