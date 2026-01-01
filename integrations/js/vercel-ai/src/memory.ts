import type { LanguageModelMiddleware } from "ai";

import { MemoryCore, type MemoryOptions, NOTHING, type Recalled } from "./shared/memory-core.js";

type Params = Parameters<NonNullable<LanguageModelMiddleware["transformParams"]>>[0]["params"];
type Prompt = Params["prompt"];
type StreamResult = Awaited<ReturnType<NonNullable<LanguageModelMiddleware["wrapStream"]>>>;
type StreamPart = StreamResult["stream"] extends ReadableStream<infer P> ? P : never;

export type { MemoryOptions, MemoryStage } from "./shared/memory-core.js";

/** The middleware plus what you need to manage it. */
export type MirabaseMemoryMiddleware = LanguageModelMiddleware & {
  /** The conversation turns are stored under. */
  readonly sessionId: string;
  /** Waits until every turn handed over so far is stored: true, or false after `timeoutMs`. */
  flush(timeoutMs?: number): Promise<boolean>;
};

const RECALLED = Symbol("mirabase.recalled");

/** What one step (one call of the model) works with. */
interface StepState {
  /** The turn's user message. */
  readonly user: string;
  readonly recalled: Recalled;
  /** False when the read failed: nothing is kept for the steps that follow, so the next one reads again. */
  readonly keep: boolean;
  /** The tool calls already in the prompt after the user message: the earlier steps of this tool loop. */
  readonly toolCallIds: readonly string[];
}

/** The last user message of the prompt, and the ids of the tool calls the assistant made after it. */
function turnOf(prompt: Prompt): { readonly user: string; readonly toolCallIds: string[] } | undefined {
  for (let index = prompt.length - 1; index >= 0; index -= 1) {
    const message = prompt[index];
    if (message?.role !== "user") continue;
    const user = message.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n")
      .trim();
    const toolCallIds: string[] = [];
    for (const later of prompt.slice(index + 1)) {
      if (later.role !== "assistant") continue;
      for (const part of later.content) if (part.type === "tool-call") toolCallIds.push(part.toolCallId);
    }
    return { user, toolCallIds };
  }
  return undefined;
}

/** A step that ends the turn with an answer, not with tool calls for the next step or a failure. */
function endsTurn(finishReason: { readonly unified: string }): boolean {
  return finishReason.unified === "stop" || finishReason.unified === "length" || finishReason.unified === "other";
}

/** Tool calls of loops that never finished are forgotten once this many newer ones are kept. */
const TOOL_CALLS_KEPT = 512;

function withContext(prompt: Prompt, block: string): Prompt {
  // After the system messages already there, so their prefix stays cacheable.
  let at = 0;
  while (at < prompt.length && prompt[at]?.role === "system") at += 1;
  return [...prompt.slice(0, at), { role: "system", content: block }, ...prompt.slice(at)];
}

/**
 * Memory for any AI SDK model: before each call, the relevant Mirabase context is added as a system message;
 * after it, the user message and the reply are stored as a conversation turn, from which Mirabase distills memories.
 *
 * With tools, every step of one `generateText` or `streamText` call gets the context its first step read, and the
 * turn is stored once, by the step that answers. Nothing is reused beyond that call: every new call reads again,
 * also when it repeats a message, and a step whose read failed leaves nothing for the next one, which reads again.
 *
 * It never fails your call: context is skipped after `recallTimeoutMs`, and storing happens in the background
 * (`await memory.flush()` before a short-lived process exits). Give each end user their own Space
 * (`client: await mb.spaceFor(userId)`) so that nothing of one reaches another.
 *
 * @example
 * const memory = mirabaseMemory({ client: await mb.spaceFor("user-42"), sessionId: "chat-1" });
 * const model = wrapLanguageModel({ model: openai("gpt-5-mini"), middleware: memory });
 */
export function mirabaseMemory(options: MemoryOptions): MirabaseMemoryMiddleware {
  const core = new MemoryCore(options);
  // What recall found travels on the params object itself: the AI SDK hands the params transformParams returned to
  // wrapGenerate and wrapStream, and providers read only the fields they know.
  const stateOf = (params: Params): StepState | undefined => (params as Params & { [RECALLED]?: StepState })[RECALLED];

  // What ties the steps of one call together is the tool calls: a step that asks for tools is followed by a step
  // whose prompt carries those calls, by the ids the model gave them. So a step that ends in tool calls keeps what it
  // recalled under their ids, the step that carries them takes it from there, and the step that answers removes them.
  // A prompt without such a call (every new turn, a retry, a repeated question) always reads.: the
  // recall used to be kept for ten minutes under the user message's position and text, so one failed read left every
  // retry of that message without context, and a repeated question got the first, older context.
  const loops = new Map<string, Recalled>();
  const keepFor = (toolCallId: string, recalled: Recalled): void => {
    loops.delete(toolCallId);
    loops.set(toolCallId, recalled);
    for (const oldest of loops.keys()) {
      if (loops.size <= TOOL_CALLS_KEPT) break;
      loops.delete(oldest);
    }
  };
  const forget = (toolCallIds: readonly string[]): void => {
    for (const id of toolCallIds) loops.delete(id);
  };

  return {
    specificationVersion: "v4",
    sessionId: core.sessionId,
    flush: (timeoutMs) => core.flush(timeoutMs),

    async transformParams({ params }) {
      const turn = turnOf(params.prompt);
      if (turn === undefined) return params;
      let kept: Recalled | undefined;
      for (const id of turn.toolCallIds) kept ??= loops.get(id);
      const read = kept ?? (await core.read(turn.user, params.abortSignal));
      const recalled = read ?? NOTHING;
      const prompt = recalled.block === "" ? params.prompt : withContext(params.prompt, recalled.block);
      const state: StepState = { user: turn.user, recalled, keep: read !== undefined, toolCallIds: turn.toolCallIds };
      return Object.assign({ ...params, prompt }, { [RECALLED]: state });
    },

    // The turn is stored once, by the step that answers: a step that ends in tool calls has no answer yet.
    async wrapGenerate({ doGenerate, params }) {
      const result = await doGenerate();
      const state = stateOf(params);
      if (state === undefined) return result;
      const called = result.content.flatMap((part) => (part.type === "tool-call" && part.providerExecuted !== true ? [part.toolCallId] : []));
      if (called.length > 0) {
        if (state.keep) for (const id of called) keepFor(id, state.recalled);
      } else {
        forget(state.toolCallIds);
        if (endsTurn(result.finishReason)) {
          const reply = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
          core.retain(state.user, reply, state.recalled);
        }
      }
      return result;
    },

    async wrapStream({ doStream, params }) {
      const result = await doStream();
      const state = stateOf(params);
      if (state === undefined) return result;
      let reply = "";
      let answered = false;
      let called = false;
      const stream = result.stream.pipeThrough(
        new TransformStream<StreamPart, StreamPart>({
          transform(part, controller) {
            if (part.type === "text-delta") reply += part.delta;
            if (part.type === "tool-call" && part.providerExecuted !== true) {
              called = true;
              // Kept before the part is handed on: the next step starts once the caller has seen it.
              if (state.keep) keepFor(part.toolCallId, state.recalled);
            }
            if (part.type === "finish") answered = endsTurn(part.finishReason);
            controller.enqueue(part);
          },
          flush() {
            if (called) return;
            forget(state.toolCallIds);
            // A stream that was cut off stores nothing.
            if (answered) core.retain(state.user, reply, state.recalled);
          },
        }),
      );
      return { ...result, stream };
    },
  };
}
