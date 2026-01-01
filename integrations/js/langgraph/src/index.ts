/**
 * Mirabase for LangGraph.js: a long-term memory store (`BaseStore`) whose items are versioned JSON files in a
 * Mirabase Space, searchable by meaning with no embedder of your own.
 *
 * @example
 * import { Mirabase } from "@mirabase/sdk/developer";
 * import { MirabaseStore } from "@mirabase/langgraph";
 *
 * const store = new MirabaseStore({ client: await new Mirabase().spaceFor("user-42") });
 * await store.put(["user-42", "memories"], "diet", { text: "Ada is vegetarian." });
 * const graph = builder.compile({ store });
 */
export { DEFAULT_ROOT, itemPath, PathError } from "./paths.js";
export { matches, MirabaseStore, type MirabaseStoreInput } from "./store.js";
