import { type FunctionTool, tool } from "@openai/agents";

import { mirabaseToolSpecs, type ToolOptions } from "./shared/tools.js";

/**
 * The Mirabase tools for an OpenAI agent: search, answer, read, write and list files, with strict schemas.
 *
 * @example
 * const agent = new Agent({ name: "Assistant", tools: mirabaseTools({ client: mb }) });
 */
export function mirabaseTools(options: ToolOptions): FunctionTool[] {
  return mirabaseToolSpecs(options).map((spec) =>
    tool({
      name: spec.name,
      description: spec.description,
      parameters: {
        type: "object",
        // The SDK types properties by their JSON Schema keyword; ours are plain JSON Schema objects.
        properties: spec.inputSchema.properties as Record<string, never>,
        required: [...spec.inputSchema.required] as never[],
        additionalProperties: false,
      },
      strict: true,
      execute: async (input, _context, details) =>
        JSON.stringify(await spec.run(input as Record<string, unknown>, details?.signal)),
    }) as unknown as FunctionTool,
  );
}
