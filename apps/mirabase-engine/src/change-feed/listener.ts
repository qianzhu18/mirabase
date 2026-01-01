import { resolveChangeNotifyPgConfig } from "../db/db-config.js"
import { connectPgNotificationConnection } from "../db/db-pg.js"
import { startPgChannelListener, type PgChannelListener } from "../jobs/wakeup-channel.js"
import { SPACE_CHANGE_CHANNEL, type ChangeFeed } from "./feed.js"

/**
 * Cross-process wakeups for long polling and `Prefer: wait`. The dedicated connection is opened only when the switch is
 * on, this process serves requests and a direct URL is configured. Without it only the Hub's 5-second recheck remains:
 * slower, not wrong.
 */
export function startChangeFeedWakeups(
  feed: ChangeFeed,
  environment: Readonly<Record<string, string | undefined>>,
  servesRequests: boolean,
): PgChannelListener | undefined {
  if (!feed.enabled || !servesRequests) return undefined
  const config = resolveChangeNotifyPgConfig(environment)
  if (config === undefined) return undefined
  return startPgChannelListener({
    channel: SPACE_CHANGE_CHANNEL,
    logPrefix: "change_feed.notify",
    connect: () => connectPgNotificationConnection(config),
    onMessage: feed.waiters.publish,
    onSubscribed: feed.waiters.wakeAll,
  })
}
