import { createTool } from "@mastra/core/tools";
import { z } from "zod";

import { mirabaseToolSpecs, type ToolName, type ToolOptions } from "./shared/tools.js";

interface PropertySchema {
  readonly type: string | readonly string[];
  readonly description?: string;
  readonly minimum?: number;
  readonly maximum?: number;
}

/** The tool specs' JSON Schema, which only uses these shapes, as a Zod schema for Mastra. */
function zodOf(properties: Record<string, unknown>) {
  const shape: Record<string, z.ZodType> = {};
  for (const [name, raw] of Object.entries(properties)) {
    const property = raw as PropertySchema;
    const types = Array.isArray(property.type) ? property.type : [property.type];
    const base = types.find((type) => type !== "null");
    let schema: z.ZodType;
    if (base === "integer") {
      let number = z.number().int();
      if (property.minimum !== undefined) number = number.min(property.minimum);
      if (property.maximum !== undefined) number = number.max(property.maximum);
      schema = number;
    } else if (base === "boolean") {
      schema = z.boolean();
    } else {
      schema = z.string();
    }
    if (types.includes("null")) schema = schema.nullable();
    shape[name] = property.description === undefined ? schema : schema.describe(property.description);
  }
  return z.object(shape).strict();
}

export type MirabaseTools = Partial<Record<ToolName, ReturnType<typeof createTool>>>;

/**
 * The Mirabase tools for a Mastra agent: search, answer, read, write and list files.
 *
 * @example
 * const agent = new Agent({ name: "assistant", instructions, model, tools: mirabaseTools({ client: mb }) });
 */
export function mirabaseTools(options: ToolOptions): MirabaseTools {
  const tools: MirabaseTools = {};
  for (const spec of mirabaseToolSpecs(options)) {
    tools[spec.name] = createTool({
      id: spec.name,
      description: spec.description,
      inputSchema: zodOf(spec.inputSchema.properties),
      execute: async (input, context) =>
        (await spec.run(input as Record<string, unknown>, context?.abortSignal)) as Record<string, unknown>,
    }) as unknown as ReturnType<typeof createTool>;
  }
  return tools;
}
