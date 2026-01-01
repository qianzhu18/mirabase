import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, test } from "vitest"

import { createEngine } from "../engine.js"
import { AUTO_DISTILL_ENV, autoDistillEnabled } from "./auto-distill-switch.js"

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test("the switch's environment variable is MIRABASE_AUTO_DISTILL", () => {
  expect(AUTO_DISTILL_ENV).toBe("MIRABASE_AUTO_DISTILL")
})

test("an unset or empty value defaults to on", () => {
  expect(autoDistillEnabled({})).toBe(true)
  expect(autoDistillEnabled({ MIRABASE_AUTO_DISTILL: "" })).toBe(true)
  expect(autoDistillEnabled({ MIRABASE_AUTO_DISTILL: "   " })).toBe(true)
})

test("accepts only explicit on and off values, ignoring case and surrounding whitespace", () => {
  for (const value of ["on", "1", "true", "yes", "TRUE", " On "]) {
    expect(autoDistillEnabled({ MIRABASE_AUTO_DISTILL: value })).toBe(true)
  }
  for (const value of ["off", "0", "false", "no", "OFF", " False "]) {
    expect(autoDistillEnabled({ MIRABASE_AUTO_DISTILL: value })).toBe(false)
  }
})

test("rejects a misspelled or unknown value with an error naming the variable and the allowed values", () => {
  for (const value of ["of", "disable", "disabled", "flase", "2", "none"]) {
    expect(() => autoDistillEnabled({ MIRABASE_AUTO_DISTILL: value })).toThrow(
      new RegExp(`MIRABASE_AUTO_DISTILL=${value} .*on / off`, "u"),
    )
  }
})

test("createEngine fails at startup before opening the database", async () => {
  const l0Dir = mkdtempSync(join(tmpdir(), "auto-distill-switch-"))
  dirs.push(l0Dir)
  await expect(createEngine({ l0Dir, env: { MIRABASE_AUTO_DISTILL: "disable" } })).rejects.toThrow(
    /MIRABASE_AUTO_DISTILL=disable/u,
  )
})
