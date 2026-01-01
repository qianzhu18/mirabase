/**
 * A conversation batch as the service stores it, made by the engine's own code: which messages are kept, the secret
 * redaction of `redact_secrets` and the transcript renderer (`cloud-api/conversation-batch.ts`, the function the
 * ingest route calls), and the normalisation every text view goes through once the batch is processed
 * (`normalizeDocumentText`). Tests read back what the engine would give them, not a hand-written fixture (review
 * RT6-: hand-written fixtures are why RT6- went unnoticed).
 *
 * The text view has two states, and a reader meets both (only the second was modelled, which is why
 * a message holding a long run of line breaks was never read back in a test):
 *
 * - `stored`: before a worker has processed the batch, the text exactly as it was rendered;
 * - `text`: after processing, normalised (runs of four or more line breaks become three, the ends are trimmed).
 */
import { normalizeDocumentText } from "../../packages/document-parsing/src/domain/document-text.js";
import { conversationBatchText } from "../../apps/mirabase-engine/src/cloud-api/conversation-batch.js";

export interface IngestedConversation {
  readonly messages: readonly { readonly role: string; readonly content?: string | null; readonly timestamp?: string | number }[];
  readonly metadata?: Record<string, string | string[]>;
  readonly redact_secrets?: boolean;
  readonly session_id: string;
}

export interface StoredConversation {
  /** The Entry's text view before processing: the rendered text as stored. */
  readonly stored: string;
  /** The Entry's text view after processing. */
  readonly text: string;
  /** How many places the service redacted, as the receipt's `secrets_redacted` reports. */
  readonly redacted: number;
  /** The Entry's metadata: the caller's, plus `session_id` (trimmed, as the service stores it). */
  readonly metadata: Record<string, string | string[]>;
}

/** What the service stores for one `POST /v2/spaces/{s}/ingest` of kind `conversation`. */
export function serviceStores(body: IngestedConversation): StoredConversation {
  const batch = conversationBatchText(
    body.messages.map((message) => ({
      role: message.role,
      content: message.content,
      timestamp: message.timestamp === undefined ? undefined : typeof message.timestamp === "number" ? message.timestamp : Date.parse(message.timestamp),
    })),
    body.redact_secrets === true,
  );
  if (batch === undefined) throw new Error("the service refuses a batch without a message that has text (422)");
  const metadata = { ...(body.metadata ?? {}) };
  if (!("session_id" in metadata)) metadata["session_id"] = body.session_id.trim();
  return { stored: batch.content, text: normalizeDocumentText(batch.content), redacted: batch.redacted, metadata };
}
