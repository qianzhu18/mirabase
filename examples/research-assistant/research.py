"""A research assistant on Mirabase and LlamaIndex.

It puts the papers in papers/ into a Space of its own, answers questions with citations (LlamaIndex query engine on
Mirabase's answer endpoint), and writes the findings back as a versioned report file.

    uv run --env-file .env research.py ["your question" ...]
"""

from __future__ import annotations

import os
import sys
import time
from datetime import UTC, datetime
from pathlib import Path

from mirabase import Mirabase, MirabaseConflictError

# Papers carry this metadata so questions are answered from them, not from earlier reports in the same Space.
PAPER = {"kind": "paper"}
from mirabase_llamaindex import MirabaseQueryEngine, MirabaseReader, MirabaseRetriever

QUESTIONS = [
    "What does retrieval-augmented generation give a language model?",
    "Which benchmark measures long-term memory across sessions?",
    "Why should an assistant abstain?",
]

started = time.monotonic()


def say(text: str) -> None:
    print(f"[{time.monotonic() - started:5.1f}s] {text}")


def main(questions: list[str]) -> int:
    root = Mirabase(base_url=os.environ.get("MIRABASE_API_URL"))
    mb = root.space_for(os.environ.get("MIRABASE_SPACE_ID", "example-research-assistant"), name="Example: research")

    for paper in sorted(Path(__file__).with_name("papers").glob("*.md")):
        path = f"/papers/{paper.name}"
        try:
            # wait_seconds holds the response until the paper is indexed (at most 10 s), so it is searchable at once.
            mb.files.write(
                path, paper.read_text(), content_type="text/markdown", create_only=True, metadata=PAPER, wait_seconds=10
            )
            say(f"added {path}")
        except MirabaseConflictError:
            mb.entries.update({"path": path}, metadata_patch=PAPER)

    documents = MirabaseReader(mb).load_data(path="/papers")
    say(f"{len(documents)} papers in the Space: {', '.join(d.metadata['path'] for d in documents)}")

    nodes = MirabaseRetriever(mb, similarity_top_k=3, path="/papers").retrieve("memory provenance")
    say("retriever, 'memory provenance': " + "; ".join(f"{n.node.metadata['path']} ({n.score:.2f})" for n in nodes))

    engine = MirabaseQueryEngine(client=mb, output_language="en", filter={"metadata": PAPER})
    lines = [f"# Research notes, {datetime.now(UTC):%Y-%m-%d %H:%M} UTC", ""]
    answered = 0
    for question in questions:
        response = engine.query(question)
        status = response.metadata["status"]
        answered += status == "answered"
        say(f"Q: {question}\n        A ({status}): {response}")
        lines += [f"## {question}", "", str(response), ""]
        for node in response.source_nodes:
            meta = node.node.metadata
            say(f"   [{meta['citation_id']}] {meta.get('path', meta['title'])} @ {meta['version_id']}")
            lines.append(
                f"- [{meta['citation_id']}] `{meta.get('path', meta['title'])}` version `{meta['version_id']}`"
            )
        lines.append("")

    report = mb.files.write("/reports/research-notes.md", "\n".join(lines), content_type="text/markdown")
    versions = list(mb.files.versions("/reports/research-notes.md"))
    say(f"wrote /reports/research-notes.md version {report['version_id']} ({len(versions)} version(s) kept)")
    # To answer with your own LLM instead: RetrieverQueryEngine.from_args(MirabaseRetriever(mb), llm=your_llm).
    return 0 if answered == len(questions) else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:] or QUESTIONS))
