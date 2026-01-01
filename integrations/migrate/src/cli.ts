#!/usr/bin/env node
/**
 * mirabase-migrate: import a Mem0, Zep or Letta export into Mirabase.
 *
 *   mirabase-migrate <mem0|zep|letta> <file.json>... [--apply] [--space <id> | --space-per-user] [--space-prefix <p>]
 *                    [--state <file>] [--api-url <url>] [--no-redact-secrets] [--json]
 *
 * Without --apply it reads the files and prints what it would write: no network request is made and no key is
 * needed. With --apply it writes to the Mirabase account of MIRABASE_API_KEY. It never contacts the source product.
 */
import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";

import { applyPlan, mergePlans, type Placement, placementProblem, planExport, readState, SOURCES, type Source, summarize, type Target, writeState } from "./index.js";

const USAGE = `Usage:
  mirabase-migrate <${SOURCES.join("|")}> <file.json>... [--apply] [--space <id> | --space-per-user] [--space-prefix <prefix>]
                   [--state <file>] [--api-url <url>] [--no-redact-secrets] [--json]

Reads export files from your disk. Without --apply nothing is sent anywhere; with it, the items are written to the
Mirabase account of MIRABASE_API_KEY. The source product is never contacted.`;

const VALUE_FLAGS = new Set(["--space", "--space-prefix", "--state", "--api-url"]);
const SWITCHES = new Set(["--apply", "--space-per-user", "--no-redact-secrets", "--json", "--help", "-h"]);

function parse(args: readonly string[]) {
  const positional: string[] = [];
  const values = new Map<string, string>();
  const switches = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (SWITCHES.has(arg)) switches.add(arg);
    else if (VALUE_FLAGS.has(arg)) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value.`);
      values.set(arg, value);
      index += 1;
    } else if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
    else positional.push(arg);
  }
  return { positional, values, switches };
}

async function main(args: readonly string[]): Promise<number> {
  const { positional, values, switches } = parse(args);
  if (switches.has("--help") || switches.has("-h")) {
    console.log(USAGE);
    return 0;
  }
  const [source, ...files] = positional;
  if (source === undefined || !SOURCES.includes(source as Source)) throw new Error(`Name the source first: ${SOURCES.join(", ")}.`);
  if (files.length === 0) throw new Error("Name at least one export file.");
  const plan = mergePlans(
    files.map((file) => {
      let root: unknown;
      try {
        root = JSON.parse(readFileSync(file, "utf8"));
      } catch (error) {
        throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        return planExport(source as Source, root, { name: basename(file, extname(file)) });
      } catch (error) {
        throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }),
  );
  const placement: Placement = { space: values.get("--space"), spacePerOwner: switches.has("--space-per-user"), spacePrefix: values.get("--space-prefix") };
  const summary = summarize(plan);
  const problem = placementProblem(plan, placement);
  const apply = switches.has("--apply");
  const asJson = switches.has("--json");

  if (!asJson) {
    const { byType } = summary;
    console.log(`${String(summary.total)} items from ${files.length === 1 ? "1 file" : `${String(files.length)} files`} (${plan.source}):`);
    console.log(`  ${String(byType.memory)} memories, ${String(byType.conversation)} conversation batches, ${String(byType.text)} texts, ${String(byType.file)} files`);
    const owners = Object.entries(summary.owners).filter(([owner]) => owner !== "");
    if (owners.length > 0) console.log(`  ${String(owners.length)} users: ${owners.slice(0, 5).map(([owner, count]) => `${owner} (${String(count)})`).join(", ")}${owners.length > 5 ? ", ..." : ""}`);
    for (const { reason, count } of summary.skipped) console.log(`  left out: ${String(count)} ${reason}`);
    for (const note of summary.notes) console.log(`  note: ${note}`);
    console.log(`  Each item is one write against your plan's monthly writes.`);
  }
  if (!apply) {
    if (asJson) console.log(JSON.stringify({ applied: false, summary, ...(problem === undefined ? {} : { problem }) }, null, 2));
    else {
      if (problem !== undefined) console.log(`\n${problem}`);
      console.log("\nNothing was sent. Run again with --apply to import.");
    }
    return 0;
  }
  if (problem !== undefined) throw new Error(problem);

  const stateFile = values.get("--state") ?? `${files[0] as string}.mirabase-import.json`;
  const done = readState(stateFile);
  // Loaded only when something is to be written, so reading a file needs neither the SDK nor a key.
  const { Mirabase } = await import("@mirabase/sdk");
  const apiUrl = values.get("--api-url");
  const target = new Mirabase(apiUrl === undefined ? {} : { baseUrl: apiUrl }) as unknown as Target;
  let unsaved = 0;
  const report = await applyPlan(target, plan, {
    ...placement,
    done,
    redactSecrets: !switches.has("--no-redact-secrets"),
    onWritten: () => {
      unsaved += 1;
      if (unsaved >= 20) {
        writeState(stateFile, done);
        unsaved = 0;
      }
    },
  });
  writeState(stateFile, done);
  if (asJson) console.log(JSON.stringify({ applied: true, summary, report, state: stateFile }, null, 2));
  else {
    console.log(`\nWritten: ${String(report.written)}. Already imported earlier: ${String(report.alreadyDone)}. Failed: ${String(report.failed.length)}.`);
    for (const failure of report.failed.slice(0, 10)) console.log(`  ${failure.type} ${failure.sourceId ?? failure.key}: ${failure.message}`);
    if (report.failed.length > 10) console.log(`  ... and ${String(report.failed.length - 10)} more (use --json for all).`);
    if (report.stopped !== undefined) console.log("Stopped early: no further write could succeed. Fix the cause and run the same command again.");
    console.log(`Progress is saved to ${stateFile}. Running this command again imports only the remaining items.`);
  }
  return report.failed.length > 0 ? 1 : 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  },
);
