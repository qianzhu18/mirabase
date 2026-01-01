import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import type { ParserAdapters } from "@mirabase/document-parsing"
import { createNoopReranker } from "../adapters/rerank.js"
import { CreateEntryRequestSchema } from "../contract.js"
import type { Engine } from "../engine.js"
import { createEngine } from "../engine.js"
import { createEntry, retryEntry } from "../entries/entries.js"
import { processOneJob, processUntilIdle } from "../ingest.js"
import {
  createWorkerId,
  reclaimExpiredJobs,
  reconcileNotConfiguredVersions,
  requestJobCancellation,
} from "./fencing.js"
import { NOT_CONFIGURED_VERSION_ERROR } from "./transitions.js"
import { JobNotConfiguredError } from "./types.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"

const INTEGRATION_TIMEOUT_MS = 15_000

type CountRow = {
  readonly count: number
}

type JobRow = {
  readonly id: string
  readonly status: string
  readonly attempts: number
}

function parsersWithGate(
  started: PromiseWithResolvers<void>,
  release: PromiseWithResolvers<void>,
): ParserAdapters {
  return {
    async parseText(text) {
      started.resolve()
      await release.promise
      return { content: text, format: "text" }
    },
    parseUrl: (url) => Promise.resolve({ content: url, format: "text" }),
    parseImage: () => Promise.resolve({ content: "image", format: "text" }),
    parsePdf: () => Promise.resolve({ content: "pdf", format: "text" }),
    parseAudio: () => Promise.resolve({ content: "audio", format: "text" }),
    parseRecord: (fields) => Promise.resolve({ content: JSON.stringify(fields), format: "text" }),
    parseEvent: (name) => Promise.resolve({ content: name, format: "text" }),
  }
}

async function engineWith(parsers: ParserAdapters, l0Dir: string): Promise<Engine> {
  return createEngine(
    { l0Dir, env: {} },
    {
      parsers,
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
    },
  )
}

