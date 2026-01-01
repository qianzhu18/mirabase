import { expect, test } from "vitest"

import { applyEdits, decodeEditableText, type FileEdit } from "./file-edits.js"

const edit = (old_text: string, new_text: string, replace_all = false): FileEdit => ({ old_text, new_text, replace_all })

test("edits apply in order and each sees the result of the previous one", () => {
  expect(applyEdits("alpha beta", [edit("alpha", "gamma"), edit("gamma beta", "done")], 100)).toBe("done")
})

test("a $ in new_text is literal", () => {
  expect(applyEdits("cost", [edit("cost", "$& $1 $$")], 100)).toBe("$& $1 $$")
})

test("no match and multiple matches have distinct error codes that name the edit index", () => {
  expect(() => applyEdits("aa", [edit("a", "b", true), edit("x", "y")], 100)).toThrowError(expect.objectContaining({
    code: "edit_no_match", status: 422, field: "edits[1].old_text",
  }))
  expect(() => applyEdits("aa", [edit("a", "b")], 100)).toThrowError(expect.objectContaining({
    code: "edit_ambiguous", status: 422, field: "edits[0].old_text",
  }))
})

test("replace_all replaces every match and checks the resulting size before building the string", () => {
  expect(applyEdits("a-a-a", [edit("a", "bb", true)], 100)).toBe("bb-bb-bb")
  const huge = "x".repeat(1_000_000)
  expect(() => applyEdits(huge, [edit("x", "y".repeat(1_000_000), true)], 2_000_000)).toThrowError(expect.objectContaining({
    code: "payload_too_large", status: 413,
  }))
})

test("text is detected by bytes: invalid UTF-8 and NUL are not text, and a BOM is kept", () => {
  expect(decodeEditableText(new Uint8Array([0xff, 0xfe, 0x41]))).toBeUndefined()
  expect(decodeEditableText(new Uint8Array([0x41, 0x00, 0x42]))).toBeUndefined()
  expect(decodeEditableText(new Uint8Array([0xef, 0xbb, 0xbf, 0x41]))).toBe("﻿A")
})
