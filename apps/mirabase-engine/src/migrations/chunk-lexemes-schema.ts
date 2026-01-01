import { policyStatements, tenantPredicate } from "./tenant-rls-sql.js"

export const CHUNK_LEXEME_TENANT_TABLES = ["chunk_lexemes", "chunk_lexeme_rekeys", "chunk_lexeme_spaces", "chunk_lexeme_removals"] as const
/** Tables without a tenant column: the single-row keying secret. */
export const CHUNK_LEXEME_TENANT_FREE_TABLES = ["chunk_lexeme_secret"] as const

// Indexed lexical retrieval through a side table, such that one search touches only its own tenant and the Spaces it
// names. Performance only: what a read can see does not change.
// Operating procedures (enable, disable, repair, database moves, rollback): docs/runbooks/lexical-index.md.
//
// Constraints behind the design:
// - `tsvector @@ tsquery` is not LEAKPROOF, so on a table with row-level security it cannot be an index condition and
//   the runtime role never uses `chunks_fts_ix`. A policy's own condition can be one, so the read policy on
//   `chunk_lexemes` contains the array overlap itself:
//   `tenant = <session tenant> AND keys && mirabase_fts_probe_keys(<session tenant>, <mirabase.fts_probe>)`. The table
//   is readable only through a probe, and no role, policy or function bypasses row-level security.
// - A term tree shared across tenants or Spaces leaks, through pages read and timing, whether others hold a term. Each
//   key is therefore 8 bytes: the high 32 bits are a per-(tenant, Space) number issued by an identity column in
//   `chunk_lexeme_spaces`, the low 32 bits come from a keyed hash of tenant, Space and term. Keys of different Spaces
//   never collide; a collision within a Space only adds candidates that the outer `@@` filters out.
//
// The side table only has to avoid misses. `mirabase_fts_candidate_ids` returns chunk ids and the caller
// (`ftsCandidates` in `recall/recall-candidates.ts`) joins back to `chunks`, `entries` and `documents` with every
// original condition, including `c.fts @@ …`. The function returns NULL, and the caller runs the original statement,
// when the query cannot be expressed (negation, weights, prefix match), the session tenant is `*`, no Space or more
// than 16 Spaces are named, more than 20,000 chunks match, a named Space has pending rekeys or a removal mark, or the
// side table is disabled or distrusted.
//
// Not indexed: chunks of memory entries, trashed entries, superseded entries and non-current versions. A caller reading
// a whole Space cannot read them, and indexing them would expose their hit counts through timing. Reads with a history
// selection do not use the side table.
//
// Deleted rows: GIN has no per-tuple dead marker, so until vacuum a probe still visits dead heap rows and deleted
// content stays observable through pages read. The statement-level trigger `chunk_lexemes_removed` marks the Space in
// `chunk_lexeme_removals`, and that Space stops using the side table until the worker (`recall/lexeme-removals.ts`) has
// run its own `VACUUM` past the mark's floor. This needs PostgreSQL 17 (the MAINTAIN privilege); without it marks are
// never cleared, which is slow but does not leak. The storage parameters in `CHUNK_LEXEMES_TABLE_OPTIONS` are a
// backstop, and the worker's check relies on `vacuum_index_cleanup = on`. Index entries of rolled-back inserts carry no
// mark; only readers of the same Space can reach them.
//
// Maintenance and lock order:
// - `chunk_lexemes_sync` on `chunks` maintains rows in the same transaction; chunk deletes cascade.
// - `entry_lexemes_sync` on `entries` queues a row in `chunk_lexeme_rekeys` when an entry changes Space, leaves the
//   trash or stops being a memory, and a worker rewrites keys in batches with `mirabase_entry_lexemes_rekey`. A tenant
//   change is rewritten immediately.
// - Rekeying locks the entry (`FOR NO KEY UPDATE`) and then the queue row; the chunk trigger takes `FOR SHARE` on the
//   entry. Code that writes chunks must lock the entry before deleting or inserting its chunks; the opposite order
//   deadlocks.
// - `chunk_lexemes_removed` skips its write under READ COMMITTED when its snapshot already sees a dirty mark, and
//   always writes under REPEATABLE READ and SERIALIZABLE, where the snapshot may predate the worker's floor.
//
// Function settings:
// - `mirabase_fts_candidate_ids` and `mirabase_fts_probe_keys` are STABLE. A VOLATILE candidate function takes a fresh
//   snapshot per statement and loses documents when a reindex commits during the outer statement.
// - `mirabase_fts_candidate_ids` sets `enable_seqscan = off` and `enable_indexscan = off` so that only the GIN bitmap
//   scan remains, and `jit = off` because the cost of the disabled scan would otherwise trigger JIT compilation on
//   every call.
// - The secret is read inline from `chunk_lexeme_secret AS s`, never through a parameter or variable, because statement
//   logging prints those but not column values.
// - All functions are SECURITY INVOKER with static SQL. Their bodies are the constants below, and the startup check
//   (`db/db-lexical-guard.ts`) compares `prosrc` with them.
//
// Switches: the migration creates the tables, secret, functions, policies and a `disabled: …` flag in `meta` in one
// transaction, then builds the GIN index concurrently on the empty table. It creates no triggers, does no backfill and
// does not touch `chunks` or `entries`. `lexical-index enable` (`ops/lexical-index.ts`) installs the triggers and
// backfills; `lexical-index disable` removes them. Reads use the side table only when `MIRABASE_LEXICAL_INDEX` is on
// and the flag is absent. A failed startup sample writes `chunk_lexemes:distrusted`, which sends all reads to the
// original statement until `lexical-index enable` is run again.
//
// Tenant deletion: chunk deletes cascade to the side table. The restrictive policy `chunk_lexeme_spaces_retire` lets a
// Space number be deleted only when the tenant has no entries, and numbers are never reissued, so stale keys cannot
// match a recreated Space.
//
// Logical replication does not copy sequence values: before cutting over to a replicated database, advance the sequence
// of `chunk_lexeme_spaces.no` past `max(no)`, and move the `chunk_lexeme_secret` row together with the fingerprint in
// `meta`.
//
// Do not attach triggers to these tables (for example with pg_repack): the startup check then refuses to start. Rebuild
// the index with `REINDEX INDEX CONCURRENTLY chunk_lexemes_keys_ix`.
//
// Not declared backward compatible: triggers and functions are outside the static allowlist
// (`backward-compatibility.ts`). The previous engine version does not read these tables and works on the migrated
// database.

export const CHUNK_LEXEMES_TABLE = "chunk_lexemes"
export const CHUNK_LEXEME_REKEYS_TABLE = "chunk_lexeme_rekeys"
export const CHUNK_LEXEME_SECRET_TABLE = "chunk_lexeme_secret"
/**
 * Marks a Space whose side-table rows were deleted and not yet vacuumed. While the mark exists, searches of that Space
 * do not read the side table.
 */
export const CHUNK_LEXEME_REMOVALS_TABLE = "chunk_lexeme_removals"
/**
 * Statement-level trigger on `chunk_lexemes` that records deletions. It is the only trigger allowed on the side table.
 */
export const CHUNK_LEXEMES_REMOVED_TRIGGER = "chunk_lexemes_removed"
/** One database-issued number per (tenant, Space): the high half of every key. */
export const CHUNK_LEXEME_SPACES_TABLE = "chunk_lexeme_spaces"
/** Restrictive delete policy on `chunk_lexeme_spaces`: a number can be deleted only once its tenant has no entries. */
export const CHUNK_LEXEME_SPACES_RETIRE_POLICY = "chunk_lexeme_spaces_retire"
/** Storage parameters required on `chunk_lexemes`; the startup check compares them. */
export const CHUNK_LEXEMES_TABLE_OPTIONS = ["autovacuum_vacuum_scale_factor=0", "autovacuum_vacuum_threshold=2000", "vacuum_index_cleanup=on"] as const
/**
 * An entry with more chunks than this does not have its keys deleted in the trashing statement; it is queued and
 * processed in batches, and its Space uses the original statement meanwhile.
 */
export const ENTRY_SYNC_DROP_LIMIT = 5_000
/** On publish, a new version with at most this many chunks is keyed in the same statement; a larger one is queued. */
export const ENTRY_SYNC_WRITE_LIMIT = 2_000
export const CHUNK_LEXEMES_INDEX = "chunk_lexemes_keys_ix"
export const CHUNK_LEXEMES_TRIGGER = "chunk_lexemes_sync"
/**
 * Trigger on `entries`: trashing or becoming a memory deletes keys at once, changing Space or leaving the trash queues
 * a rekey, and changing tenant rekeys at once.
 */
export const ENTRY_LEXEMES_TRIGGER = "entry_lexemes_sync"
/**
 * Maximum number of Spaces one query may name; beyond it the index is not used. `ftsCandidates` and
 * `mirabase_fts_probe_keys` use the same number.
 */
export const FTS_CANDIDATE_MAX_SPACES = 16
/**
 * Session setting that carries the probe. Two forms: `q` followed by a JSON array of Space ids, a newline and a
 * `to_tsquery('simple', …)` query; or `e` followed by an entry id (maintenance: matches only that entry's rows). Any
 * other form reads nothing.
 */
export const FTS_PROBE_GUC = "mirabase.fts_probe"
/** Maximum length of the array `mirabase_fts_candidate_ids` returns; beyond it the function returns NULL. */
export const FTS_CANDIDATE_ID_CAP = 20_000
/**
 * `meta` key of the secret's fingerprint. Written once by the migration and compared with the live secret at startup.
 */
export const CHUNK_LEXEMES_FINGERPRINT_KEY = "chunk_lexemes:secret_fingerprint"
/**
 * `meta` key of the distrust flag. The startup sample (`db/db-lexical-guard.ts`) sets it when the side table has
 * missing rows or wrong keys; while present, `mirabase_fts_candidate_ids` returns NULL for everyone. It is removed
 * manually after the repair.
 */
export const CHUNK_LEXEMES_DISTRUST_KEY = "chunk_lexemes:distrusted"
/** `meta` key of the `lexical-index enable` backfill cursor. Present only during a backfill. */
export const CHUNK_LEXEMES_ENABLE_CURSOR_KEY = "chunk_lexemes:enable_cursor"
/** Flag value while disabled (after the migration or `lexical-index disable`). */
export const LEXICAL_INDEX_DISABLED = "disabled: run lexical-index enable"
/**
 * Flag value during the `lexical-index enable` backfill; the startup check tolerates the backfill read policy only
 * while it is set.
 */
