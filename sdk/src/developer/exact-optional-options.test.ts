import { fileURLToPath } from "node:url";

import ts from "typescript";
import { expect, test } from "vitest";

const FIXTURE = fileURLToPath(new URL("../../test-support/types/exact-optional-options.ts", import.meta.url));

// Under `exactOptionalPropertyTypes` an optional `apiKey?: string` refuses `string | undefined`, so
// `new Mirabase({ apiKey: process.env.MIRABASE_API_KEY })` did not compile in strict projects. The fixture passes
// `T | undefined` to every client and per-call option; this compiles it the way such a project would.
test("client and call options accept undefined under exactOptionalPropertyTypes", () => {
  const program = ts.createProgram([FIXTURE], {
    strict: true,
    exactOptionalPropertyTypes: true,
    noEmit: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
    types: ["node"],
  });
  const diagnostics = ts.getPreEmitDiagnostics(program).map((diagnostic) => {
    const where = diagnostic.file === undefined || diagnostic.start === undefined
      ? ""
      : `${diagnostic.file.fileName}:${diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line + 1}: `;
    return `${where}${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`;
  });
  expect(diagnostics).toEqual([]);
}, 60_000);
