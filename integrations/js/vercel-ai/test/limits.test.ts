/**
 * The request limits the integrations cut to (`shared/limits.ts`) are the specification's, in both languages, and
 * the cuts never split a character..
 */
import { readFileSync } from "node:fs";

import { expect, test } from "vitest";

import { retrievalLimits } from "../../../testing/spec.js";
import { firstCodePoints, lastCodePoints, REQUEST_LIMITS } from "../src/shared/limits.js";

test("the limits are the ones in the public specification", () => {
  expect(REQUEST_LIMITS).toEqual(retrievalLimits());
  expect(REQUEST_LIMITS).toEqual({ searchQueryChars: 1000, contextTaskChars: 1000, answerQuestionChars: 4000, answerHistoryTurns: 10, answerHistoryTurnChars: 4000 });
});

test("the Python integrations keep the same numbers", () => {
  const python = readFileSync(new URL("../../../python/_shared/_shared.py", import.meta.url), "utf8");
  const constant = (name: string) => Number(python.split("\n").find((line) => line.startsWith(`${name} = `))?.slice(name.length + 3));
  expect({
    searchQueryChars: constant("SEARCH_QUERY_MAX_CHARS"),
    contextTaskChars: constant("CONTEXT_TASK_MAX_CHARS"),
    answerQuestionChars: constant("ANSWER_QUESTION_MAX_CHARS"),
  }).toEqual({
    searchQueryChars: REQUEST_LIMITS.searchQueryChars,
    contextTaskChars: REQUEST_LIMITS.contextTaskChars,
    answerQuestionChars: REQUEST_LIMITS.answerQuestionChars,
  });
});

test("cuts count code points and never leave half of a surrogate pair", () => {
  const points = (text: string) => [...text].length;
  expect(lastCodePoints("abc", 5)).toBe("abc");
  expect(lastCodePoints("abcdef", 2)).toBe("ef");
  expect(firstCodePoints("abcdef", 2)).toBe("ab");
  const emoji = "😀".repeat(5000); // two UTF-16 units each
  for (const [cut, limit] of [[lastCodePoints(emoji, 4000), 4000], [firstCodePoints(emoji, 4000), 4000], [lastCodePoints(emoji, 1), 1], [firstCodePoints(emoji, 1), 1]] as const) {
    expect(points(cut)).toBe(limit);
    expect(cut).toBe("😀".repeat(limit));
  }
  // An odd offset would land between the two halves of a pair.
  const mixed = `a${"😀".repeat(3000)}b`;
  expect(lastCodePoints(mixed, 2001)).toBe(`${"😀".repeat(2000)}b`);
  expect(firstCodePoints(mixed, 2001)).toBe(`a${"😀".repeat(2000)}`);
  expect(lastCodePoints(`${"x".repeat(10)}${"😀".repeat(3)}`, 4)).toBe(`x${"😀".repeat(3)}`);
  // 2,000,000 characters are cut without splitting the whole text into an array.
  const started = performance.now();
  expect(points(lastCodePoints("字".repeat(2_000_000), 1000))).toBe(1000);
  expect(performance.now() - started).toBeLessThan(250);
});