export const LEXICAL_INDEX_ENABLING = "enabling: backfill in progress"
/** Hex fingerprint of the secret, computed from `chunk_lexeme_secret AS s`. */
const SECRET_FINGERPRINT = `encode(sha256(convert_to('mirabase.fts.fingerprint', 'UTF8') || s.secret), 'hex')`
export const CHUNK_LEXEMES_BACKFILL_POLICY = "chunk_lexemes_backfill_read"

/**
 * The parameterless statement inside `mirabase_fts_candidate_ids` that reads the side table. The read policy is the
 * query itself; the tenant condition here is a backstop for a role exempt from row-level security (which the engine
 * refuses to start as). Tests use the same statement to get its plan.
 */
export const FTS_CANDIDATE_PROBE_SELECT = `SELECT l.chunk_id
            FROM chunk_lexemes AS l
           WHERE l.tenant = current_setting('mirabase.tenant', true)
           LIMIT ${String(FTS_CANDIDATE_ID_CAP + 1)}`

const TENANT_OK = (name: string): string => `${name} IS NOT NULL AND char_length(${name}) <= 256 AND ${name} ~ '^[A-Za-z0-9._:@-]+$'`

/** Encoding of a Space in `chunk_lexeme_spaces.scope`: length-prefixed, with `-` for NULL. */
const SPACE_SCOPE = (space: string): string => `COALESCE(char_length(${space})::text || ':' || ${space}, '-')`

/**
 * Key of one term, 8 bytes: the high 32 bits are the (tenant, Space) number `no` from `chunk_lexeme_spaces` (1 to
 * 2^31-1, so keys are non-negative); the low 32 bits are the first 4 bytes of
 * `sha256(secret || tenant || 0x1F || 'l' || Space || term)`. The secret is read inline from
 * `chunk_lexeme_secret AS s`. Do not move it into a variable or parameter: statement logging prints those, not column
 * values.
 */
const LEXEME_KEY = (no: string, scope: string, lexeme: string): string =>
  `((${no}) << 32) | ('x' || encode(substring(sha256(s.secret || convert_to(p_tenant || chr(31) || 'l' || ${scope} || ${lexeme}, 'UTF8')) FROM 1 FOR 4), 'hex'))::bit(32)::bigint`

/**
 * Entry marker: the first 8 bytes of `sha256(secret || tenant || 0x1F || 'e' || entry)` with the top bit set, so it is
 * negative and disjoint from term keys.
 */
const MARKER_KEY = (entry: string): string =>
  `('x' || encode(substring(sha256(s.secret || convert_to(p_tenant || chr(31) || 'e' || ${entry}, 'UTF8')) FROM 1 FOR 8), 'hex'))::bit(64)::bigint | (-9223372036854775807 - 1)`

/**
 * Entries that are indexed: not a memory, not trashed (including awaiting purge) and not superseded. In addition, only
 * chunks of the entry's current version are indexed (see `current_version_id` in the function bodies).
 */
const INDEXABLE = (alias: string): string =>
  `(${alias}.memory_scope IS NULL AND ${alias}.deleted = FALSE AND ${alias}.superseded_by IS NULL)`

const KEYS_BODY = `
DECLARE
  lexemes TEXT[];
  space_scope TEXT;
  space_no BIGINT;
  keys BIGINT[];
BEGIN
  -- NULL means "this chunk has no row": no lexemes, or a tenant outside the scope alphabet (it can never be a
  -- session tenant, so it is always read by the statement that does not use this table).
  IF p_fts IS NULL OR p_entry IS NULL OR NOT (${TENANT_OK("p_tenant")}) THEN
    RETURN NULL;
  END IF;
  lexemes := tsvector_to_array(p_fts);
  IF COALESCE(cardinality(lexemes), 0) = 0 THEN
    RETURN NULL;
  END IF;
  -- The Space's number: assigned once, by the database, never derived from the Space id. Two Spaces never share
  -- one, so keys of different Spaces never collide.
  space_scope := ${SPACE_SCOPE("p_space")};
  SELECT n.no INTO space_no FROM chunk_lexeme_spaces AS n WHERE n.tenant = p_tenant AND n.scope = space_scope;
  IF space_no IS NULL THEN
    INSERT INTO chunk_lexeme_spaces (tenant, scope) VALUES (p_tenant, space_scope) ON CONFLICT (tenant, scope) DO NOTHING;
    SELECT n.no INTO space_no FROM chunk_lexeme_spaces AS n WHERE n.tenant = p_tenant AND n.scope = space_scope;
  END IF;
  IF space_no IS NULL THEN
    RAISE EXCEPTION 'chunk_lexeme_spaces has no number for this Space' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  -- The secret is read inside the statement, never held in a variable or passed as an argument: variables and
  -- arguments are what statement logging prints.
  SELECT ARRAY(
           SELECT DISTINCT key.value
             FROM (SELECT ${LEXEME_KEY("space_no", "space_scope", "lexeme")} AS value FROM unnest(lexemes) AS lexeme
                   UNION ALL
                   SELECT ${MARKER_KEY("p_entry")}) AS key
            ORDER BY key.value)
    INTO keys
    FROM chunk_lexeme_secret AS s;
  IF keys IS NULL THEN
    RAISE EXCEPTION 'chunk_lexeme_secret has no row' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN keys;
END;
`

const PROBE_KEYS_BODY = `
DECLARE
  keys BIGINT[];
  line_end INTEGER;
  spaces TEXT;
  scopes TEXT[];
  canonical TEXT;
  lexemes TEXT[];
  supported BOOLEAN;
BEGIN
  -- NULL means "this probe matches nothing": no session tenant, the all-tenants scope, no probe, an unknown form,
  -- no Space or more than ${String(FTS_CANDIDATE_MAX_SPACES)} of them, a query that is not a plain boolean of lexemes.
  IF p_probe IS NULL OR NOT (${TENANT_OK("p_tenant")}) THEN
    RETURN NULL;
  END IF;
  -- The secret is read inside each statement, never held in a variable or passed as an argument. No secret row:
  -- the statements below return no row and the result is NULL.
  IF left(p_probe, 1) = 'e' AND char_length(p_probe) > 1 THEN
    SELECT ARRAY[${MARKER_KEY("substr(p_probe, 2)")}] INTO keys FROM chunk_lexeme_secret AS s;
    RETURN keys;
  END IF;
  -- 'q', a JSON array of Space ids, a line break, the query. JSON text never contains a raw line break, so the
  -- first one ends the array.
  line_end := position(chr(10) IN p_probe);
  IF left(p_probe, 1) <> 'q' OR line_end < 4 THEN
    RETURN NULL;
  END IF;
  spaces := substr(p_probe, 2, line_end - 2);
  IF left(spaces, 1) <> '[' OR right(spaces, 1) <> ']' THEN
    RETURN NULL;
  END IF;
  SELECT array_agg(DISTINCT ${SPACE_SCOPE("space.id")})
    INTO scopes
    FROM jsonb_array_elements_text(spaces::jsonb) AS space(id);
  IF scopes IS NULL OR cardinality(scopes) > ${String(FTS_CANDIDATE_MAX_SPACES)} THEN
    RETURN NULL;
  END IF;
  canonical := to_tsquery('pg_catalog.simple'::regconfig, substr(p_probe, line_end + 1))::text;
  IF canonical = '' THEN
    RETURN NULL;
  END IF;
  -- The canonical text of a tsquery quotes every lexeme ('' for a quote, \\\\ for a backslash); everything outside
  -- quotes is an operator. A chunk that matches a query built from AND, OR and phrase operators contains at least
  -- one of its lexemes, so "any of the lexemes" is a superset. Negation, weights and prefix matching are not.
  SELECT array_agg(DISTINCT replace(replace(substr(token.value, 2, char_length(token.value) - 2), '''''', ''''), '\\\\', '\\'))
           FILTER (WHERE token.value LIKE '''%'),
         bool_and(
           CASE
             WHEN token.value LIKE '''%' THEN char_length(token.value) >= 3 AND right(token.value, 1) = ''''
             ELSE token.value ~ '^(<(-|[0-9]+)>|[&|()])$'
           END)
    INTO lexemes, supported
    FROM (
      SELECT matched.parts[1] AS value
        FROM regexp_matches(canonical, '''(?:[^'']|'''')*''|<(?:-|[0-9]+)>|[&|()]|[^ ]', 'g') AS matched(parts)
    ) AS token;
  IF supported IS NOT TRUE OR lexemes IS NULL THEN
    RETURN NULL;
  END IF;
  -- A named Space that has no number has no indexed chunk: it contributes no key.
  SELECT ARRAY(SELECT DISTINCT ${LEXEME_KEY("n.no", "n.scope", "lexeme")}
                 FROM chunk_lexeme_spaces AS n CROSS JOIN unnest(lexemes) AS lexeme
                WHERE n.tenant = p_tenant AND n.scope = ANY(scopes))
    INTO keys
    FROM chunk_lexeme_secret AS s;
  RETURN keys;
END;
`

const CANDIDATE_IDS_BODY = `
DECLARE
  probe TEXT;
  ids TEXT[];
BEGIN
  -- NULL means "do not use me": the caller runs the statement that reads chunks directly.
  IF p_query IS NULL OR p_spaces IS NULL OR cardinality(p_spaces) NOT BETWEEN 1 AND ${String(FTS_CANDIDATE_MAX_SPACES)} THEN
    RETURN NULL;
  END IF;
  -- The start-up sample found a chunk whose row is missing or wrong (db/db-lexical-guard.ts): nobody uses the
  -- table until an operator has repaired it and removed the flag.
  IF EXISTS (SELECT 1 FROM meta AS m WHERE m.key = '${CHUNK_LEXEMES_DISTRUST_KEY}') THEN
    RETURN NULL;
  END IF;
  -- Rows of a named Space were removed and no vacuum that started afterwards has finished: the index still leads to
  -- them, and following them would cost work that depends on content this caller cannot search. Until the worker
  -- has seen such a vacuum finish (recall/lexeme-removals.ts), the Space is read without this table.
  IF EXISTS (SELECT 1 FROM chunk_lexeme_removals AS m
              WHERE m.tenant = current_setting('mirabase.tenant', true)
                AND m.scope = ANY(ARRAY(SELECT ${SPACE_SCOPE("named.id")} FROM unnest(p_spaces) AS named(id)))) THEN
    RETURN NULL;
  END IF;
  -- An entry whose keys are waiting to be rewritten (it moved between Spaces, or came back from the trash): until
  -- the worker has done it, the Spaces involved are read without this table.
  IF EXISTS (SELECT 1 FROM chunk_lexeme_rekeys AS r
              WHERE r.tenant = current_setting('mirabase.tenant', true) AND r.from_space = ANY(p_spaces))
     OR EXISTS (SELECT 1 FROM chunk_lexeme_rekeys AS r
                 WHERE r.tenant = current_setting('mirabase.tenant', true) AND r.to_space = ANY(p_spaces)) THEN
    RETURN NULL;
  END IF;
  probe := 'q' || to_jsonb(p_spaces)::text || chr(10) || p_query;
  IF mirabase_fts_probe_keys(current_setting('mirabase.tenant', true), probe) IS NULL THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('mirabase.fts_probe', probe, true);
  SELECT array_agg(picked.chunk_id)
    INTO ids
    FROM (${FTS_CANDIDATE_PROBE_SELECT}) AS picked;
  PERFORM set_config('mirabase.fts_probe', '', true);
  IF cardinality(ids) > ${String(FTS_CANDIDATE_ID_CAP)} THEN
    RETURN NULL;
  END IF;
  RETURN COALESCE(ids, ARRAY[]::TEXT[]);
END;
`

