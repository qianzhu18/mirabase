import { afterEach, beforeEach, expect, test } from "vitest"

import { currentRequestAttribution } from "../observability/provider-calls.js"
import { createApiKeyFixture, type ApiKeyFixture } from "./api-key-test-support.js"
import { dreamingFixtureOptions, openDreamWorld, runDreams, startDream, TREE_SPACE, writeAndDistill, type DreamWorld } from "./dreams-test-support.js"

// started the run, like the other background work a request starts. Before the fix the runner opened no attribution slot.

let fixture: ApiKeyFixture
let world: DreamWorld

beforeEach(async () => {
  fixture = await createApiKeyFixture(dreamingFixtureOptions())
  world = await openDreamWorld(fixture)
})

afterEach(async () => {
  await fixture.close()
})

test("every chunk of a dream run runs in the starting key's attribution slot", async () => {
  await writeAndDistill(world, "/notes/a.md", "周六上午我把旧机房的备份磁带搬去了北郊仓库", "下周一要核对恢复手册的第三步")
  const runId = await startDream(world, world.admin.token)
  const seen: { readonly apiKeyId?: string | undefined; readonly spaceId?: string | undefined }[] = []
  await runDreams(world, {
    afterChunk: ({ runId: id }) => {
      if (id === runId) {
        const slot = currentRequestAttribution()
        seen.push({ apiKeyId: slot.apiKeyId, spaceId: slot.spaceId })
      }
    },
  })
  expect(seen.length).toBeGreaterThan(0)
  expect(seen.every((slot) => slot.apiKeyId === world.admin.id && slot.spaceId === TREE_SPACE)).toBe(true)
})
