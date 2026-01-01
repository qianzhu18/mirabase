import { expect, test } from "vitest"

import { attributeRevisionEdges, conflatesAttributes, type AttributeClaim } from "./attribute-revision.js"

const claim = (id: string, value: string, time: number, arrival = time): AttributeClaim => ({
  id, subject: "user", predicate: "lives_in", value, label: value, category: "", time, observed: time, arrival, lane: "",
})

const edges = (timeline: readonly AttributeClaim[]): readonly string[] =>
  attributeRevisionEdges(timeline).map(({ subject, object }) => `${subject.id}>${object.id}`)

test("an edge exists only when the value changes and points from the new value to the old", () => {
  expect(edges([claim("a", "paris", 1), claim("b", "berlin", 2)])).toEqual(["b>a"])
})

test("a chain links only values that still stand, not every pair", () => {
  expect(edges([claim("a", "paris", 1), claim("b", "berlin", 2), claim("c", "rome", 3)])).toEqual(["b>a", "c>b"])
})

test("A to B to A: returning to an old value is a new claim and forms no cycle", () => {
  expect(edges([claim("a1", "paris", 1), claim("b", "berlin", 2), claim("a2", "paris", 3)])).toEqual(["b>a1", "a2>b"])
})

test("restatements of one value do not supersede each other and are superseded together", () => {
  expect(edges([claim("b1", "berlin", 1), claim("b2", "berlin", 2), claim("r", "rome", 3)])).toEqual(["r>b1", "r>b2"])
})

test("two values at the same instant in one batch are not linked to each other but supersede earlier values and are superseded by later ones", () => {
  const batch = [claim("a", "paris", 2, 2), claim("b", "berlin", 2, 2)]
  expect(edges(batch)).toEqual([])
  expect(edges([claim("z", "oslo", 1), ...batch])).toEqual(["a>z", "b>z"])
  expect(edges([...batch, claim("c", "rome", 3)])).toEqual(["c>a", "c>b"])
})

test("at the same instant the later arrival is newer", () => {
  expect(edges([claim("a", "paris", 1, 1), claim("b", "berlin", 1, 2)])).toEqual(["b>a"])
})

test("two different values at the same instant mean the group mixes attributes", () => {
  // A regular price of 1299 and an early-bird price of 1199 stated in one sentence.
  const prices = [claim("official", "1299", 1, 1), claim("early", "1199", 1, 1), claim("official2", "1199", 3, 3), claim("early2", "1099", 3, 3)]
  expect(conflatesAttributes(prices)).toBe(true)
  expect(conflatesAttributes([claim("a", "paris", 1), claim("b", "berlin", 2)])).toBe(false)
  // Restating a value is not mixing: both claims say berlin at the same instant.
  expect(conflatesAttributes([claim("b1", "berlin", 1, 1), claim("b2", "berlin", 1, 1)])).toBe(false)
})
