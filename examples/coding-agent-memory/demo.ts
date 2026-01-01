// A coding agent's week on one repository, compressed: it learns the team's preferences, records two decisions,
// supersedes one, stores a session, then starts a new task with a brief and asks why a choice was made.
//
//   node demo.ts            (pnpm start)
//   node demo.ts --check    (pnpm e2e: the same, with assertions)
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Mirabase } from "@mirabase/sdk/developer";

import { ProjectMemory } from "./project-memory.ts";

export interface DemoOptions {
  readonly root: Mirabase;
  /** The repository the Space belongs to. Defaults to a fresh one per run, so runs do not see each other. */
  readonly repository?: string;
  readonly check?: boolean;
  readonly log?: (line: string) => void;
}

export async function runDemo({ root, repository, check = false, log = console.log }: DemoOptions) {
  const fail = (message: string): never => {
    throw new Error(message);
  };
  const project = await ProjectMemory.open(repository ?? `example/payments-service-${Date.now()}`, root);
  log(`Space for ${project.repository}: ${await project.client.spaceId()}`);

  await project.prefer("Use pnpm for every install and script; never npm or yarn.");
  await project.prefer("Every public function gets a doc comment that says what it returns on failure.");
  log("preferences: 2 pinned");

  const retries = await project.decide({
    title: "Retry payment calls with idempotency keys",
    context: "The card processor times out about once in 2,000 calls, and a blind retry charged two customers twice.",
    decision:
      "Every call to the processor carries an idempotency key made from the order id and the attempt's purpose, and is retried up to three times with jittered backoff.",
    consequences: "Keys are stored with the order for 30 days; the processor rejects a reused key with a different body.",
  });
  log(`decision: ${retries.path} (version ${retries.versionId})`);

  const queue = await project.decide({
    title: "Send receipts from a queue",
    context: "Receipt emails were sent inside the payment request and doubled its latency.",
    decision: "Receipts go through the job queue; the payment request only enqueues them.",
    status: "proposed",
  });
  const accepted = await project.amend(queue.path, 2, {
    title: "Send receipts from a queue",
    context: "Receipt emails were sent inside the payment request and doubled its latency.",
    decision: "Receipts go through the job queue; the payment request only enqueues them. Accepted after the load test.",
    status: "accepted",
  });
  log(`decision: ${accepted.path} amended (version ${accepted.versionId}, was ${accepted.previousVersionId})`);

  const entry = await project.recordSession("session-1", [
    { role: "user", content: "The refund tests are flaky again." },
    {
      role: "assistant",
      content: "They share the sandbox clock. I froze it per test with the fake timer helper; the suite passed 50 runs.",
    },
    { role: "user", content: "Good. Always freeze the clock in payment tests from now on." },
  ]);
  log(`session stored as ${entry}; its lessons are distilled in the background`);

  const task = "Add a partial refund endpoint that calls the card processor";
  const brief = await project.brief(task);
  const briefText = brief.rendered?.text ?? "";
  log(`brief for "${task}" (${brief.tokens_used} tokens):\n${briefText}`);

  const why = await project.why("Why do payment calls carry idempotency keys?");
  log(`why: ${why.text}`);
  for (const [index, citation] of why.citations.entries()) {
    log(`  [${index + 1}] ${citation.path} @ ${citation.versionId}`);
  }
  if (why.tokensCharged !== undefined) log(`tokens charged for the answer: ${why.tokensCharged}`);
  if (why.rateLimitRemaining !== undefined) log(`requests left in this minute: ${why.rateLimitRemaining}`);
  log(`request id: ${why.requestId ?? "(none)"}`);

  if (check) {
    if (accepted.previousVersionId === undefined || accepted.previousVersionId === accepted.versionId) {
      fail("amending a decision did not make a new version");
    }
    if (!/idempotency/iu.test(briefText) && !brief.items.some((item) => /idempotency/iu.test(item.text))) {
      fail("the brief does not carry the retry decision");
    }
    if (!why.answered) fail("the why-question was not answered");
    if (!why.citations.some((citation) => citation.path === retries.path)) fail("the answer does not cite the decision file");
    log("e2e passed");
  }
  return { project, retries, accepted, brief, why };
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  await runDemo({ root: new Mirabase({ baseUrl: process.env.MIRABASE_API_URL }), check: process.argv.includes("--check") });
}
