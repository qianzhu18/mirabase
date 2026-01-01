import { mirabaseAnswerModel } from "@mirabase/vercel-ai";
import { convertToModelMessages, createUIMessageStreamResponse, streamText, toUIMessageStream, type UIMessage } from "ai";

import { mirabase } from "@/lib/mirabase";

/**
 * The chat: Mirabase answers from the files in this app's Space, and every citation is sent to the page as a source
 * (path and version). The draft streams as reasoning parts while it is written and the answer arrives as text when it
 * is final, so a draft the service withdraws never stays on the page. To use your own model instead, wrap it with
 * `mirabaseMemory` and give it `mirabaseTools` (see the @mirabase/vercel-ai README).
 */
export async function POST(request: Request) {
  const { messages }: { messages: UIMessage[] } = await request.json();
  const result = streamText({
    model: mirabaseAnswerModel({ client: await mirabase(), draft: "reasoning" }),
    messages: await convertToModelMessages(messages),
    abortSignal: request.signal,
  });
  return createUIMessageStreamResponse({ stream: toUIMessageStream({ stream: result.stream, sendSources: true }) });
}
