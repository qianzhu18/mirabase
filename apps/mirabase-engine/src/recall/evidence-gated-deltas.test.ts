import { expect, test } from "vitest"

import { createEvidenceGatedDeltas } from "./evidence-gated-deltas.js"

function deferred<T>(): { readonly promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void } {
  let resolve: (value: T) => void = () => undefined
  let reject: (error: unknown) => void = () => undefined
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test("emits buffered deltas only after a verification that started after them succeeds", async () => {
  const emitted: string[] = []
  const checks: Array<ReturnType<typeof deferred<boolean>>> = []
  const gate = createEvidenceGatedDeltas({
    emit: (text) => emitted.push(text),
    verify: () => {
      const check = deferred<boolean>()
      checks.push(check)
      return check.promise
    },
    onRevoked: () => undefined,
    intervalMs: 0,
  })

  gate.push("第一段")
  // A delta that arrives while a verification is in flight is not covered by it.
  gate.push("第二段")
  expect(emitted).toEqual([])
  checks[0]?.resolve(true)
  await checks[0]?.promise
  await Promise.resolve()
  expect(emitted).toEqual(["第一段"])

  await new Promise((resolve) => setTimeout(resolve, 0))
  checks[1]?.resolve(true)
  await gate.settle()
  expect(emitted).toEqual(["第一段", "第二段"])
})

test("drops the buffer and stops the model once evidence is revoked", async () => {
  const emitted: string[] = []
  let revokedCalls = 0
  const gate = createEvidenceGatedDeltas({
    emit: (text) => emitted.push(text),
    verify: () => Promise.resolve(false),
    onRevoked: () => {
      revokedCalls += 1
    },
    intervalMs: 0,
  })

  gate.push("撤权之后生成的私密正文")
  await gate.settle()
  gate.push("还在生成")
  gate.flush()

  expect(gate.revoked).toBe(true)
  expect(revokedCalls).toBe(1)
  expect(emitted).toEqual([])
})

test("a failing verification never releases text; the caller's final check decides", async () => {
  const emitted: string[] = []
  const gate = createEvidenceGatedDeltas({
    emit: (text) => emitted.push(text),
    verify: () => Promise.reject(new Error("db down")),
    onRevoked: () => undefined,
    intervalMs: 0,
  })

  gate.push("草稿")
  await gate.settle()
  expect(emitted).toEqual([])
  expect(gate.revoked).toBe(false)
  gate.flush()
  expect(emitted).toEqual(["草稿"])
})
