import { describe, expect, test } from "vitest"

import { lineHunks, pairEditReplacements, type EditFact } from "./edit-pairing.js"

// Shapes taken from an evaluation of the distillation chain with claude-haiku-5-5: on the second distillation the model
// rewords every statement, including those whose sentence did not change, and sometimes quotes two lines at once.

const BEFORE = [
  "# Cart cache design",
  "",
  "This note explains how the checkout team keeps carts fast during peak traffic.",
  "",
  "## TTL",
  "",
  "The Redis cache TTL is 300 seconds.",
  "Expired carts get rebuilt from Postgres on the next read.",
  "",
  "## Invalidation",
  "",
  "The invalidation channel is cart-events.",
  "",
].join("\n")

const AFTER = BEFORE
  .replace("The Redis cache TTL is 300 seconds.", "The Redis cache TTL is 120 seconds.")
  .replace("Expired carts get rebuilt from Postgres on the next read.", "We lowered it after the price complaints in November.")

const fact = (id: string, kind: string, statement: string, ...quotes: string[]): EditFact =>
  ({ id, kind, statement, sources: quotes.map((quote) => ({ quote })) })

describe("line hunks", () => {
  test("a changed pair of lines is one hunk on both sides; shared lines are -1", () => {
    const hunks = lineHunks(BEFORE, AFTER)
    expect(hunks.before[6]).toBe(hunks.after[6])
    expect(hunks.before[7]).toBe(hunks.after[7])
    expect(hunks.before[6]).toBeGreaterThanOrEqual(0)
    expect(hunks.before[11]).toBe(-1)
    expect(hunks.after[11]).toBe(-1)
  })

  test("two separate changes are two hunks", () => {
    const after = AFTER.replace("cart-events", "cart-updates")
    const hunks = lineHunks(BEFORE, after)
    expect(hunks.before[6]).not.toBe(hunks.before[11])
    expect(hunks.after[11]).toBe(hunks.before[11])
  })
})

