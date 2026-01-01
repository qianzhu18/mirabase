import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import {
  backendPidOf,
  lockWaitingPids,
  openSharedSchema,
  trackSettled,
  waitUntil,
  type SharedSchema,
} from "../testing/concurrency.js"
import { recordAnswerQuestion, writeAnswerQuestionLogSettings } from "./answer-question-log.js"

// A question log write races with turning the log off. The write holds the settings row with FOR SHARE until commit and
// rechecks `enabled` inside the INSERT … SELECT.
//
// The interleaving is fixed by a third connection that performs the turn-off without committing, holding the row lock
// on the settings row. The writer must wait on that row and, once released, see the log disabled and write nothing.

const TENANT = "tenant-question-log-race"

let schema: SharedSchema
let writer: Db
let locker: Db
let poller: Db

beforeEach(async () => {
  schema = await openSharedSchema()
  writer = await schema.open()
  locker = await schema.openUnscoped()
  poller = await schema.open()
})

afterEach(async () => {
  await schema.dispose()
})

test("a disable that commits while a write is in flight leaves no question behind", async () => {
  await writeAnswerQuestionLogSettings(writer, TENANT, { enabled: true })
  const pid = await backendPidOf(writer)

  await locker.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await locker.query("UPDATE answer_question_log_settings SET enabled = false WHERE tenant = $1", [TENANT])
  await locker.query("DELETE FROM answer_question_log WHERE tenant = $1", [TENANT])

  const write = trackSettled(recordAnswerQuestion(writer, TENANT, {
    principalId: "principal-race",
    traceId: "trc_race",
    question: "关掉的同时问的问题",
    status: "answered",
    historyTurns: 0,
    scopeFallback: false,
  }))
  await waitUntil("写入停在开关行的锁上", async () => (await lockWaitingPids(poller, [pid])).length === 1)
  expect(write.settled()).toBe(false)

  await locker.exec("COMMIT")

  await expect(write.promise).resolves.toBe(false)
  const left = await poller.query<{ readonly count: number }>(
    "SELECT count(*)::int AS count FROM answer_question_log WHERE tenant = $1",
    [TENANT],
  )
  expect(left.rows[0]?.count).toBe(0)
})
