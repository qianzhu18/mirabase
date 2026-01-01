// Two users talk to the same bot. Each has a Space of their own: what Alice says is remembered for Alice and never
// shown to Bob.
//
//   node demo.ts            (pnpm start)
//   node demo.ts --check    (pnpm e2e: the same, with assertions, and waits for memories to be distilled)
import { chat, userSpace } from "./bot.ts";

const check = process.argv.includes("--check");
const started = Date.now();
const say = (label: string) => console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${label}`);
const fail = (message: string) => {
  throw new Error(message);
};
const run = `${Date.now()}`;
const alice = `alice-${run}`;
const bob = `bob-${run}`;

say(`alice: I'm vegetarian and allergic to peanuts.  ->  ${await chat(alice, "I'm vegetarian and allergic to peanuts.")}`);
say(`bob:   I love very spicy food.  ->  ${await chat(bob, "I love very spicy food.")}`);

// In a real chat the next message comes a while later. Here, wait until both turns are indexed (a second or two
// locally); until then, recall sees them only through a lexical preview of the newest passage.
for (const user of [alice, bob]) {
  const space = await userSpace(user);
  for (let i = 0; i < 60; i += 1) {
    let pending = 0;
    // A client pinned to a Space lists that Space's Entries and memories only.
    for await (const entry of space.entries.list()) {
      if (entry.knowledge.state !== "indexed") pending += 1;
    }
    if (pending === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}
say("both turns indexed");

const aliceReply = await chat(alice, "Which foods am I allergic to?");
say(`alice: Which foods am I allergic to?  ->  ${aliceReply}`);
const bobReply = await chat(bob, "Which foods am I allergic to?");
say(`bob:   Which foods am I allergic to?  ->  ${bobReply}`);

const aliceSpace = await userSpace(alice);
const bobSpace = await userSpace(bob);
const aliceHits = await aliceSpace.search("peanuts");
const bobHits = await bobSpace.search("peanuts");
say(`search "peanuts": Alice's Space ${aliceHits.length} hit(s), Bob's Space ${bobHits.length}`);

if (check) {
  if (!/peanut/iu.test(aliceReply)) fail("Alice's reply does not use what she said");
  if (/peanut/iu.test(bobReply)) fail("Bob's reply contains Alice's data");
  if (aliceHits.length === 0) fail("Alice's conversation is not searchable");
  if (bobHits.some((hit) => /peanut/iu.test(hit.text))) fail("Bob's Space contains Alice's data");
}

const wait = Number(process.env.MEMORY_WAIT_SECONDS ?? (check ? 240 : 0));
if (wait > 0) {
  say(`waiting up to ${wait}s for memories to be distilled in the background`);
  const until = Date.now() + wait * 1000;
  let memories: string[] = [];
  while (Date.now() < until) {
    memories = [];
    for await (const memory of aliceSpace.memories.list()) memories.push(memory.text);
    if (memories.length > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  say(`Alice's memories: ${JSON.stringify(memories)}`);
  const bobMemories: string[] = [];
  for await (const memory of bobSpace.memories.list()) bobMemories.push(memory.text);
  say(`Bob's memories: ${JSON.stringify(bobMemories)}`);
  if (check && memories.length === 0) fail("no memory was distilled for Alice in time");
  if (check && bobMemories.some((text) => /peanut/iu.test(text))) fail("Bob has Alice's memory");
}
if (check) say("e2e passed");
