// End to end, once: the agent works on a branch, main stays as it was, the diff shows the change, the merge writes
// it into main, and an answer about the price cites the merged version of /docs/pricing.md.
import { readFileSync } from "node:fs";

import { runAgent } from "./agent.ts";
import { merge } from "./merge.ts";
import { exampleSpace } from "./space.ts";

const started = Date.now();
const step = (label: string) => console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${label}`);
const mb = await exampleSpace();
// Start from the seeded price, so every run exercises the whole change (a revert is a new version too).
const seeded = readFileSync(new URL("./docs/pricing.md", import.meta.url), "utf8");
if ((await mb.files.read("/docs/pricing.md")).text() !== seeded) {
  await mb.files.write("/docs/pricing.md", seeded, { contentType: "text/markdown" });
}
const before = await mb.files.read("/docs/pricing.md");

const { branchId, diff } = await runAgent();
step("agent done on the branch");
if (!/\+- Team: 12 euros/u.test(diff)) throw new Error("diff lacks the price change");
if (!diff.includes("CHANGELOG.md")) throw new Error("diff lacks the changelog entry");
const mainDuring = await mb.files.read("/docs/pricing.md");
if (mainDuring.etag !== before.etag) throw new Error("main changed before the merge");
step("main untouched; diff reviewed");

const versions = await merge(branchId);
step(`merged: ${JSON.stringify(versions)}`);
const after = await mb.files.read("/docs/pricing.md");
if (!after.text().includes("Team: 12 euros")) throw new Error("main does not have the new price");
// A merge returns before the new versions are indexed; until then an answer can still cite the previous version.
for (let i = 0; (await mb.files.stat("/docs/pricing.md")).knowledgeState !== "indexed"; i += 1) {
  if (i > 120) throw new Error("the merged version was not indexed in 60 s");
  await new Promise((resolve) => setTimeout(resolve, 500));
}
step("merged version indexed");

const answer = await mb.answer("How much is the Team plan per seat now?");
step(`answer: ${answer.status} "${answer.answer}"`);
if (!answer.answer.includes("12")) throw new Error("the answer does not have the new price");
for (const citation of answer.citations) {
  const current = citation.path === undefined ? undefined : (await mb.files.stat(citation.path)).versionId;
  console.log(`  [${citation.citation_id}] ${citation.path} @ ${citation.version_id} (main: ${current})`);
  if (citation.path !== undefined && citation.path in versions && citation.version_id !== current) {
    throw new Error(`the answer cites an older version of ${citation.path}`);
  }
}
if (!answer.citations.some((citation) => citation.path !== undefined && citation.path in versions)) {
  throw new Error("the answer cites none of the merged files");
}
step("e2e passed");
