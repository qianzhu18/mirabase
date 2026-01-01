// All differences between the two model APIs live in this file: finding the opening message of a turn, placing the
// context in the request, and extracting text from replies and stream events. The memory layer in `llm.ts` knows no
// vendor field.

export type Fields = Record<PropertyKey, unknown>;

export function isObject(value: unknown): value is Fields {
  return typeof value === "object" && value !== null;
}

/**
 * The opening message of the user's turn, and whether other messages (tool results, intermediate assistant replies)
 * already follow it.
 */
export interface Turn {
  /** Undefined when the opening message has no text (an image only) or there is no user message. */
  readonly userText: string | undefined;
  /** True when this call continues a turn: messages follow the opening user message. */
  readonly continued: boolean;
  /**
   * Tells this turn from the others of its conversation: where the opening message sits and what it says. Text alone
   * would not separate two consecutive turns with the same words: the tool loop of the later turn would be taken for a
   * continuation of the earlier one.
   */
  readonly id: string;
}

export interface Provider {
  turn(params: Fields): Turn;
  inject(params: Fields, context: string): Fields;
  replyText(response: unknown): string;
  /** A reader for one pass over a stream: the text an event adds, or "". */
  deltas(): (event: unknown) => string;
}

/**
 * Short fingerprint of a text (cyrb53). The turn is remembered by it rather than by the text, so long pasted text is
 * not kept in the wrapper. It is not a cryptographic hash and need not be: a collision only means one turn fetches
 * context one time fewer.
 */
function fingerprint(text: string): string {
  let high = 0xdeadbeef;
  let low = 0x41c6ce57;
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    high = Math.imul(high ^ unit, 2654435761);
    low = Math.imul(low ^ unit, 1597334677);
  }
  high = Math.imul(high ^ (high >>> 16), 2246822507) ^ Math.imul(low ^ (low >>> 13), 3266489909);
  low = Math.imul(low ^ (low >>> 16), 2246822507) ^ Math.imul(high ^ (high >>> 13), 3266489909);
  return `${String(text.length)}.${(low >>> 0).toString(36)}${(high >>> 0).toString(36)}`;
}

function textOfParts(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const texts: string[] = [];
  for (const part of content) {
    if (isObject(part) && part.type === "text" && typeof part.text === "string") texts.push(part.text);
  }
  return texts.join("\n");
}

function turnAt(messages: readonly unknown[], index: number): Turn {
  const opening = messages[index];
  const text = isObject(opening) ? textOfParts(opening.content).trim() : "";
  return {
    userText: text === "" ? undefined : text,
    continued: index < messages.length - 1,
    id: `${String(index)}:${fingerprint(text)}`,
  };
}

const NO_TURN: Turn = { userText: undefined, continued: false, id: "" };

/**
 * The last `limit` code points of `text`. Never cuts a surrogate pair in half: a lone half is not valid in the
 * JSON the request is sent as.
 */
export function lastCodePoints(text: string, limit: number): string {
  if (text.length <= limit) return text;
  // A code point is at most two UTF-16 units, so only this tail needs to be examined instead of splitting a long text
  // into an array.
  let tail = text.slice(-2 * limit);
  const first = tail.charCodeAt(0);
  if (first >= 0xdc00 && first <= 0xdfff) tail = tail.slice(1);
  const points = Array.from(tail);
  return points.length <= limit ? tail : points.slice(points.length - limit).join("");
}

