import { test } from "node:test"
import assert from "node:assert/strict"

test("compiled package works without a host environment or app dependencies", async () => {
  const api = await import("@mirabase/retrieval-policy")
  assert.deepEqual(Object.keys(api).sort(), ["createRecallStageTimings", "resolveCandidatesPerBranch", "resolveRecallPolicy"])
  assert.equal(api.resolveRecallPolicy({ profile: "memory" }, {}).rerankMinScore, null)
  for (const path of ["src/domain/funnel.ts", "dist/domain/plan.js", "package.json"]) {
    await assert.rejects(import(`@mirabase/retrieval-policy/${path}`), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" })
  }
})
