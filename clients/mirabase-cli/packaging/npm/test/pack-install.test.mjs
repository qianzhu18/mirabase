// Packs the npm distribution for this machine, installs it the way a user would (from the tarballs, offline, with
// an empty npm cache so nothing comes from a registry) and runs the `mirabase` command through npm's bin link.
//
//   node --test clients/mirabase-cli/packaging/npm/test/
//
// Needs Go (to build the binary) and npm. Runs on darwin and linux, arm64 and x64.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";

import { build, PLATFORMS } from "../build.mjs";

const host = `${process.platform}-${process.arch}`;
const supported = PLATFORMS.some((platform) => `${platform.os}-${platform.arch}` === host);
const VERSION = "0.4.0-rc.99";
let work;
let tarballs;

function install(directory, files, extra = []) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "cli-install-check", private: true }));
  execFileSync(
    "npm",
    ["install", "--offline", "--no-audit", "--no-fund", "--cache", join(work, "npm-cache"), ...extra, ...files],
    { cwd: directory, stdio: "pipe" },
  );
}

function mirabase(directory, args, env = {}) {
  return spawnSync("npx", ["--offline", "--no-install", "mirabase", ...args], {
    cwd: directory,
    encoding: "utf8",
    env: { ...process.env, MIRABASE_CLI_BINARY: "", ...env },
  });
}

before(() => {
  if (!supported) return;
  work = mkdtempSync(join(tmpdir(), "mirabase-cli-npm-"));
  const { results, out } = build(["--version", VERSION, "--out", join(work, "dist"), "--only", host]);
  tarballs = Object.fromEntries(results.map((result) => [result.name, join(out, result.filename)]));
});

after(() => {
  if (work !== undefined) rmSync(work, { recursive: true, force: true });
});

test("the root package plus this platform's package give a working `mirabase` command", { skip: !supported }, () => {
  const project = join(work, "project");
  install(project, [tarballs["@mirabase/cli"], tarballs[`@mirabase/cli-${host}`]]);
  const version = mirabase(project, ["version"]);
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout.trim(), `mirabase ${VERSION}`);
  // The binary's own exit status comes through: no arguments prints the usage and exits 2.
  const usage = mirabase(project, []);
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /mirabase mount/u);
});

test("without the optional platform package the command says which package is missing", { skip: !supported }, () => {
  const project = join(work, "no-optional");
  install(project, [tarballs["@mirabase/cli"]], ["--omit=optional"]);
  const result = mirabase(project, ["version"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, new RegExp(`@mirabase/cli-${host} is not installed`, "u"));
  assert.match(result.stderr, new RegExp(`npm install @mirabase/cli-${host}@${VERSION.replaceAll(".", "\\.")}$`, "mu"));
});

test("MIRABASE_CLI_BINARY runs a binary built elsewhere", { skip: !supported }, () => {
  const project = join(work, "override");
  install(project, [tarballs["@mirabase/cli"]], ["--omit=optional"]);
  const binary = join(work, "own-build", "mirabase");
  execFileSync("tar", ["xzf", tarballs[`@mirabase/cli-${host}`], "-C", work]);
  mkdirSync(join(work, "own-build"), { recursive: true });
  execFileSync("cp", [join(work, "package", "bin", "mirabase"), binary]);
  const result = mirabase(project, ["version"], { MIRABASE_CLI_BINARY: binary });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), `mirabase ${VERSION}`);
  const missing = mirabase(project, ["version"], { MIRABASE_CLI_BINARY: join(work, "nope") });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /does not exist/u);
});

test("the launcher leaves Ctrl-C to the binary and forwards SIGTERM, then exits as the binary did", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "mirabase-cli-signals-"));
  try {
    // A stand-in binary that reports each signal it gets and exits 7 on SIGTERM.
    const fake = join(dir, "fake-mirabase");
    writeFileSync(fake, "#!/bin/sh\ntrap 'echo INT' INT\ntrap 'echo TERM; exit 7' TERM\necho ready\nwhile :; do sleep 0.05; done\n");
    chmodSync(fake, 0o755);
    const launcher = join(dirname(fileURLToPath(import.meta.url)), "../root/bin/mirabase.js");
    const child = spawn(process.execPath, [launcher], { env: { ...process.env, MIRABASE_CLI_BINARY: fake } });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
    const until = async (predicate) => {
      for (let i = 0; i < 100 && !predicate(); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    };
    await until(() => output.includes("ready"));
    // SIGINT to the launcher alone (a terminal would also send it to the binary): ignored, not forwarded.
    child.kill("SIGINT");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(child.exitCode, null, "the launcher must survive SIGINT while the binary runs");
    assert.doesNotMatch(output, /INT/u);
    child.kill("SIGTERM");
    assert.deepEqual(await exited, { code: 7, signal: null });
    assert.match(output, /TERM/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
