/**
 * Names and sizes fixed by the schema that code outside the migrations reads.
 */

/** Dimension of every embedding column. It is part of the DDL (the length checks of those columns), not a setting. */
export const EMBED_DIM = 1024

/**
 * `meta` key: the time from which the writer of a fact is recorded, in a database that existed before that. Absent in
 * a database installed from the baseline, where every fact has its writer (`memory/directive-reach.ts`).
 */
export const WRITER_RECORDED_SINCE_KEY = "schema:writer-recorded-since"
