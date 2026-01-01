import { Mirabase } from "@mirabase/sdk/developer";

let space: Promise<Mirabase> | undefined;

/** The Mirabase client, pinned to this app's own Space (created on first use from MIRABASE_SPACE_ID). */
export function mirabase(): Promise<Mirabase> {
  space ??= new Mirabase({ baseUrl: process.env.MIRABASE_API_URL }).spaceFor(
    process.env.MIRABASE_SPACE_ID ?? "example-chat-with-your-files",
    { name: "Example: chat with your files" },
  );
  return space;
}
