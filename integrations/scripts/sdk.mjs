#!/usr/bin/env node
// Packs the TypeScript SDK of this repository (`sdk/`, the `@mirabase/sdk` package) into `integrations/.sdk/`, so the
// integrations and the examples build against exactly what users install. Local only: nothing is uploaded.
//
//   node integrations/scripts/sdk.mjs        # needs `pnpm install` at the repository root first
//
// Writes `.sdk/mirabase-sdk-<version>.tgz` (the examples install it with a `file:` dependency) and `.sdk/developer/`,
// the same package unpacked (the integrations link it for development). When the SDK is on a registry, both become a
// version range and this script goes away.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");
const sdk = join(repo, "sdk");
const out = join(repo, "integrations/.sdk");
if (!existsSync(join(sdk, "node_modules/.bin/tsc"))) {
  console.error("Run `pnpm install` at the repository root first: packing the SDK compiles it with its own tsc.");
  process.exit(1);
}
const run = (command, args, cwd) => execFileSync(command, args, { cwd, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });

run("pnpm", ["--filter", "@mirabase/sdk", "build"], repo);
const { version } = JSON.parse(readFileSync(join(sdk, "package.json"), "utf8"));
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "developer"), { recursive: true });
const [{ filename }] = JSON.parse(run("npm", ["pack", "--json", "--pack-destination", out], sdk));
run("tar", ["-xzf", join(out, filename), "-C", join(out, "developer"), "--strip-components=1"], repo);
console.log(`${join(out, filename)} (@mirabase/sdk ${version}) and ${join(out, "developer")}/`);