const DROP_BODY = `
DECLARE
  session_tenant TEXT;
  prior_probe TEXT;
  targets TEXT[];
  removed INTEGER;
BEGIN
  IF p_tenant IS NULL OR p_entry IS NULL THEN
    RETURN 0;
  END IF;
  -- Which rows: read before the session is narrowed (an entry that is changing tenant is no longer visible from
  -- the tenant its rows were written under). One chunk; the chunks of one version (a publish drops only the
  -- version that was current, the only one with rows); or every chunk of the entry.
  IF p_chunk IS NOT NULL THEN
    targets := ARRAY[p_chunk];
  ELSIF p_version IS NOT NULL THEN
    targets := ARRAY(SELECT c.id FROM chunks AS c WHERE c.version_id = p_version AND c.entry_id = p_entry);
  ELSE
    targets := ARRAY(SELECT c.id FROM chunks AS c WHERE c.entry_id = p_entry);
  END IF;
  -- Rows are only readable through a probe that matches them: probe for the entry's marker, in its own tenant.
  -- Inside the all-tenants scope the session is narrowed to that tenant for this one statement.
  session_tenant := current_setting('mirabase.tenant', true);
  prior_probe := COALESCE(current_setting('mirabase.fts_probe', true), '');
  IF session_tenant = '*' THEN
    PERFORM set_config('mirabase.tenant', p_tenant, true);
  END IF;
  PERFORM set_config('mirabase.fts_probe', 'e' || p_entry, true);
  DELETE FROM chunk_lexemes AS l WHERE l.chunk_id = ANY(targets);
  GET DIAGNOSTICS removed = ROW_COUNT;
  PERFORM set_config('mirabase.fts_probe', prior_probe, true);
  IF session_tenant = '*' THEN
    PERFORM set_config('mirabase.tenant', '*', true);
  END IF;
  RETURN removed;
END;
`

const CHUNK_SYNC_BODY = `
DECLARE
  entry_tenant TEXT;
  entry_space TEXT;
  entry_version TEXT;
  indexable BOOLEAN;
  old_tenant TEXT;
  new_keys BIGINT[];
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.id = OLD.id AND NEW.entry_id = OLD.entry_id AND NEW.version_id = OLD.version_id
     AND NEW.fts IS NOT DISTINCT FROM OLD.fts THEN
    RETURN NULL;
  END IF;
  -- FOR SHARE first, then read: an entry that is moving, being trashed, published or rekeyed finishes first (or
  -- waits for this transaction), so what is read here is where the entry is.
  SELECT e.tenant, e.collection_id, e.current_version_id, ${INDEXABLE("e")}
    INTO entry_tenant, entry_space, entry_version, indexable
    FROM entries AS e WHERE e.id = NEW.entry_id FOR SHARE;
  IF entry_tenant IS NULL THEN
    RAISE EXCEPTION 'chunk % has no readable entry %', NEW.id, NEW.entry_id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    old_tenant := entry_tenant;
    IF OLD.entry_id <> NEW.entry_id THEN
      SELECT e.tenant INTO old_tenant FROM entries AS e WHERE e.id = OLD.entry_id;
    END IF;
    -- No row to remove is fine (a chunk the backfill has not reached, a chunk without lexemes).
    PERFORM mirabase_chunk_lexemes_drop(old_tenant, OLD.entry_id, OLD.id, NULL);
  END IF;
  -- Only chunks of the entry's current version are indexed: a search of the whole Space returns no other.
  IF indexable AND NEW.version_id IS NOT DISTINCT FROM entry_version THEN
    new_keys := mirabase_fts_keys(entry_tenant, entry_space, NEW.entry_id, NEW.fts);
    IF new_keys IS NOT NULL THEN
      INSERT INTO chunk_lexemes (chunk_id, tenant, keys) VALUES (NEW.id, entry_tenant, new_keys);
    END IF;
  END IF;
  RETURN NULL;
END;
`

const ENTRY_SYNC_BODY = `
DECLARE
  was_indexable BOOLEAN := ${INDEXABLE("OLD")};
  now_indexable BOOLEAN := ${INDEXABLE("NEW")};
  same_place BOOLEAN := NEW.tenant = OLD.tenant AND NEW.collection_id IS NOT DISTINCT FROM OLD.collection_id;
  same_version BOOLEAN := NEW.current_version_id IS NOT DISTINCT FROM OLD.current_version_id;
  size INTEGER;
  old_size INTEGER;
BEGIN
  IF same_place AND was_indexable = now_indexable AND (same_version OR NOT now_indexable) THEN
    RETURN NULL;
  END IF;
  IF NEW.tenant <> OLD.tenant THEN
    -- Rewrite now (one entry, only possible in the all-tenants scope): the pending gate is per tenant.
    PERFORM mirabase_chunk_lexemes_drop(OLD.tenant, OLD.id, NULL, NULL);
    DELETE FROM chunk_lexeme_rekeys AS r WHERE r.entry_id = NEW.id;
    IF now_indexable THEN
      INSERT INTO chunk_lexemes (chunk_id, tenant, keys)
      SELECT c.id, NEW.tenant, derived.keys
        FROM chunks AS c
       CROSS JOIN LATERAL (SELECT mirabase_fts_keys(NEW.tenant, NEW.collection_id, NEW.id, c.fts) AS keys) AS derived
       WHERE c.entry_id = NEW.id AND c.version_id = NEW.current_version_id AND derived.keys IS NOT NULL;
    END IF;
    RETURN NULL;
  END IF;
  IF NOT now_indexable THEN
    -- Trashed (or waiting to be purged), superseded, or turned into a memory entry. Its rows go now, in the
    -- caller's transaction: one heap delete per chunk. An entry with very many chunks is queued instead; while it
    -- is queued its Space is read without this table, so its rows cost a reader nothing.
    IF NOT was_indexable THEN
      RETURN NULL;
    END IF;
    SELECT count(*) INTO size FROM (SELECT 1 FROM chunks AS c WHERE c.entry_id = NEW.id LIMIT ${String(ENTRY_SYNC_DROP_LIMIT + 1)}) AS counted;
    IF size <= ${String(ENTRY_SYNC_DROP_LIMIT)} THEN
      PERFORM mirabase_chunk_lexemes_drop(OLD.tenant, OLD.id, NULL, NULL);
      DELETE FROM chunk_lexeme_rekeys AS r WHERE r.entry_id = NEW.id;
      RETURN NULL;
    END IF;
  ELSIF same_place AND was_indexable THEN
    -- A new current version (publish). The old version's rows go, the new version's chunks get theirs. Both are
    -- bounded here: when either version has more than ${String(ENTRY_SYNC_WRITE_LIMIT)} chunks the entry is queued instead.
    -- Only the version that was current has rows, so only its chunk ids are read.
    SELECT count(*) INTO size FROM (SELECT 1 FROM chunks AS c WHERE c.version_id = NEW.current_version_id LIMIT ${String(ENTRY_SYNC_WRITE_LIMIT + 1)}) AS counted;
    SELECT count(*) INTO old_size
      FROM (SELECT 1 FROM chunks AS c WHERE c.version_id = OLD.current_version_id LIMIT ${String(ENTRY_SYNC_WRITE_LIMIT + 1)}) AS counted;
    IF size <= ${String(ENTRY_SYNC_WRITE_LIMIT)} AND old_size <= ${String(ENTRY_SYNC_WRITE_LIMIT)}
       AND NOT EXISTS (SELECT 1 FROM chunk_lexeme_rekeys AS r WHERE r.entry_id = NEW.id) THEN
      PERFORM mirabase_chunk_lexemes_drop(NEW.tenant, NEW.id, NULL, OLD.current_version_id);
      INSERT INTO chunk_lexemes (chunk_id, tenant, keys)
      SELECT c.id, NEW.tenant, derived.keys
        FROM chunks AS c
       CROSS JOIN LATERAL (SELECT mirabase_fts_keys(NEW.tenant, NEW.collection_id, NEW.id, c.fts) AS keys) AS derived
       WHERE c.entry_id = NEW.id AND c.version_id = NEW.current_version_id AND derived.keys IS NOT NULL;
      RETURN NULL;
    END IF;
  END IF;
  -- A Space move, an entry that is indexable again (back from the trash), or one of the large cases above.
  -- Writing the keys here would be one index write per lexeme of every chunk inside the caller's statement, and a
  -- whole Space moves or is restored in one statement. Record it; the Spaces involved are read without the side
  -- table until the worker has written the keys (mirabase_entry_lexemes_rekey). A rewrite already under way for
  -- this entry starts over.
  INSERT INTO chunk_lexeme_rekeys (tenant, entry_id, from_space, to_space)
  VALUES (NEW.tenant, NEW.id, COALESCE(OLD.collection_id, ''), COALESCE(NEW.collection_id, ''))
  ON CONFLICT (entry_id, from_space, to_space) DO NOTHING;
  UPDATE chunk_lexeme_rekeys AS r SET resume_after = NULL WHERE r.entry_id = NEW.id AND r.resume_after IS NOT NULL;
  RETURN NULL;
END;
`

