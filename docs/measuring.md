# Measuring quality

How we measure Mirabase. Results that meet this method go under "Results" below. Earlier measurements that miss some rules are in [docs/benchmarks.md](benchmarks.md), with the rules each run misses listed.

## Rules

1. **Accuracy, tokens and latency together.** Every result reports all three for the same run. A score without its
   token cost and latency is not a result.
2. **A held-out set.** Tuning (prompts, thresholds, weights) is done on a development split. The reported number comes
   from a split that was not looked at while tuning. Both numbers are published when both exist.
3. **The same conditions for every system compared.** Same questions, same answering model, same judge, same token
   budget. When a condition differs, the table says which and why.
4. **Reproducible.** The commit, the command, the configuration and the per-question outputs are published, so anyone can
   rerun it and check any single answer.
5. **Nothing removed quietly.** Questions left out are listed with the reason.

## Result template

Copy this block for each result.

### <Benchmark name> (<split>), <date>

| | Value |
|---|---|
| Mirabase commit | `<sha>` |
| Deployment | Starter / Docker Compose / … and its configuration file |
| Embedding model | `<name>` |
| Answering model | `<name>`, temperature `<t>` |
| Judge model and prompt | `<name>`, `<link to the prompt>` |
| Questions | `<n>` (`<k>` left out: `<reasons>`) |
| Held out | Yes / No (if no, why) |
| Command | `<command that reproduces the run>` |

| System | Accuracy | Context tokens per question (mean) | Retrieval latency p50 / p95 | Answer latency p50 / p95 |
|---|---|---|---|---|
| Mirabase | | | | |
| Baseline: full text in context | | | | |

Per-question outputs: `<link>`. Notes: what differs from the other systems' published setups.

## Results

None meets every rule in this method yet. Earlier measurements and the rules they miss are in [docs/benchmarks.md](benchmarks.md).
