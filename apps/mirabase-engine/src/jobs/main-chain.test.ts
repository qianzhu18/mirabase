import { expect, test } from "vitest"
import { JOB_STAGES } from "./types.js"
import { isMainChainStage, MAIN_CHAIN_STAGES, STAGE_ENTRY_STATUS } from "./main-chain.js"

test("only main-chain stages move the version status back, not side stages or delete jobs", () => {
  expect(JOB_STAGES.filter(isMainChainStage)).toEqual(["parse", "index", "publish"])
  expect(MAIN_CHAIN_STAGES).toEqual(["parse", "index", "publish"])
  expect(isMainChainStage("unknown")).toBe(false)
  expect(STAGE_ENTRY_STATUS).toEqual({ parse: "accepted", index: "processing", publish: "indexed" })
})