const REKEY_BODY = `
DECLARE
  entry_tenant TEXT;
  entry_space TEXT;
  entry_version TEXT;
  indexable BOOLEAN;
  pending INTEGER;
  started INTEGER;
  resume TEXT;
  batch TEXT[];
  session_tenant TEXT;
  prior_probe TEXT;
BEGIN
  -- The entry first, then its queue rows: the same order as a move (the UPDATE holds the entry, its trigger then
  -- writes the queue). FOR NO KEY UPDATE conflicts with the FOR SHARE the chunk trigger takes, so a chunk of this
  -- entry is never rewritten by its own statement and by this function at the same time.
  SELECT e.tenant, e.collection_id, e.current_version_id, ${INDEXABLE("e")}
    INTO entry_tenant, entry_space, entry_version, indexable
    FROM entries AS e WHERE e.id = p_entry FOR NO KEY UPDATE;
  IF entry_tenant IS NULL OR p_limit IS NULL OR p_limit < 1 THEN
    RETURN 0;
  END IF;
  SELECT count(*), count(locked.resume_after), min(locked.resume_after COLLATE "C") INTO pending, started, resume
    FROM (SELECT r.resume_after FROM chunk_lexeme_rekeys AS r WHERE r.entry_id = p_entry FOR UPDATE) AS locked;
  IF pending = 0 THEN
    RETURN 0;
  END IF;
  IF started < pending THEN
    resume := NULL;
  END IF;
  -- One bounded batch of this entry's chunks (every version), in id order, after where the previous call stopped.
  batch := ARRAY(SELECT c.id FROM chunks AS c
                  WHERE c.entry_id = p_entry AND (resume IS NULL OR c.id COLLATE "C" > resume COLLATE "C")
                  ORDER BY c.id COLLATE "C" LIMIT p_limit);
  IF cardinality(batch) > 0 THEN
    -- Rows are only readable (to delete, to conflict) through a probe that matches them: this entry's marker.
    session_tenant := current_setting('mirabase.tenant', true);
    prior_probe := COALESCE(current_setting('mirabase.fts_probe', true), '');
    IF session_tenant = '*' THEN
      PERFORM set_config('mirabase.tenant', entry_tenant, true);
    END IF;
    PERFORM set_config('mirabase.fts_probe', 'e' || p_entry, true);
    DELETE FROM chunk_lexemes AS l WHERE l.chunk_id = ANY(batch);
    IF indexable THEN
      INSERT INTO chunk_lexemes (chunk_id, tenant, keys)
      SELECT c.id, entry_tenant, derived.keys
        FROM chunks AS c
       CROSS JOIN LATERAL (SELECT mirabase_fts_keys(entry_tenant, entry_space, p_entry, c.fts) AS keys) AS derived
       WHERE c.id = ANY(batch) AND c.version_id = entry_version AND derived.keys IS NOT NULL;
    END IF;
    PERFORM set_config('mirabase.fts_probe', prior_probe, true);
    IF session_tenant = '*' THEN
      PERFORM set_config('mirabase.tenant', '*', true);
    END IF;
  END IF;
  IF cardinality(batch) < p_limit THEN
    DELETE FROM chunk_lexeme_rekeys AS r WHERE r.entry_id = p_entry;
  ELSE
    UPDATE chunk_lexeme_rekeys AS r SET resume_after = batch[cardinality(batch)] WHERE r.entry_id = p_entry;
  END IF;
  RETURN cardinality(batch);
END;
`

const REMOVED_BODY = `
BEGIN
  -- One mark per Space, made dirty. The Space is the upper half of any lexeme key of the row (the entry marker is
  -- the only negative key, so the largest key is a lexeme key). At READ COMMITTED a Space whose mark is already
  -- dirty (as this statement's snapshot sees it) is skipped without a write or a row lock: this statement's snapshot
  -- is newer than this transaction's id, and the worker stores a floor only from a snapshot taken after it cleared
  -- the dirty flag, so the floor is above this transaction's id. At REPEATABLE READ or SERIALIZABLE the snapshot is
  -- the transaction's first and can predate the worker's floor: always write (the upsert then fails with a
  -- serialization error if the worker changed the row since; the deletion rolls back with it). The upsert makes the
  -- mark dirty again and resets its floor; it locks the latest version of the row, so it waits for, and then
  -- overrides, a worker that is storing a floor or clearing the mark.
  INSERT INTO chunk_lexeme_removals AS m (tenant, scope)
  SELECT n.tenant, n.scope
    FROM (SELECT DISTINCT g.tenant, (SELECT max(k.value) FROM unnest(g.keys) AS k(value)) >> 32 AS no FROM gone AS g) AS removed
    JOIN chunk_lexeme_spaces AS n ON n.no = removed.no AND n.tenant = removed.tenant
   WHERE current_setting('transaction_isolation') <> 'read committed'
      OR NOT EXISTS (SELECT 1 FROM chunk_lexeme_removals AS d WHERE d.tenant = n.tenant AND d.scope = n.scope AND d.dirty)
   ORDER BY n.tenant, n.scope
  ON CONFLICT (tenant, scope) DO UPDATE SET dirty = TRUE, floor = NULL;
  RETURN NULL;
END;
`

/**
 * Per function: signature (as `to_regprocedure` accepts it), expected body, settings and volatility (`i`, `s`, `v`).
 * The startup check and migration verification compare against it. Volatility is pinned: the candidate function must be
 * STABLE to share the outer statement's snapshot, and the policy function must be STABLE to serve as an index
 * condition.
 */
export const CHUNK_LEXEME_FUNCTION_CONTRACT: readonly {
  readonly signature: string
  readonly body: string
  readonly config: readonly string[]
  readonly volatility: "i" | "s" | "v"
}[] = [
  { signature: "mirabase_fts_keys(text, text, text, tsvector)", body: KEYS_BODY, config: [], volatility: "v" },
  { signature: "mirabase_fts_probe_keys(text, text)", body: PROBE_KEYS_BODY, config: [], volatility: "s" },
  { signature: "mirabase_fts_candidate_ids(text[], text)", body: CANDIDATE_IDS_BODY, config: ["enable_indexscan=off", "enable_seqscan=off", "jit=off"], volatility: "s" },
  { signature: "mirabase_chunk_lexemes_drop(text, text, text, text)", body: DROP_BODY, config: [], volatility: "v" },
  { signature: "mirabase_chunk_lexemes_sync()", body: CHUNK_SYNC_BODY, config: [], volatility: "v" },
  { signature: "mirabase_entry_lexemes_sync()", body: ENTRY_SYNC_BODY, config: [], volatility: "v" },
  { signature: "mirabase_entry_lexemes_rekey(text, integer)", body: REKEY_BODY, config: [], volatility: "v" },
  { signature: "mirabase_chunk_lexemes_removed()", body: REMOVED_BODY, config: [], volatility: "v" },
]

/** Tables, routines and policies of the lexical index, without its one index (`CHUNK_LEXEMES_INDEX_SQL`). */
export const CHUNK_LEXEMES_SCHEMA_SQL = `
CREATE TABLE chunk_lexeme_secret (
  only_row BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (only_row),
  secret BYTEA NOT NULL CHECK (octet_length(secret) = 32)
);
INSERT INTO chunk_lexeme_secret (secret)
VALUES (sha256(convert_to(gen_random_uuid()::text || gen_random_uuid()::text || gen_random_uuid()::text, 'UTF8')));
-- A fingerprint of the secret, kept apart from it: a database whose secret row was replaced (restored from another
-- environment, re-created) no longer matches it, and every key written before stops matching.
INSERT INTO meta (key, value)
SELECT '${CHUNK_LEXEMES_FINGERPRINT_KEY}', ${SECRET_FINGERPRINT} FROM chunk_lexeme_secret AS s;

-- One number per (tenant, Space), handed out by the database: the upper half of every lexeme key.
CREATE TABLE chunk_lexeme_spaces (
  tenant TEXT NOT NULL,
  scope TEXT NOT NULL,
  no BIGINT GENERATED ALWAYS AS IDENTITY (MINVALUE 1 MAXVALUE 2147483647) UNIQUE,
  PRIMARY KEY (tenant, scope)
);

${policyStatements("chunk_lexeme_spaces", tenantPredicate())}
-- A number is retired only with its tenant: deleting it while the tenant still has entries would orphan their keys
-- (the next write would hand the Space a new number). The runtime role has no UPDATE (migrations/deploy.ts).
CREATE POLICY ${CHUNK_LEXEME_SPACES_RETIRE_POLICY} ON chunk_lexeme_spaces AS RESTRICTIVE FOR DELETE USING (
  NOT EXISTS (SELECT 1 FROM entries AS e WHERE e.tenant = chunk_lexeme_spaces.tenant)
);

CREATE FUNCTION mirabase_fts_keys(p_tenant TEXT, p_space TEXT, p_entry TEXT, p_fts TSVECTOR)
RETURNS BIGINT[]
LANGUAGE plpgsql
AS $$${KEYS_BODY}$$;

CREATE FUNCTION mirabase_fts_probe_keys(p_tenant TEXT, p_probe TEXT)
RETURNS BIGINT[]
LANGUAGE plpgsql
STABLE
AS $$${PROBE_KEYS_BODY}$$;

CREATE TABLE chunk_lexemes (
  chunk_id TEXT PRIMARY KEY REFERENCES chunks(id) ON DELETE CASCADE,
  tenant TEXT NOT NULL,
  keys BIGINT[] NOT NULL
)
-- Deleted rows stay reachable from the index until vacuum has passed (GIN keeps no per-tuple dead marks), and a
-- reader's work then still follows them. Vacuum after a fixed number of dead rows, not a share of the table, and
-- always clean the index (by default vacuum skips index cleanup when few pages hold dead rows).
WITH (${CHUNK_LEXEMES_TABLE_OPTIONS.map((option) => option.replace("=", " = ")).join(", ")});

ALTER TABLE chunk_lexemes ENABLE ROW LEVEL SECURITY;
ALTER TABLE chunk_lexemes FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON chunk_lexemes FOR SELECT USING (
  tenant = current_setting('mirabase.tenant', true)
  AND keys && mirabase_fts_probe_keys(current_setting('mirabase.tenant', true), current_setting('mirabase.fts_probe', true))
);
CREATE POLICY chunk_lexemes_insert ON chunk_lexemes FOR INSERT WITH CHECK (
  current_setting('mirabase.tenant', true) = '*' OR tenant = current_setting('mirabase.tenant', true)
);
CREATE POLICY chunk_lexemes_delete ON chunk_lexemes FOR DELETE USING (
  tenant = current_setting('mirabase.tenant', true)
);
CREATE TABLE chunk_lexeme_rekeys (
  tenant TEXT NOT NULL,
  entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  from_space TEXT NOT NULL,
  to_space TEXT NOT NULL,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- The last chunk id a batch finished with; NULL: not started (or started over after another move).
  resume_after TEXT,
  -- When a worker last picked this entry. The queue is served least recently attempted first, so one entry that
  -- keeps failing, or is very large, does not hold up the others.
  attempted_at TIMESTAMPTZ,
  PRIMARY KEY (entry_id, from_space, to_space)
);
CREATE INDEX chunk_lexeme_rekeys_from_ix ON chunk_lexeme_rekeys (tenant, from_space);
CREATE INDEX chunk_lexeme_rekeys_to_ix ON chunk_lexeme_rekeys (tenant, to_space);
CREATE INDEX chunk_lexeme_rekeys_queue_ix ON chunk_lexeme_rekeys (tenant, attempted_at NULLS FIRST, requested_at);

${policyStatements("chunk_lexeme_rekeys", tenantPredicate())}

CREATE FUNCTION mirabase_fts_candidate_ids(p_spaces TEXT[], p_query TEXT)
RETURNS TEXT[]
LANGUAGE plpgsql
STABLE
SET enable_seqscan = off
SET enable_indexscan = off
SET jit = off
AS $$${CANDIDATE_IDS_BODY}$$;

CREATE FUNCTION mirabase_chunk_lexemes_drop(p_tenant TEXT, p_entry TEXT, p_chunk TEXT, p_version TEXT)
RETURNS INTEGER
LANGUAGE plpgsql
AS $$${DROP_BODY}$$;

CREATE FUNCTION mirabase_chunk_lexemes_sync()
RETURNS trigger
LANGUAGE plpgsql
AS $$${CHUNK_SYNC_BODY}$$;

CREATE FUNCTION mirabase_entry_lexemes_sync()
RETURNS trigger
LANGUAGE plpgsql
AS $$${ENTRY_SYNC_BODY}$$;

CREATE FUNCTION mirabase_entry_lexemes_rekey(p_entry TEXT, p_limit INTEGER)
RETURNS INTEGER
LANGUAGE plpgsql
AS $$${REKEY_BODY}$$;

-- "Rows of this Space were removed from chunk_lexemes and vacuum has not passed since." One row per Space.
-- dirty: rows were removed after the last floor was stored. floor: the next transaction id when the worker first
-- read the mark after its last removal; every removal the mark stands for came from a transaction below it. The
-- worker deletes the row once a vacuum it ran itself reports a removable cutoff at or above the floor
-- (recall/lexeme-removals.ts).
CREATE TABLE chunk_lexeme_removals (
  tenant TEXT NOT NULL,
  scope TEXT NOT NULL,
  dirty BOOLEAN NOT NULL DEFAULT TRUE,
  floor XID8,
  marked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant, scope),
  CONSTRAINT chunk_lexeme_removals_floor_ck CHECK (NOT dirty OR floor IS NULL)
);

${policyStatements("chunk_lexeme_removals", tenantPredicate())}

CREATE FUNCTION mirabase_chunk_lexemes_removed()
RETURNS trigger
LANGUAGE plpgsql
AS $$${REMOVED_BODY}$$;

-- Nobody changes a Space's number: not the runtime role (migrations/deploy.ts), not the owner either. Inserting a
-- number (ON CONFLICT DO NOTHING) and retiring a tenant's numbers need INSERT and DELETE only.
REVOKE UPDATE, TRUNCATE ON chunk_lexeme_spaces FROM PUBLIC, CURRENT_USER;

-- The index starts disabled: no trigger maintains the side table and every read uses the statement from before
-- 0128 until an operator runs lexical-index enable (ops/lexical-index.ts), which installs the triggers and
-- backfills, and only then removes this flag.
INSERT INTO meta (key, value) VALUES ('${CHUNK_LEXEMES_DISTRUST_KEY}', '${LEXICAL_INDEX_DISABLED}')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
`

