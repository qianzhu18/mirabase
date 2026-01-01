/**
 * Mirabase for the OpenAI Agents SDK (TypeScript): tools and a session backed by Mirabase conversations.
 *
 * @example
 * import { Agent, run } from "@openai/agents";
 * import { Mirabase } from "@mirabase/sdk/developer";
 * import { MirabaseSession, mirabaseTools } from "@mirabase/openai-agents";
 *
 * const mb = await new Mirabase().spaceFor("user-42");
 * const agent = new Agent({ name: "Assistant", tools: mirabaseTools({ client: mb }) });
 * const result = await run(agent, "What did we decide?", { session: new MirabaseSession({ client: mb, sessionId: "chat-1" }) });
 */
export { MirabaseSession, type MirabaseSessionOptions } from "./session.js";
export type { SkippedBatch } from "./shared/conversation.js";
export { mirabaseTools } from "./tools.js";
export { mirabaseToolSpecs, type ToolName, type ToolOptions } from "./shared/tools.js";
