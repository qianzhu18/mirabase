# Core loop (TypeScript and Python)

The four calls most applications on Mirabase are built from, the same program in both SDKs (`main.ts`, `main.py`):

1. **Write a file** at a stable path (`files.write`). Writing it again adds a version; the same bytes add nothing.
2. **Store a conversation** (`conversations.add`). Memories are distilled from it in the background.
3. **Get a context pack** for a task (`context`): memories and passages chosen for the task within a token budget,
   each with a citation id, ready for your own model. After your model answers, report the ids it used
   (`context.feedback`, shown as a comment because this example sends the pack to no model).
4. **Answer with citations** (`answer`), or an abstention when the stored content does not support an answer.

It works in a Space of its own, `ext:example-core-loop`, so your other data is untouched. Running it again adds no
file version (the bytes are the same) and stores the conversation once more as a new Entry.

## Run it against the local API

Once, from the repository root: start the local API and the stub model, and set up the examples
(see [../README.md](../README.md)). Then:

```sh
cd examples/core-loop
cp .env.example .env                  # fill in from your shell (examples/README.md, Before you start)
pnpm start                            # TypeScript (Node 22.18 or newer)
uv run --env-file .env main.py        # Python (3.11 or newer)
```

Both print the context pack and the answer with the file it cites:

```text
Context for "Book a hotel for the Berlin trip within policy.": 538 tokens
  [c1] Conversation core-loop-demo: [message time unknown] user: I'm going to Berlin for the trade fair on 12 March. ...
  [c2] /handbook/travel.md: # Travel policy

answered: Hotels up to 180 euros a night are approved automatically. [c2]
  [c2] /handbook/travel.md
```

On the local stack the answer comes from the examples' stub model, which quotes the best matching sentence; it is
not a language model. Citations, versions and the context pack are real.

## Run it against Mirabase Cloud

Only the key changes. Create a key in the console (https://console.mirabase.io), then, in a new folder with
`main.ts` or `main.py` copied into it (Node 22.18 or newer, or Python 3.11 or newer):

```sh
export MIRABASE_API_KEY="mb_live_..."     # MIRABASE_API_URL is not needed: it defaults to https://api.mirabase.io

npm init -y && npm pkg set type=module && npm install /path/to/mirabase/integrations/.sdk/mirabase-sdk-0.11.0.tgz && node main.ts
# or
pip install /path/to/mirabase/sdk-python && python main.py
```

To remove what the example stored, delete the Space `ext:example-core-loop` in the console, if it was created for this example and holds nothing else.