/**
 * The three triggers that maintain the side table. The migration does not create them; `lexical-index enable` creates
 * and `disable` drops them (`ops/lexical-index.ts`). The startup check requires all three or none.
 */
export const CHUNK_LEXEME_TRIGGERS_SQL = `
CREATE TRIGGER chunk_lexemes_sync
  AFTER INSERT OR UPDATE OF id, entry_id, version_id, fts ON chunks
  FOR EACH ROW EXECUTE FUNCTION mirabase_chunk_lexemes_sync();
CREATE TRIGGER entry_lexemes_sync
  AFTER UPDATE OF tenant, collection_id, memory_scope, deleted, superseded_by, current_version_id ON entries
  FOR EACH ROW EXECUTE FUNCTION mirabase_entry_lexemes_sync();
CREATE TRIGGER chunk_lexemes_removed
  AFTER DELETE ON chunk_lexemes
  REFERENCING OLD TABLE AS gone
  FOR EACH STATEMENT EXECUTE FUNCTION mirabase_chunk_lexemes_removed();
`

export const CHUNK_LEXEME_DROP_TRIGGERS_SQL = `
DROP TRIGGER IF EXISTS chunk_lexemes_sync ON chunks;
DROP TRIGGER IF EXISTS entry_lexemes_sync ON entries;
DROP TRIGGER IF EXISTS chunk_lexemes_removed ON chunk_lexemes;
`

/**
 * Read policy that exists only during a backfill. It admits the `*` scope only: the backfill's `ON CONFLICT DO NOTHING`
 * requires new rows to pass a read policy.
 */
export const CHUNK_LEXEMES_BACKFILL_POLICY_SQL = `
CREATE POLICY chunk_lexemes_backfill_read ON chunk_lexemes FOR SELECT USING (
  current_setting('mirabase.tenant', true) = '*'
);
`

/**
 * Backfill. `$1` is the batch of chunk ids; in the full `sql` it is NULL (all). `FOR KEY SHARE OF c`: chunks are
 * deleted concurrently, and without the lock a chunk read here could be gone at insert time and fail the foreign key.
 * `FOR SHARE OF e` (as in the chunk trigger): without it, a batch whose snapshot predates a trash or version change
 * would insert rows that the entry trigger can no longer delete. With the lock, the statement rechecks the entry under
 * READ COMMITTED and skips it if it is no longer searchable.
 */
export const CHUNK_LEXEMES_BACKFILL_SQL = `
INSERT INTO chunk_lexemes (chunk_id, tenant, keys)
SELECT c.id, e.tenant, derived.keys
  FROM chunks AS c
  JOIN entries AS e ON e.id = c.entry_id
 CROSS JOIN LATERAL (SELECT mirabase_fts_keys(e.tenant, e.collection_id, e.id, c.fts) AS keys) AS derived
 WHERE ($1::text[] IS NULL OR c.id = ANY($1::text[]))
   AND ${INDEXABLE("e")}
   AND c.version_id = e.current_version_id
   AND derived.keys IS NOT NULL
   FOR KEY SHARE OF c FOR SHARE OF e
ON CONFLICT (chunk_id) DO NOTHING;
`

export const CHUNK_LEXEMES_INDEX_SQL = `
CREATE INDEX ${CHUNK_LEXEMES_INDEX} ON chunk_lexemes USING gin (keys) WITH (fastupdate = off);
`

/**
 * Check after the backfill: the side table's row count equals the number of chunks that should have a row (entries
 * awaiting rekey are excluded on both sides). Runs in the `*` scope while the backfill read policy exists. On mismatch
 * it raises, and `enable` drops the cursor so that a rerun rebuilds from empty.
 */
export const CHUNK_LEXEMES_BACKFILL_CHECK_SQL = `
DO $$
BEGIN
  IF (SELECT count(*) FROM chunk_lexemes AS l JOIN chunks AS c ON c.id = l.chunk_id
       WHERE NOT EXISTS (SELECT 1 FROM chunk_lexeme_rekeys AS r WHERE r.entry_id = c.entry_id))
     <> (SELECT count(*) FROM chunks AS c JOIN entries AS e ON e.id = c.entry_id
          WHERE length(c.fts) > 0 AND ${INDEXABLE("e")} AND c.version_id = e.current_version_id
            AND char_length(e.tenant) <= 256 AND e.tenant ~ '^[A-Za-z0-9._:@-]+$'
            AND NOT EXISTS (SELECT 1 FROM chunk_lexeme_rekeys AS r WHERE r.entry_id = e.id)) THEN
    RAISE EXCEPTION 'chunk_lexemes_backfill_incomplete' USING ERRCODE = '23514';
  END IF;
END $$;
`

// The full SQL and the steps come from the same source. Deployment runs the steps; the full SQL feeds the checksum and
// replay on an isolated database.
export const CHUNK_LEXEMES_SQL = CHUNK_LEXEMES_SCHEMA_SQL + CHUNK_LEXEMES_INDEX_SQL

export const CHUNK_LEXEMES_CHECKSUM = "fc32faf0c98a3be9b00f047f40ad59ebe3099e52d39a761434268bdfb9c4a996"

export type ChunkLexemePolicyRow = {
  readonly tablename: string
  readonly policyname: string
  readonly permissive: string
  readonly roles: readonly string[]
  readonly cmd: string
  readonly qual: string | null
  readonly with_check: string | null
}

/**
 * All policies on the side table, the Space number table and the removal mark table. Migration verification, the
 * startup check and tests use this statement.
 */
export const CHUNK_LEXEME_POLICIES_SQL = `
SELECT tablename::text AS tablename, policyname::text AS policyname, permissive, roles::text[] AS roles, cmd, qual, with_check
  FROM pg_policies
 WHERE schemaname = current_schema()
   AND tablename IN ('${CHUNK_LEXEMES_TABLE}', '${CHUNK_LEXEME_SPACES_TABLE}', '${CHUNK_LEXEME_REMOVALS_TABLE}')
 ORDER BY tablename COLLATE "C", policyname COLLATE "C"`

const SESSION_TENANT = "current_setting('mirabase.tenant'::text, true)"

const TENANT_PREDICATE_TEXT = `((${SESSION_TENANT} = '*'::text) OR (tenant = ${SESSION_TENANT}))`
const tenantIsolation = (tablename: string): ChunkLexemePolicyRow => ({
  tablename, policyname: "tenant_isolation", permissive: "PERMISSIVE", roles: ["public"], cmd: "ALL",
  qual: TENANT_PREDICATE_TEXT, with_check: TENANT_PREDICATE_TEXT,
})

/**
 * The policies expected after the migration, exactly these six (as `pg_policies` renders them, ordered by table and
 * policy name): three on `chunk_lexemes`; tenant isolation plus the restrictive delete policy on the number table;
 * tenant isolation on the mark table.
 */
