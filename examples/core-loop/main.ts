// The core loop of an application on Mirabase, in four calls:
//   1. write a file   2. store a conversation   3. get a context pack for a task   4. answer with citations
//
//   node --env-file-if-exists=.env main.ts          (Node 22.18 or newer runs TypeScript as is)
//
// Needs MIRABASE_API_KEY. MIRABASE_API_URL defaults to https://api.mirabase.io; for the local stack, set it to the
// address `scripts/dev/stack.sh env` prints.
import { Mirabase } from "@mirabase/sdk/developer";

const mb = new Mirabase(); // reads MIRABASE_API_KEY and MIRABASE_API_URL

// A Space of its own, named by our id for it, so the example never touches your other data. spaceFor creates it on
// the first run and finds it afterwards; the client it returns reads and writes that Space only.
const space = await mb.spaceFor("example-core-loop", { name: "Core loop example" });

// 1. A file at a stable path. Running this again writes the same bytes, which creates no new version.
await space.files.write(
  "/handbook/travel.md",
  "# Travel policy\n\nHotels up to 180 euros a night are approved automatically.\nBook economy for flights under six hours.\n",
);

// 2. A conversation. One call stores the batch as one Entry; memories are distilled from it in the background.
// sessionId groups the batches of one conversation; redactSecrets masks anything that looks like a credential.
await space.conversations.add(
  [
    { role: "user", content: "I'm going to Berlin for the trade fair on 12 March. I prefer hotels near the fair." },
    { role: "assistant", content: "Noted: Berlin, 12 March, a hotel close to the fair." },
  ],
  { sessionId: "core-loop-demo", redactSecrets: true },
);

// Wait until both are searchable by meaning. Text is searchable by its words at once; waiting makes the run repeatable.
await space.spaces.waitUntil({ waitTimeoutMs: 120_000 });

// 3. Context for a task you will do with your own model: memories and passages chosen for this task, within a token
// budget. Each item has a citation_id, so your model can cite and you can report what it used.
const task = "Book a hotel for the Berlin trip within policy.";
const pack = await space.context(task, { budget_tokens: 1500 }); // fields of the API request keep its snake_case
console.log(`Context for "${task}": ${pack.tokens_used} tokens`);
for (const item of pack.items) {
  const where = item.path ?? item.title ?? item.source;
  console.log(`  [${item.citation_id}] ${where}: ${item.text.split("\n", 1)[0]}`);
}
// Send pack.items to your model here. Afterwards, report the citation ids it actually used, so retrieval can learn:
//   await space.context.feedback(pack.pack_id, usedCitationIds);

// 4. Or let Mirabase answer, with citations. It abstains instead of guessing when the evidence is not there.
const answer = await space.answer("How much can a hotel cost per night without approval?");
console.log(`\n${answer.status}: ${answer.answer}`);
for (const citation of answer.citations) console.log(`  [${citation.citation_id}] ${citation.path ?? citation.url ?? citation.entry_id}`);
