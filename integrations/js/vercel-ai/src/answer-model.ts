import type { Answer, AnswerCitation, AnswerEvent, AnswerOptions, Mirabase } from "@mirabase/sdk/developer";
import type { LanguageModel } from "ai";

import { firstCodePoints, fit, REQUEST_LIMITS } from "./shared/limits.js";

type Model = Extract<LanguageModel, { readonly specificationVersion: "v4" }>;
type CallOptions = Parameters<Model["doGenerate"]>[0];
type GenerateResult = Awaited<ReturnType<Model["doGenerate"]>>;
type StreamPart = Awaited<ReturnType<Model["doStream"]>>["stream"] extends ReadableStream<infer P> ? P : never;
type Content = GenerateResult["content"][number];
type Warning = GenerateResult["warnings"][number];

export interface AnswerModelOptions {
  /** The Mirabase client. Pin it to a Space (`mb.space(id)`) to answer from that Space only. */
  readonly client: Mirabase;
  /** Answer from these Spaces instead of the client's own; `"all"` reads every Space the key can read. */
  readonly spaces?: string[] | "all" | undefined;
  /** Size of the evidence pack, 500 to 16000 tokens. */
  readonly budgetTokens?: number | undefined;
  /** The language to answer in, such as `en`. Defaults to the question's. */
  readonly outputLanguage?: string | undefined;
  /**
   * What a stream does with the answer while it is written. The service may withdraw what it streamed (a `replace`
   * event: the draft did not hold up, and the final answer differs), and the AI SDK cannot take back text it has
   * streamed, so the text of a stream is always the final answer:
   *
   * - `"hold"` (default): nothing is streamed until the answer is final, then it arrives as one text part. Until
   *   then the stream carries no text at all, so a page shows nothing while the answer is written.
   * - `"reasoning"`: the draft streams as reasoning parts while it is written, for a UI that shows progress, and the
   *   final answer arrives as text. A draft whose final answer differs from it in any character is marked with
   *   `providerMetadata.mirabase.replaced` on its `reasoning-end`: "replaced" means the text differs, not that the
   *   answer was withdrawn.
   */
  readonly draft?: "hold" | "reasoning" | undefined;
}

const usage = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
};
const stop = { unified: "stop" as const, raw: "stop" };

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part: { type?: string; text?: string }) => (part.type === "text" ? (part.text ?? "") : "")).join("");
}

type Turn = { role: "user" | "assistant"; content: string };

/** What marks a turn of the history that was cut. */
const CUT = "…";

/**
 * The question (the last user message) and the turns before it, as the answer endpoint takes them, never more
 * (`REQUEST_LIMITS`, from the specification). A chat UI sends the whole conversation with every question, and the
 * service refuses a request over its limits instead of trimming it: sent as it came, the seventh question of every
 * chat failed with a 422, and so did every question after one long answer.
 *
 * - `history`: the most recent turns, at most as many as the service takes. A longer turn is cut to its beginning
 *   and marked with `…`. (The service itself leaves out the oldest turns when they add up to more than 12,000
 *   characters.)
 * - `question`: a longer one is cut to its end, where a long message usually asks, and `cut` says so.
 */
function answerRequestOf(prompt: CallOptions["prompt"]): { question: string; history: Turn[]; cut: boolean } {
  const turns = prompt
    .filter((message) => message.role === "user" || message.role === "assistant")
    .map((message): Turn => ({ role: message.role as Turn["role"], content: textOf(message.content).trim() }))
    .filter((turn) => turn.content !== "");
  const last = turns.findLastIndex((turn) => turn.role === "user");
  if (last < 0) return { question: "", history: [], cut: false };
  const asked = turns[last]?.content ?? "";
  const question = fit(asked, REQUEST_LIMITS.answerQuestionChars);
  const history = turns
    .slice(0, last)
    .slice(-REQUEST_LIMITS.answerHistoryTurns)
    .map((turn): Turn => {
      const head = firstCodePoints(turn.content, REQUEST_LIMITS.answerHistoryTurnChars);
      if (head.length === turn.content.length) return turn;
      return { role: turn.role, content: `${firstCodePoints(head, REQUEST_LIMITS.answerHistoryTurnChars - CUT.length)}${CUT}` };
    });
  return { question, history, cut: question.length !== asked.length };
}

/** A citation as an AI SDK source: a URL for a saved web page, otherwise a document named by its path. */
export function sourceOf(citation: AnswerCitation): Extract<Content, { type: "source" }> {
  const providerMetadata = {
    mirabase: {
      citation_id: citation.citation_id,
      entry_id: citation.entry_id,
      version_id: citation.version_id,
      ...(citation.path === undefined ? {} : { path: citation.path }),
    },
  };
  if (citation.url !== undefined && citation.path === undefined) {
    return { type: "source", sourceType: "url", id: citation.citation_id, url: citation.url, title: citation.title, providerMetadata };
  }
  return {
    type: "source",
    sourceType: "document",
    id: citation.citation_id,
    mediaType: citation.path?.endsWith(".md") === true ? "text/markdown" : "text/plain",
    title: citation.path ?? citation.title,
    ...(citation.path === undefined ? {} : { filename: citation.path }),
    providerMetadata,
  };
}

