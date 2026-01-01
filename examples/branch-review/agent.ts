// An agent edits the docs on a branch; main is untouched until a person reads the diff and merges.
//
//   node agent.ts            (pnpm start)  -> prints the diff, writes review.diff, says how to merge
import { writeFileSync } from "node:fs";
import { createOpenAI } from "@ai-sdk/openai";
import type { Mirabase } from "@mirabase/sdk/developer";
import { mirabaseToolSpecs, mirabaseTools } from "@mirabase/vercel-ai";
import { generateText, stepCountIs } from "ai";

import { exampleSpace } from "./space.ts";

const TASK =
  "Pricing changed: the Team plan is now 12 euros per seat per month. Update /docs/pricing.md and add a dated " +
  "entry at the end of /docs/CHANGELOG.md. Read each file first and write it back with if_match.";

/** A real model, when there is a key: it decides which Mirabase tools to call. */
async function modelAgent(mb: Mirabase, branch: string): Promise<void> {
  const openai = createOpenAI({ apiKey: process.env.OPENAI_API_KEY });
  const { text, steps } = await generateText({
    model: openai(process.env.AGENT_MODEL ?? "gpt-5-mini"),
    tools: mirabaseTools({ client: mb, branch }),
    stopWhen: stepCountIs(10),
    system: "You maintain the product docs in Mirabase. Change only what the task asks.",
    prompt: TASK,
  });
  console.log(`agent (${steps.length} steps): ${text}`);
}

/**
 * Without a model key: a scripted stand-in calls the same tools a model would, in a fixed order. It is not an
 * LLM; it shows the flow (read with a version, write back with if_match, all on the branch).
 */
async function scriptedAgent(mb: Mirabase, branch: string): Promise<void> {
  const tools = Object.fromEntries(mirabaseToolSpecs({ client: mb, branch }).map((spec) => [spec.name, spec]));
  const call = async (name: string, input: Record<string, unknown>) => {
    const result = (await tools[name]!.run(input)) as Record<string, unknown>;
    console.log(`  tool ${name}(${JSON.stringify(input).slice(0, 80)}) -> ${JSON.stringify(result).slice(0, 100)}`);
    return result;
  };
  await call("mirabase_list_files", { path: "/docs", recursive: null });
  const pricing = await call("mirabase_read_file", { path: "/docs/pricing.md", version: null });
  await call("mirabase_write_file", {
    path: "/docs/pricing.md",
    content: String(pricing.text).replace(/Team: \d+ euros/u, "Team: 12 euros"),
    if_match: pricing.etag,
  });
  const changelog = await call("mirabase_read_file", { path: "/docs/CHANGELOG.md", version: null });
  const today = new Date().toISOString().slice(0, 10);
  await call("mirabase_write_file", {
    path: "/docs/CHANGELOG.md",
    content: `${String(changelog.text).trimEnd()}\n- ${today}: Team plan is now 12 euros per seat per month.\n`,
    if_match: changelog.etag,
  });
}

/** Runs the agent on a new branch and returns the branch id and the reviewable diff. */
export async function runAgent(): Promise<{ branchId: string; diff: string }> {
  const mb = await exampleSpace();
  const branch = await mb.branches.create({ name: `agent-${Date.now()}`, ttl_days: 7 });
  console.log(`branch ${branch.name} (${branch.id}) from main`);
  if (process.env.OPENAI_API_KEY) await modelAgent(mb, branch.id);
  else {
    console.log("no OPENAI_API_KEY: a scripted stand-in plays the agent (not a model)");
    await scriptedAgent(mb, branch.id);
  }
  const checkpoint = await mb.branches.checkpoints.create(branch.id, "agent-done");
  console.log(`checkpoint ${checkpoint.id}`);
  const parts: string[] = [];
  for await (const item of mb.branches.diff(branch.id)) {
    parts.push(item.unified_diff ?? `${item.change} ${item.path} (${item.diff_omitted ?? "no text diff"})\n`);
  }
  return { branchId: branch.id, diff: parts.join("\n") };
}

if (import.meta.main) {
  const { branchId, diff } = await runAgent();
  writeFileSync("review.diff", diff);
  console.log(`\n${diff || "(no changes)"}`);
  console.log(`Main is unchanged. Review review.diff, then:\n  pnpm merge ${branchId}            # write it into main\n  pnpm merge ${branchId} --discard  # abandon the branch`);
}
