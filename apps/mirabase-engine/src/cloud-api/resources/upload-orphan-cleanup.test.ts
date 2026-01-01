import { expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { openDb } from "../../db/db.js"
import type { Engine } from "../../engine.js"
import type { ObjectStore } from "../../object-store/index.js"
import { PrincipalIdSchema, TenantIdSchema } from "../../access/auth/model.js"
import { attachSignedObject, insertPendingUpload, markUploadAborted, type PendingUploadInput } from "./upload-ledger.js"
import {
  ORPHAN_UPLOAD_CLEANUP_BATCH_SIZE_ENV,
  ORPHAN_UPLOAD_CLEANUP_INTERVAL_SECONDS_ENV,
  processExpiredUploadsForWorker,
  retryTerminalUploadCleanup,
  resolveOrphanUploadCleanupConfig,
} from "./upload-orphan-cleanup.js"

const TENANT = TenantIdSchema.parse("tenant-orphan-cleanup")
const PRINCIPAL = PrincipalIdSchema.parse("principal-orphan-cleanup")
const CHECKSUM = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="

function pending(uploadId: string, transferMode: PendingUploadInput["transferMode"] = "single"): PendingUploadInput {
  return {
    uploadId,
    tenant: TENANT,
    principalId: PRINCIPAL,
    spaceId: "lib_orphan_cleanup",
    operation: "create",
    sourceType: "pdf",
    title: "expired upload",
    fileName: "expired.pdf",
    mediaType: "application/pdf",
    contentLength: 42,
    checksumSha256: CHECKSUM,
    targetEntryId: undefined,
    targetBaseVersionId: undefined,
    correctionReason: undefined,
    idempotencyKey: `idempotency-${uploadId}`,
    transferMode,
  }
}

async function expiredUpload(db: Db, uploadId: string, signed = true, transferMode: PendingUploadInput["transferMode"] = "single"): Promise<void> {
  await db.transaction((tx) => insertPendingUpload(tx, pending(uploadId, transferMode)))
  if (!signed) {
    await db.query("UPDATE upload_ledger SET expires_at = clock_timestamp() - interval '1 minute' WHERE id = $1", [uploadId])
    return
  }
  const result = await attachSignedObject(db, {
    tenant: TENANT,
    principalId: PRINCIPAL,
    uploadId,
    objectRef: `t/orphan-cleanup/u/${uploadId}`,
    expiresAt: new Date(Date.now() - 60_000),
    ...(transferMode === "multipart" ? { multipartUploadId: `mpu-${uploadId}` } : {}),
  })
  expect(result).toBeDefined()
  // The multipart ledger stores a fixed session lifetime; the short URL TTL does not replace it.
  await db.query("UPDATE upload_ledger SET expires_at = clock_timestamp() - interval '1 minute' WHERE id = $1", [uploadId])
}

test("an aborted single PUT retains a cleanup target until URL expiry, then drains it once", async () => {
  const db = await openDb()
  const deleted: string[] = []
  try {
    const input = pending("upl_cancelled")
    await insertPendingUpload(db, input)
    const signed = await attachSignedObject(db, { ...input, objectRef: "t/orphan-cleanup/u/upl_cancelled", expiresAt: new Date(Date.now() + 600_000) })
    if (signed === undefined) throw new Error("missing signed fixture")
    await markUploadAborted(db, input, signed)
    const provider = store(async ({ objectRef }) => { deleted.push(objectRef) })
    expect((await processExpiredUploadsForWorker(workerEngine(db), provider, { limit: 10 })).claimed).toBe(0)
    await db.query("UPDATE upload_ledger SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1", [input.uploadId])
    expect(await processExpiredUploadsForWorker(workerEngine(db), provider, { limit: 10 })).toEqual({ claimed: 1, aborted: 1, deleted: 1, failed: 0 })
    expect((await processExpiredUploadsForWorker(workerEngine(db), provider, { limit: 10 })).claimed).toBe(0)
    expect(deleted).toEqual(["t/orphan-cleanup/u/upl_cancelled"])
  } finally { await db.close() }
})

function workerEngine(db: Db): Engine {
  return { db } as unknown as Engine
}

function store(
  deleteUpload: (input: { readonly objectRef: string }) => Promise<void>,
  abortMultipartUpload: (input: { readonly objectRef: string; readonly multipartUploadId: string }) => Promise<void> = async () => undefined,
): ObjectStore {
  return { deleteUpload, abortMultipartUpload } as unknown as ObjectStore
}

test("orphan cleanup persists a lease, deletes only signed expired objects, and aborts both ledger rows", async () => {
  const db = await openDb()
  const deleted: string[] = []
  try {
    await expiredUpload(db, "upl_cleanup_signed")
    await expiredUpload(db, "upl_cleanup_unsigned", false)

    const receipt = await processExpiredUploadsForWorker(workerEngine(db), store(async ({ objectRef }) => {
      deleted.push(objectRef)
    }), { limit: 10 })

    expect(receipt).toEqual({ claimed: 2, aborted: 2, deleted: 1, failed: 0 })
    expect(deleted).toEqual(["t/orphan-cleanup/u/upl_cleanup_signed"])
    const rows = await db.query<{
      readonly id: string
      readonly status: string
      readonly cleanup_claim_token: string | null
      readonly cleanup_attempts: number
    }>(
      `SELECT id, status, cleanup_claim_token, cleanup_attempts
         FROM upload_ledger
        WHERE id = ANY($1::text[])
        ORDER BY id`,
      [["upl_cleanup_signed", "upl_cleanup_unsigned"]],
    )
    expect(rows.rows).toEqual([
      { id: "upl_cleanup_signed", status: "aborted", cleanup_claim_token: null, cleanup_attempts: 0 },
      { id: "upl_cleanup_unsigned", status: "aborted", cleanup_claim_token: null, cleanup_attempts: 0 },
    ])
  } finally {
    await db.close()
  }
})

test("replicas claim an expired upload once, and a provider failure releases a retryable lease", async () => {
  const db = await openDb()
  try {
    await expiredUpload(db, "upl_cleanup_claimed")
    let deletes = 0
    let releaseDelete: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { releaseDelete = resolve })
    const delayed = store(async () => {
      deletes += 1
      await gate
    })
    const first = processExpiredUploadsForWorker(workerEngine(db), delayed, { limit: 1 })
    while (deletes === 0) await new Promise((resolve) => setTimeout(resolve, 1))
    const second = await processExpiredUploadsForWorker(workerEngine(db), delayed, { limit: 1 })
    releaseDelete?.()
    const firstReceipt = await first

    expect(firstReceipt).toEqual({ claimed: 1, aborted: 1, deleted: 1, failed: 0 })
    expect(second).toEqual({ claimed: 0, aborted: 0, deleted: 0, failed: 0 })
    expect(deletes).toBe(1)

    await expiredUpload(db, "upl_cleanup_retry")
    const failed = await processExpiredUploadsForWorker(workerEngine(db), store(async () => {
      throw new Error("provider unavailable")
    }), { limit: 1 })
    expect(failed).toEqual({ claimed: 1, aborted: 0, deleted: 0, failed: 1 })
    const failedRow = await db.query<{
      readonly status: string
      readonly cleanup_claim_token: string | null
      readonly cleanup_attempts: number
      readonly cleanup_next_attempt_at: string
    }>(
      "SELECT status, cleanup_claim_token, cleanup_attempts, cleanup_next_attempt_at::text FROM upload_ledger WHERE id = 'upl_cleanup_retry'",
    )
    expect(failedRow.rows[0]).toMatchObject({ status: "pending", cleanup_claim_token: null, cleanup_attempts: 1 })
    expect(new Date(failedRow.rows[0]?.cleanup_next_attempt_at ?? 0).getTime()).toBeGreaterThan(Date.now())

    const retried = await processExpiredUploadsForWorker(workerEngine(db), store(async () => undefined), { limit: 1 })
    expect(retried).toEqual({ claimed: 0, aborted: 0, deleted: 0, failed: 0 })
    await db.query("UPDATE upload_ledger SET cleanup_next_attempt_at = clock_timestamp() WHERE id = 'upl_cleanup_retry'")
    const dueRetried = await processExpiredUploadsForWorker(workerEngine(db), store(async () => undefined), { limit: 1 })
    expect(dueRetried).toEqual({ claimed: 1, aborted: 1, deleted: 1, failed: 0 })
  } finally {
    await db.close()
  }
})

