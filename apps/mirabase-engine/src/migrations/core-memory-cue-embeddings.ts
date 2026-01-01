/**
 * Core migration 2: the vectors of a memory's "applies when" cues (`memory-model/applicability-cues.ts`).
 *
 * A memory such as "I am severely allergic to peanuts" shares no word and little meaning with "book a Thai restaurant
 * for Friday", so neither the lexical index nor the memory's own vector connects the two. Its cues ("book a
 * restaurant", 「点外卖」) do. Each cue is embedded on its own, one row per cue: a single vector of all cues joined
 * matched far worse in the evaluation (`evals/proactive-recall-v1`), because one summary vector of ten situations is
 * close to none of them.
 *
 * - One row per (version, cue). The cue text is kept with its vector, so a model change re-embeds it without reading
 *   the write that supplied it (`ingest/reembed.ts`).
 * - `tenant` is a column, as on `fact_embeddings`, so row-level security uses the direct form and tenant deletion's
 *   sweep of every tenant table reaches it.
 * - The version foreign key cascades, so deleting versions (tenant deletion) never leaves rows behind. Soft deletion,
 *   purge (which keeps the version rows) and the pruning of replaced versions remove them explicitly, with the other
 *   derived vectors (`memory/applicability-cue-embeddings.ts`).
 *
 * Backward compatible, so a rolling upgrade can run it: a new table nothing older reads, with its own indexes, policy
 * and a cascading foreign key, and no trigger (`backward-compatibility.ts` allows none on a new table, since an older
 * engine's delete would cascade into it and fire them). What the triggers of `doc_embeddings` guard is therefore held
 * by the writers: the index transaction (`ingest/stage-index.ts`) writes the rows next to the `doc_embeddings` row of
 * the same version, whose tier gate and tenant lifecycle fence fail that whole transaction, and only for a memory;
 * re-embedding takes the lifecycle fence itself (`ingest/reembed.ts`). An older engine's soft deletion or purge
 * during a rolling upgrade does not know the table: the rows of an entry it deletes are never read (the reader joins
 * live entries) and are dropped by the next worker start (`sweepDeletedEntryCueEmbeddings`).
 */
import type { Transaction } from "../db/db-contract.js"
import { verifyTablesExist } from "./core-baseline.js"
import type { Migration } from "./types.js"
import { policyStatements, tenantPredicate } from "./tenant-rls-sql.js"

export const MEMORY_CUE_EMBEDDINGS_VERSION = 2

export const MEMORY_CUE_EMBEDDINGS_TABLE = "memory_cue_embeddings"

/** The tenant table this migration adds; the row-level security coverage test reads it. */
export const MEMORY_CUE_EMBEDDING_TENANT_TABLES: readonly string[] = [MEMORY_CUE_EMBEDDINGS_TABLE]

/** The largest number of cues a version keeps (`MAX_APPLICABILITY_CUES`); the check constraint repeats it. */
const MAX_CUES = 24
/** Characters per cue (`MAX_APPLICABILITY_CUE_CHARS`). */
const MAX_CUE_CHARS = 60

export const MEMORY_CUE_EMBEDDINGS_SQL = `
CREATE TABLE memory_cue_embeddings (
    tenant text NOT NULL,
    version_id text NOT NULL,
    ordinal integer NOT NULL,
    entry_id text NOT NULL,
    model text NOT NULL,
    cue text NOT NULL,
    vec_f32 real[] NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT memory_cue_embeddings_pkey PRIMARY KEY (version_id, ordinal),
    CONSTRAINT memory_cue_embeddings_ordinal_ck CHECK (ordinal >= 0 AND ordinal < ${String(MAX_CUES)}),
    CONSTRAINT memory_cue_embeddings_cue_ck CHECK (char_length(cue) BETWEEN 1 AND ${String(MAX_CUE_CHARS)}),
    CONSTRAINT memory_cue_embeddings_vec_f32_dim_range_ck CHECK (array_length(vec_f32, 1) BETWEEN 8 AND 4096),
    CONSTRAINT memory_cue_embeddings_version_id_fkey FOREIGN KEY (version_id) REFERENCES versions(id) ON DELETE CASCADE
);

CREATE INDEX memory_cue_embeddings_entry_ix ON memory_cue_embeddings USING btree (entry_id);
CREATE INDEX memory_cue_embeddings_tenant_model_ix ON memory_cue_embeddings USING btree (tenant, model);

${policyStatements(MEMORY_CUE_EMBEDDINGS_TABLE, tenantPredicate())}
`

// Frozen by core-memory-cue-embeddings.test.ts.
export const MEMORY_CUE_EMBEDDINGS_CHECKSUM = "c5ddeb688cd77a103bcd84cde305e8c393dc57d121aadd8f3f1cad57ffd672b6"

export const MEMORY_CUE_EMBEDDINGS_MIGRATION: Migration = {
  version: MEMORY_CUE_EMBEDDINGS_VERSION,
  name: "memory-cue-embeddings",
  sql: MEMORY_CUE_EMBEDDINGS_SQL,
  checksum: MEMORY_CUE_EMBEDDINGS_CHECKSUM,
  verify: (tx: Transaction) => verifyTablesExist(tx, MEMORY_CUE_EMBEDDINGS_VERSION, MEMORY_CUE_EMBEDDING_TENANT_TABLES),
  backwardCompatible: true,
}
