import { expect, test } from "vitest"

import type { NotificationConnection } from "../db/db-pg.js"
import { waitUntil } from "../testing/concurrency.js"
import { startPgChannelListener } from "./wakeup-channel.js"

type FakeConnection = NotificationConnection & {
  readonly emit: (payload: string) => void
  readonly drop: () => void
  readonly channels: string[]
}

function fakeConnection(): FakeConnection {
  let deliver: (payload: string) => void = () => undefined
  const closed: (() => void)[] = []
  const channels: string[] = []
  return {
    channels,
    emit: (payload) => deliver(payload),
    drop: () => { for (const handler of closed.splice(0)) handler() },
    listen: (channel, onNotification) => {
      channels.push(channel)
      deliver = onNotification
      return Promise.resolve()
    },
    onClosed: (handler) => { closed.push(handler) },
    close: () => {
      for (const handler of closed.splice(0)) handler()
      return Promise.resolve()
    },
  }
}

test("passes the payload to onMessage unchanged and calls onSubscribed again after a reconnect", async () => {
  const connections: FakeConnection[] = []
  const messages: string[] = []
  let subscribed = 0
  const listener = startPgChannelListener({
    channel: "mirabase_test_channel",
    logPrefix: "test.notify",
    connect: () => {
      const connection = fakeConnection()
      connections.push(connection)
      return Promise.resolve(connection)
    },
    onMessage: (payload) => messages.push(payload),
    onSubscribed: () => { subscribed += 1 },
    reconnectFloorMs: 1,
  })
  await waitUntil("订阅成功", () => Promise.resolve(subscribed === 1))
  connections[0]?.emit("digest-a")
  expect(messages).toEqual(["digest-a"])
  expect(connections[0]?.channels).toEqual(["mirabase_test_channel"])

  connections[0]?.drop()
  await waitUntil("重连并重新订阅", () => Promise.resolve(subscribed === 2))
  connections[1]?.emit("digest-b")
  expect(messages).toEqual(["digest-a", "digest-b"])
  await listener.stop()
  expect(connections).toHaveLength(2)
})