async function enqueueText(engine: Engine, content: string): Promise<void> {
  await createEntry(
    engine,
    CreateEntryRequestSchema.parse({
      input: { kind: "content", content },
      source: { source_type: "note" },
    }),
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
}

async function count(engine: Engine, table: "artifacts" | "documents"): Promise<number> {
  const result = await engine.db.query<CountRow>(`SELECT count(*)::int AS count FROM ${table}`)
  return result.rows[0]?.count ?? 0
}

test("prevents a stale provider result from materializing after startup reclaim", async () => {
  // Given: worker A is paused inside the parser until its DB lease expires.
  const l0Dir = mkdtempSync(join(tmpdir(), "mirabase-stale-ingest-"))
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const engine = await engineWith(parsersWithGate(started, release), l0Dir)
  try {
    await enqueueText(engine, "stale provider result")
    const staleWork = processOneJob(engine, createWorkerId())
    await started.promise
    await engine.db.query("UPDATE jobs SET lease_expires_at = now() - interval '1 second'")

    // When: startup reclaim abandons A, then A returns its stale provider output.
    expect(await reclaimExpiredJobs(engine.db)).toEqual({
      abandoned: 1,
      requeued: 1,
      failed: 0,
      cancelled: 0,
    })
    release.resolve()
    await staleWork

    // Then: neither materialized nor lineage output crossed the stale fence.
    expect(await count(engine, "documents")).toBe(0)
    expect(await count(engine, "artifacts")).toBe(1)
    const abandoned = await engine.db.query<{ readonly status: string }>(
      "SELECT status FROM job_runs ORDER BY started_at",
    )
    expect(abandoned.rows).toEqual([{ status: "abandoned" }])

    await processUntilIdle(engine)
    expect(await count(engine, "documents")).toBe(1)
  } finally {
    release.resolve()
    await engine.db.close()
    rmSync(l0Dir, { recursive: true, force: true })
  }
}, INTEGRATION_TIMEOUT_MS)

test("cancels after provider work but before materialization commit", async () => {
  // Given: a parse job paused immediately before its fenced transaction.
  const l0Dir = mkdtempSync(join(tmpdir(), "mirabase-cancel-ingest-"))
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const engine = await engineWith(parsersWithGate(started, release), l0Dir)
  try {
    await enqueueText(engine, "cancel before commit")
    const work = processOneJob(engine, createWorkerId())
    await started.promise
    const job = await engine.db.query<JobRow>("SELECT id, status, attempts FROM jobs WHERE stage = 'parse'")
    const jobId = job.rows[0]?.id
    if (jobId === undefined) throw new TypeError("parse job missing")

    // When: cancellation is requested before the provider result is released.
    expect(await requestJobCancellation(engine.db, jobId)).toEqual({ kind: "requested" })
    release.resolve()
    await work

    // Then: job/run are cancelled and no document or document lineage exists.
    const cancelled = await engine.db.query<JobRow>(
      "SELECT id, status, attempts FROM jobs WHERE id = $1",
      [jobId],
    )
    const run = await engine.db.query<{ readonly status: string }>(
      "SELECT status FROM processing_runs WHERE job_id = $1",
      [jobId],
    )
    expect(cancelled.rows[0]?.status).toBe("cancelled")
    expect(run.rows).toEqual([{ status: "cancelled" }])
    expect(await count(engine, "documents")).toBe(0)
    expect(await count(engine, "artifacts")).toBe(1)
  } finally {
    release.resolve()
    await engine.db.close()
    rmSync(l0Dir, { recursive: true, force: true })
  }
}, INTEGRATION_TIMEOUT_MS)

test("blocks a not configured provider without retry burn", async () => {
  // Given: a parser boundary that reports an explicit missing capability.
  const l0Dir = mkdtempSync(join(tmpdir(), "mirabase-not-configured-"))
  const base = Promise.withResolvers<void>()
  base.resolve()
  const parsers = parsersWithGate(base, base)
  const unavailable: ParserAdapters = {
    ...parsers,
    parseText: () => Promise.reject(new JobNotConfiguredError("structured_text_vision")),
  }
  const engine = await engineWith(unavailable, l0Dir)
  try {
    await enqueueText(engine, "provider missing")

    // When: the worker reaches the not-configured provider.
    await processOneJob(engine, createWorkerId())

    // Then: it blocks truthfully without attempts or output.
    const job = await engine.db.query<JobRow & { readonly version_id: string }>(
      "SELECT id, status, attempts, version_id FROM jobs WHERE stage = 'parse'",
    )
    const run = await engine.db.query<{ readonly status: string }>(
      "SELECT status FROM processing_runs WHERE job_id = $1",
      [job.rows[0]?.id ?? ""],
    )
    expect(job.rows[0]?.status).toBe("not_configured")
    expect(job.rows[0]?.attempts).toBe(0)
    expect(run.rows).toEqual([{ status: "not_configured" }])
    expect(await count(engine, "documents")).toBe(0)

    // And: the version itself lands the same terminal state — not left stuck
    // in "processing" forever. This is the assertion the
    // original test missed: it checked jobs/processing_runs/documents but
    // never versions, so blockLeasedJob's missing versions write went unguarded.
    const version = await engine.db.query<{ readonly status: string; readonly error: string | null }>(
      "SELECT status, error FROM versions WHERE id = $1",
      [job.rows[0]?.version_id ?? ""],
    )
    expect(version.rows[0]?.status).not.toBe("processing")
    expect(version.rows[0]).toEqual({ status: "failed", error: NOT_CONFIGURED_VERSION_ERROR })
  } finally {
    await engine.db.close()
    rmSync(l0Dir, { recursive: true, force: true })
  }
}, INTEGRATION_TIMEOUT_MS)

test("retries a not-configured version once the capability becomes available", async () => {
  // Given: the same not-configured provider boundary as above.
  const l0Dir = mkdtempSync(join(tmpdir(), "mirabase-not-configured-retry-"))
  const base = Promise.withResolvers<void>()
  base.resolve()
  const parsers = parsersWithGate(base, base)
  const unavailable: ParserAdapters = {
    ...parsers,
    parseText: () => Promise.reject(new JobNotConfiguredError("structured_text_vision")),
  }
  const engine = await engineWith(unavailable, l0Dir)
  try {
    const created = await createEntry(
      engine,
      CreateEntryRequestSchema.parse({
        input: { kind: "content", content: "provider missing, retried later" },
        source: { source_type: "note" },
      }),
      KNOWLEDGE_APPEND_AUTHORIZATION,
    )
    await processOneJob(engine, createWorkerId())
    const blocked = await engine.db.query<JobRow>(
      "SELECT id, status, attempts FROM jobs WHERE stage = 'parse'",
    )
    const blockedJobId = blocked.rows[0]?.id
    expect(blocked.rows[0]?.status).toBe("not_configured")

    // When: retryEntry is called — a not_configured parse leaves the version 'failed',
    // so this is the accepted path, not the rejected 'not_failed' one.
    await expect(retryEntry(engine, created.entry_id)).resolves.toBe("queued")

    // Then: the stale not_configured job is dead. Otherwise it would still occupy
    // jobs_active_stage_uq and the fresh parse job below would have been silently
    // swallowed by ON CONFLICT DO NOTHING.
    const stale = await engine.db.query<{ readonly status: string }>(
      "SELECT status FROM jobs WHERE id = $1",
      [blockedJobId ?? ""],
    )
    expect(stale.rows[0]?.status).toBe("dead")
    const fresh = await count(engine, "documents")
    expect(fresh).toBe(0) // not processed yet — the capability still isn't configured.

    // And: once the capability is actually available, the retried job runs to
    // completion normally.
    engine.parsers.parseText = (text) => Promise.resolve({ content: text, format: "text" })
    await processUntilIdle(engine)
    const version = await engine.db.query<{ readonly status: string }>(
      "SELECT status FROM versions WHERE id = $1",
      [created.version_id],
    )
    expect(version.rows[0]?.status).toBe("published")
    expect(await count(engine, "documents")).toBe(1)
  } finally {
    await engine.db.close()
    rmSync(l0Dir, { recursive: true, force: true })
  }
}, INTEGRATION_TIMEOUT_MS)

test("reconciles stale not-configured versions left behind by the pre-fix write path", async () => {
  // Given: a version stuck exactly the way the pre-fix blockLeasedJob left it —
  // jobs.status='not_configured' but versions.status still 'processing', because
  // that code path used to touch only jobs. The fixed
  // blockLeasedJob no longer produces this shape, so it's synthesized directly
  // to stand in for real legacy rows this reconcile must clean up on deploy.
  const l0Dir = mkdtempSync(join(tmpdir(), "mirabase-not-configured-reconcile-"))
  const base = Promise.withResolvers<void>()
  base.resolve()
  const engine = await engineWith(parsersWithGate(base, base), l0Dir)
  try {
    await enqueueText(engine, "legacy stuck content")
    const job = await engine.db.query<{ readonly id: string; readonly version_id: string }>(
      "SELECT id, version_id FROM jobs WHERE stage = 'parse'",
    )
    const versionId = job.rows[0]?.version_id
    if (versionId === undefined) throw new TypeError("parse job missing")
    await engine.db.query("UPDATE jobs SET status = 'not_configured' WHERE id = $1", [job.rows[0]?.id])
    await engine.db.query("UPDATE versions SET status = 'processing' WHERE id = $1", [versionId])

    // When: the startup reconcile runs.
    const result = await reconcileNotConfiguredVersions(engine.db)

    // Then: the stuck version lands the same terminal state a fresh block does.
    expect(result).toEqual({ corrected: 1 })
    const version = await engine.db.query<{ readonly status: string; readonly error: string | null }>(
      "SELECT status, error FROM versions WHERE id = $1",
      [versionId],
    )
    expect(version.rows[0]).toEqual({ status: "failed", error: NOT_CONFIGURED_VERSION_ERROR })

    // And: it's idempotent — nothing left to correct on a second pass.
    expect(await reconcileNotConfiguredVersions(engine.db)).toEqual({ corrected: 0 })
  } finally {
    await engine.db.close()
    rmSync(l0Dir, { recursive: true, force: true })
  }
}, INTEGRATION_TIMEOUT_MS)
