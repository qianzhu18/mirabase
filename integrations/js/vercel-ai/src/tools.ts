import { jsonSchema, type Tool, tool } from "ai";

import { mirabaseToolSpecs, type ToolName, type ToolOptions } from "./shared/tools.js";

export type MirabaseTools = Partial<Record<ToolName, Tool<Record<string, unknown>, unknown>>>;

/**
 * The Mirabase tools for `generateText`, `streamText` and agents: search, answer, read, write and list files.
 *
 * @example
 * const result = await generateText({ model, tools: mirabaseTools({ client: mb }), prompt: "What did we decide?" });
 */
export function mirabaseTools(options: ToolOptions): MirabaseTools {
  const tools: MirabaseTools = {};
  for (const spec of mirabaseToolSpecs(options)) {
    tools[spec.name] = tool({
      description: spec.description,
      inputSchema: jsonSchema<Record<string, unknown>>(spec.inputSchema as Parameters<typeof jsonSchema>[0]),
      strict: true,
      execute: (input, { abortSignal }) => spec.run(input, abortSignal),
    });
  }
  return tools;
}
