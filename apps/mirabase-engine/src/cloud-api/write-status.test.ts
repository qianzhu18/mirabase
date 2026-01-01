import { describe, expect, test } from "vitest"

import { writeStatusOf, type WriteStatusFacts } from "./write-status.js"

// The state transition table, row by row. Pure function, no database.

const base: WriteStatusFacts = {
  entryId: "ent_1",
  versionId: "ver_1",
  versionStatus: "accepted",
  versionError: null,
  publishedAt: null,
  latestVersionId: "ver_1",
  currentVersionId: null,
  fresh: false,
  active: [{ stage: "parse", status: "queued" }],
  failures: [],
}

const facts = (patch: Partial<WriteStatusFacts>): WriteStatusFacts => ({ ...base, ...patch })
const published = new Date("2026-11-22T00:00:00Z")

describe("writeStatusOf", () => {
  test("accepted: the main chain is still running; searchable while the fresh buffer serves retrieval, which is not terminal", () => {
    expect(writeStatusOf(base)).toMatchObject({ state: "accepted", searchable: false, terminal: false, attempt: 1, is_current: false, status_url: "/v2/versions/ver_1/status" })
    expect(writeStatusOf(facts({ fresh: true }))).toMatchObject({ state: "searchable", searchable: true, terminal: false })
  })

  test("accepted → searchable: published with follow-up jobs still running; enrichments are reported one by one", () => {
    const status = writeStatusOf(facts({
      versionStatus: "published", publishedAt: published, currentVersionId: "ver_1",
      active: [{ stage: "relate", status: "running" }, { stage: "summarize", status: "queued" }],
    }))
    expect(status).toMatchObject({
      state: "searchable", searchable: true, searchable_at: "2026-11-22T00:00:00.000Z", terminal: false, is_current: true, degraded: false,
      enrichments: { relations: "pending", classification: "succeeded", summary: "pending", memory: "succeeded" },
    })
  })

  test("searchable → processed: all follow-up jobs ended; failed or parked ones make it degraded without blocking processed", () => {
    const clean = writeStatusOf(facts({ versionStatus: "published", publishedAt: published, currentVersionId: "ver_1", active: [] }))
    expect(clean).toMatchObject({ state: "processed", terminal: true, degraded: false, searchable: true })
    const failed = writeStatusOf(facts({
      versionStatus: "published", currentVersionId: "ver_1", active: [], failures: [{ stage: "classify", status: "failed" }],
    }))
    expect(failed).toMatchObject({ state: "processed", degraded: true, enrichments: { classification: "failed" } })
    const parked = writeStatusOf(facts({
      versionStatus: "published", currentVersionId: "ver_1", active: [{ stage: "distill", status: "queued", parked: true }],
    }))
    expect(parked).toMatchObject({ state: "processed", degraded: true, enrichments: { memory: "parked" } })
  })

  test("the distillation state sets the memory item; a skip the deployment caused degrades processed, a skip by policy does not", () => {
    const skipped = writeStatusOf(facts({
      versionStatus: "published", currentVersionId: "ver_1", active: [], memory: { state: "skipped", reason: "distill_disabled" },
    }))
    expect(skipped).toMatchObject({ state: "processed", degraded: true, memory: { state: "skipped" }, enrichments: { memory: "skipped" } })
    // Too short to distill (no reason), no recallable text, or excluded by the caller: skipped, not degraded.
    for (const memory of [{ state: "skipped" }, { state: "skipped", reason: "nothing_to_distill" }, { state: "skipped", reason: "memory_excluded" }] as const) {
      const byPolicy = writeStatusOf(facts({ versionStatus: "published", currentVersionId: "ver_1", active: [], memory }))
      expect(byPolicy, JSON.stringify(memory)).toMatchObject({ state: "processed", degraded: false, memory: { state: "skipped" }, enrichments: { memory: "skipped" } })
    }
    const ready = writeStatusOf(facts({ versionStatus: "published", currentVersionId: "ver_1", active: [], memory: { state: "ready", count: 3 } }))
    expect(ready).toMatchObject({ state: "processed", degraded: false, memory: { state: "ready", count: 3 }, enrichments: { memory: "succeeded" } })
  })

  test("follow-up jobs without a configured capability do not count as running", () => {
    expect(writeStatusOf(facts({ versionStatus: "published", active: [{ stage: "summarize", status: "not_configured" }] })))
      .toMatchObject({ state: "processed" })
  })

  test("accepted → no_content: a terminal state, not an error", () => {
    expect(writeStatusOf(facts({ versionStatus: "no_recallable_content", active: [] })))
      .toMatchObject({ state: "no_content", terminal: true, searchable: false })
    expect(writeStatusOf(facts({ versionStatus: "no_recallable_content", active: [] })).error).toBeUndefined()
  })

  test("failed: carries an error code; retryable when a redo can help, not for input problems and not for a version that is not the latest", () => {
    const transient = writeStatusOf(facts({ versionStatus: "failed", versionError: "not_configured:ocr", active: [] }))
    expect(transient).toMatchObject({ state: "failed", terminal: true, retryable: true, error: { code: "not_configured" } })
    const permanent = writeStatusOf(facts({ versionStatus: "failed", versionError: "document_too_large: 9 MB", active: [] }))
    expect(permanent).toMatchObject({ state: "failed", retryable: false, error: { code: "document_too_large" } })
    const old = writeStatusOf(facts({ versionStatus: "failed", versionError: "boom", latestVersionId: "ver_2", active: [] }))
    expect(old).toMatchObject({ state: "failed", retryable: false, error: { code: "job_failed" } })
  })

  test("one reprocess increments attempt (main-chain jobs retired as dead without a reason)", () => {
    expect(writeStatusOf(facts({ failures: [{ stage: "parse", status: "dead", deadReason: null }] })).attempt).toBe(2)
    // A job killed by the watchdog (with a reason) is not a reprocess.
    expect(writeStatusOf(facts({ versionStatus: "failed", active: [], failures: [{ stage: "parse", status: "dead", deadReason: "stranded_queued" }] })).attempt).toBe(1)
  })

  test("accepted → discarded: the edit failed and the previous version keeps serving", () => {
    expect(writeStatusOf(facts({ versionStatus: "discarded", versionError: "boom", latestVersionId: "ver_0", currentVersionId: "ver_0", active: [] })))
      .toMatchObject({ state: "discarded", terminal: true, is_current: false })
  })

  test("non-terminal → superseded: no active main-chain job and latest is a newer version; points to the version now serving", () => {
    expect(writeStatusOf(facts({ versionStatus: "processing", active: [], latestVersionId: "ver_2", currentVersionId: "ver_2" })))
      .toMatchObject({ state: "superseded", terminal: true, successor_version_id: "ver_2" })
    // Not while the main chain is still active.
    expect(writeStatusOf(facts({ versionStatus: "processing", latestVersionId: "ver_2", active: [{ stage: "index", status: "queued" }] })).state).toBe("accepted")
  })

  test("replaced by a newer version after finishing: still processed, with is_current false", () => {
    expect(writeStatusOf(facts({ versionStatus: "published", active: [], latestVersionId: "ver_2", currentVersionId: "ver_2" })))
      .toMatchObject({ state: "processed", is_current: false, terminal: true })
  })
})
