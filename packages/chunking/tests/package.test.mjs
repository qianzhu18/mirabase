import { test } from "node:test";
import assert from "node:assert/strict";
test("compiled public entry resolves and deep imports fail", async () => {
  const api = await import("@mirabase/chunking");
  assert.deepEqual(Object.keys(api).sort(), ["CHUNK_TARGET_CHARS", "chunkSpans", "chunkText", "isCitationReferenceText"]);
  for (const path of ["src/domain/chunk.ts", "dist/domain/chunk.js", "package.json"]) {
    await assert.rejects(import(`@mirabase/chunking/${path}`), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
  }
});
