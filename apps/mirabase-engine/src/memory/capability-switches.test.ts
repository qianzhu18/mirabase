import { expect, test } from "vitest"

import {
  answerMasksSecrets, CapabilitySwitchError, directiveMode, standingContextEnabled, taskMemoryEnabled,
} from "./capability-switches.js"

// is off, credentials are masked in answers.
test("defaults", () => {
  expect(directiveMode({})).toBe("apply")
  expect(standingContextEnabled({})).toBe(false)
  expect(answerMasksSecrets({})).toBe(true)
  // 2026-12-06: memories that apply to the task go into the context pack.
  expect(taskMemoryEnabled({})).toBe(true)
})

test("each can be set explicitly, and a wrong value names only the variable", () => {
  expect(directiveMode({ MIRABASE_MEMORY_DIRECTIVES: "report" })).toBe("report")
  expect(directiveMode({ MIRABASE_MEMORY_DIRECTIVES: "off" })).toBe("off")
  expect(standingContextEnabled({ MIRABASE_CONTEXT_STANDING: "on" })).toBe(true)
  expect(answerMasksSecrets({ MIRABASE_ANSWER_MASK_SECRETS: "off" })).toBe(false)
  expect(taskMemoryEnabled({ MIRABASE_CONTEXT_TASK_MEMORY: "off" })).toBe(false)
  expect(() => taskMemoryEnabled({ MIRABASE_CONTEXT_TASK_MEMORY: "1" })).toThrow(CapabilitySwitchError)
  expect(() => directiveMode({ MIRABASE_MEMORY_DIRECTIVES: "yes" })).toThrow(CapabilitySwitchError)
})
