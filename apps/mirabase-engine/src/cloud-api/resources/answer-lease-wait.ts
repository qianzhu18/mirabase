// How long an answer request waits for an answer slot, for the `/v1` answer route and the developer API.

/**
 * Maximum wait for an answer slot. Unset, invalid or out-of-range values fall back to the default; 0 disables queueing.
 */
export const DEFAULT_ANSWER_LEASE_WAIT_MS = 10_000
const MAX_ANSWER_LEASE_WAIT_MS = 30_000

export function answerLeaseWaitMs(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env["MIRABASE_ANSWER_LEASE_WAIT_MS"]?.trim()
  if (raw === undefined || raw === "") return DEFAULT_ANSWER_LEASE_WAIT_MS
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= MAX_ANSWER_LEASE_WAIT_MS ? parsed : DEFAULT_ANSWER_LEASE_WAIT_MS
}

/**
 * The same for the developer API answer route. Its default is 20 seconds: one answer takes 12 seconds and
 * more, so a caller queued behind a busy key could not get a slot within the 10 seconds of the `/v1` route. An explicit
 * `MIRABASE_ANSWER_LEASE_WAIT_MS` applies to both lines, as before.
 */
export const DEFAULT_DEVELOPER_ANSWER_LEASE_WAIT_MS = 20_000

export function developerAnswerLeaseWaitMs(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env["MIRABASE_ANSWER_LEASE_WAIT_MS"]?.trim()
  if (raw === undefined || raw === "") return DEFAULT_DEVELOPER_ANSWER_LEASE_WAIT_MS
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= MAX_ANSWER_LEASE_WAIT_MS ? parsed : DEFAULT_DEVELOPER_ANSWER_LEASE_WAIT_MS
}
