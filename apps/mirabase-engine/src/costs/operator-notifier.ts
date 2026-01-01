import { randomUUID } from "node:crypto"

import type { Queryable } from "../db/db.js"
import { log } from "../observability/logger.js"
import { signWebhookPayload } from "../security/webhook-signature.js"

type Env = Readonly<Record<string, string | undefined>>

/**
 * Operator notification channels. Shared by cost alerts and new-account notifications, so the variable names carry
 * neither prefix.
 */
export const OPERATOR_NOTIFY_ENV = {
  webhookUrl: "MIRABASE_OPERATOR_NOTIFY_WEBHOOK_URL",
  webhookSecret: "MIRABASE_OPERATOR_NOTIFY_WEBHOOK_SECRET",
  email: "MIRABASE_OPERATOR_NOTIFY_EMAIL",
  kinds: "MIRABASE_OPERATOR_NOTIFY_KINDS",
} as const

/**
 * Operator notification kinds: a closed set. Adding one requires a row in the table of
 * (checked by `operator-notifications.test.ts`) with its trigger, deduplication key and default.
 *
 * - `signup.pending_approval`: a new account waits for approval (approval mode). Once per account.
 * - `signup.created`: a new account in instant mode. Once per account.
 * - `billing.refund_needed`: a payment the operator must handle with the payment provider: received after account
 *   closure, or not credited because of amount or currency. Once per payment.
 * - `billing.debt`: an account starts owing tokens. Once per debt period and state; `billing_notices` deduplicates by
 *   period.
 * - `billing.webhook_given_up`: a payment provider webhook reached its retry limit. Once per webhook.
 * - `ops.alarm_digest`: at most one digest per hour with newly dead jobs (including purges that failed for good) and
 *   stuck tenant deletions.
 * - `mcp_oauth.volume`: MCP OAuth registrations or authorization requests of one process reached the alert threshold.
 * - `ops.daily_digest`: one digest per UTC day with yesterday's sign-ups, usage, model spend, queue and anomalies
 *.
 *
 * Cost alerts (`cost_alert`, `alert-dispatch.ts`) are separate: they have their own per-channel delivery table
 * (migration 0120) and are enabled by `MIRABASE_COST_ALERT_*`.
 */
export const OPERATOR_NOTIFICATION_KINDS = [
  "signup.pending_approval",
  "signup.created",
  "billing.refund_needed",
  "billing.debt",
  "billing.webhook_given_up",
  "ops.alarm_digest",
  "mcp_oauth.volume",
  "ops.daily_digest",
] as const
export type OperatorNotificationKind = (typeof OPERATOR_NOTIFICATION_KINDS)[number]

/**
 * Kinds only the hosted build can send. The name stays in the list above, which is
 * shared, so that the hosted build validates it; the open build refuses to start when `MIRABASE_OPERATOR_NOTIFY_KINDS`
 * names one (`assertNoHostedConfiguration` in `app-shell.ts`), as it does for the other hosted settings: a deployment
 * that asked for a digest it can never receive should hear about it at startup.
 */
export const HOSTED_ONLY_NOTIFICATION_KINDS: readonly OperatorNotificationKind[] = ["ops.daily_digest"]

/** The hosted-only kinds this configuration names. */
export function hostedOnlyNotificationKindsNamed(env: Env): readonly OperatorNotificationKind[] {
  const raw = env[OPERATOR_NOTIFY_ENV.kinds]?.trim()
  if (raw === undefined || raw === "") return []
  const named = new Set(raw.split(",").map((item) => item.trim()))
  return HOSTED_ONLY_NOTIFICATION_KINDS.filter((kind) => named.has(kind))
}

const KIND_SET: ReadonlySet<string> = new Set(OPERATOR_NOTIFICATION_KINDS)

export function isOperatorNotificationKind(value: string): value is OperatorNotificationKind {
  return KIND_SET.has(value)
}

/** Prefix of every notification subject, for inbox filtering. */
export const OPERATOR_SUBJECT_PREFIX = "[Mirabase ops]"

