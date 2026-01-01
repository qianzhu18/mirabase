// Puts the files in handbook/ into this app's Space, once: a file that is already there is left as it is.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Mirabase, MirabaseConflictError } from "@mirabase/sdk/developer";

const mb = await new Mirabase({ baseUrl: process.env.MIRABASE_API_URL }).spaceFor(
  process.env.MIRABASE_SPACE_ID ?? "example-chat-with-your-files",
  { name: "Example: chat with your files" },
);
const data = new URL("../handbook/", import.meta.url).pathname;
for (const name of readdirSync(data)) {
  try {
    await mb.files.write(`/handbook/${name}`, readFileSync(join(data, name), "utf8"), {
      contentType: "text/markdown",
      createOnly: true,
    });
    console.log(`added /handbook/${name}`);
  } catch (error) {
    if (!(error instanceof MirabaseConflictError)) throw error;
  }
}
