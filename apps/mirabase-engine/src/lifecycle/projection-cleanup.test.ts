import { expect, test, vi } from "vitest"

import type { Engine } from "../engine.js"
import { purgeEntryProjections } from "./projection-cleanup.js"

// Unit coverage without a database: the outbox write is stubbed and both external indexes are recording fakes.
vi.mock("../search-projection/outbox.js", () => ({
  recordProjectionDelete: vi.fn(async () => ({ projectionVersion: 7 })),
}))

type Store = {
  readonly apply: ReturnType<typeof vi.fn>
  readonly listPoints: ReturnType<typeof vi.fn>
  readonly clear: ReturnType<typeof vi.fn>
  readonly hasEntryPoints: ReturnType<typeof vi.fn>
}

function store(residue: boolean): Store {
  return {
    apply: vi.fn(async () => ({ kind: "applied", currentProjectionVersion: 7 })),
    listPoints: vi.fn(async () => {
      throw new Error("单条 purge 不该把整个租户的点拉一遍")
    }),
    clear: vi.fn(async () => undefined),
    hasEntryPoints: vi.fn(async () => residue),
  }
}

function engineWith(search: Store, centroid: Store): Engine {
  return {
    searchIndex: search,
    entryCentroidIndex: centroid,
    db: { transaction: async (work: (tx: unknown) => Promise<unknown>) => work({}) },
  } as unknown as Engine
}

test("the residue proof of a single purge queries only that entry, not the whole tenant", async () => {
  const search = store(false)
  const centroid = store(false)

  await purgeEntryProjections(engineWith(search, centroid), "tenant-a", "ent_1")

  expect(search.listPoints).not.toHaveBeenCalled()
  expect(centroid.listPoints).not.toHaveBeenCalled()
  expect(search.hasEntryPoints).toHaveBeenCalledWith("tenant-a", "ent_1")
  expect(centroid.hasEntryPoints).toHaveBeenCalledWith("tenant-a", "ent_1")
})

test("points remaining for the entry after deletion report projection_residue as retryable", async () => {
  const failure = await purgeEntryProjections(engineWith(store(false), store(true)), "tenant-a", "ent_1")
    .catch((error: unknown) => error)

  expect(failure).toMatchObject({ code: "projection_residue", status: 503, retryable: true })
})
