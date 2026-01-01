"""The core loop of an application on Mirabase, in four calls:
  1. write a file   2. store a conversation   3. get a context pack for a task   4. answer with citations

    uv run --env-file .env main.py

Needs MIRABASE_API_KEY. MIRABASE_API_URL defaults to https://api.mirabase.io; for the local stack, set it to the
address `scripts/dev/stack.sh env` prints.
"""

from mirabase import Mirabase

mb = Mirabase()  # reads MIRABASE_API_KEY and MIRABASE_API_URL

# A Space of its own, named by our id for it, so the example never touches your other data. space_for creates it on
# the first run and finds it afterwards; the client it returns reads and writes that Space only.
space = mb.space_for("example-core-loop", name="Core loop example")

# 1. A file at a stable path. Running this again writes the same bytes, which creates no new version.
space.files.write(
    "/handbook/travel.md",
    "# Travel policy\n\nHotels up to 180 euros a night are approved automatically.\n"
    "Book economy for flights under six hours.\n",
)

# 2. A conversation. One call stores the batch as one Entry; memories are distilled from it in the background.
# session_id groups the batches of one conversation; redact_secrets masks anything that looks like a credential.
space.conversations.add(
    [
        {
            "role": "user",
            "content": "I'm going to Berlin for the trade fair on 12 March. I prefer hotels near the fair.",
        },
        {"role": "assistant", "content": "Noted: Berlin, 12 March, a hotel close to the fair."},
    ],
    session_id="core-loop-demo",
    redact_secrets=True,
)

# Wait until both are searchable by meaning. Text is searchable by its words at once; waiting makes the run repeatable.
space.spaces.wait_until(timeout=120)

# 3. Context for a task you will do with your own model: memories and passages chosen for this task, within a token
# budget. Each item has a citation_id, so your model can cite and you can report what it used.
task = "Book a hotel for the Berlin trip within policy."
pack = space.context(task, budget_tokens=1500)
print(f'Context for "{task}": {pack["tokens_used"]} tokens')
for item in pack["items"]:
    where = item.get("path") or item.get("title") or item["source"]
    first_line = item["text"].partition("\n")[0]
    print(f"  [{item['citation_id']}] {where}: {first_line}")
# Send pack["items"] to your model here. Afterwards, report the citation ids it actually used, so retrieval can learn:
#   space.context.feedback(pack["pack_id"], used_citation_ids)

# 4. Or let Mirabase answer, with citations. It abstains instead of guessing when the evidence is not there.
answer = space.answer("How much can a hotel cost per night without approval?")
print(f"\n{answer['status']}: {answer['answer']}")
for citation in answer["citations"]:
    print(f"  [{citation['citation_id']}] {citation.get('path') or citation.get('url') or citation['entry_id']}")
