import { expect, test, vi } from "vitest"

import type { Db, QueryResult, Transaction } from "@mirabase/database"
import type { Engine } from "../engine.js"
import {
  moveEntryAcrossSpaces,
  type EntrySpaceMoveDomain,
} from "./entry-space-move.js"

type State = {
  collectionId: string
  sourceType: string
  folderBound: boolean
  tagBound: boolean
  projectionQueued: boolean
}

function fixture(options: { readonly projectionFailure?: Error } = {}) {
  let state: State = {
    collectionId: "space-old",
    sourceType: "note",
    folderBound: true,
    tagBound: true,
    projectionQueued: false,
  }
  const clearBindings = vi.fn<EntrySpaceMoveDomain["clearBindings"]>()
  const scheduleProjection = vi.fn<EntrySpaceMoveDomain["scheduleProjection"]>()
  const detachSupersession = vi.fn<EntrySpaceMoveDomain["detachSupersession"]>(async () => undefined)
  const resetClassification = vi.fn<EntrySpaceMoveDomain["resetClassification"]>(async () => undefined)
  const resetDistillation = vi.fn<EntrySpaceMoveDomain["resetDistillation"]>(async () => undefined)

  const db = {
    query: vi.fn(async () => ({ rows: [] })),
    exec: vi.fn(async () => []),
    close: vi.fn(async () => undefined),
    async transaction<T>(callback: (tx: Transaction) => Promise<T>): Promise<T> {
      const working = { ...state }
      const query = vi.fn(async (sql: string, params: readonly unknown[] = []): Promise<QueryResult> => {
        if (sql.includes("mirabase_guard_tenant_lifecycle_write")) return { rows: [] }
        if (sql.includes("FROM entries") && sql.includes("FOR UPDATE")) {
          return {
            rows: [{
              collection_id: working.collectionId,
              current_version_id: "version-a",
              source_type: working.sourceType,
            }],
          }
        }
        if (sql.includes("UPDATE entries")) {
          working.collectionId = String(params[0])
          working.sourceType = String(params[1])
          return { rows: [] }
        }
        throw new Error(`unexpected query: ${sql}`)
      }) as unknown as Transaction["query"]
      const tx: Transaction = { query, exec: vi.fn(async () => []) }
      clearBindings.mockImplementationOnce(async () => {
        working.folderBound = false
        working.tagBound = false
      })
      scheduleProjection.mockImplementationOnce(async () => {
        if (options.projectionFailure !== undefined) throw options.projectionFailure
        working.projectionQueued = true
      })
      const result = await callback(tx)
      state = working
      return result
    },
  } satisfies Db
  const engine = { tenant: "tenant-a", db } as unknown as Engine
  const domain: EntrySpaceMoveDomain = {
    clearBindings, scheduleProjection, detachSupersession, resetClassification, resetDistillation,
  }
  const move = () => moveEntryAcrossSpaces(engine, {
    entryId: "entry-a",
    sourceCollectionId: "space-old",
    targetCollectionId: "space-new",
  }, domain)

  return {
    move, state: () => state, clearBindings, scheduleProjection, detachSupersession, resetClassification, resetDistillation,
  }
}

test("moves the entry, clears Space-scoped bindings, and queues projection atomically", async () => {
  const subject = fixture()

  await expect(subject.move()).resolves.toEqual({ kind: "moved" })
  expect(subject.state()).toEqual({
    collectionId: "space-new",
    sourceType: "note",
    folderBound: false,
    tagBound: false,
    projectionQueued: true,
  })
})

test("rolls the Space update and binding deletes back when projection scheduling fails", async () => {
  const subject = fixture({ projectionFailure: new Error("projection unavailable") })

  await expect(subject.move()).rejects.toThrow("projection unavailable")
  expect(subject.state()).toEqual({
    collectionId: "space-old",
    sourceType: "note",
    folderBound: true,
    tagBound: true,
    projectionQueued: false,
  })
})

test("treats a replay after a committed move as unchanged without repeating side effects", async () => {
  const subject = fixture()

  await expect(subject.move()).resolves.toEqual({ kind: "moved" })
  await expect(subject.move()).resolves.toEqual({ kind: "unchanged" })
  expect(subject.clearBindings).toHaveBeenCalledTimes(1)
  expect(subject.scheduleProjection).toHaveBeenCalledTimes(1)
  expect(subject.detachSupersession).toHaveBeenCalledTimes(1)
  expect(subject.resetClassification).toHaveBeenCalledTimes(1)
  expect(subject.resetDistillation).toHaveBeenCalledTimes(1)
})
