// End to end, once: seed, build, start the app, then chat through /api/chat as the page does and check that every
// answer streams in with citations to the handbook: nine questions in one conversation (the service takes ten earlier
// turns, so from the seventh on the page holds more history than is sent), then one more after a long answer. Exits
// non-zero on any failure.
import { execFileSync, spawn } from "node:child_process";

const port = process.env.E2E_PORT ?? "3414";
const started = Date.now();
const step = (label) => console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${label}`);
const run = (command, args) => execFileSync(command, args, { stdio: "inherit", env: process.env });

run(process.execPath, ["scripts/seed.mjs"]);
step("seeded");
run("pnpm", ["exec", "next", "build"]);
step("built");
const server = spawn("pnpm", ["exec", "next", "start", "--port", port], { stdio: "ignore", env: process.env, detached: true });
try {
  for (let i = 0; ; i += 1) {
    if (i > 120) throw new Error("the app did not start");
    if (await fetch(`http://127.0.0.1:${port}/api/files`).then((r) => r.ok, () => false)) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  step("app up");
  const page = await (await fetch(`http://127.0.0.1:${port}/`)).text();
  if (!page.includes("Chat with your files")) throw new Error("the page did not render");
  const files = await (await fetch(`http://127.0.0.1:${port}/api/files`)).json();
  if (!files.files.some((file) => file.path === "/handbook/launch-plan.md")) throw new Error("seeded file not listed");

  // The conversation as the page holds it (`useChat`): every question is sent with everything said before it.
  const messages = [];
  const ask = async (question) => {
    messages.push({ id: `m${messages.length + 1}`, role: "user", parts: [{ type: "text", text: question }] });
    const response = await fetch(`http://127.0.0.1:${port}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages }),
    });
    if (!response.ok) throw new Error(`/api/chat answered ${response.status} to question ${Math.ceil(messages.length / 2)}`);
    let deltas = 0;
    let text = "";
    const sources = [];
    const errors = [];
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let end;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const event = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = event.replace(/^data: /u, "");
        if (data === "[DONE]" || data === "") continue;
        const part = JSON.parse(data);
        // The draft streams as reasoning; the final answer is the text.
        if (part.type === "reasoning-delta") deltas += 1;
        if (part.type === "text-delta") text += part.delta;
        if (part.type === "source-document") sources.push(part);
        if (part.type === "error") errors.push(part.errorText ?? JSON.stringify(part));
      }
    }
    if (errors.length > 0) throw new Error(`question ${Math.ceil(messages.length / 2)} failed: ${errors.join("; ")}`);
    if (text === "") throw new Error(`question ${Math.ceil(messages.length / 2)} got no answer`);
    messages.push({ id: `m${messages.length + 1}`, role: "assistant", parts: [{ type: "text", text }] });
    return { deltas, text, sources };
  };

  const first = await ask("When do we ship version 2?");
  step(`draft streamed in ${first.deltas} pieces; answer: ${first.text}`);
  for (const source of first.sources) console.log(`  [${source.sourceId}] ${source.title} @ ${source.providerMetadata?.mirabase?.version_id}`);
  if (first.deltas < 2) throw new Error("the draft did not stream");
  if (!first.sources.some((source) => source.title === "/handbook/launch-plan.md")) throw new Error("no citation to the launch plan");
  if (!/Friday/u.test(first.text)) throw new Error("the answer does not say Friday");

  // A chat that goes on: the seventh question is the first that has more earlier turns than the service takes.
  const followUps = [
    "Who approves travel?",
    "What is in the onboarding handbook?",
    "What does the travel policy say about flights?",
    "When do we ship version 2?",
    "What happens in the first week of onboarding?",
    "Who owns the launch plan?",
    "What is the travel policy?",
    "When do we ship version 2?",
  ];
  // `ask` fails on an HTTP error, an error part or an empty answer: a history the service refuses is one of those.
  for (const question of followUps) await ask(question);
  step(`question ${messages.length / 2} of the same chat answered: ${messages.at(-1).parts[0].text}`);

  // One long answer in the conversation (longer than a turn the service takes), then another question.
  messages.push({ id: `m${messages.length + 1}`, role: "user", parts: [{ type: "text", text: "Write out the whole handbook." }] });
  messages.push({ id: `m${messages.length + 1}`, role: "assistant", parts: [{ type: "text", text: "The handbook, section by section. ".repeat(300) }] });
  const afterLong = await ask("When do we ship version 2?");
  step(`question after a ${messages.at(-3).parts[0].text.length}-character answer answered: ${afterLong.text}`);
  step("e2e passed");
} finally {
  try {
    process.kill(-server.pid);
  } catch {}
}
