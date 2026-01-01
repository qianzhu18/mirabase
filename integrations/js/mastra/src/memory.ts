import type { MastraDBMessage } from "@mastra/core/agent";
import type { ProcessInputArgs, ProcessOutputResultArgs, Processor } from "@mastra/core/processors";

import { MemoryCore, type MemoryOptions, type Recalled } from "./shared/memory-core.js";

export type { MemoryOptions, MemoryStage } from "./shared/memory-core.js";

function textOf(message: MastraDBMessage): string {
  const parts = message.content.parts
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n")
    .trim();
  if (parts !== "") return parts;
  return typeof message.content.content === "string" ? message.content.content.trim() : "";
}

interface TurnState {
  readonly user: string;
  readonly recalled: Recalled;
}

const STATE = "mirabase";

/**
 * Mirabase memory for a Mastra agent, as a processor: on input it adds the relevant Mirabase context as a system
 * message; on output it stores the user message and the reply as a conversation turn, from which Mirabase
 * distills memories. Use the same instance as an input and an output processor.
 *
 * It never fails the agent's call: context is skipped after `recallTimeoutMs`, and storing happens in the
 * background (`await memory.flush()` before a short-lived process exits).
 *
 * @example
 * const memory = new MirabaseMemoryProcessor({ client: await mb.spaceFor("user-42"), sessionId: "chat-1" });
 * const agent = new Agent({ name: "assistant", instructions, model, inputProcessors: [memory], outputProcessors: [memory] });
 */
export class MirabaseMemoryProcessor implements Processor<"mirabase-memory"> {
  readonly id = "mirabase-memory" as const;
  readonly name = "Mirabase memory";
  private readonly core: MemoryCore;

  constructor(options: MemoryOptions) {
    this.core = new MemoryCore(options);
  }

  /** The conversation turns are stored under. */
  get sessionId(): string {
    return this.core.sessionId;
  }

  /** Waits until every turn handed over so far is stored: true, or false after `timeoutMs`. */
  flush(timeoutMs?: number): Promise<boolean> {
    return this.core.flush(timeoutMs);
  }

  async processInput({ messages, systemMessages, state, abortSignal }: ProcessInputArgs) {
    const lastUser = [...messages].reverse().find((message) => message.role === "user");
    const user = lastUser === undefined ? "" : textOf(lastUser);
    const recalled = await this.core.recall(user, abortSignal);
    state[STATE] = { user, recalled } satisfies TurnState;
    if (recalled.block === "") return messages;
    return { messages, systemMessages: [...systemMessages, { role: "system" as const, content: recalled.block }] };
  }

  async processOutputResult({ messages, state, result }: ProcessOutputResultArgs) {
    const turn = state[STATE] as TurnState | undefined;
    if (turn !== undefined) this.core.retain(turn.user, result.text, turn.recalled);
    return messages;
  }
}

/** Shorthand for `new MirabaseMemoryProcessor(options)`. */
export function mirabaseMemory(options: MemoryOptions): MirabaseMemoryProcessor {
  return new MirabaseMemoryProcessor(options);
}
