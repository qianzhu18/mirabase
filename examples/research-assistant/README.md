# Research assistant (Python, LlamaIndex)

Puts the papers in `papers/` into a Space of its own, answers research questions with citations through LlamaIndex
(`MirabaseQueryEngine`), lists what the retriever finds (`MirabaseRetriever`), loads the papers as documents
(`MirabaseReader`), and writes the findings back to `/reports/research-notes.md`: every run is a new version of that
file.

## Run it

```sh
# once, from the repository root: the local API and the stub model (see examples/README.md)
cd examples/research-assistant
cp .env.example .env                                      # fill in from your shell (examples/README.md, Before you start)
uv run --env-file .env research.py                        # or: research.py "your question" "another one"
```

It exits non-zero when a question is not answered. Papers carry the metadata `kind: paper`, and the query engine
filters on it, so earlier reports in the same Space are never quoted as evidence.

To answer with your own LLM instead: `RetrieverQueryEngine.from_args(MirabaseRetriever(mb, path="/papers"), llm=...)`.

Against `pnpm dev:stack`, answers come from the examples' **stub model**, which quotes the best matching evidence
sentence; it is not a language model. Citations and versions are real.

Measured on the local stack (fresh Space): 9.7 s, including writing the papers with `wait_seconds` until indexed. The first `uv run` also creates the environment.
