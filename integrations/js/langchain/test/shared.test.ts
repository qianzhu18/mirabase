import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

test("the shared sources are in sync with integrations/js/_shared", () => {
  const script = fileURLToPath(new URL("../../../scripts/sync-shared.mjs", import.meta.url));
  expect(() => execFileSync(process.execPath, [script, "--check"], { stdio: "pipe" })).not.toThrow();
});