export const CHUNK_LEXEME_POLICIES: readonly ChunkLexemePolicyRow[] = [
  tenantIsolation(CHUNK_LEXEME_REMOVALS_TABLE),
  {
    tablename: CHUNK_LEXEME_SPACES_TABLE, policyname: CHUNK_LEXEME_SPACES_RETIRE_POLICY, permissive: "RESTRICTIVE", roles: ["public"], cmd: "DELETE",
    qual: "(NOT (EXISTS ( SELECT 1\n   FROM entries e\n  WHERE (e.tenant = chunk_lexeme_spaces.tenant))))", with_check: null,
  },
  tenantIsolation(CHUNK_LEXEME_SPACES_TABLE),
  {
    tablename: CHUNK_LEXEMES_TABLE, policyname: "chunk_lexemes_delete", permissive: "PERMISSIVE", roles: ["public"], cmd: "DELETE",
    qual: `(tenant = ${SESSION_TENANT})`, with_check: null,
  },
  {
    tablename: CHUNK_LEXEMES_TABLE, policyname: "chunk_lexemes_insert", permissive: "PERMISSIVE", roles: ["public"], cmd: "INSERT",
    qual: null, with_check: `((${SESSION_TENANT} = '*'::text) OR (tenant = ${SESSION_TENANT}))`,
  },
  {
    tablename: CHUNK_LEXEMES_TABLE, policyname: "tenant_isolation", permissive: "PERMISSIVE", roles: ["public"], cmd: "SELECT",
    qual: `((tenant = ${SESSION_TENANT}) AND (keys && mirabase_fts_probe_keys(${SESSION_TENANT}, current_setting('${FTS_PROBE_GUC}'::text, true))))`,
    with_check: null,
  },
]

/**
 * Returns the first mismatch (`table.policy`) if the policies are not exactly those six. With `enabling` true (during
 * the `lexical-index enable` backfill, when no read uses the side table) the policy identical to
 * `CHUNK_LEXEMES_BACKFILL_POLICY_SQL` is also accepted.
 */
export function chunkLexemePolicyMismatch(all: readonly ChunkLexemePolicyRow[], enabling = false): string | undefined {
  const backfill = (row: ChunkLexemePolicyRow): boolean =>
    row.tablename === CHUNK_LEXEMES_TABLE && row.policyname === CHUNK_LEXEMES_BACKFILL_POLICY && row.permissive === "PERMISSIVE"
    && row.cmd === "SELECT" && row.roles.length === 1 && row.roles[0] === "public" && row.with_check === null
    && row.qual === `(${SESSION_TENANT} = '*'::text)`
  const rows = enabling ? all.filter((row) => !backfill(row)) : all
  for (const table of [CHUNK_LEXEME_REMOVALS_TABLE, CHUNK_LEXEME_SPACES_TABLE, CHUNK_LEXEMES_TABLE]) {
    const count = rows.filter((row) => row.tablename === table).length
    const expectedCount = CHUNK_LEXEME_POLICIES.filter((row) => row.tablename === table).length
    if (count !== expectedCount) return `count-${table}-${String(count)}`
  }
  if (rows.length !== CHUNK_LEXEME_POLICIES.length) return `count-${String(rows.length)}`
  for (const [index, expected] of CHUNK_LEXEME_POLICIES.entries()) {
    const row = rows[index]
    const name = `${expected.tablename}.${expected.policyname}`
    if (row === undefined || row.tablename !== expected.tablename || row.policyname !== expected.policyname) return `name-${name}`
    if (row.permissive !== expected.permissive || row.cmd !== expected.cmd) return `kind-${name}`
    if (row.roles.length !== 1 || row.roles[0] !== "public") return `roles-${name}`
    if (row.qual !== expected.qual || row.with_check !== expected.with_check) return `predicate-${name}`
  }
  return undefined
}

export type ChunkLexemeTriggerRow = {
  readonly name: string
  readonly enabled: string
  /**
   * `tgtype` of the trigger's catalog row: bit 0 row-level, bit 1 BEFORE, bit 2 INSERT, bit 3 DELETE, bit 4 UPDATE, bit
   * 6 INSTEAD OF.
   */
  readonly type: number
  readonly columns: readonly string[]
  readonly conditional: boolean
  readonly routine: string | null
}

export type ChunkLexemeFunctionRow = {
  readonly signature: string
  readonly body: string | null
  readonly config: readonly string[] | null
  readonly volatility: string | null
  readonly definer: boolean | null
  readonly executable: boolean | null
}

export type ChunkLexemeShape = {
  readonly rls: boolean | null
  readonly forced: boolean | null
  readonly row_security: boolean | null
  readonly index_valid: boolean | null
  readonly index_method: string | null
  readonly index_columns: string | null
  readonly index_options: readonly string[] | null
  readonly table_options: readonly string[] | null
  /** Other valid indexes on `chunk_lexemes` built on `keys`, whatever their name. */
  readonly extra_key_indexes: readonly string[]
  readonly cascade: boolean
  readonly secret_rows: number
  readonly secret_fingerprint_matches: boolean | null
  /** Objects on the side tables that the migration did not create: user triggers and rules. */
  readonly side_table_hooks: readonly string[]
  /** Other triggers, on any table, whose function body mentions the side table. */
  readonly foreign_triggers: readonly string[]
  readonly replication_role: string
  readonly privileges: readonly boolean[]
  readonly triggers: readonly ChunkLexemeTriggerRow[]
  readonly functions: readonly ChunkLexemeFunctionRow[]
  readonly side_security: readonly { readonly table: string; readonly rls: boolean | null; readonly forced: boolean | null; readonly active: boolean | null }[]
  /** Constraints on the number and mark tables (`table: definition`, sorted). */
  readonly side_constraints: readonly string[]
  /**
   * Columns of the number and mark tables: type, nullability, default, collation, identity (`table.column …`, sorted).
   */
  readonly side_columns: readonly string[]
  /**
   * Side tables that are not ordinary permanent tables (`table:relpersistence`). An UNLOGGED mark table is emptied by a
   * crash, which would return Spaces with deleted rows to the index early.
   */
  readonly unlogged: readonly string[]
  /** The distrust flag in `meta`, or null. It must be present whenever the triggers are absent. */
  readonly distrust_flag: string | null
  /** Chunk id the `lexical-index enable` backfill has reached, or null. The flag must be present whenever it is. */
  readonly enable_cursor: string | null
  /**
   * Identity and sequence of `chunk_lexeme_spaces.no`: `a` is ALWAYS; the sequence does not cycle, runs from 1 to
   * 2^31-1 and increments by 1.
   */
  readonly space_numbers: { readonly identity: string | null; readonly min: string | null; readonly max: string | null; readonly increment: string | null; readonly cycle: boolean | null } | null
}

/**
 * Catalog shape of the side tables, index, foreign key, triggers and functions, and the current role's privileges on
 * them. One round trip, catalog only (plus the row count of the secret table). `$1` is the array of function
 * signatures. Migration verification and the startup check use this statement.
 */
const SIDE_TABLE_OIDS = [CHUNK_LEXEMES_TABLE, CHUNK_LEXEME_REKEYS_TABLE, CHUNK_LEXEME_SECRET_TABLE, CHUNK_LEXEME_SPACES_TABLE, CHUNK_LEXEME_REMOVALS_TABLE]
  .map((table) => `to_regclass('${table}')`).join(", ")

