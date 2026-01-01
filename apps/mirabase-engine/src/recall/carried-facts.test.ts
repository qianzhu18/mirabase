import { expect, test } from "vitest"

import { currentValuesFirst } from "./carried-facts.js"

type Hit = { readonly id: string; readonly memory?: { readonly id: string; readonly replaced_by?: { readonly id: string } } }
const ids = (hits: readonly Hit[]): readonly string[] => hits.map((hit) => hit.id)

test("the current value moves ahead of the old value it replaced, which follows it, and other hits stay in place", () => {
  const hits: readonly Hit[] = [
    { id: "note" },
    { id: "shanghai", memory: { id: "m-shanghai", replaced_by: { id: "m-hangzhou" } } },
    { id: "other", memory: { id: "m-other" } },
    { id: "hangzhou", memory: { id: "m-hangzhou" } },
    { id: "tail" },
  ]
  expect(ids(currentValuesFirst(hits))).toEqual(["note", "hangzhou", "shanghai", "other", "tail"])
})

test("when several old values point to one current value, it goes before the earliest of them", () => {
  const hits: readonly Hit[] = [
    { id: "old-1", memory: { id: "m-1", replaced_by: { id: "m-3" } } },
    { id: "old-2", memory: { id: "m-2", replaced_by: { id: "m-3" } } },
    { id: "current", memory: { id: "m-3" } },
  ]
  expect(ids(currentValuesFirst(hits))).toEqual(["current", "old-1", "old-2"])
})

test("order is unchanged when the current value is already ahead, is not on the page, or hits carry no memory", () => {
  const already: readonly Hit[] = [{ id: "current", memory: { id: "m-2" } }, { id: "old", memory: { id: "m-1", replaced_by: { id: "m-2" } } }]
  expect(ids(currentValuesFirst(already))).toEqual(["current", "old"])
  const absent: readonly Hit[] = [{ id: "old", memory: { id: "m-1", replaced_by: { id: "m-9" } } }, { id: "x" }]
  expect(ids(currentValuesFirst(absent))).toEqual(["old", "x"])
  const plain: readonly Hit[] = [{ id: "a" }, { id: "b" }]
  expect(ids(currentValuesFirst(plain))).toEqual(["a", "b"])
})
