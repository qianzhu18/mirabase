/**
 * Mirabase for LangChain.js: a retriever (cited passages), a chat message history backed by Mirabase
 * conversations, a document loader, and tools.
 *
 * @example
 * import { Mirabase } from "@mirabase/sdk/developer";
 * import { MirabaseRetriever } from "@mirabase/langchain";
 *
 * const retriever = new MirabaseRetriever({ client: new Mirabase(), k: 5 });
 * const docs = await retriever.invoke("when do we ship?");
 * console.log(docs[0]?.metadata.path, docs[0]?.metadata.version_id);
 */
export { MirabaseChatMessageHistory, type MirabaseChatMessageHistoryInput } from "./chat-history.js";
export type { SkippedBatch } from "./shared/conversation.js";
export { MirabaseLoader, type MirabaseLoaderInput, type SkippedFile } from "./loader.js";
export { documentOf, type MirabaseDocumentMetadata, MirabaseRetriever, type MirabaseRetrieverInput } from "./retriever.js";
export { createMirabaseTools } from "./tools.js";
export { mirabaseToolSpecs, type ToolName, type ToolOptions } from "./shared/tools.js";
