# Chat with your files

A Next.js app on the Vercel AI SDK: add files, ask questions, and get streamed answers with a citation for every
source (file path and version). It uses `mirabaseAnswerModel` from `@mirabase/vercel-ai`, so the answer model runs in
Mirabase and the app needs no model key of its own.

## Run it

```sh
# once, from the repository root: an engine, the examples' setup and the stand-in model (see examples/README.md)
cd examples/chat-with-your-files
cp .env.example .env                            # fill in from your shell (examples/README.md, Before you start)
pnpm start                                      # seeds handbook/ into the app's Space, then http://localhost:3413
```

`pnpm e2e` builds the app, starts it, and chats through `/api/chat` the way the page does: it checks the draft
streams and the answer comes with a citation to `/handbook/launch-plan.md`, then asks eight more questions in the same
conversation and one after a long answer. The answer endpoint takes the last ten turns of a conversation, each up to
4,000 characters; `mirabaseAnswerModel` sends that much of what the page holds and no more.

## How it works

| File | What it does |
| --- | --- |
| `app/api/chat/route.ts` | `streamText({ model: mirabaseAnswerModel({ client, draft: "reasoning" }) })`, sent to the page with `toUIMessageStream({ sendSources: true })`: the draft streams as reasoning, the answer arrives as text when it is final. |
| `app/api/files/route.ts` | Lists the Space (`mb.tree`), and adds an upload under `/uploads/` (`mb.files.write`; a second upload of the same name is a new version). |
| `app/page.tsx` | `useChat` from `@ai-sdk/react`; renders `source-document` parts as `[cN] path @ version`. |
| `lib/mirabase.ts` | One Space for the app, named by `MIRABASE_SPACE_ID` (`mb.spaceFor`), so the demo stays out of your default Space. |
| `scripts/seed.mjs` | Writes `handbook/*.md` to `/handbook/` once (`createOnly`). |

To bring your own model instead, swap the model in the route:
`wrapLanguageModel({ model: openai("gpt-5-mini"), middleware: mirabaseMemory({ client }) })` plus
`tools: mirabaseTools({ client })`.

## Stub model

Against `pnpm dev:stack`, answers come from the examples' stub model (`examples/stub-model`), which quotes the best
matching sentence of the evidence. **It is not a language model**: citations, versions and streaming are real, the
wording is not. Against the hosted API, answers come from Mirabase's answer model.

Measured on the local stack (fresh Space): `pnpm e2e` 13 to 25 s, of which the Next.js production build is 12 to 19 s and
the ten chat requests together under 1 s.
