import { readdirSync, readFileSync } from "node:fs";
import { MirabaseConflictError, Mirabase } from "@mirabase/sdk/developer";

/** This example's own Space (created on first use), with docs/ on main. */
export async function exampleSpace(): Promise<Mirabase> {
  const mb = await new Mirabase({ baseUrl: process.env.MIRABASE_API_URL }).spaceFor(
    process.env.MIRABASE_SPACE_ID ?? "example-branch-review",
    { name: "Example: branch review" },
  );
  const docs = new URL("./docs/", import.meta.url);
  for (const name of readdirSync(docs)) {
    try {
      await mb.files.write(`/docs/${name}`, readFileSync(new URL(name, docs), "utf8"), {
        contentType: "text/markdown",
        createOnly: true,
      });
    } catch (error) {
      if (!(error instanceof MirabaseConflictError)) throw error;
    }
  }
  return mb;
}