export type OperatorNotifyChannels = {
  readonly webhookUrl?: string
  /**
   * When set, requests are signed:
   * `X-Mirabase-Signature: t=<unix seconds>,v1=<hex(HMAC-SHA256(secret, t + "." + body))>`, the same algorithm as
   * customer webhooks (`security/webhook-signature.ts`). The timestamp is signed, so receivers can reject replays
   * outside a 5-minute window; it is also sent in `X-Mirabase-Timestamp`.
   */
  readonly webhookSecret?: string
  /**
   * Send email to this address. Sender and region come from `MIRABASE_EMAIL_FROM` / `MIRABASE_SES_REGION`; with
   * `MIRABASE_EMAIL_DELIVERY=log` the message is only logged.
   */
  readonly emailTo?: string
  /**
   * Send only these kinds (`MIRABASE_OPERATOR_NOTIFY_KINDS`, comma-separated). Unset means all. An unknown kind fails
   * at startup: a misspelled name would silently disable that kind.
   */
  readonly kinds?: ReadonlySet<OperatorNotificationKind>
}

export class OperatorNotifyConfigurationError extends Error {
  override readonly name = "OperatorNotifyConfigurationError"
}

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,253}$/u

/**
 * An invalid value fails at startup. The message names only the variable and never echoes the value, which may contain
 * a token.
 */
export function resolveOperatorNotifyChannels(env: Env): OperatorNotifyChannels {
  const webhookUrl = env[OPERATOR_NOTIFY_ENV.webhookUrl]?.trim()
  if (webhookUrl !== undefined && webhookUrl !== "") {
    const parsed = URL.canParse(webhookUrl) ? new URL(webhookUrl) : undefined
    if (parsed === undefined || parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") {
      throw new OperatorNotifyConfigurationError(`${OPERATOR_NOTIFY_ENV.webhookUrl} must be an https URL without credentials`)
    }
  }
  const webhookSecret = env[OPERATOR_NOTIFY_ENV.webhookSecret]?.trim()
  const emailTo = env[OPERATOR_NOTIFY_ENV.email]?.trim()
  if (emailTo !== undefined && emailTo !== "" && !EMAIL.test(emailTo)) {
    throw new OperatorNotifyConfigurationError(`${OPERATOR_NOTIFY_ENV.email} must be one email address`)
  }
  const kinds = resolveOperatorNotifyKinds(env)
  return {
    ...(webhookUrl === undefined || webhookUrl === "" ? {} : { webhookUrl }),
    ...(webhookSecret === undefined || webhookSecret === "" ? {} : { webhookSecret }),
    ...(emailTo === undefined || emailTo === "" ? {} : { emailTo }),
    ...(kinds === undefined ? {} : { kinds }),
  }
}

/** `MIRABASE_OPERATOR_NOTIFY_KINDS`: unset or empty returns undefined (all kinds). */
export function resolveOperatorNotifyKinds(env: Env): ReadonlySet<OperatorNotificationKind> | undefined {
  const raw = env[OPERATOR_NOTIFY_ENV.kinds]?.trim()
  if (raw === undefined || raw === "") return undefined
  const kinds = new Set<OperatorNotificationKind>()
  for (const item of raw.split(",")) {
    const kind = item.trim()
    if (kind === "") continue
    if (!isOperatorNotificationKind(kind)) {
      throw new OperatorNotifyConfigurationError(
        `${OPERATOR_NOTIFY_ENV.kinds} names an unknown kind; known: ${OPERATOR_NOTIFICATION_KINDS.join(", ")}`,
      )
    }
    kinds.add(kind)
  }
  return kinds
}

export function operatorNotifyEnabled(channels: OperatorNotifyChannels): boolean {
  return channels.webhookUrl !== undefined || channels.emailTo !== undefined
}

/**
 * A notification to the operator: kind, subject, text and structured data. Every sender (cost alerts, new-account
 * notifications) goes through this module.
 *
 * Channels have one configuration (`MIRABASE_OPERATOR_NOTIFY_*`, `resolveOperatorNotifyChannels`), assembled into an
 * `OperatorNotifier` by `bootstrap/operator-notifier.ts`. Off by default: with no channel configured the notifier is
 * undefined and nothing is sent.
 */
export type OperatorNotification = {
  /** Stable kind name such as `cost_alert`; receivers route on it. */
  readonly kind: string
  readonly subject: string
  /** Plain text, one Chinese and one English section. */
  readonly text: string
  readonly data: unknown
}

export interface OperatorNotifier {
  /**
   * Channel name (`webhook`, `email`). Cost alerts track delivery per channel (`alert-dispatch.ts`).
   */
  readonly channel?: string
  /** The channels of a notifier built by `combineNotifiers`, for callers that deliver per channel. */
  readonly channels?: readonly OperatorNotifier[]
  /** Send only these kinds (`MIRABASE_OPERATOR_NOTIFY_KINDS`); absent means all. Only `sendOperatorNotice` reads it. */
  readonly kinds?: ReadonlySet<OperatorNotificationKind>
  /** Throws when any channel fails, so the caller can decide whether to retry. */
  notify(notification: OperatorNotification): Promise<void>
}

