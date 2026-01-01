/**
 * Request limits read from the public specification (`schema/developer/*.tsp`), for tests that check what an
 * integration sends against what the service takes. The specification is the contract: the engine's own request
 * schemas are tested against it in the core workspace.
 */
import { readFileSync } from "node:fs";

const source = (file: string): string => readFileSync(new URL(`../../schema/developer/${file}`, import.meta.url), "utf8");

/** The number in `@<decorator>(n)` on `property` of `model`. Throws when the specification has no such decorator. */
export function specLimit(file: string, model: string, property: string, decorator: "maxLength" | "maxItems"): number {
  const text = source(file);
  const start = text.indexOf(`  model ${model} {`);
  const end = text.indexOf("\n  }", start);
  if (start < 0 || end < 0) throw new Error(`${file}: no model ${model}`);
  // Properties are separated by blank lines; a property's decorators are on the lines above it.
  const block = text
    .slice(start, end)
    .split("\n\n")
    .find((part) => part.split("\n").some((line) => line.trim().startsWith(`${property}:`) || line.trim().startsWith(`${property}?:`)));
  const found = block?.split("\n").find((line) => line.trim().startsWith(`@${decorator}(`));
  const value = Number(found?.trim().slice(decorator.length + 2, -1));
  if (!Number.isInteger(value)) throw new Error(`${file}: ${model}.${property} has no @${decorator}`);
  return value;
}

/** What `POST /v2/retrieval/answer`, `context` and `search` take, from the specification. */
export const retrievalLimits = () => ({
  searchQueryChars: specLimit("retrieval.tsp", "DevSearchRequest", "query", "maxLength"),
  contextTaskChars: specLimit("retrieval.tsp", "DevContextRequest", "task", "maxLength"),
  answerQuestionChars: specLimit("retrieval.tsp", "DevAnswerRequest", "question", "maxLength"),
  answerHistoryTurns: specLimit("retrieval.tsp", "DevAnswerRequest", "history", "maxItems"),
  answerHistoryTurnChars: specLimit("retrieval.tsp", "DevAnswerTurn", "content", "maxLength"),
});

const codePoints = (text: string): number => [...text].length;

/**
 * Why the service would refuse this body of `POST /v2/retrieval/answer` for its question or history (422
 * `validation_error`), or `undefined` when it would not. The service trims a string before it checks that it is not
 * empty, and counts Unicode code points.
 */
export function answerRequestProblem(body: Record<string, unknown>): string | undefined {
  const limits = retrievalLimits();
  // Half of a surrogate pair: what a cut in the middle of a character leaves behind.
  const wellFormed = (text: string) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);
  const question = body["question"];
  if (typeof question !== "string" || question.trim() === "") return "question: Must not be empty";
  if (codePoints(question) > limits.answerQuestionChars) return `question: more than ${limits.answerQuestionChars} code points`;
  if (!wellFormed(question)) return "question: a lone surrogate";
  const history = body["history"];
  if (history === undefined) return undefined;
  if (!Array.isArray(history)) return "history: not a list";
  if (history.length > limits.answerHistoryTurns) return `history: more than ${limits.answerHistoryTurns} items`;
  for (const [index, turn] of (history as { role?: unknown; content?: unknown }[]).entries()) {
    if (turn.role !== "user" && turn.role !== "assistant") return `history.${index}.role`;
    if (typeof turn.content !== "string" || turn.content.trim() === "") return `history.${index}.content: Must not be empty`;
    if (codePoints(turn.content) > limits.answerHistoryTurnChars) return `history.${index}.content: more than ${limits.answerHistoryTurnChars} code points`;
    if (!wellFormed(turn.content)) return `history.${index}.content: a lone surrogate`;
  }
  return undefined;
}
