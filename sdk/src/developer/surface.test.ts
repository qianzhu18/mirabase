import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { operationMeta } from "./generated/operations.js";

const developerDir = dirname(fileURLToPath(import.meta.url));
const sourceDir = dirname(developerDir);
const packageDir = dirname(sourceDir);

function tsFilesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

const handWritten = tsFilesUnder(developerDir).filter(
  (file) => !file.includes("/generated/") && !file.endsWith(".test.ts"),
);

interface PackageManifest {
  version: string;
  main: string;
  types: string;
  files: string[];
  exports: Record<string, unknown>;
  scripts: Record<string, string>;
}

describe("the developer entry is self-contained", () => {
  test("the developer entry imports nothing from the App SDK", () => {
    for (const file of [...handWritten, join(developerDir, "generated", "operations.ts")]) {
      const imports = [...readFileSync(file, "utf8").matchAll(/(?:from|import)\s+["']([^"']+)["']/g)].map(
        (match) => match[1],
      );
      for (const specifier of imports) {
        const target = join(dirname(file), specifier ?? "");
        expect(target.startsWith(`${developerDir}/`), `${file} imports ${specifier}`).toBe(true);
      }
    }
  });

  test("the entry is declared and resolves to the built facade", () => {
    const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as PackageManifest;
    expect(manifest.exports["./developer"]).toEqual({
      types: "./dist/developer/index.d.ts",
      default: "./dist/developer/index.js",
    });
    expect(existsSync(join(developerDir, "index.ts"))).toBe(true);
  });
});

describe("generated from the contract", () => {
  test("committed output matches the specification", () => {
    const output = execFileSync(process.execPath, ["scripts/developer-codegen.mjs", "--check"], {
      cwd: packageDir,
      encoding: "utf8",
    });
    expect(output).toContain("developer codegen OK");
  });

  test("every planned operation is marked in the generated methods", () => {
    const generated = readFileSync(join(developerDir, "generated", "operations.ts"), "utf8");
    const planned = Object.values(operationMeta).filter((operation) => (operation.stage as string) === "planned");
    expect([...planned.map((operation) => operation.id)].sort()).toEqual([
      "Entries_listCopies", "Jobs_cancel", "Transfers_createFork",
    ]);
    expect(generated.match(/Not live yet/g) ?? []).toHaveLength(planned.length);
  });
});

/**
 * Every `mb.foo` method must state whether the operation it depends on is live: when the spec turns it live this test
 * fails as a reminder to remove that sentence.
 */
describe("facade documentation follows the stage", () => {
  const methodOf = (name: string) =>
    Object.keys(operationMeta).find((id) => {
      const [resource = "", action = ""] = id.split("_");
      return resource.charAt(0).toLowerCase() + resource.slice(1) + action.charAt(0).toUpperCase() + action.slice(1) === name;
    });

  const calls = handWritten.flatMap((file) => {
    const source = readFileSync(file, "utf8");
    return [...source.matchAll(/\bops\.(\w+)\(/g)].map((match) => {
      const before = source.slice(0, match.index);
      const docStart = before.lastIndexOf("/**");
      const doc = before.slice(docStart, before.indexOf("*/", docStart) + 2);
      return { file: relative(developerDir, file), method: match[1] ?? "", doc };
    });
  });

  test("the scan sees the facade", () => {
    expect(calls.length).toBeGreaterThan(50);
  });

  test.each(calls)("$file: $method", ({ method, doc }) => {
    const id = methodOf(method);
    expect(id, method).toBeDefined();
    const stage: string = operationMeta[id as keyof typeof operationMeta].stage;
    if (stage === "planned") expect(doc).toContain("Not live yet");
    else expect(doc).not.toContain("Not live yet");
  });

  test("everything planned is reachable from a resource", () => {
    const reached = new Set(calls.map((call) => methodOf(call.method)));
    const missing = Object.values(operationMeta)
      .filter((operation) => (operation.stage as string) === "planned" && !reached.has(operation.id))
      .map((operation) => operation.id);
    expect(missing).toEqual([]);
  });
});
