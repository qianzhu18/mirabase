/**
 * Shutdown sequence: stop intake and workers (`drain`), then close the connection pool (`closeDb`), both under one
 * deadline.
 *
 * `pool.end()` waits for checked-out connections, and one running a long statement would outlast the budget. At the
 * deadline this stops waiting and returns false; the caller exits, the unreturned connections drop with the process and
 * the database rolls them back (one attempt is lost and reclaimed after its lease expires). A pool close that has not
 * started by the deadline is still started, but not awaited.
 *
 * Returns true when both steps finish within the budget.
 */
export async function closeWithinBudget(
  drain: () => Promise<void>,
  closeDb: () => Promise<void>,
  budgetMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), budgetMs)
  })
  try {
    await Promise.race([drain(), expired])
    return await Promise.race([closeDb().then(() => true as const), expired])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