describe("pairing an edit's retired facts with their new values", () => {
  test("reworded statements pair by the quoted line that changed", () => {
    const retired = [
      fact("old_ttl", "decision", "The cart cache design sets the Redis TTL to 300 seconds.", "The Redis cache TTL is 300 seconds."),
      fact("old_rebuild", "workflow", "Expired carts are rebuilt from Postgres on the next read.", "Expired carts get rebuilt from Postgres on the next read."),
      fact("old_channel", "decision", "Cart invalidation events go to the cart-events channel.", "The invalidation channel is cart-events."),
    ]
    const added = [
      fact("new_ttl", "profile", "The Redis cache TTL is now 120 seconds, lowered after November's price complaints.",
        "The Redis cache TTL is 120 seconds.\nWe lowered it after the price complaints in November."),
      fact("new_channel", "decision", "The checkout team publishes cart invalidations on cart-events.", "The invalidation channel is cart-events."),
    ]
    // The statement rule alone misses the TTL and links the reworded, unchanged channel fact: a false supersede.
    expect(pairEditReplacements(retired, added)).toEqual(new Map([["old_channel", "new_channel"]]))
    expect(pairEditReplacements(retired, added, { before: BEFORE, after: AFTER })).toEqual(new Map([["old_ttl", "new_ttl"]]))
  })

  test("Chinese: 主题分区数是 48 → 96 pairs; the reworded routing line does not", () => {
    const before = "# 队列设计\n\n## 分区\n\n主题分区数是 48。\n按租户哈希路由到分区，同一租户的消息保持顺序。\n"
    const after = "# 队列设计\n\n## 分区\n\n主题分区数是 96。\n十一月扩容后翻倍，按租户哈希路由到分区，同一租户的消息保持顺序。\n"
    const retired = [
      fact("old_partitions", "decision", "Atlas 消息队列的主题分区数为 48。", "主题分区数是 48。"),
      fact("old_routing", "decision", "消息按租户哈希路由到分区。", "按租户哈希路由到分区，同一租户的消息保持顺序。"),
    ]
    const added = [
      fact("new_partitions", "decision", "Atlas 消息队列的主题分区数在十一月扩容后翻倍为 96。", "主题分区数是 96。", "十一月扩容后翻倍"),
      fact("new_routing", "decision", "Atlas 按租户哈希把消息路由到分区。", "按租户哈希路由到分区，同一租户的消息保持顺序。"),
    ]
    expect(pairEditReplacements(retired, added, { before, after })).toEqual(new Map([["old_partitions", "new_partitions"]]))
  })

  test("a fact quoting the changed line and an unchanged line still pairs with the new value", () => {
    const before = "# 队列设计\n\n主题分区数是 48。\n同一租户的消息保持顺序。\n"
    const after = "# 队列设计\n\n主题分区数是 96。\n同一租户的消息保持顺序。\n"
    const retired = [fact("old", "decision", "Atlas 的主题分区数是 48，同一租户的消息保持顺序。", "主题分区数是 48。", "同一租户的消息保持顺序。")]
    const added = [fact("new", "decision", "Atlas 的主题分区数为 96。", "主题分区数是 96。")]
    expect(pairEditReplacements(retired, added, { before, after })).toEqual(new Map([["old", "new"]]))
  })

  test("no false link: a removed line and an unrelated added line in the same hunk stay apart", () => {
    const retired = [fact("old_rebuild", "workflow", "Expired carts are rebuilt from Postgres on the next read.", "Expired carts get rebuilt from Postgres on the next read.")]
    const added = [fact("new_reason", "decision", "The TTL was lowered after the price complaints in November.", "We lowered it after the price complaints in November.")]
    expect(pairEditReplacements(retired, added, { before: BEFORE, after: AFTER })).toEqual(new Map())
  })

  test("no false link across hunks, even with alike sentences", () => {
    const before = "The retry limit is 4.\n\nIntro text.\n\nThe page limit is 50.\n"
    const after = "The retry limit is 4.\n\nIntro text.\n\nThe page limit is 80.\n"
    const retired = [fact("old_retry", "decision", "The retry limit is 4.", "The retry limit is 4.")]
    const added = [fact("new_page", "decision", "The page limit is 80.", "The page limit is 80.")]
    // The retry fact's quote still stands: it is a rewording, never a replacement.
    expect(pairEditReplacements(retired, added, { before, after })).toEqual(new Map())
  })

  test("a fact whose sentence is unchanged is never paired, even by its statement", () => {
    const retired = [fact("old_channel", "decision", "The invalidation channel is cart-events.", "The invalidation channel is cart-events.")]
    const added = [fact("new_channel", "decision", "The invalidation channel is cart-events, per the design.", "The invalidation channel is cart-events.")]
    expect(pairEditReplacements(retired, added, { before: BEFORE, after: AFTER })).toEqual(new Map())
  })

  test("quotes that cannot be placed (a table rendered for the prompt) fall back to the statement rule", () => {
    const before = "service,ttl\ncache,300\nsessions,3600\n"
    const after = "service,ttl\ncache,90\nsessions,3600\n"
    const retired = [fact("old_cache", "decision", "cache is 300.", "| 2 | cache | 300 |")]
    const added = [fact("new_cache", "decision", "cache is 90.", "| 2 | cache | 90 |")]
    expect(pairEditReplacements(retired, added, { before, after })).toEqual(new Map([["old_cache", "new_cache"]]))
  })

  test("whitespace differences in a quote still place it", () => {
    const retired = [fact("old_ttl", "decision", "TTL was 300 seconds.", "The  Redis cache TTL is 300 seconds.")]
    const added = [fact("new_ttl", "decision", "TTL is 120 s.", "The Redis cache TTL   is 120 seconds.")]
    expect(pairEditReplacements(retired, added, { before: BEFORE, after: AFTER })).toEqual(new Map([["old_ttl", "new_ttl"]]))
  })

  test("each fact is paired at most once, most alike first", () => {
    const before = "A.\nThe east limit is 10.\nThe west limit is 20.\nZ.\n"
    const after = "A.\nThe east limit is 11.\nThe west limit is 21.\nZ.\n"
    const retired = [
      fact("old_east", "decision", "East limit 10.", "The east limit is 10."),
      fact("old_west", "decision", "West limit 20.", "The west limit is 20."),
    ]
    const added = [
      fact("new_west", "decision", "West limit now 21.", "The west limit is 21."),
      fact("new_east", "decision", "East limit now 11.", "The east limit is 11."),
    ]
    expect(pairEditReplacements(retired, added, { before, after })).toEqual(new Map([["old_east", "new_east"], ["old_west", "new_west"]]))
  })
})
