import { log } from "../observability/logger.js"
import type { DeadLetter } from "./dead-letters.js"
import { queueStats } from "./queue-stats.js"

/**
 * Records a dead letter after its transaction has committed: one log line with the tenant and job id, and the process
 * counter (`JobsDead` metric). Never record inside the transaction: a rolled-back mark must not leave a count.
 */
export function recordDeadLetter(dead: DeadLetter): void {
  queueStats.dead(dead.stage)
  log.error("job.dead_lettered", { job_id: dead.id, tenant: dead.tenant, stage: dead.stage, reason: dead.reason })
}
