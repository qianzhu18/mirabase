import { createOpenAI } from "@ai-sdk/openai";
import { Mirabase } from "@mirabase/sdk/developer";
import { mirabaseMemory } from "@mirabase/vercel-ai";
import { generateText, wrapLanguageModel } from "ai";

const STUB = "http://127.0.0.1:4414/v1";
const root = new Mirabase({ baseUrl: process.env.MIRABASE_API_URL });

/** The chat model: OpenAI with a key, otherwise the examples' stub model (not a language model). */
function chatModel() {
  const real = process.env.OPENAI_API_KEY !== undefined && process.env.OPENAI_API_KEY !== "";
  const baseURL = process.env.OPENAI_BASE_URL || (real ? undefined : STUB);
  const openai = createOpenAI({ apiKey: real ? process.env.OPENAI_API_KEY : "stub-not-a-secret", ...(baseURL ? { baseURL } : {}) });
  return openai.chat(real ? (process.env.CHAT_MODEL ?? "gpt-5-mini") : "stub");
}

/**
 * Each end user has a Space of their own, named by your id for them (`ext:` ids): created on first use, and
 * nothing of one user's conversations or memories reaches another's prompt.
 */
export async function userSpace(userId: string): Promise<Mirabase> {
  return root.spaceFor(`chat-user-${userId}`, { name: `Chat user ${userId}` });
}

/** One chat turn: Mirabase adds what it knows about this user, and stores the turn for later. */
export async function chat(userId: string, message: string): Promise<string> {
  const client = await userSpace(userId);
  const memory = mirabaseMemory({ client, sessionId: `chat-${userId}` });
  const { text } = await generateText({
    model: wrapLanguageModel({ model: chatModel(), middleware: memory }),
    system: "You are a cooking assistant. Use what you know about this user.",
    prompt: message,
  });
  await memory.flush();
  return text;
}
