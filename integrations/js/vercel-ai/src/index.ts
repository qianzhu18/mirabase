/**
 * Mirabase for the Vercel AI SDK: tools (search, answer, read, write and list files), a memory middleware, and
 * Mirabase's cited answer as a model (`mirabaseAnswerModel`).
 *
 * @example
 * import { Mirabase } from "@mirabase/sdk/developer";
 * import { mirabaseMemory, mirabaseTools } from "@mirabase/vercel-ai";
 *
 * const mb = new Mirabase();
 * const memory = mirabaseMemory({ client: mb, sessionId: "chat-1" });
 * const { text } = await generateText({
 *   model: wrapLanguageModel({ model, middleware: memory }),
 *   tools: mirabaseTools({ client: mb }),
 *   prompt: "What did we decide about the launch?",
 * });
 */
export { type AnswerModelOptions, mirabaseAnswerModel, sourceOf } from "./answer-model.js";
export { type MemoryOptions, type MemoryStage, type MirabaseMemoryMiddleware, mirabaseMemory } from "./memory.js";
export { type MirabaseTools, mirabaseTools } from "./tools.js";
export { type CitedPassage, mirabaseToolSpecs, passageOf, type ToolName, type ToolOptions, type ToolSpec } from "./shared/tools.js";
export { contextBlock, withoutCitationMarks } from "./shared/memory-core.js";
