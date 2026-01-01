import { expect, test, vi } from "vitest"
import type { Transaction, QueryResult } from "@mirabase/database"
import { findActiveJob, retryFailedStage } from "./entry-retry.js"

function transaction() {
  const tx: Transaction = {
    async query<Row>(): Promise<QueryResult<Row>> { return { rows: [] } },
    async exec() { return [] },
  }
  const query = vi.spyOn(tx, "query")
  return { tx, query }
}

test.each([
  ["parse", "accepted"], ["index", "processing"], ["publish", "indexed"],
  [undefined, "accepted"],
])("a failure in stage %s requeues only the current version and restores it to %s", async (stage, status) => {
  const { tx, query } = transaction()
  query.mockResolvedValueOnce({ rows: [] }) // main-chain NOWAIT row lock
    .mockResolvedValueOnce({ rows: [{ status: "failed" }] })
    .mockResolvedValueOnce({ rows: stage === undefined ? [] : [{ stage }] })
    .mockResolvedValueOnce({ rows: [] }) // version reset
    .mockResolvedValueOnce({ rows: [] }) // old jobs leave the active index
    .mockResolvedValueOnce({ rows: [] }) // enqueue
    .mockResolvedValueOnce({ rows: [] }) // wake-up on the same connection
    .mockResolvedValueOnce({ rows: [{ id: "job-retry" }] })

  expect(await retryFailedStage(tx, "tenant-a", "entry-a", "version-a")).toEqual({
    entry_id: "entry-a", version_id: "version-a", job_id: "job-retry", status: "accepted",
  })
  const versionWrite = query.mock.calls.find(([sql]) => sql.startsWith("UPDATE versions"))
  expect(versionWrite?.[1]).toEqual([status, "version-a"])
  const retired = query.mock.calls.find(([sql]) => sql.startsWith("UPDATE jobs"))
  expect(retired?.[0]).toContain("status IN ('failed', 'not_configured')")
  expect(retired?.[1]).toEqual(["version-a", ["parse", "index", "publish"]])
  const inserted = query.mock.calls.find(([sql]) => sql.startsWith("INSERT INTO jobs"))
  expect(inserted?.[1]?.slice(1, 5)).toEqual(["tenant-a", "entry-a", "version-a", stage ?? "parse"])
  expect(query.mock.calls.some(([sql]) => sql.includes("INSERT INTO versions"))).toBe(false)
  // Lock order stays main-chain jobs, then version, without waiting for side-stage job row locks.
  expect(query.mock.calls[0]?.[0]).toContain("FOR UPDATE NOWAIT")
  expect(query.mock.calls[0]?.[1]).toEqual(["tenant-a", "version-a", ["parse", "index", "publish"]])
  expect(query.mock.calls[1]?.[0]).toContain("FROM versions")
})

test("rejects when the version is no longer failed and writes no version or job", async () => {
  const { tx, query } = transaction()
  query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ status: "published" }] })
  await expect(retryFailedStage(tx, "tenant-a", "entry-a", "version-a"))
    .rejects.toMatchObject({ code: "conflict", status: 409, field: "reason" })
  expect(query.mock.calls.every(([sql]) => sql.trimStart().startsWith("SELECT"))).toBe(true)
})

test("main-chain lock contention returns a retryable 409 without changing state", async () => {
  const { tx, query } = transaction()
  query.mockRejectedValueOnce(Object.assign(new Error("lock unavailable"), { code: "55P03" }))
  await expect(retryFailedStage(tx, "tenant-a", "entry-a", "version-a"))
    .rejects.toMatchObject({ code: "conflict", status: 409, retryable: true })
  expect(query).toHaveBeenCalledTimes(1)
})

test("rethrows a version write failure without enqueueing or returning accepted", async () => {
  const { tx, query } = transaction()
  const error = new Error("storage unavailable")
  query.mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [{ status: "failed" }] })
    .mockResolvedValueOnce({ rows: [{ stage: "index" }] })
    .mockRejectedValueOnce(error)
  await expect(retryFailedStage(tx, "tenant-a", "entry-a", "version-a")).rejects.toBe(error)
  expect(query.mock.calls.some(([sql]) => sql.startsWith("INSERT"))).toBe(false)
})

test("the in-flight check considers only queued and running main-chain jobs", async () => {
  const { tx, query } = transaction()
  query.mockResolvedValueOnce({ rows: [{ id: "job-active", stage: "index" }] })
  expect(await findActiveJob(tx, "tenant-a", "entry-a")).toEqual({ id: "job-active", stage: "index" })
  expect(query.mock.calls[0]?.[0]).toContain("status IN ('queued', 'running')")
  expect(query.mock.calls[0]?.[1]).toEqual(["tenant-a", "entry-a", ["parse", "index", "publish"]])
})
