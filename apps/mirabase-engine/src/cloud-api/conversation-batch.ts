import { renderConversation } from "../conversations/transcript.js"
import { redactContentSecrets } from "./content-secrets.js"

/**
 * The stored text of a batch of conversation messages (`kind: "conversation"` of `POST /v2/spaces/{s}/ingest`,
 * `entry-ingest.ts`): which messages are kept, how secrets are redacted and how the text is rendered. The module has no
 * other dependencies, so the integration test kit (`integrations/testing/conversation.ts`) calls it directly and reads
 * exactly what the service stores.
 */
/**
 * `session_id` prefix of a batch whose one "user" message is a note the calling agent wrote itself: the lean MCP tool
 * `mira_save` with `kind: "memory"` on a connection without `memory:confirm` stores the agent's statement this way so
 * that it is distilled into a candidate. Such a batch is recorded as agent-authored (`conversationAuthor`) and can
 * never be the source of a user directive (`memory/directive-guard.ts`): nobody typed it. A caller that uses the
 * prefix itself only gives up that eligibility.
 */
export const AGENT_NOTE_SESSION_PREFIX = "mira_save:memory:"

export type ConversationBatchMessage = {
  readonly role: string
  /** A string, an array of parts (only text parts are used) or null (a turn with only tool calls). */
  readonly content?: string | ReadonlyArray<{ readonly text?: string | undefined }> | null | undefined
  /** Unix milliseconds. */
  readonly timestamp?: number | undefined
}

export type ConversationBatchText = {
  /**
   * The rendered transcript: one paragraph per message as `[time] role: content`, separated by a blank line
   * (`conversations/transcript.ts`). The bytes must not change.
   */
  readonly content: string
  readonly occurredAt?: string
  /** Number of messages kept. */
  readonly messages: number
  /**
   * The role of each message kept, in the order rendered. Stored with the version (`conversationRoles`) so that the
   * transcript can later be read back message by message without trusting what a message's own text looks like
   * (`memory/directive-guard.ts`).
   */
  readonly roles: readonly string[]
  /** Number of redactions; 0 when redaction was not requested. */
  readonly redacted: number
}

/**
 * Reduces each message to who said what: text parts are joined, and messages without text (empty string, null, tool
 * calls only) are skipped.
 */
function spokenMessages(messages: readonly ConversationBatchMessage[]): { role: string; content: string; timestamp?: number }[] {
  return messages.flatMap((message) => {
    const text = typeof message.content === "string" ? message.content
      : Array.isArray(message.content) ? message.content.flatMap((part: { readonly text?: string | undefined }) => part.text === undefined || part.text === "" ? [] : [part.text]).join("\n")
      : ""
    if (text.trim() === "") return []
    return [{ role: message.role, content: text, ...(message.timestamp === undefined ? {} : { timestamp: message.timestamp }) }]
  })
}

/**
 * Returns `undefined` when no message has text.
 *
 * Secrets are redacted within each message only, never over the rendered transcript. Rule separators such as
 * `\s*[:=]\s*` and the private key rule (`[\s\S]*?`) match across newlines, so a message ending in `Password:` would
 * swallow the header of the next message, merge the two and report a secret that does not exist. A secret does not span
 * messages, and the headers are written by the service.
 */
export function conversationBatchText(messages: readonly ConversationBatchMessage[], redactSecrets: boolean): ConversationBatchText | undefined {
  const spoken = spokenMessages(messages)
  if (spoken.length === 0) return undefined
  let redacted = 0
  const clean = !redactSecrets ? spoken : spoken.map((message) => {
    const result = redactContentSecrets(message.content)
    redacted += result.redacted
    return { ...message, content: result.text }
  })
  const rendered = renderConversation({ messages: clean })
  return {
    content: rendered.content,
    ...(rendered.occurredAt === undefined ? {} : { occurredAt: rendered.occurredAt }),
    messages: clean.length,
    roles: clean.map((message) => message.role),
    redacted,
  }
}
