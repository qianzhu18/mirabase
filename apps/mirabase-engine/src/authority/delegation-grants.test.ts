import { expect, test } from "vitest"
import { assertUsableEntryDelegation, type EntryDelegation } from "./delegation-grants.js"

const grant: EntryDelegation = { grant_id: "rss", purpose: "rss", actions: ["entries.create"],
  space_ids: ["space"], expires_at: null, revoked_at: null,
  created_at: "2026-11-02T00:00:00Z", updated_at: "2026-11-02T00:00:00Z" }

test("an active entries.create grant is usable", () => {
  expect(() => assertUsableEntryDelegation(grant, false)).not.toThrow()
})

test.each([
  { value: undefined, expired: false, code: "delegation_missing" },
  { value: { ...grant, revoked_at: "2026-11-02T00:00:01Z" }, expired: false, code: "delegation_revoked" },
  { value: grant, expired: true, code: "delegation_scope" },
  { value: { ...grant, actions: [] }, expired: false, code: "delegation_scope" },
])("authorization refuses $code", ({ value, expired, code }) => {
  expect(() => assertUsableEntryDelegation(value, expired)).toThrow(expect.objectContaining({ code, status: 403 }))
})
