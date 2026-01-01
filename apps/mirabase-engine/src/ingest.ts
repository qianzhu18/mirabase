// Async ingestion state machine. write returns once L0 is durable and a job
// is queued; this worker advances version status:
//   accepted -> processing (parse) -> indexed (chunk+embed) -> published.
// Stages retry independently; a stage that exhausts retries fails the version.
//
// This file is only a facade that keeps the public entry points on a stable path. The stages live in `ingest/`;
// `runStage` in `ingest/worker.ts` connects them and `ingest/enqueue.ts` enqueues.
//
//   parse    -> ingest/stage-parse.ts
//   index    -> ingest/stage-index.ts (chunks, embeddings and centroid, all or nothing)
//   publish  -> ingest/stage-publish.ts (switches current_version_id atomically)
//   relate   -> ingest/stage-relate.ts (near-duplicate centroid means supersede)
//   snapshot -> ingest/stage-snapshot.ts (side stage for urls, best effort)
//   cleanup / purge -> ingest/stage-deletion.ts
//
// The worker loop, pooling and lease reclaim are in ./jobs/worker-pool.ts. The dependency runs worker-pool -> ingest
// only; do not import it here.

export type { JobStage } from "./jobs/types.js"

export { enqueueJob } from "./ingest/enqueue.js"
export { reembedStaleEmbeddings } from "./ingest/reembed.js"
export { snapshotKey } from "./ingest/stage-snapshot.js"
export { processOneJob, processUntilIdle } from "./ingest/worker.js"