export const CHUNK_LEXEME_SHAPE_SQL = `
SELECT (SELECT c.relrowsecurity FROM pg_class AS c
         WHERE c.oid = to_regclass('${CHUNK_LEXEMES_TABLE}') AND c.relnamespace = current_schema()::regnamespace) AS rls,
       (SELECT c.relforcerowsecurity FROM pg_class AS c WHERE c.oid = to_regclass('${CHUNK_LEXEMES_TABLE}')) AS forced,
       row_security_active(to_regclass('${CHUNK_LEXEMES_TABLE}')) AS row_security,
       (SELECT i.indisvalid AND i.indisready FROM pg_index AS i WHERE i.indexrelid = to_regclass('${CHUNK_LEXEMES_INDEX}')) AS index_valid,
       (SELECT am.amname FROM pg_class AS c JOIN pg_am AS am ON am.oid = c.relam WHERE c.oid = to_regclass('${CHUNK_LEXEMES_INDEX}')) AS index_method,
       (SELECT string_agg(pg_get_indexdef(i.indexrelid, position.n, false), ',' ORDER BY position.n)
          FROM pg_index AS i CROSS JOIN generate_series(1, i.indnatts) AS position(n)
         WHERE i.indexrelid = to_regclass('${CHUNK_LEXEMES_INDEX}') AND i.indrelid = to_regclass('${CHUNK_LEXEMES_TABLE}')) AS index_columns,
       (SELECT c.reloptions FROM pg_class AS c WHERE c.oid = to_regclass('${CHUNK_LEXEMES_INDEX}')) AS index_options,
       (SELECT c.reloptions FROM pg_class AS c WHERE c.oid = to_regclass('${CHUNK_LEXEMES_TABLE}')) AS table_options,
       ARRAY(SELECT i.indexrelid::regclass::text
               FROM pg_index AS i
               JOIN pg_attribute AS a ON a.attrelid = i.indrelid AND a.attname = 'keys' AND a.attnum = ANY(i.indkey::int2[])
              WHERE i.indrelid = to_regclass('${CHUNK_LEXEMES_TABLE}') AND i.indisvalid
                AND i.indexrelid <> to_regclass('${CHUNK_LEXEMES_INDEX}')
              ORDER BY 1) AS extra_key_indexes,
       EXISTS (SELECT 1 FROM pg_constraint AS k
                WHERE k.conrelid = to_regclass('${CHUNK_LEXEMES_TABLE}') AND k.confrelid = to_regclass('chunks')
                  AND k.contype = 'f' AND k.confdeltype = 'c' AND k.convalidated) AS cascade,
       (SELECT count(*)::int FROM ${CHUNK_LEXEME_SECRET_TABLE}) AS secret_rows,
       (SELECT ${SECRET_FINGERPRINT} FROM ${CHUNK_LEXEME_SECRET_TABLE} AS s)
         = (SELECT m.value FROM meta AS m WHERE m.key = '${CHUNK_LEXEMES_FINGERPRINT_KEY}') AS secret_fingerprint_matches,
       ARRAY(SELECT 'trigger ' || t.tgname || ' on ' || t.tgrelid::regclass::text
               FROM pg_trigger AS t
              WHERE NOT t.tgisinternal AND t.tgrelid IN (${SIDE_TABLE_OIDS})
                AND NOT (t.tgrelid = to_regclass('${CHUNK_LEXEMES_TABLE}') AND t.tgname = '${CHUNK_LEXEMES_REMOVED_TRIGGER}')
              UNION ALL
             SELECT 'rule ' || w.rulename || ' on ' || w.ev_class::regclass::text
               FROM pg_rewrite AS w
              WHERE w.ev_class IN (${SIDE_TABLE_OIDS})
              ORDER BY 1) AS side_table_hooks,
       ARRAY(SELECT t.tgname || ' on ' || t.tgrelid::regclass::text
               FROM pg_trigger AS t
               JOIN pg_class AS owner ON owner.oid = t.tgrelid AND owner.relnamespace = current_schema()::regnamespace
               JOIN pg_proc AS routine ON routine.oid = t.tgfoid
              WHERE NOT t.tgisinternal
                AND NOT (t.tgrelid = to_regclass('chunks') AND t.tgname = '${CHUNK_LEXEMES_TRIGGER}')
                AND NOT (t.tgrelid = to_regclass('entries') AND t.tgname = '${ENTRY_LEXEMES_TRIGGER}')
                AND NOT (t.tgrelid = to_regclass('${CHUNK_LEXEMES_TABLE}') AND t.tgname = '${CHUNK_LEXEMES_REMOVED_TRIGGER}')
                AND regexp_replace(routine.prosrc, '--[^\n]*|/[*].*?[*]/', '', 'g') ILIKE '%chunk\\_lexeme%'
              ORDER BY 1) AS foreign_triggers,
       current_setting('session_replication_role') AS replication_role,
       ARRAY[has_table_privilege(to_regclass('${CHUNK_LEXEMES_TABLE}'), 'SELECT'),
             has_table_privilege(to_regclass('${CHUNK_LEXEMES_TABLE}'), 'INSERT'),
             has_table_privilege(to_regclass('${CHUNK_LEXEMES_TABLE}'), 'DELETE'),
             has_table_privilege(to_regclass('${CHUNK_LEXEME_REKEYS_TABLE}'), 'SELECT'),
             has_table_privilege(to_regclass('${CHUNK_LEXEME_REKEYS_TABLE}'), 'INSERT'),
             has_table_privilege(to_regclass('${CHUNK_LEXEME_REKEYS_TABLE}'), 'UPDATE'),
             has_table_privilege(to_regclass('meta'), 'SELECT'),
             has_table_privilege(to_regclass('${CHUNK_LEXEME_SPACES_TABLE}'), 'SELECT'),
             has_table_privilege(to_regclass('${CHUNK_LEXEME_SPACES_TABLE}'), 'INSERT'),
             has_table_privilege(to_regclass('${CHUNK_LEXEME_REMOVALS_TABLE}'), 'SELECT'),
             has_table_privilege(to_regclass('${CHUNK_LEXEME_REMOVALS_TABLE}'), 'INSERT'),
             has_table_privilege(to_regclass('${CHUNK_LEXEME_REMOVALS_TABLE}'), 'DELETE'),
             has_table_privilege(to_regclass('${CHUNK_LEXEME_REKEYS_TABLE}'), 'DELETE'),
             has_table_privilege(to_regclass('${CHUNK_LEXEME_SECRET_TABLE}'), 'SELECT'),
             has_table_privilege(to_regclass('${CHUNK_LEXEME_REMOVALS_TABLE}'), 'UPDATE'),
             has_table_privilege(to_regclass('${CHUNK_LEXEME_SPACES_TABLE}'), 'DELETE'),
             NOT has_table_privilege(to_regclass('${CHUNK_LEXEME_SPACES_TABLE}'), 'UPDATE')] AS privileges,
       COALESCE((SELECT jsonb_agg(jsonb_build_object(
                   'name', t.tgname, 'enabled', t.tgenabled::text, 'type', t.tgtype::int,
                   'columns', ARRAY(SELECT a.attname::text FROM pg_attribute AS a
                                     WHERE a.attrelid = t.tgrelid AND a.attnum = ANY(t.tgattr::int2[]) ORDER BY a.attname),
                   'conditional', t.tgqual IS NOT NULL,
                   'routine', t.tgfoid::regprocedure::text) ORDER BY t.tgname)
                   FROM pg_trigger AS t
                  WHERE NOT t.tgisinternal
                    AND ((t.tgrelid = to_regclass('chunks') AND t.tgname = '${CHUNK_LEXEMES_TRIGGER}')
                      OR (t.tgrelid = to_regclass('entries') AND t.tgname = '${ENTRY_LEXEMES_TRIGGER}')
                      OR (t.tgrelid = to_regclass('${CHUNK_LEXEMES_TABLE}') AND t.tgname = '${CHUNK_LEXEMES_REMOVED_TRIGGER}'))), '[]'::jsonb) AS triggers,
       (SELECT jsonb_agg(jsonb_build_object(
                 'table', t.name, 'rls', c.relrowsecurity, 'forced', c.relforcerowsecurity,
                 'active', CASE WHEN c.oid IS NULL THEN NULL ELSE row_security_active(c.oid) END) ORDER BY t.ord)
          FROM unnest(ARRAY['${CHUNK_LEXEME_SPACES_TABLE}', '${CHUNK_LEXEME_REMOVALS_TABLE}']) WITH ORDINALITY AS t(name, ord)
          LEFT JOIN pg_class AS c ON c.oid = to_regclass(t.name) AND c.relnamespace = current_schema()::regnamespace) AS side_security,
       ARRAY(SELECT d.definition
               FROM (SELECT k.conrelid::regclass::text || ': ' || pg_get_constraintdef(k.oid) AS definition
                       FROM pg_constraint AS k
                      WHERE k.conrelid IN (to_regclass('${CHUNK_LEXEME_SPACES_TABLE}'), to_regclass('${CHUNK_LEXEME_REMOVALS_TABLE}'))
                        AND k.contype IN ('c', 'f', 'p', 'u', 'x', 't')) AS d
              ORDER BY d.definition COLLATE "C") AS side_constraints,
       ARRAY(SELECT d.definition
               FROM (SELECT c.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
                              || CASE WHEN a.attnotnull THEN ' not null' ELSE '' END
                              || COALESCE(' default ' || pg_get_expr(ad.adbin, ad.adrelid), '')
                              || CASE WHEN a.attcollation <> 0 THEN ' collate ' || co.collname ELSE '' END
                              || CASE WHEN a.attidentity <> '' THEN ' identity ' || a.attidentity::text ELSE '' END
                              || CASE WHEN a.attgenerated <> '' THEN ' generated ' || a.attgenerated::text ELSE '' END AS definition
                       FROM pg_attribute AS a
                       JOIN pg_class AS c ON c.oid = a.attrelid
                       LEFT JOIN pg_attrdef AS ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
                       LEFT JOIN pg_collation AS co ON co.oid = a.attcollation
                      WHERE a.attrelid IN (to_regclass('${CHUNK_LEXEME_SPACES_TABLE}'), to_regclass('${CHUNK_LEXEME_REMOVALS_TABLE}'))
                        AND a.attnum > 0 AND NOT a.attisdropped) AS d
              ORDER BY d.definition COLLATE "C") AS side_columns,
       ARRAY(SELECT c.relname::text || ':' || c.relpersistence::text FROM pg_class AS c
              WHERE c.oid IN (${SIDE_TABLE_OIDS}) AND c.relpersistence <> 'p' ORDER BY 1) AS unlogged,
       (SELECT m.value FROM meta AS m WHERE m.key = '${CHUNK_LEXEMES_DISTRUST_KEY}') AS distrust_flag,
       (SELECT m.value FROM meta AS m WHERE m.key = '${CHUNK_LEXEMES_ENABLE_CURSOR_KEY}') AS enable_cursor,
       (SELECT jsonb_build_object('identity', a.attidentity::text, 'min', q.seqmin::text, 'max', q.seqmax::text,
                                  'increment', q.seqincrement::text, 'cycle', q.seqcycle)
          FROM pg_attribute AS a
          LEFT JOIN pg_sequence AS q ON q.seqrelid = to_regclass(pg_get_serial_sequence('${CHUNK_LEXEME_SPACES_TABLE}', 'no'))
         WHERE a.attrelid = to_regclass('${CHUNK_LEXEME_SPACES_TABLE}') AND a.attname = 'no' AND NOT a.attisdropped) AS space_numbers,
       (SELECT jsonb_agg(jsonb_build_object(
                 'signature', f.signature, 'body', p.prosrc, 'config', p.proconfig, 'volatility', p.provolatile::text,
                 'definer', p.prosecdef,
                 'executable', has_function_privilege(p.oid, 'EXECUTE')) ORDER BY f.ord)
          FROM unnest($1::text[]) WITH ORDINALITY AS f(signature, ord)
          LEFT JOIN pg_proc AS p ON p.oid = to_regprocedure(f.signature) AND p.pronamespace = current_schema()::regnamespace) AS functions`

export type ChunkLexemeFault =
  | "row_security_inactive"
  | "policies_outside_contract"
  | "function_missing"
  | "function_not_executable"
  | "security_definer_function"
  | "function_body_changed"
  | "function_config_changed"
  | "function_volatility_changed"
  | "side_table_hooked"
  | "table_options_outside_contract"
  | "constraints_outside_contract"
  | "columns_outside_contract"
  | "disabled_without_flag"
  | "enable_incomplete"
  | "space_numbers_outside_contract"
  | "autovacuum_disabled"
  | "foreign_trigger_on_side_table"
  | "secret_fingerprint_mismatch"
  | "sync_trigger_outside_contract"
  | "index_outside_contract"
  | "cascade_missing"
  | "secret_missing"
  | "table_privileges_missing"
  | "replication_role"

/** Row-level, AFTER, INSERT or UPDATE on `chunks`; row-level, AFTER, UPDATE on `entries`. */
const TRIGGER_CONTRACT: readonly { readonly name: string; readonly type: number; readonly columns: readonly string[]; readonly routine: string }[] = [
  { name: CHUNK_LEXEMES_TRIGGER, type: 1 + 4 + 16, columns: ["entry_id", "fts", "id", "version_id"], routine: "mirabase_chunk_lexemes_sync()" },
  { name: ENTRY_LEXEMES_TRIGGER, type: 1 + 16, columns: ["collection_id", "current_version_id", "deleted", "memory_scope", "superseded_by", "tenant"], routine: "mirabase_entry_lexemes_sync()" },
  // Statement-level, AFTER, DELETE. Without it a Space with deleted rows keeps using the side table, and the deleted
  // content is observable through timing until vacuum.
  { name: CHUNK_LEXEMES_REMOVED_TRIGGER, type: 8, columns: [], routine: "mirabase_chunk_lexemes_removed()" },
]

/**
 * Constraints expected on the number and mark tables, as `pg_get_constraintdef` renders them, in the order of
 * `side_constraints`.
 */
