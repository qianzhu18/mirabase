#!/usr/bin/env node
// Gets the examples ready to run from this checkout: packs the SDK, builds the integrations, installs the examples.
// Run it once, and again after changing an integration. Nothing is downloaded but npm/PyPI packages, nothing uploaded.
//
//   node examples/scripts/setup.mjs            (from the repository root; `pnpm install` there first)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const examples = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const integrations = join(examples, "../integrations");
const run = (command, args, cwd) => {
  console.log(`\n$ ${command} ${args.join(" ")}   (in ${cwd})`);
  execFileSync(command, args, { cwd, stdio: "inherit" });
};
run(process.execPath, [join(integrations, "scripts/sdk.mjs")], integrations);
// The examples install the SDK from the tarball just packed, by file name: a version bump must reach every example.
const version = readFileSync(join(examples, "../sdk/src/developer/version.ts"), "utf8").match(/SDK_VERSION = "([^"]+)"/u)?.[1];
const tarball = `file:../../integrations/.sdk/mirabase-sdk-${version}.tgz`;
const workspace = readFileSync(join(examples, "pnpm-workspace.yaml"), "utf8");
for (const name of workspace.matchAll(/^ {2}- "([^"]+)"$/gmu)) {
  const manifest = JSON.parse(readFileSync(join(examples, name[1], "package.json"), "utf8"));
  const pinned = manifest.dependencies?.["@mirabase/sdk"];
  if (pinned !== undefined && pinned !== tarball) {
    console.error(`examples/${name[1]}/package.json installs ${pinned}; the SDK packed now is ${tarball}. Update the pin.`);
    process.exit(1);
  }
}
run("pnpm", ["install", "--frozen-lockfile"], integrations);
run("pnpm", ["-r", "build"], integrations);
// `file:` dependencies are copied at install time: --force picks up a rebuilt integration.
run("pnpm", ["install", "--force"], examples);
console.log("\nReady. Start the local API (pnpm dev:stack at the repository root) and the stub model (pnpm stub-model).");