/** Splits a notifier into named channels. Unnamed ones are called `channel_1`, `channel_2`, … by position. */
export function notifierChannels(notifier: OperatorNotifier): readonly { readonly name: string; readonly notifier: OperatorNotifier }[] {
  const channels = notifier.channels ?? [notifier]
  const seen = new Set<string>()
  return channels.map((channel, index) => {
    const named = channel.channel ?? (channels.length === 1 ? "default" : `channel_${String(index + 1)}`)
    // The name keys the delivery records: two channels with the same name would mark each other delivered.
    const name = seen.has(named) ? `${named}_${String(index + 1)}` : named
    seen.add(name)
    return { name, notifier: channel }
  })
}

/** The email transport is injected by the bootstrap code. */
export type OperatorEmailTransport = (message: { readonly to: string; readonly subject: string; readonly text: string }) => Promise<void>

const WEBHOOK_TIMEOUT_MS = 10_000

export function createWebhookNotifier(
  url: string,
  secret: string | undefined,
  fetchImpl: typeof fetch = fetch,
  now: () => Date = () => new Date(),
): OperatorNotifier {
  return {
    channel: "webhook",
    async notify(notification) {
      const sentAt = now()
      const body = JSON.stringify({
        kind: notification.kind,
        subject: notification.subject,
        text: notification.text,
        data: notification.data,
        sent_at: sentAt.toISOString(),
      })
      const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "mirabase-operator-notifier" }
      if (secret !== undefined) {
        const timestamp = Math.floor(sentAt.getTime() / 1000)
        headers["x-mirabase-timestamp"] = String(timestamp)
        headers["x-mirabase-signature"] = signWebhookPayload(secret, timestamp, body)
      }
      const response = await fetchImpl(url, {
        method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      })
      // The URL may contain a token and stays out of the error message.
      if (!response.ok) throw new Error(`operator webhook answered ${response.status}`)
    },
  }
}

export function createEmailNotifier(to: string, transport: OperatorEmailTransport): OperatorNotifier {
  return {
    channel: "email",
    async notify(notification) {
      await transport({ to, subject: notification.subject, text: notification.text })
    },
  }
}

/**
 * Sends through several channels; one failure does not stop the others, and any failure throws at the end. The result
 * carries `channels`: cost alerts deliver and record per channel instead of calling its `notify`, so a broken channel
 * does not make the working one receive every round again.
 */
export function combineNotifiers(notifiers: readonly OperatorNotifier[]): OperatorNotifier | undefined {
  if (notifiers.length === 0) return undefined
  if (notifiers.length === 1) return notifiers[0]
  return {
    channels: [...notifiers],
    async notify(notification) {
      const results = await Promise.allSettled(notifiers.map((notifier) => notifier.notify(notification)))
      const failed = results.filter((result) => result.status === "rejected").length
      if (failed > 0) {
        log.warn("operator_notify.partial_failure", { failed, channels: notifiers.length })
        throw new Error(`${failed} of ${notifiers.length} operator notification channels failed`)
      }
    },
  }
}

export function withNotifyKinds(notifier: OperatorNotifier, kinds: ReadonlySet<OperatorNotificationKind> | undefined): OperatorNotifier {
  if (kinds === undefined) return notifier
  return {
    ...(notifier.channel === undefined ? {} : { channel: notifier.channel }),
    ...(notifier.channels === undefined ? {} : { channels: notifier.channels }),
    kinds,
    notify: (notification) => notifier.notify(notification),
  }
}

/**
 * Delimiters around an email address: whitespace, common ASCII punctuation, full-width punctuation (in Chinese text an
 * address often touches `，` `。` `（`) and zero-width characters. Scanned character by character, without a backtracking
 * regex (`scripts/quality/regex-redos.test.mjs`).
 */
const EMAIL_DELIMITERS = new Set([
  ..." \t\r\n<>(){}\"',;:!?/|\\`",
  ..."，。、；：！？（）【】「」『』《》〈〉“”‘’\u3000",
  "\u200b", "\u200c", "\u200d", "\u2060", "\ufeff",
])

/** `alice@example.com` becomes `a***@example.com`. Only the first character and the domain are kept. */
export function maskEmail(address: string): string {
  const at = address.lastIndexOf("@")
  if (at <= 0) return address
  return `${[...address.slice(0, at)][0] ?? ""}***${address.slice(at)}`
}

