import { test } from "node:test";
import assert from "node:assert/strict";
test("compiled public entry resolves and deep imports fail", async () => {
  const api = await import("@mirabase/text-boundaries");
  assert.deepEqual(Object.keys(api).sort(), ["excerpt", "snapEnd", "snapStart"]);
  for (const path of ["src/domain/text-boundaries.ts", "dist/domain/text-boundaries.js", "package.json"]) {
    await assert.rejects(import(`@mirabase/text-boundaries/${path}`), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
  }
});
