import { test } from "node:test";
import assert from "node:assert/strict";
test("compiled public entry resolves and deep imports fail", async () => {
  const api = await import("@mirabase/lexical");
  assert.deepEqual(Object.keys(api).sort(), ["chunkIndexText", "documentTokens", "escapeLikePattern", "ftsDocument", "ftsQuery", "lexicalQuery", "normalizeForMatch", "pairedQuoteSpans", "replacePairedQuotes", "segmentForFts"]);
  for (const path of ["src/domain/tokenize.ts", "dist/domain/tokenize.js", "package.json"]) {
    await assert.rejects(import(`@mirabase/lexical/${path}`), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
  }
});