/**
 * Maximum length of a quoted local part (64, per RFC 5321). Quotes may contain whitespace; the whole `"…"@domain` is
 * one token.
 */
const MAX_QUOTED_LOCAL = 64

/**
 * Keeps the first character and the part after `@`. Masks anything shaped like `local@domain` without validating the
 * domain.
 */
function maskToken(token: string): string {
  const at = token.lastIndexOf("@")
  if (at <= 0 || at === token.length - 1) return token
  // A trailing sentence period is not part of the domain (`a@b.com.`).
  const trailing = token.endsWith(".") ? "." : ""
  const domain = token.slice(at + 1, token.length - trailing.length)
  if (domain === "") return token
  const local = token.slice(0, at).replace(/^"(.*)"$/u, "$1")
  return `${maskEmail(`${local === "" ? "?" : local}@${domain}`)}${trailing}`
}

/**
 * Masks every email-like string in the text. Notifications land in third-party mailboxes and chat tools, so full
 * customer addresses never leave, even if the caller forgot to mask them.
 */
export function scrubEmails(text: string): string {
  const chars = [...text]
  let out = ""
  let token = ""
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index] ?? ""
    if (char === "\"") {
      // `"john doe"@example.com`: when a closing quote directly followed by `@` exists within 64 characters, the whole
      // quoted part joins the token.
      let close = -1
      for (let ahead = index + 1; ahead < chars.length && ahead <= index + MAX_QUOTED_LOCAL + 1; ahead += 1) {
        if (chars[ahead] === "\n") break
        if (chars[ahead] === "\"") {
          close = ahead
          break
        }
      }
      if (close > index && chars[close + 1] === "@") {
        out += maskToken(token)
        token = chars.slice(index, close + 1).join("")
        index = close
        continue
      }
    }
    if (EMAIL_DELIMITERS.has(char)) {
      out += maskToken(token) + char
      token = ""
    } else {
      token += char
    }
  }
  return out + maskToken(token)
}

function scrubData(value: unknown): unknown {
  if (typeof value === "string") return scrubEmails(value)
  if (Array.isArray(value)) return value.map(scrubData)
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrubData(item)]))
  }
  return value
}

export type OperatorNotice = {
  readonly subject: string
  readonly text: string
  readonly data: unknown
}

/**
 * - `sent`: this replica sent it.
 * - `duplicate`: another replica or an earlier round already sent it or is sending it.
 * - `disabled`: the kind is turned off by `MIRABASE_OPERATOR_NOTIFY_KINDS`.
 * - `no_channel`: no channel is configured; nothing was done.
 */
export type OperatorNoticeOutcome = "sent" | "duplicate" | "disabled" | "no_channel"

/**
 * Claims one (kind, deduplication key). A successful insert means this replica holds the claim. On conflict: a row
 * already sent (`sent_at`) is not claimed again; a row claimed more than `RECLAIM_MINUTES` ago and never sent (the
 * claimer exited before sending) is reclaimed; anything else only updates the count and last-seen time.
 *
 * The winner is decided by a random per-call token (`claim_token`), written on insert and on reclaim. Comparing
 * `claimed_at = now()` is not enough: two replicas whose transactions start on the same clock tick would both win.
 * Releasing a claim also checks the token, so a late former claimer cannot delete a row someone else reclaimed.
 */
const CLAIM_SQL = `
INSERT INTO operator_notifications (kind, dedupe_key, claim_token) VALUES ($1, $2, $4)
ON CONFLICT (kind, dedupe_key) DO UPDATE
  SET last_at = now(), count = operator_notifications.count + 1,
      claimed_at = CASE WHEN operator_notifications.sent_at IS NULL
                         AND operator_notifications.claimed_at < now() - make_interval(mins => $3)
                        THEN now() ELSE operator_notifications.claimed_at END,
      claim_token = CASE WHEN operator_notifications.sent_at IS NULL
                          AND operator_notifications.claimed_at < now() - make_interval(mins => $3)
                         THEN EXCLUDED.claim_token ELSE operator_notifications.claim_token END
RETURNING (sent_at IS NULL AND claim_token IS NOT DISTINCT FROM $4) AS claimed`

/**
 * How long after a claim without a send another replica may reclaim it. Much longer than one send (10-second timeouts).
 */
export const RECLAIM_MINUTES = 15