test("multipart cleanup aborts the billable session before removing a materialized object", async () => {
  const db = await openDb()
  const calls: string[] = []
  try {
    await expiredUpload(db, "upl_cleanup_multipart", true, "multipart")
    const receipt = await processExpiredUploadsForWorker(workerEngine(db), store(
      async ({ objectRef }) => { calls.push(`delete:${objectRef}`) },
      async ({ objectRef, multipartUploadId }) => { calls.push(`abort:${objectRef}:${multipartUploadId}`) },
    ), { limit: 1 })
    expect(receipt).toEqual({ claimed: 1, aborted: 1, deleted: 1, failed: 0 })
    expect(calls).toEqual([
      "abort:t/orphan-cleanup/u/upl_cleanup_multipart:mpu-upl_cleanup_multipart",
      "delete:t/orphan-cleanup/u/upl_cleanup_multipart",
    ])
  } finally {
    await db.close()
  }
})

test("retry backoff lets later rows progress and terminal failures require an explicit one-row reset", async () => {
  const db = await openDb()
  try {
    await expiredUpload(db, "upl_cleanup_first")
    await expiredUpload(db, "upl_cleanup_later")
    const firstPass = await processExpiredUploadsForWorker(workerEngine(db), store(async ({ objectRef }) => {
      if (objectRef.endsWith("upl_cleanup_first")) throw new Error("temporary provider failure")
    }), { limit: 2 })
    expect(firstPass).toEqual({ claimed: 2, aborted: 1, deleted: 1, failed: 1 })
    const rows = await db.query<{ readonly id: string; readonly status: string; readonly cleanup_next_attempt_at: string }>(
      "SELECT id, status, cleanup_next_attempt_at::text FROM upload_ledger WHERE id = ANY($1::text[]) ORDER BY id",
      [["upl_cleanup_first", "upl_cleanup_later"]],
    )
    expect(rows.rows[0]?.status).toBe("pending")
    expect(new Date(rows.rows[0]?.cleanup_next_attempt_at ?? 0).getTime()).toBeGreaterThan(Date.now())
    expect(rows.rows[1]?.status).toBe("aborted")

    await expiredUpload(db, "upl_cleanup_terminal")
    await db.query("UPDATE upload_ledger SET cleanup_attempts = 7 WHERE id = 'upl_cleanup_terminal'")
    const terminal = await processExpiredUploadsForWorker(workerEngine(db), store(async () => {
      throw new Error("persistent provider failure")
    }), { limit: 1 })
    expect(terminal).toEqual({ claimed: 1, aborted: 0, deleted: 0, failed: 1 })
    const terminalRow = await db.query<{ readonly cleanup_terminal_reason: string | null }>(
      "SELECT cleanup_terminal_reason FROM upload_ledger WHERE id = 'upl_cleanup_terminal'",
    )
    expect(terminalRow.rows[0]?.cleanup_terminal_reason).toBe("unknown")
    expect(await processExpiredUploadsForWorker(workerEngine(db), store(async () => undefined), { limit: 1 }))
      .toEqual({ claimed: 0, aborted: 0, deleted: 0, failed: 0 })
    expect(await retryTerminalUploadCleanup(db, {
      tenant: TENANT,
      principalId: PRINCIPAL,
      uploadId: "upl_cleanup_terminal",
    })).toBe(true)
    expect(await processExpiredUploadsForWorker(workerEngine(db), store(async () => undefined), { limit: 1 }))
      .toEqual({ claimed: 1, aborted: 1, deleted: 1, failed: 0 })
  } finally {
    await db.close()
  }
})

test("cleanup configuration is mandatory and bounded for cloud workers", () => {
  expect(() => resolveOrphanUploadCleanupConfig({})).toThrow(ORPHAN_UPLOAD_CLEANUP_INTERVAL_SECONDS_ENV)
  expect(() => resolveOrphanUploadCleanupConfig({
    [ORPHAN_UPLOAD_CLEANUP_INTERVAL_SECONDS_ENV]: "59",
    [ORPHAN_UPLOAD_CLEANUP_BATCH_SIZE_ENV]: "25",
  })).toThrow(ORPHAN_UPLOAD_CLEANUP_INTERVAL_SECONDS_ENV)
  expect(resolveOrphanUploadCleanupConfig({
    [ORPHAN_UPLOAD_CLEANUP_INTERVAL_SECONDS_ENV]: "300",
    [ORPHAN_UPLOAD_CLEANUP_BATCH_SIZE_ENV]: "25",
  })).toEqual({ intervalMs: 300_000, batchSize: 25 })
})
