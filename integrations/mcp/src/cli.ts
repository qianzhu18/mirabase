#!/usr/bin/env node
/**
 * mirabase-mcp: connect the agent hosts on this machine to Mirabase, or print the links and snippets.
 *
 *   mirabase-mcp install [--yes] [--dry-run] [--project] [--host <name>]... [--tools lean|full]
 *                        [--api-url https://api.mirabase.io] [--name mirabase] [--key-env MIRABASE_API_KEY]
 *   mirabase-mcp links   [--tools …] [--api-url …] [--url …] [--name …] [--key-env …]
 *   mirabase-mcp write-configs <dir> [same options]
 *
 * `install` edits local config files only: no network request, no key written. Without --yes it shows the plan and
 * asks; when there is no terminal to ask on, it shows the plan and stops.
 */
import { homedir } from "node:os";
import { createInterface } from "node:readline/promises";

import { HOSTS, type Host, installAssets, type McpLinkOptions, writeConfigs } from "./index.js";
import { detectHosts, hostName, type InstallEnvironment, type InstallStep, install } from "./install.js";

const USAGE = `Usage:
  mirabase-mcp install [--yes] [--dry-run] [--project] [--host <name>]... [--tools lean|full]
                       [--api-url <url>] [--name <name>] [--key-env <VAR>]
  mirabase-mcp links [--tools lean|full] [--api-url <url>] [--url <mcp url>] [--name <name>] [--key-env <VAR>]
  mirabase-mcp write-configs <dir> [same options as links]

Hosts: ${HOSTS.join(", ")}
install edits local config files only. It sends nothing over the network and writes no key.`;

const VALUE_FLAGS = new Set(["--url", "--api-url", "--name", "--key-env", "--tools", "--host", "--write-configs"]);
const SWITCHES = new Set(["--yes", "--dry-run", "--project", "--help", "-h"]);

interface Parsed {
  readonly positional: string[];
  readonly values: Map<string, string[]>;
  readonly switches: Set<string>;
}

function parse(args: readonly string[]): Parsed {
  const parsed: Parsed = { positional: [], values: new Map(), switches: new Set() };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (SWITCHES.has(arg)) parsed.switches.add(arg);
    else if (VALUE_FLAGS.has(arg)) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value.`);
      parsed.values.set(arg, [...(parsed.values.get(arg) ?? []), value]);
      index += 1;
    } else if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
    else parsed.positional.push(arg);
  }
  return parsed;
}

function linkOptions(parsed: Parsed): McpLinkOptions {
  const one = (name: string) => parsed.values.get(name)?.at(-1);
  const tools = one("--tools");
  if (tools !== undefined && tools !== "lean" && tools !== "full") throw new Error("--tools is lean or full.");
  return { url: one("--url"), apiUrl: one("--api-url"), name: one("--name"), keyEnv: one("--key-env"), tools };
}

const LABEL: Record<InstallStep["status"], string> = {
  written: "updated",
  unchanged: "already set",
  "would-write": "will update",
  manual: "manual step",
  skipped: "skipped",
};

function describe(step: InstallStep): string {
  const lines = [`  ${hostName(step.host)}: ${LABEL[step.status]}${step.file === undefined ? "" : `  ${step.file}`}`];
  if (step.note !== undefined) lines.push(`    ${step.note}`);
  if (step.snippet !== undefined) lines.push(...step.snippet.trimEnd().split("\n").map((line) => `      ${line}`));
  return lines.join("\n");
}

async function runInstall(parsed: Parsed): Promise<number> {
  const environment: InstallEnvironment = { home: homedir(), platform: process.platform, env: process.env, cwd: process.cwd() };
  const options = { ...linkOptions(parsed), hosts: parsed.values.get("--host") as Host[] | undefined, project: parsed.switches.has("--project") };
  const found = options.hosts ?? detectHosts(environment);
  if (found.length === 0) {
    console.log(`No supported agent host was found on this machine (${HOSTS.join(", ")}).\nName one with --host <name> to write its config anyway.`);
    return 0;
  }
  const plan = install(environment, { ...options, dryRun: true });
  console.log("Plan:");
  for (const step of plan) console.log(describe(step));
  const pending = plan.some((step) => step.status === "would-write");
  if (!pending || parsed.switches.has("--dry-run")) return 0;
  if (!parsed.switches.has("--yes")) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      console.log("\nNothing was written. Run again with --yes to make these changes.");
      return 0;
    }
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await prompt.question("\nMake these changes? [y/N] ")).trim().toLowerCase();
    prompt.close();
    if (answer !== "y" && answer !== "yes") {
      console.log("Nothing was written.");
      return 0;
    }
  }
  console.log("\nDone:");
  for (const step of install(environment, options)) console.log(describe(step));
  const keyEnv = options.keyEnv ?? "MIRABASE_API_KEY";
  if (process.env[keyEnv] === undefined || process.env[keyEnv] === "") {
    console.log(`\n${keyEnv} is not set in this shell. Set ${keyEnv} in the environment each host starts in, then restart the host.`);
  } else {
    console.log("\nRestart each host so it reads the new configuration.");
  }
  return 0;
}

async function main(args: readonly string[]): Promise<number> {
  const parsed = parse(args);
  if (parsed.switches.has("--help") || parsed.switches.has("-h")) {
    console.log(USAGE);
    return 0;
  }
  const [command, target] = parsed.positional;
  // The earlier form: `--write-configs <dir>`, and no command printing the links.
  const out = command === "write-configs" ? target : parsed.values.get("--write-configs")?.at(-1);
  if (command === "write-configs" || out !== undefined) {
    if (out === undefined) throw new Error("write-configs needs a directory.");
    writeConfigs(out, linkOptions(parsed));
    console.log(`wrote ${out}`);
    return 0;
  }
  if (command === undefined || command === "links") {
    console.log(JSON.stringify(installAssets(linkOptions(parsed)), null, 2));
    return 0;
  }
  if (command === "install") return runInstall(parsed);
  throw new Error(`Unknown command: ${command}`);
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(`\n${USAGE}`);
    process.exitCode = 2;
  },
);