function metadataOf(answer: Answer) {
  return {
    mirabase: { status: answer.status, pack_id: answer.pack_id, ...(answer.reason === undefined ? {} : { reason: answer.reason }) },
  };
}

/**
 * Mirabase's cited answer as an AI SDK model: `generateText` and `streamText` answer the last user message from
 * the files the client can read, citing them as `[c1]`, and every citation arrives as a `source` part (path, entry
 * and version in `providerMetadata.mirabase`). It abstains when the files do not say
 * (`providerMetadata.mirabase.status === "abstained"`). No model key of your own is needed: the answer model runs
 * in Mirabase. Tools are not supported; use `mirabaseTools` with your own model for agents.
 *
 * @example
 * const result = streamText({ model: mirabaseAnswerModel({ client: mb }), messages });
 * return createUIMessageStreamResponse({ stream: toUIMessageStream({ stream: result.stream, sendSources: true }) });
 */
export function mirabaseAnswerModel(options: AnswerModelOptions): Model {
  const request = (call: CallOptions): { args: [string, AnswerOptions]; warnings: Warning[] } => {
    const { question, history, cut } = answerRequestOf(call.prompt);
    const warnings: Warning[] = [];
    if (call.tools !== undefined && call.tools.length > 0) {
      warnings.push({ type: "unsupported", feature: "tools", details: "The Mirabase answer model does not call tools." });
    }
    if (cut) {
      const limit = REQUEST_LIMITS.answerQuestionChars;
      warnings.push({ type: "other", message: `The question is longer than the ${limit} characters Mirabase answers; its last ${limit} were sent.` });
    }
    const args: [string, AnswerOptions] = [
      question,
      {
        ...(history.length === 0 ? {} : { history }),
        ...(options.spaces === undefined ? {} : { spaces: options.spaces }),
        ...(options.budgetTokens === undefined ? {} : { budget_tokens: options.budgetTokens }),
        ...(options.outputLanguage === undefined ? {} : { output_language: options.outputLanguage }),
        ...(call.abortSignal === undefined ? {} : { signal: call.abortSignal }),
      },
    ];
    return { args, warnings };
  };

  return {
    specificationVersion: "v4",
    provider: "mirabase",
    modelId: "answer",
    supportedUrls: {},

    async doGenerate(call) {
      const { args, warnings } = request(call);
      const answer = await options.client.answer(...args);
      return {
        content: [{ type: "text", text: answer.answer }, ...answer.citations.map(sourceOf)],
        finishReason: stop,
        usage,
        warnings,
        providerMetadata: metadataOf(answer),
      };
    },

    async doStream(call) {
      const { args, warnings } = request(call);
      const answer = options.client.answer.stream(...args);
      const iterator = answer[Symbol.asyncIterator]();
      const reasoning = options.draft === "reasoning";
      let draft = 0;
      let open = false;
      // The parts one event turns into: none for a held draft, one or more otherwise.
      const partsOf = (event: AnswerEvent): StreamPart[] => {
        const parts: StreamPart[] = [];
        const endDraft = (replaced: boolean) => {
          if (!open) return;
          parts.push({ type: "reasoning-end", id: `d${draft}`, ...(replaced ? { providerMetadata: { mirabase: { replaced: true } } } : {}) });
          open = false;
          draft += 1;
        };
        if (event.type === "delta") {
          // Held (the default), the draft is not shown: `final` carries the whole answer.
          if (!reasoning) return parts;
          if (!open) parts.push({ type: "reasoning-start", id: `d${draft}` });
          open = true;
          parts.push({ type: "reasoning-delta", id: `d${draft}`, delta: event.text });
        } else if (event.type === "replace") {
          // The text so far is void and the final answer differs from it.
          endDraft(true);
        } else if (event.type === "final") {
          endDraft(false);
          if (event.answer.answer !== "") {
            parts.push({ type: "text-start", id: "t0" });
            parts.push({ type: "text-delta", id: "t0", delta: event.answer.answer });
            parts.push({ type: "text-end", id: "t0" });
          }
          for (const citation of event.answer.citations) parts.push(sourceOf(citation));
          parts.push({ type: "finish", finishReason: stop, usage, providerMetadata: metadataOf(event.answer) });
        }
        return parts;
      };
      const stream = new ReadableStream<StreamPart>({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings });
        },
        // Reads events until one of them gives a part: a pull that enqueues nothing is not called again.
        async pull(controller) {
          try {
            for (;;) {
              const next = await iterator.next();
              if (next.done) {
                controller.close();
                return;
              }
              const parts = partsOf(next.value);
              for (const part of parts) controller.enqueue(part);
              if (parts.length > 0) return;
            }
          } catch (error) {
            controller.enqueue({ type: "error", error });
            controller.close();
          }
        },
        cancel() {
          answer.close();
        },
      });
      return { stream };
    },
  };
}
