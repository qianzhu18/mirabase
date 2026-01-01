import { z } from "zod"

/**
 * Conversation transcripts: the message shape a caller sends when it writes a conversation, and the text the engine
 * stores and distils from it. Used by the developer API (`POST /v2/memory/conversations`, via
 * `cloud-api/entry-ingest.ts`); any other route that writes conversations reuses these functions unchanged.
 *
 * The rendered text is part of stored content and of distillation fingerprints, so its bytes must not change:
 * `[YYYY-MM-DD (ddd) HH:mm] role: content` per message in UTC, blank line between messages, and
 * `message time unknown` when a message has no timestamp.
 */
export const MessageSchema = z.object({
  role: z.string().min(1).max(128).refine((value) => !/[\r\n]/u.test(value)),
  content: z.string().min(1).max(2_000_000),
  timestamp: z.number().int().min(-8_640_000_000_000_000).max(8_640_000_000_000_000).optional(),
}).strict()

export type TranscriptMessage = z.infer<typeof MessageSchema>

/**
 * UTC date for model-facing text. `message: true` gives `YYYY-MM-DD (ddd) HH:mm` (message line heads); otherwise
 * `YYYY-MM-DD`, with ` HH:mm` only when the time is not midnight.
 */
export function formatTranscriptTime(value: string | number, message = false): string {
  const date = new Date(value)
  const iso = date.toISOString()
  const split = iso.indexOf("T")
  const day = iso.slice(0, split)
  const time = iso.slice(split + 1)
  if (message) {
    const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][date.getUTCDay()]
    return `${day} (${weekday}) ${time.slice(0, 5)}`
  }
  return time === "00:00:00.000Z" ? day : `${day} ${time.slice(0, 5)}`
}

/** Renders messages as stored text; `occurredAt` is the earliest message timestamp, kept to the millisecond. */
export function renderConversation(input: { readonly messages: readonly TranscriptMessage[] }): { readonly content: string; readonly occurredAt?: string } {
  const times = input.messages.flatMap((message) => message.timestamp === undefined ? [] : [message.timestamp])
  const occurredAt = times.length === 0 ? undefined : new Date(Math.min(...times)).toISOString()
  return {
    content: input.messages.map((message) =>
      `[${message.timestamp === undefined ? "message time unknown" : formatTranscriptTime(message.timestamp, true)}] ${message.role}: ${message.content}`,
    ).join("\n\n"),
    ...(occurredAt === undefined ? {} : { occurredAt }),
  }
}