export const SIDE_CONSTRAINTS: readonly string[] = [
  `${CHUNK_LEXEME_REMOVALS_TABLE}: CHECK (((NOT dirty) OR (floor IS NULL)))`,
  `${CHUNK_LEXEME_REMOVALS_TABLE}: PRIMARY KEY (tenant, scope)`,
  `${CHUNK_LEXEME_SPACES_TABLE}: PRIMARY KEY (tenant, scope)`,
  `${CHUNK_LEXEME_SPACES_TABLE}: UNIQUE (no)`,
]

/** Columns expected on the number and mark tables, in the form and order of `side_columns`. */
export const SIDE_COLUMNS: readonly string[] = [
  `${CHUNK_LEXEME_REMOVALS_TABLE}.dirty boolean not null default true`,
  `${CHUNK_LEXEME_REMOVALS_TABLE}.floor xid8`,
  `${CHUNK_LEXEME_REMOVALS_TABLE}.marked_at timestamp with time zone not null default now()`,
  `${CHUNK_LEXEME_REMOVALS_TABLE}.scope text not null collate default`,
  `${CHUNK_LEXEME_REMOVALS_TABLE}.tenant text not null collate default`,
  `${CHUNK_LEXEME_SPACES_TABLE}.no bigint not null identity a`,
  `${CHUNK_LEXEME_SPACES_TABLE}.scope text not null collate default`,
  `${CHUNK_LEXEME_SPACES_TABLE}.tenant text not null collate default`,
]

/** Upper bound of the vacuum threshold. A smaller value only vacuums earlier. */
export const CHUNK_LEXEMES_MAX_VACUUM_THRESHOLD = 2_000

/**
 * Compares the storage parameters by value (`reloptions` keeps the text as written: `true` and `on`, `0.0` and `0` are
 * equal): the scale factor must be 0, the threshold at most 2,000, and index cleanup must not be skipped. Returns a
 * description of the first mismatch.
 */
export function tableOptionsFault(options: readonly string[]): string | undefined {
  const values = new Map(options.map((option) => {
    const at = option.indexOf("=")
    return [at < 0 ? option.toLowerCase() : option.slice(0, at).toLowerCase(), at < 0 ? "" : option.slice(at + 1).trim()] as const
  }))
  const scale = values.get("autovacuum_vacuum_scale_factor")
  // PostgreSQL only stores numeric forms it accepts, so parsing as a JavaScript number suffices (an empty string is not
  // 0).
  if (scale === undefined || scale === "" || Number(scale) !== 0) return `autovacuum_vacuum_scale_factor=${String(scale)}`
  const threshold = values.get("autovacuum_vacuum_threshold")
  if (threshold === undefined || !/^\+?\d+$/u.test(threshold) || Number(threshold) > CHUNK_LEXEMES_MAX_VACUUM_THRESHOLD) return `autovacuum_vacuum_threshold=${String(threshold)}`
  const cleanup = values.get("vacuum_index_cleanup")
  if (cleanup === undefined || !/^(on|true|yes|1)$/iu.test(cleanup)) return `vacuum_index_cleanup=${String(cleanup)}`
  return undefined
}

/**
 * Returns the first mismatch if the catalog shape is not what the migration left. With `runtime` true it also checks
 * what only matters for the connecting role: row-level security applies to it, table privileges, and
 * `session_replication_role`.
 */
export function chunkLexemeShapeFault(shape: ChunkLexemeShape, runtime: boolean): { readonly fault: ChunkLexemeFault; readonly detail: string } | undefined {
  if (shape.rls !== true || shape.forced !== true || (runtime && shape.row_security !== true)) {
    return { fault: "row_security_inactive", detail: `enabled=${String(shape.rls)}, forced=${String(shape.forced)}, active=${String(shape.row_security)}` }
  }
  // The number and mark tables are tenant-isolated too: reading the number table reveals other tenants' Spaces, and
  // writing the mark table could keep another tenant's Space off the index or return it early.
  for (const table of [CHUNK_LEXEME_SPACES_TABLE, CHUNK_LEXEME_REMOVALS_TABLE]) {
    const side = shape.side_security.find((row) => row.table === table)
    if (side?.rls !== true || side.forced !== true || (runtime && side.active !== true)) {
      return { fault: "row_security_inactive", detail: `${table}: enabled=${String(side?.rls)}, forced=${String(side?.forced)}, active=${String(side?.active)}` }
    }
  }
  for (const [index, expected] of CHUNK_LEXEME_FUNCTION_CONTRACT.entries()) {
    const row = shape.functions[index]
    if (row === undefined || row.signature !== expected.signature || row.body === null) return { fault: "function_missing", detail: expected.signature }
    if (row.definer !== false) return { fault: "security_definer_function", detail: expected.signature }
    if (row.body !== expected.body) return { fault: "function_body_changed", detail: expected.signature }
    const config = [...(row.config ?? [])].sort()
    if (config.join(",") !== expected.config.join(",")) return { fault: "function_config_changed", detail: expected.signature }
    if (row.volatility !== expected.volatility) return { fault: "function_volatility_changed", detail: `${expected.signature}: ${String(row.volatility)}` }
    if (runtime && row.executable !== true) return { fault: "function_not_executable", detail: expected.signature }
  }
  // The three triggers are all present (enabled) or all absent. When absent, the distrust flag must be present, or the
  // candidate function would read a table nobody maintains.
  const installed = TRIGGER_CONTRACT.filter((expected) => shape.triggers.some((trigger) => trigger.name === expected.name))
  if (installed.length === 0 && shape.distrust_flag === null) return { fault: "disabled_without_flag", detail: "" }
  // A backfill cursor without the flag means the backfill is incomplete while the candidate function already reads the
  // side table. Only a manual deletion of the flag gets here: `enable` deletes flag and cursor in one transaction.
  if (shape.enable_cursor !== null && shape.distrust_flag === null) return { fault: "enable_incomplete", detail: shape.enable_cursor }
  for (const expected of installed.length === 0 ? [] : TRIGGER_CONTRACT) {
    const row = shape.triggers.find((trigger) => trigger.name === expected.name)
    // 'O' (origin) and 'A' (ALWAYS) fire in the engine's sessions; 'D' and 'R' do not.
    const mismatch = row === undefined ? "missing"
      : row.enabled !== "O" && row.enabled !== "A" ? `tgenabled=${row.enabled}`
      : row.type !== expected.type ? `tgtype=${String(row.type)}`
      : row.columns.join(",") !== expected.columns.join(",") ? `columns=${row.columns.join("+")}`
      : row.conditional ? "when"
      : row.routine === null || row.routine.replace(/^.*\./u, "") !== expected.routine ? `routine=${String(row.routine)}`
      : undefined
    if (mismatch !== undefined) return { fault: "sync_trigger_outside_contract", detail: `${expected.name}: ${mismatch}` }
  }
  if (shape.index_valid !== true || shape.index_method !== "gin" || shape.index_columns !== "keys"
    || !(shape.index_options ?? []).includes("fastupdate=off")) {
    return { fault: "index_outside_contract", detail: `valid=${String(shape.index_valid)}, method=${String(shape.index_method)}, columns=${String(shape.index_columns)}, options=${(shape.index_options ?? []).join("+")}` }
  }
  if (shape.extra_key_indexes.length > 0) {
    // A second index on `keys`, whatever its name, adds a write per chunk, and the planner may choose it although
    // nothing checks its `fastupdate`.
    return { fault: "index_outside_contract", detail: `extra=${shape.extra_key_indexes.join("+")}` }
  }
  // Without the three vacuum parameters, deleted rows stay in the index without bound and reader cost keeps following
  // them. Compared by value: `true`, `0.0` or a smaller threshold are equivalent or stricter.
  const tableOptions = shape.table_options ?? []
  const optionFault = tableOptionsFault(tableOptions)
  if (optionFault !== undefined) return { fault: "table_options_outside_contract", detail: optionFault }
  // Checked at startup only: migration verification runs as the migration role, and test fixtures turn autovacuum off
  // temporarily to pin statistics.
  if (runtime && tableOptions.some((option) => /^autovacuum_enabled=(false|off|0|no)$/iu.test(option))) return { fault: "autovacuum_disabled", detail: "" }
  if (!shape.cascade) return { fault: "cascade_missing", detail: "" }
  // Primary key of the number table and the unique constraint on `no` (two Spaces never share a number; after logical
  // replication a lagging sequence fails writes instead of colliding), primary key of the mark table (one row per
  // Space), and the check that a dirty mark has no floor.
  if (shape.side_constraints.join("; ") !== SIDE_CONSTRAINTS.join("; ")) {
    return { fault: "constraints_outside_contract", detail: shape.side_constraints.join("; ") }
  }
  // Column types, defaults and collations matter: a mark table whose `dirty` defaults to false and `floor` to 0 would
  // create marks that the next vacuum clears, and a case-insensitive collation on `scope` would give two Spaces the
  // same number.
  if (shape.unlogged.length > 0) return { fault: "columns_outside_contract", detail: `not logged: ${shape.unlogged.join(", ")}` }
  if (shape.side_columns.join("; ") !== SIDE_COLUMNS.join("; ")) {
    return { fault: "columns_outside_contract", detail: shape.side_columns.join("; ") }
  }
  // Numbers only grow: identity ALWAYS (callers cannot supply a value), a non-cycling sequence, and a maximum of 2^31-1
  // so that the number fits the high 32 bits and keys stay non-negative.
  const numbers = shape.space_numbers
  if (numbers?.identity !== "a" || numbers.cycle !== false || numbers.min !== "1" || numbers.max !== "2147483647" || numbers.increment !== "1") {
    return { fault: "space_numbers_outside_contract", detail: JSON.stringify(numbers) }
  }
  if (shape.secret_rows !== 1) return { fault: "secret_missing", detail: `rows=${String(shape.secret_rows)}` }
  if (shape.secret_fingerprint_matches !== true) return { fault: "secret_fingerprint_mismatch", detail: "" }
  // A BEFORE trigger returning NULL or an `ON INSERT DO INSTEAD NOTHING` rule on a side table silently drops writes,
  // and a trigger elsewhere that touches the side table can delete rows the sync trigger just wrote. The migration
  // creates none of these, so any is a fault.
  if (shape.side_table_hooks.length > 0) return { fault: "side_table_hooked", detail: shape.side_table_hooks.join("; ") }
  if (shape.foreign_triggers.length > 0) return { fault: "foreign_trigger_on_side_table", detail: shape.foreign_triggers.join("; ") }
  if (runtime && shape.privileges.some((granted) => !granted)) {
    return { fault: "table_privileges_missing", detail: shape.privileges.map((granted) => (granted ? "y" : "n")).join("") }
  }
  if (runtime && shape.replication_role !== "origin") return { fault: "replication_role", detail: shape.replication_role }
  return undefined
}