/**
 * Marks the notice sent; nobody claims it afterwards. The token is not checked: a send that happened is recorded even
 * if someone else reclaimed the row meanwhile.
 */
const MARK_SENT_SQL = "UPDATE operator_notifications SET sent_at = now() WHERE kind = $1 AND dedupe_key = $2"

/** Releases the claim after a failed send so the next round retries. Only the caller's own claim is released. */
const RELEASE_SQL = "DELETE FROM operator_notifications WHERE kind = $1 AND dedupe_key = $2 AND claim_token = $3 AND sent_at IS NULL"

/** Retention of the deduplication table: 90 days from first occurrence. */
export const OPERATOR_NOTIFICATION_RETENTION_DAYS = 90

/** Returns this call's token when the claim succeeds (needed to release it), otherwise undefined. */
export async function claimOperatorNotice(
  db: Queryable,
  kind: OperatorNotificationKind,
  key: string,
): Promise<string | undefined> {
  const token = randomUUID()
  const row = (await db.query<{ readonly claimed: boolean }>(CLAIM_SQL, [kind, key.slice(0, 512), RECLAIM_MINUTES, token])).rows[0]
  return row?.claimed === true ? token : undefined
}

export async function markOperatorNoticeSent(db: Queryable, kind: OperatorNotificationKind, key: string): Promise<void> {
  await db.query(MARK_SENT_SQL, [kind, key.slice(0, 512)])
}

export async function releaseOperatorNotice(
  db: Queryable,
  kind: OperatorNotificationKind,
  key: string,
  claim: string,
): Promise<void> {
  await db.query(RELEASE_SQL, [kind, key.slice(0, 512), claim])
}

export async function pruneOperatorNotices(db: Queryable): Promise<number> {
  return (await db.query(
    "DELETE FROM operator_notifications WHERE first_at < now() - make_interval(days => $1) RETURNING kind",
    [OPERATOR_NOTIFICATION_RETENTION_DAYS],
  )).rows.length
}

/**
 * Sends an operator notice: kind filter, once across replicas, email masking, subject prefix.
 *
 * Deduplication uses `operator_notifications` (migration 0134, no tenant column): a replica claims first, sends only if
 * it holds the claim and then sets `sent_at`. Each channel is claimed separately (with two channels the key gets a
 * `#<channel>` suffix): a failed channel releases only its own claim and is retried alone. Any channel failure throws.
 * When `db` is undefined, nothing is deduplicated.
 */
export async function sendOperatorNotice(
  db: Queryable | undefined,
  notifier: OperatorNotifier | undefined,
  kind: OperatorNotificationKind,
  dedupeKey: string,
  notice: OperatorNotice,
): Promise<OperatorNoticeOutcome> {
  if (notifier === undefined) return "no_channel"
  if (notifier.kinds !== undefined && !notifier.kinds.has(kind)) return "disabled"
  const message: OperatorNotification = {
    kind,
    subject: `${OPERATOR_SUBJECT_PREFIX} ${scrubEmails(notice.subject)}`,
    text: scrubEmails(notice.text),
    data: scrubData(notice.data),
  }
  const channels = notifierChannels(notifier)
  const single = channels.length === 1
  let sent = 0
  const failures: unknown[] = []
  for (const channel of channels) {
    const key = single ? dedupeKey : `${dedupeKey}#${channel.name}`
    const claim = db === undefined ? undefined : await claimOperatorNotice(db, kind, key)
    if (db !== undefined && claim === undefined) continue
    try {
      await (single ? notifier : channel.notifier).notify(message)
    } catch (error) {
      failures.push(error)
      if (db !== undefined && claim !== undefined) {
        await releaseOperatorNotice(db, kind, key, claim).catch((releaseError: unknown) => {
          log.error("operator_notify.release_failed", { kind, channel: channel.name }, releaseError)
        })
      }
      continue
    }
    sent += 1
    if (db !== undefined) {
      await markOperatorNoticeSent(db, kind, key).catch((markError: unknown) => {
        // A failed mark only causes one more send after `RECLAIM_MINUTES`; nothing is lost.
        log.error("operator_notify.mark_failed", { kind, channel: channel.name }, markError)
      })
    }
  }
  if (failures.length > 0) {
    log.warn("operator_notify.partial_failure", { kind, failed: failures.length, channels: channels.length })
    throw failures.length === 1 ? failures[0] : new Error(`${String(failures.length)} of ${String(channels.length)} operator notification channels failed`)
  }
  return sent > 0 ? "sent" : "duplicate"
}
