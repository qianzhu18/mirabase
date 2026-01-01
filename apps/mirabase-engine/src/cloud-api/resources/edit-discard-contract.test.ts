import { expect, test } from "vitest"
import { ProcessingStatusSchema } from "../../contracts/job-contract.js"
import { VersionSchema, versionProcessingStatus, versionStatusesFor } from "../../contracts/entry-contract.js"

test("version history treats a discard as final and does not fall back to accepted", () => {
  expect(versionProcessingStatus("discarded")).toBe("discarded")
  expect(ProcessingStatusSchema.safeParse("discarded").success).toBe(true)
  expect(VersionSchema.shape.processing_status.safeParse("discarded").success).toBe(true)
  const status = ProcessingStatusSchema.parse("discarded")
  expect(versionStatusesFor(status)).toEqual(["discarded"])
})
