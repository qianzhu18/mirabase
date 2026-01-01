/**
 * Mirabase for Mastra: tools (search, answer, read, write and list files) and a memory processor that adds
 * Mirabase context before each call and stores each turn after it.
 *
 * @example
 * import { Agent } from "@mastra/core/agent";
 * import { Mirabase } from "@mirabase/sdk/developer";
 * import { mirabaseMemory, mirabaseTools } from "@mirabase/mastra";
 *
 * const mb = await new Mirabase().spaceFor("user-42");
 * const memory = mirabaseMemory({ client: mb, sessionId: "chat-1" });
 * const agent = new Agent({ id: "assistant", name: "Assistant", instructions: "Be brief.", model,
 *   tools: mirabaseTools({ client: mb }), inputProcessors: [memory], outputProcessors: [memory] });
 */
export { type MemoryOptions, type MemoryStage, MirabaseMemoryProcessor, mirabaseMemory } from "./memory.js";
export { type MirabaseTools, mirabaseTools } from "./tools.js";
export { mirabaseToolSpecs, type ToolName, type ToolOptions } from "./shared/tools.js";
export { contextBlock, withoutCitationMarks } from "./shared/memory-core.js";
