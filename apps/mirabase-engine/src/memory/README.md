# memory

Memories distilled from content, their provenance and the forgetting rules. Layer: domain.

- **Entry points:** `facts.ts` (`ingestFacts`, the one path that writes distilled facts), `provenance.ts` (the
  provenance rows: one per memory and supporting quote), `forgetting.ts` and `forgetting-policy.ts` (the background
  forgetting rules), `capability-switches.ts` (the switches of optional memory behaviour).
- **Invariants:** how many sources back a memory is the number of its provenance rows; a memory changes state with its
  rows (edit marks them stale, trash suspends, purge removes). The forgetting sweep never calls a model and deletes only
  where the configuration says `apply`.
