import { DynamicStructuredTool } from "@langchain/core/tools";

import { mirabaseToolSpecs, type ToolOptions } from "./shared/tools.js";

/**
 * The Mirabase tools as LangChain tools: search, answer, read, write and list files. Each returns its result as
 * JSON text for the model and as the `artifact` of the tool message for your code.
 *
 * @example
 * const agent = createAgent({ model, tools: createMirabaseTools({ client: mb }) });
 */
export function createMirabaseTools(options: ToolOptions): DynamicStructuredTool[] {
  return mirabaseToolSpecs(options).map(
    (spec) =>
      new DynamicStructuredTool({
        name: spec.name,
        description: spec.description,
        schema: spec.inputSchema as unknown as Record<string, unknown>,
        responseFormat: "content_and_artifact",
        func: async (input: Record<string, unknown>, _runManager, config) => {
          const result = await spec.run(input, config?.signal);
          return [JSON.stringify(result), result];
        },
      }),
  );
}
