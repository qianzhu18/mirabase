#!/usr/bin/env node
// Launcher for the mirabase CLI. The CLI is a native binary; npm installs the one for this machine as an optional
// dependency (@mirabase/cli-<os>-<arch>), and this file finds it and runs it with the same arguments, the same
// terminal and the same exit status. No dependencies, CommonJS, so it runs on any supported Node.
"use strict";

const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const path = require("node:path");

const SUPPORTED = {
  "darwin-arm64": "@mirabase/cli-darwin-arm64",
  "darwin-x64": "@mirabase/cli-darwin-x64",
  "linux-arm64": "@mirabase/cli-linux-arm64",
  "linux-x64": "@mirabase/cli-linux-x64",
};

function fail(message) {
  process.stderr.write(`mirabase: ${message}\n`);
  process.exit(1);
}

function binaryPath() {
  // An explicit binary wins: for a build from source, or a platform npm does not package.
  const override = process.env.MIRABASE_CLI_BINARY;
  if (override !== undefined && override !== "") {
    if (!existsSync(override)) fail(`MIRABASE_CLI_BINARY points to ${override}, which does not exist.`);
    return override;
  }
  const platform = `${process.platform}-${process.arch}`;
  const name = SUPPORTED[platform];
  if (name === undefined) {
    fail(
      `there is no prebuilt binary for ${platform}. Supported: ${Object.keys(SUPPORTED).join(", ")}. ` +
        "Build it from source (go build ./cmd/mirabase) and set MIRABASE_CLI_BINARY to its path.",
    );
  }
  try {
    return require.resolve(`${name}/bin/mirabase`);
  } catch {
    // The platform package must be the same version as this launcher: name it exactly in the command to run.
    const { version } = require("../package.json");
    fail(
      `the package ${name} is not installed. npm installs it as an optional dependency of @mirabase/cli; ` +
        "it is skipped by --omit=optional, --no-optional or a lockfile made on another platform. " +
        `Reinstall without those, or add it: npm install ${name}@${version}`,
    );
  }
  return undefined;
}

const binary = binaryPath();
const child = spawn(binary, process.argv.slice(2), { stdio: "inherit" });

// Ctrl-C and Ctrl-\ from the terminal reach the whole foreground process group, so the binary already gets them:
// forwarding them too would deliver each twice and could cut short a graceful unmount or a sync flush. The launcher
// ignores them while the binary runs and lets it decide. SIGTERM and SIGHUP are sent to one process (`kill <pid>`, a
// closed terminal, a supervisor), so they are forwarded to stop a long-running `mirabase mount` or `mirabase sync`.
const ignored = ["SIGINT", "SIGQUIT"];
const forwarded = ["SIGTERM", "SIGHUP"];
const handlers = [
  ...ignored.map((signal) => [signal, () => {}]),
  ...forwarded.map((signal) => [
    signal,
    () => {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    },
  ]),
];
for (const [signal, handler] of handlers) process.on(signal, handler);

child.on("error", (error) => fail(`could not start ${path.basename(binary)}: ${error.message}`));
child.on("exit", (code, signal) => {
  for (const [name, handler] of handlers) process.removeListener(name, handler);
  if (signal !== null) {
    // Die of the same signal, so the shell sees the same status (130 for Ctrl-C) as without the launcher.
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
