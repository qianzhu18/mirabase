import { afterEach, expect, test, vi } from "vitest"

import type { Db } from "@mirabase/database"
import { QdrantEntryCentroidStore } from "./centroid-store.js"
import { QdrantProjectionStore } from "./projection-store.js"
import { createQdrantTransport } from "./transport.js"

// Real transport with a stubbed fetch. Pins the wire format of the residue probe for one entry: a single exact count
// filtered by (tenant, entry), with no paging and no payload.

const NO_PG = {} as Db

type Sent = { readonly url: string; readonly body: unknown }

function stubFetch(status: number, body: unknown): Sent[] {
  const sent: Sent[] = []
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    sent.push({ url, body: JSON.parse(String(init.body)) })
    return Promise.resolve(new Response(JSON.stringify(body), { status }))
  })
  return sent
}

function stores() {
  const transport = createQdrantTransport({ baseUrl: "http://127.0.0.1:6333", apiKey: undefined })
  return [
    new QdrantProjectionStore({ transport, collection: "chunks", db: NO_PG }),
    new QdrantEntryCentroidStore({ transport, collection: "centroids", db: NO_PG }),
  ] as const
}

afterEach(() => {
  vi.unstubAllGlobals()
})

test.each([0, 1])("hasEntryPoints sends one exact count filtered by tenant and entry (store %i)", async (index) => {
  const sent = stubFetch(200, { result: { count: 0 } })

  await expect(stores()[index]!.hasEntryPoints("tenant-a", "ent_1")).resolves.toBe(false)

  expect(sent).toHaveLength(1)
  expect(sent[0]!.url).toMatch(/\/collections\/(chunks|centroids)\/points\/count$/)
  expect(sent[0]!.body).toEqual({
    filter: {
      must: [
        { key: "tenant", match: { value: "tenant-a" } },
        { key: "entry_id", match: { value: "ent_1" } },
      ],
    },
    exact: true,
  })
})

test.each([0, 1])("returns true when points remain (store %i)", async (index) => {
  stubFetch(200, { result: { count: 3 } })
  await expect(stores()[index]!.hasEntryPoints("tenant-a", "ent_1")).resolves.toBe(true)
})

test.each([0, 1])("a missing collection means no points and does not throw (store %i)", async (index) => {
  stubFetch(404, { status: { error: "Not found: Collection doesn't exist" } })
  await expect(stores()[index]!.hasEntryPoints("tenant-a", "ent_1")).resolves.toBe(false)
})
