# @mirabase/retrieval-policy

Resolves the effective retrieval policy from an explicit profile (`knowledge`, `memory`, `experience`), optional `topK` and source profiles, and deployment settings. The result is a frozen, serializable `RecallPolicy` that both execution and traces use: candidate limits per branch, rerank width and score floor, and the evidence unit of each profile. A profile never grants extra read access.

It also defines the observations recorded during selection (`RecallSelectionFunnel`, `RecallStageObservation`): counts after authorisation, what was sent to the reranker, filtering, truncation and stage timings. The engine fills them in; the package has no clock or database.

- `version` identifies the policy rules; change it whenever the rules change.
- Dependencies: none at run time. No `process.env`, database, HTTP, models or tenant data.
- Checks: `pnpm --filter @mirabase/retrieval-policy build`, then `test` and `typecheck`.
