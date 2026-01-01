# jobs

The job queue in PostgreSQL: claiming with leases, fencing, retries, dead letters, wake-ups and queue metrics. There
is no message broker. Layer: pipelines.

- **Entry points:** `worker-pool.ts` (the worker loop, concurrency and draining), `fencing.ts` (claim and lease
  checks), `transitions.ts` (job state changes), `types.ts` (the stages), `wakeup.ts` and `wakeup-channel.ts`
  (in-process and cross-process wake-ups; enqueueing calls `signalJobReady`).
- **Invariants:** the tenant of a job comes from the job row, never from the process. A lease that expires is retried
  by another worker, and fencing stops the old one from committing.
