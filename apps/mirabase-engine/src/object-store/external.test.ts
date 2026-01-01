import { expect, test } from "vitest"

import { asExternalObjectStore, createMemoryObjectStore } from "./index.js"

test("forwards the read limit to the object store so an oversized original is rejected with 413 before download", async () => {
  const store = createMemoryObjectStore()
  const objectRef = await store.putObject({
    tenantId: "tenant-acme" as never,
    objectId: "cap_budget",
    body: new Uint8Array(64),
    mediaType: "application/octet-stream",
  })
  const external = asExternalObjectStore(store)
  if (external === undefined) throw new Error("memory store must be available")

  await expect(external.readObject({ tenantId: "tenant-acme", objectRef, maxBytes: 16 }))
    .rejects.toMatchObject({ status: 413 })
  await expect(external.readObject({ tenantId: "tenant-acme", objectRef, maxBytes: 64 }))
    .resolves.toHaveLength(64)
})
