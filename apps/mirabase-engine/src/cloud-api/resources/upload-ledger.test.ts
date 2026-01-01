import { expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { openDb } from "../../db/db.js"
import { PrincipalIdSchema, TenantIdSchema } from "../../access/auth/model.js"
import {
  attachSignedObject,
  insertPendingUpload,
  listExpiredPendingUploads,
  markUploadAborted,
  readUpload,
  type PendingUploadInput,
} from "./upload-ledger.js"

const TENANT = TenantIdSchema.parse("tenant-acme")
const PRINCIPAL = PrincipalIdSchema.parse("principal-alice")
const CHECKSUM = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="

test("multipart URLs and replacements cannot shorten or extend the fixed session deadline", async () => {
  const db = await openDb()
  try {
    const input = { ...pendingInput("upl_resume", "key-resume"), transferMode: "multipart" as const }
    const { record } = await insertPendingUpload(db, input)
    expect(record.expiresAt.getTime() - Date.now()).toBeGreaterThan(3 * 60 * 60 * 1000)
    const first = await attachSignedObject(db, { ...input, objectRef: "t/acme/u/session-1", multipartUploadId: "session-1", previousMultipartUploadId: null, expiresAt: new Date(Date.now() + 600_000) })
    expect(first?.expiresAt).toEqual(record.expiresAt)
    const second = await attachSignedObject(db, { ...input, objectRef: "t/acme/u/session-2", multipartUploadId: "session-2", previousMultipartUploadId: "session-1", expiresAt: new Date(Date.now() + 900_000) })
    expect(second?.expiresAt).toEqual(record.expiresAt)
    expect((await readUpload(db, input))?.multipartUploadId).toBe("session-2")
  } finally { await db.close() }
})

function pendingInput(uploadId: string, idempotencyKey: string): PendingUploadInput {
  return {
    uploadId,
    tenant: TENANT,
    principalId: PRINCIPAL,
    spaceId: "lib_primary",
    operation: "create",
    sourceType: "pdf",
    title: "架构说明",
    fileName: "architecture.pdf",
    mediaType: "application/pdf",
    contentLength: 42,
    checksumSha256: CHECKSUM,
    targetEntryId: undefined,
    targetBaseVersionId: undefined,
    correctionReason: undefined,
    idempotencyKey,
    transferMode: "single",
  }
}

async function sign(db: Db, uploadId: string, expiresAt: Date): Promise<void> {
  const attached = await attachSignedObject(db, {
    tenant: TENANT,
    principalId: PRINCIPAL,
    uploadId,
    objectRef: `t/acme/u/${uploadId}`,
    expiresAt,
  })
  expect(attached?.objectRef).toBe(`t/acme/u/${uploadId}`)
}

test("orphan reclaim lists only signed pending uploads that have expired", async () => {
  // Given: three uploads: expired and signed, unexpired and signed, expired but never signed.
  const db = await openDb()
  try {
    const past = new Date(Date.now() - 60_000)
    const future = new Date(Date.now() + 600_000)
    await db.transaction(async (tx) => {
      await insertPendingUpload(tx, pendingInput("upl_expired", "key-expired"))
      await insertPendingUpload(tx, pendingInput("upl_fresh", "key-fresh"))
      await insertPendingUpload(tx, pendingInput("upl_unsigned", "key-unsigned"))
    })
    await sign(db, "upl_expired", past)
    await sign(db, "upl_fresh", future)

    // When: reclaim candidates are listed at the current time.
    const candidates = await listExpiredPendingUploads(db, { now: new Date(), limit: 10 })

    // Then: only the expired signed one. An unsigned row has no bytes in the object store, so asking the store to
    // delete it would be a wasted round trip; the ledger reclaims it itself.
    expect(candidates.map((candidate) => candidate.objectRef)).toEqual(["t/acme/u/upl_expired"])
    expect(candidates[0]).toMatchObject({ tenantId: TENANT, principalId: PRINCIPAL })
  } finally {
    await db.close()
  }
})

test("an upload marked aborted is no longer a reclaim candidate", async () => {
  // Given: an expired, signed pending upload.
  const db = await openDb()
  try {
    await db.transaction((tx) => insertPendingUpload(tx, pendingInput("upl_gone", "key-gone")))
    await sign(db, "upl_gone", new Date(Date.now() - 60_000))

    // When: the reclaim marks it aborted and candidates are listed again.
    const aborted = await markUploadAborted(db, {
      tenant: TENANT,
      principalId: PRINCIPAL,
      uploadId: "upl_gone",
    }, { objectRef: "t/acme/u/upl_gone", multipartUploadId: undefined })
    const candidates = await listExpiredPendingUploads(db, { now: new Date(), limit: 10 })

    // Then: a terminal row is not sent for deletion of the same object again.
    expect(aborted?.status).toBe("aborted")
    expect(candidates).toEqual([])
  } finally {
    await db.close()
  }
})

test("concurrent inserts with the same key write one ledger row and the second gets the existing one", async () => {
  // Given: an idempotency key that is already used.
  const db = await openDb()
  try {
    const first = await db.transaction((tx) => insertPendingUpload(tx, pendingInput("upl_a", "same-key")))

    // When: inserting again with a new upload_id and the same idempotency key.
    const second = await db.transaction((tx) => insertPendingUpload(tx, pendingInput("upl_b", "same-key")))

    // Then: the database decides: the second insert creates nothing and reads back the first row.
    expect(first.created).toBe(true)
    expect(second.created).toBe(false)
    expect(second.record.uploadId).toBe("upl_a")
    const rows = await db.query<{ readonly count: number }>(
      "SELECT count(*)::int AS count FROM upload_ledger",
    )
    expect(rows.rows[0]?.count).toBe(1)
  } finally {
    await db.close()
  }
})

test("an expired single-upload link can renew the same pending ledger", async () => {
  const db = await openDb()
  try {
    await insertPendingUpload(db, pendingInput("upl_renew", "key-renew"))
    await sign(db, "upl_renew", new Date(Date.now() - 60_000))
    const expiresAt = new Date(Date.now() + 600_000)
    const renewed = await attachSignedObject(db, {
      tenant: TENANT, principalId: PRINCIPAL, uploadId: "upl_renew", objectRef: "t/acme/u/upl_renew", expiresAt,
    })
    expect(renewed).toMatchObject({ uploadId: "upl_renew", status: "pending", idempotencyKey: "key-renew", expiresAt })
    expect(await listExpiredPendingUploads(db, { now: new Date(), limit: 10 })).toEqual([])
  } finally { await db.close() }
})

test.each(["active-claim", "expired-claim", "terminal-cleanup", "aborted"] as const)("single-upload renewal cannot revive %s cleanup state", async (state) => {
  const db = await openDb()
  try {
    await insertPendingUpload(db, pendingInput("upl_claimed", "key-claimed"))
    await sign(db, "upl_claimed", new Date(Date.now() - 60_000))
    if (state === "aborted") {
      await markUploadAborted(db, { tenant: TENANT, principalId: PRINCIPAL, uploadId: "upl_claimed" }, {
        objectRef: "t/acme/u/upl_claimed", multipartUploadId: undefined,
      })
    } else if (state === "terminal-cleanup") {
      await db.query(`UPDATE upload_ledger SET cleanup_terminal_at = clock_timestamp(),
        cleanup_terminal_reason = 'upload_invalid' WHERE id = 'upl_claimed'`)
    } else {
      await db.query(`UPDATE upload_ledger SET cleanup_claim_token = 'worker-claim',
        cleanup_claim_expires_at = clock_timestamp() + $1::interval WHERE id = 'upl_claimed'`,
      [state === "active-claim" ? "5 minutes" : "-5 minutes"])
    }
    expect(await attachSignedObject(db, {
      tenant: TENANT, principalId: PRINCIPAL, uploadId: "upl_claimed", objectRef: "t/acme/u/upl_claimed",
      expiresAt: new Date(Date.now() + 600_000),
    })).toBeUndefined()
  } finally { await db.close() }
})

test("renewal does not change the multipart expiry fence", async () => {
  const db = await openDb()
  try {
    await insertPendingUpload(db, { ...pendingInput("upl_multipart", "key-multipart"), transferMode: "multipart" })
    await attachSignedObject(db, {
      tenant: TENANT, principalId: PRINCIPAL, uploadId: "upl_multipart", objectRef: "multipart-first",
      multipartUploadId: "session-first", previousMultipartUploadId: null, expiresAt: new Date(Date.now() - 60_000),
    })
    // Part URL expiry no longer expires the four-hour multipart session.
    // Exercise the session fence by expiring the persisted session itself.
    await db.query("UPDATE upload_ledger SET expires_at = clock_timestamp() - interval '1 minute' WHERE id = 'upl_multipart'")
    expect(await attachSignedObject(db, {
      tenant: TENANT, principalId: PRINCIPAL, uploadId: "upl_multipart", objectRef: "multipart-second",
      multipartUploadId: "session-second", previousMultipartUploadId: "session-first", expiresAt: new Date(Date.now() + 600_000),
    })).toBeUndefined()
  } finally { await db.close() }
})
