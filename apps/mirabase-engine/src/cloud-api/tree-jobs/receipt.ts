/** Headers of the 202 receipt: where to follow progress, and that the preference was applied. */
export const RESPOND_ASYNC_PREFERENCE_APPLIED = "respond-async"

export function treeJobHeaders(jobId: string): Readonly<Record<string, string>> {
  return { location: `/v2/jobs/${jobId}`, "preference-applied": RESPOND_ASYNC_PREFERENCE_APPLIED }
}
