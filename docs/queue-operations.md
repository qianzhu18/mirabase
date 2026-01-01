# Queue operations

Every write is processed by background jobs: parse, index, publish (the file is then searchable by meaning), then
enrichment (summary, classification, relations, memory distillation). Jobs live in PostgreSQL and are claimed by
worker loops with leases. This page says how to see the queue of a self-hosted deployment and what to do when work
does not move. Mirabase Cloud has operator tools for many tenants (pausing a tenant, cancelling a stage); this build
does not, and none of the steps below need them.

## Seeing the queue

**One tenant, with its root key** (or any key without Space limits that has the `tenant_admin` role):

```bash
curl -fsS "$MIRABASE_API_URL/v2/queue" -H "Authorization: Bearer $MIRABASE_API_KEY" | jq .
```

`queued`, `due` (claimable now), `delayed` (waiting for a retry or a set delay), `running`, the estimated time to
drain (`eta_seconds`) and the limit (`limit`, `MIRABASE_DEVELOPER_TENANT_QUEUED_JOBS`). Past the limit, writes get
`429 ingest_backlog` with a `Retry-After`.

**One file or one Space:**

```bash
curl -fsS "$MIRABASE_API_URL/v2/entries/$ENTRY_ID/processing" -H "Authorization: Bearer $MIRABASE_API_KEY" | jq .
curl -fsS "$MIRABASE_API_URL/v2/spaces/default/processing" -H "Authorization: Bearer $MIRABASE_API_KEY" | jq .
```

A write's receipt also names its version: `GET /v2/versions/{version_id}/status` says `searchable`, `processed`,
`failed` (with a code), and the state of memory distillation.

**The whole deployment** (Prometheus text at `GET /metrics`, protected by the operator secret `MIRABASE_API_KEY` in
the engine's environment, not a tenant key). Processes with the worker role report:

| Metric | Labels | Meaning |
|---|---|---|
| `mirabase_queue_jobs` | `stage`, `state` (`due`, `delayed`, `paused`, `running`, `stuck`) | Jobs per stage and state |
| `mirabase_queue_oldest_due_age_seconds` | `stage` | How long the oldest claimable job of a stage has waited |
| `mirabase_queue_workers` | `kind` (`processes`, `slots`, `busy`) | Worker processes seen in the last 45 seconds, their loops, and the busy ones |
| `mirabase_queue_snapshot_timestamp_seconds` | | When the numbers above were read (every 60 seconds); if it stops moving, they are stale |

Each worker process reports the whole queue, so aggregate with `max`, not `sum`. Suggested alerts:
`max(mirabase_queue_oldest_due_age_seconds) > 600`; `max(mirabase_queue_jobs{state="stuck"}) > 0` for 10 minutes;
`time() - max(mirabase_queue_snapshot_timestamp_seconds) > 300`; `max(mirabase_queue_workers{kind="processes"}) == 0`.

```bash
curl -fsS "$MIRABASE_API_URL/metrics" -H "Authorization: Bearer $OPERATOR_KEY" | grep '^mirabase_queue_'
```

On the one-machine Compose stack the operator secret is `MIRABASE_API_KEY` in `.self-host/engine.env`.

## What the engine does on its own

- A job holds a 60-second lease, renewed every 15 seconds. If its process dies, the lease expires and the job goes back
  to the queue (one attempt counted; three attempts, then `failed`).
- A watchdog on every worker (once a minute) fails jobs that can no longer be claimed (`stranded_queued`), puts back
  running jobs without a lease (`stuck_unleased`), and retries failed permanent deletions after 5 minutes, 30 minutes,
  2 hours and 6 hours before giving up (`purge_retries_exhausted`, logged as `lifecycle.purge_dead`).
- On `SIGTERM` a worker stops claiming and lets running jobs finish for `MIRABASE_WORKER_DRAIN_SECONDS` (25 by default);
  jobs still running are handed back without counting an attempt. The Compose files give the engine 40 seconds to stop
  (`stop_grace_period`); keep it above the drain time if you raise that, and do the same in your own orchestrator.
- A model provider that rate-limits does not burn attempts: the job waits as the provider asks, up to 30 rounds.

## When work does not move

| What you see | Check | Do |
|---|---|---|
| `due` grows, nothing `running`, `mirabase_queue_workers{kind="processes"}` is 0 | No process has the worker role, or it does not start | `docker compose logs engine`: the start banner prints `role:` and `workers:`. With `MIRABASE_ROLE` set, at least one process needs `worker`. |
| One stage is `running` for a long time | Long audio or video transcription can take hours | Wait; it is not stopped automatically. If it is hung, restart the worker: the job goes back to the queue. |
| Many jobs in `delayed` for the enrichment stages | Memory distillation waits `MIRABASE_AUTO_DISTILL_DELAY_SECONDS` after a write, and is rate limited per tenant | Expected. See [When memories appear](configuration.md#models). |
| A version is `failed` | `GET /v2/versions/{version_id}/status` has the code (`document_too_large`, `extraction_timeout`, `model_failed`, …) | Fix the cause (a model key, a larger limit), then `POST /v2/entries/{entry_id}/reprocess` with an `Idempotency-Key`. It runs again from the failed step. |
| Memories missing for conversations stored without an LLM | Distillation was skipped (`memory.state: skipped`, `model_not_configured`) | Configure an LLM, restart, then reprocess each Entry. Sending the conversation again creates a second Entry. |
| Writes return `429 ingest_backlog` | The tenant has more queued jobs than its limit | Wait for `Retry-After`; add worker loops (`MIRABASE_WORKERS`, with `MIRABASE_DB_POOL_SIZE` large enough) or worker processes; raise `MIRABASE_DEVELOPER_TENANT_QUEUED_JOBS` only if the workers keep up. |
| `stuck` stays above 0 | The watchdog runs only in worker processes | Make sure a worker is running; it clears them within a minute. |

To look at the raw table (read only; the database superuser bypasses row-level security):

```bash
docker compose exec -T postgres psql -U postgres -d mirabase -c \
  "SELECT stage, status, count(*), min(created_at) FROM jobs WHERE status IN ('queued', 'running', 'failed', 'dead')
   GROUP BY 1, 2 ORDER BY 1, 2"
```

Do not change rows of `jobs` by hand: leases, fair ordering and the version state are written together, and a row
edited alone can leave a version that never finishes. Use `reprocess`, or restart the workers.

## Before an upgrade

Stop the engine processes (`docker compose stop engine`): workers hand back what they are running and stop claiming.
Jobs still queued wait in the database and run after the new version starts. Migrations never need an empty queue
unless the release notes say so.