export const openai: Provider = {
  turn(params) {
    const messages = Array.isArray(params.messages) ? params.messages : [];
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message: unknown = messages[index];
      if (isObject(message) && message.role === "user") return turnAt(messages, index);
    }
    return NO_TURN;
  },
  inject(params, context) {
    if (!Array.isArray(params.messages)) return params;
    const messages: unknown[] = [...params.messages];
    const instruction = (message: unknown) =>
      isObject(message) && (message.role === "system" || message.role === "developer");
    let at = 0;
    while (at < messages.length && instruction(messages[at])) at += 1;
    // Reasoning models use `developer` instead of `system`; follow whichever the request already uses and never mix
    // both.
    const before: unknown = messages[at - 1];
    const role = isObject(before) && before.role === "developer" ? "developer" : "system";
    messages.splice(at, 0, { role, content: context });
    return { ...params, messages };
  },
  replyText(response) {
    if (!isObject(response) || !Array.isArray(response.choices)) return "";
    const first: unknown = response.choices[0];
    const message = isObject(first) ? first.message : undefined;
    return isObject(message) && typeof message.content === "string" ? message.content : "";
  },
  deltas() {
    return (chunk) => {
      // The final chunk that carries usage has empty `choices`; with `n > 1` only the first candidate is recorded.
      if (!isObject(chunk) || !Array.isArray(chunk.choices)) return "";
      for (const choice of chunk.choices) {
        if (!isObject(choice) || (choice.index !== undefined && choice.index !== 0)) continue;
        return isObject(choice.delta) && typeof choice.delta.content === "string" ? choice.delta.content : "";
      }
      return "";
    };
  },
};

export const anthropic: Provider = {
  turn(params) {
    const messages = Array.isArray(params.messages) ? params.messages : [];
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message: unknown = messages[index];
      if (!isObject(message) || message.role !== "user") continue;
      // Tool results are `user` messages too: a message made only of `tool_result` blocks is not an opening message, so
      // keep looking backwards.
      const content = message.content;
      const toolResultsOnly =
        Array.isArray(content) &&
        content.length > 0 &&
        content.every((block: unknown) => isObject(block) && block.type === "tool_result");
      if (!toolResultsOnly) return turnAt(messages, index);
    }
    return NO_TURN;
  },
  inject(params, context) {
    const system = params.system;
    if (system === undefined || system === null || system === "") return { ...params, system: context };
    if (typeof system === "string") return { ...params, system: `${system}\n\n${context}` };
    // Appended after the last block, so cache breakpoints the caller set on its own blocks are unaffected.
    if (Array.isArray(system)) return { ...params, system: [...system, { type: "text", text: context }] };
    return params;
  },
  replyText(response) {
    if (!isObject(response) || !Array.isArray(response.content)) return "";
    let text = "";
    let apart = false;
    for (const block of response.content) {
      if (isObject(block) && block.type === "text" && typeof block.text === "string") {
        // A reply with citations is split into adjacent blocks, which are joined directly; only text separated by a
        // tool call gets a line break.
        text += apart && text !== "" ? `\n${block.text}` : block.text;
        apart = false;
      } else if (!isObject(block) || (block.type !== "thinking" && block.type !== "redacted_thinking")) {
        apart = true;
      }
    }
    return text;
  },
  deltas() {
    let lastIndex: unknown;
    let any = false;
    return (event) => {
      if (!isObject(event) || event.type !== "content_block_delta" || !isObject(event.delta)) return "";
      if (event.delta.type !== "text_delta" || typeof event.delta.text !== "string") return "";
      const index = event.index;
      const apart = any && typeof index === "number" && typeof lastIndex === "number" && index > lastIndex + 1;
      lastIndex = index;
      any = true;
      return apart ? `\n${event.delta.text}` : event.delta.text;
    };
  },
};

/**
 * Removes the pack's citation marks (`[c1]`, `[c1, c2]`) from text that is about to be stored.
 *
 * The context tells the model to cite sources as `[c1]`, so replies carry these marks. They mean something only within
 * that pack: when the stored text is retrieved later, its `[c1]` would clash with the `[c1]` of the new pack. Only
 * marks present in this pack are removed, and a mark directly after a letter or digit (`row[c1]`) is left alone.
 */
export function withoutCitationMarks(text: string, citationIds: readonly string[]): string {
  if (citationIds.length === 0) return text;
  const known = new Set(citationIds);
  // Spaces before a mark are removed with it (`Friday [c1].` becomes `Friday.`); nothing else changes. The space run is
  // matched from its start (`(?<![ \t])`): otherwise a long run of whitespace without a mark would be rescanned from
  // every position, which is quadratic.
  return text.replace(/(?<![ \t])[ \t]*(?<![\p{L}\p{N}_\]])((?:\[\s*c\d+(?:\s*[,;]\s*c\d+)*\s*\])+)/gu, (whole, marks: string) =>
    (marks.match(/c\d+/gu) ?? []).every((id) => known.has(id)) ? "" : whole,
  );
}
