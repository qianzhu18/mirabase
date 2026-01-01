/**
 * The schema of the first public release: every table, routine, trigger, index and policy, as one script.
 *
 * Generated with `pg_dump --schema-only --no-owner --no-privileges` and stripped of session settings and schema
 * names, so it installs into the current schema. It is the SQL of core migration 1 (`core-baseline.ts`) and is frozen:
 * its checksum is in the ledger of every database installed from it. A schema change is a new migration, never an
 * edit here.
 */
export const CORE_BASELINE_DDL = `
CREATE FUNCTION assert_one_active_default_space(p_tenant text, p_owner text) RETURNS void
    LANGUAGE plpgsql
    SET search_path FROM CURRENT
    AS $$
DECLARE
  active_spaces INTEGER;
  active_defaults INTEGER;
BEGIN
  IF p_owner IS NULL THEN
    RETURN;
  END IF;
  SELECT count(*)::int,
         count(*) FILTER (WHERE is_default)::int
    INTO active_spaces, active_defaults
    FROM collections
   WHERE tenant = p_tenant
     AND owner_principal_id = p_owner
     AND state = 'active';
  IF active_spaces = 0 THEN
    RETURN;
  END IF;
  IF active_defaults <> 1 THEN
    RAISE EXCEPTION 'principal % in tenant % must have exactly one active default Space',
      p_owner, p_tenant
      USING ERRCODE = '23514', CONSTRAINT = 'collections_active_default_exactly_one_ck';
  END IF;
END;
$$;

CREATE FUNCTION assert_space_owner_membership(p_tenant text, p_space_id text) RETURNS void
    LANGUAGE plpgsql
    SET search_path FROM CURRENT
    AS $$
DECLARE
  expected_owner TEXT;
  matching_rows INTEGER;
  foreign_owner_rows INTEGER;
BEGIN
  SELECT owner_principal_id INTO expected_owner
    FROM collections
   WHERE tenant = p_tenant AND id = p_space_id;
  IF NOT FOUND OR expected_owner IS NULL THEN
    RETURN;
  END IF;

  SELECT count(*) FILTER (WHERE principal_id = expected_owner AND role = 'owner')::int,
         count(*) FILTER (WHERE role = 'owner' AND principal_id <> expected_owner)::int
    INTO matching_rows, foreign_owner_rows
    FROM space_acl
   WHERE tenant = p_tenant AND space_id = p_space_id;
  IF matching_rows <> 1 OR foreign_owner_rows <> 0 THEN
    RAISE EXCEPTION 'Space owner membership must match collections.owner_principal_id'
      USING ERRCODE = '23514', CONSTRAINT = 'space_owner_membership_ck';
  END IF;
END;
$$;

CREATE FUNCTION assign_job_fair_rank() RETURNS trigger
    LANGUAGE plpgsql
    AS $_$
BEGIN
  NEW.fair_class := CASE WHEN NEW.stage IN ('relate', 'classify', 'summarize', 'distill') THEN 1 ELSE 0 END;
  IF NEW.stage = 'parse' AND EXISTS (
    SELECT 1 FROM captures AS cap
     WHERE cap.version_id = NEW.version_id
       AND (lower(COALESCE(cap.meta ->> 'mime', '')) ~ '^(audio|video)/'
            OR (lower(COALESCE(cap.meta ->> 'mime', '')) ~ '^image/' AND lower(COALESCE(cap.meta ->> 'mime', '')) !~ '^image/svg')
            OR lower(COALESCE(cap.meta ->> 'filename', '')) ~ '[.](png|jpe?g|gif|webp|heic|heif|tiff?|bmp|mp3|m4a|wav|aac|ogg|oga|flac|opus|amr|mp4|m4v|mov|mkv|webm|avi)$')
  ) THEN
    NEW.fair_class := 2;
  END IF;
  IF NEW.fair_flow = '' THEN
    NEW.fair_flow := COALESCE((SELECT collection_id FROM entries WHERE id = NEW.entry_id AND tenant = NEW.tenant), '');
  END IF;
  IF NEW.fair_rank IS NOT NULL THEN
    RETURN NEW;
  END IF;
  NEW.fair_rank := GREATEST(
    COALESCE((SELECT max(fair_rank) + 1 FROM jobs
               WHERE tenant = NEW.tenant AND fair_flow = NEW.fair_flow AND fair_class = NEW.fair_class
                 AND status = 'queued'), 0),
    COALESCE((SELECT fair_rank FROM job_fair_frontier WHERE fair_class = NEW.fair_class), 0)
  );
  RETURN NEW;
END;
$_$;

CREATE FUNCTION bump_space_publication_revision(p_tenant text, p_space_id text) RETURNS void
    LANGUAGE plpgsql
    AS $$
BEGIN
  UPDATE collections
     SET publication_revision = publication_revision + 1
   WHERE tenant = p_tenant AND id = p_space_id;
END;
$$;

CREATE FUNCTION cancel_future_reprocess_job() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  requested_at TIMESTAMPTZ;
BEGIN
  SELECT cancel_requested_at
    INTO requested_at
    FROM reprocess_requests
   WHERE target_version_id = NEW.version_id
     AND cancel_requested_at IS NOT NULL
   ORDER BY created_at DESC
   LIMIT 1;
  IF requested_at IS NOT NULL THEN
    NEW.status := 'cancelled';
    NEW.cancel_requested_at := requested_at;
    NEW.error := 'cancelled';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION collections_default_invariant_trigger() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path FROM CURRENT
    AS $$
BEGIN
  IF TG_OP <> 'DELETE' THEN
    PERFORM assert_one_active_default_space(NEW.tenant, NEW.owner_principal_id);
  END IF;
  IF TG_OP <> 'INSERT'
     AND OLD.owner_principal_id IS NOT NULL
     AND (
       TG_OP = 'DELETE'
       OR OLD.tenant IS DISTINCT FROM NEW.tenant
       OR OLD.owner_principal_id IS DISTINCT FROM NEW.owner_principal_id
       OR OLD.is_default IS DISTINCT FROM NEW.is_default
       OR OLD.state IS DISTINCT FROM NEW.state
     ) THEN
    PERFORM assert_one_active_default_space(OLD.tenant, OLD.owner_principal_id);
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION collections_lifecycle_sync_trigger() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  deleted_changed BOOLEAN;
  state_changed BOOLEAN;
  tenant_teardown BOOLEAN;
BEGIN
  IF TG_OP = 'DELETE' THEN
    tenant_teardown := COALESCE(
      current_setting('mirabase.tenant_teardown', true) = OLD.tenant
      AND current_setting('mirabase.tenant', true) = OLD.tenant,
      FALSE
    );
    IF OLD.is_default AND NOT tenant_teardown THEN
      RAISE EXCEPTION 'Default Space cannot be deleted'
        USING ERRCODE = '23514', CONSTRAINT = 'collections_default_protected_ck';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    -- INSERT 无法区分列缺省与显式值；两边任一声明 deleted 都按更安全的删除态收敛。
    IF NEW.deleted OR NEW.state = 'deleted' THEN
      NEW.deleted := TRUE;
      NEW.state := 'deleted';
      NEW.deleted_at := COALESCE(NEW.deleted_at, now());
    ELSE
      NEW.deleted := FALSE;
      NEW.state := 'active';
      NEW.deleted_at := NULL;
    END IF;
    RETURN NEW;
  END IF;

  tenant_teardown := COALESCE(
    current_setting('mirabase.tenant_teardown', true) = OLD.tenant
    AND current_setting('mirabase.tenant', true) = OLD.tenant,
    FALSE
  );

  deleted_changed := NEW.deleted IS DISTINCT FROM OLD.deleted;
  state_changed := NEW.state IS DISTINCT FROM OLD.state;
  IF deleted_changed AND state_changed
     AND NEW.deleted IS DISTINCT FROM (NEW.state = 'deleted') THEN
    RAISE EXCEPTION 'collections.deleted and collections.state disagree'
      USING ERRCODE = '23514', CONSTRAINT = 'collections_deleted_state_ck';
  ELSIF deleted_changed AND NOT state_changed THEN
    NEW.state := CASE WHEN NEW.deleted THEN 'deleted' ELSE 'active' END;
  ELSIF state_changed AND NOT deleted_changed THEN
    NEW.deleted := NEW.state = 'deleted';
  END IF;

  IF NEW.state = 'deleted' THEN
    NEW.deleted_at := COALESCE(NEW.deleted_at, now());
  ELSE
    NEW.deleted_at := NULL;
  END IF;

  IF OLD.is_default AND NOT tenant_teardown AND (
    NOT NEW.is_default
    OR NEW.deleted
    OR NEW.state <> 'active'
    OR NEW.tenant IS DISTINCT FROM OLD.tenant
    OR NEW.owner_principal_id IS DISTINCT FROM OLD.owner_principal_id
  ) THEN
    RAISE EXCEPTION 'Default Space cannot be deleted or reassigned'
      USING ERRCODE = '23514', CONSTRAINT = 'collections_default_protected_ck';
  END IF;

  IF (NEW.deleted IS DISTINCT FROM OLD.deleted OR NEW.state IS DISTINCT FROM OLD.state)
     AND NEW.revision = OLD.revision THEN
    NEW.revision := OLD.revision + 1;
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION collections_publication_revision_trigger() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF ROW(NEW.name, NEW.description, NEW.state, NEW.deleted)
     IS DISTINCT FROM ROW(OLD.name, OLD.description, OLD.state, OLD.deleted)
     AND NEW.publication_revision = OLD.publication_revision THEN
    NEW.publication_revision := OLD.publication_revision + 1;
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION embedding_publication_revision_trigger() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  source_row JSONB;
  affected_chunk TEXT;
BEGIN
  source_row := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  affected_chunk := source_row->>'chunk_id';
  UPDATE collections AS space
     SET publication_revision = space.publication_revision + 1
   WHERE EXISTS (
     SELECT 1
       FROM chunks AS chunk
       JOIN entries AS entry ON entry.id = chunk.entry_id
      WHERE chunk.id = affected_chunk
        AND entry.current_version_id = chunk.version_id
        AND entry.collection_id = space.id
        AND entry.tenant = space.tenant
   );
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

CREATE FUNCTION entry_link_publication_revision_trigger() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  link_tenant TEXT;
  link_entry TEXT;
BEGIN
  link_tenant := CASE WHEN TG_OP = 'DELETE' THEN OLD.tenant ELSE NEW.tenant END;
  link_entry := CASE WHEN TG_OP = 'DELETE' THEN OLD.entry_id ELSE NEW.entry_id END;
  UPDATE collections AS space
     SET publication_revision = space.publication_revision + 1
   WHERE space.tenant = link_tenant
     AND EXISTS (
       SELECT 1 FROM entries AS entry
        WHERE entry.tenant = link_tenant AND entry.id = link_entry
          AND entry.collection_id = space.id
     );
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

CREATE FUNCTION mirabase_canonical_source(value text) RETURNS text
    LANGUAGE plpgsql IMMUTABLE STRICT
    AS $_$
DECLARE parts TEXT[]; authority TEXT; query_text TEXT; path_text TEXT;
BEGIN
  parts := regexp_match(split_part(value, '#', 1), '^(https?)://([^/?]+)([^?]*)(.*)$', 'i');
  IF parts IS NULL THEN RETURN value; END IF;
  authority := lower(parts[2]);
  authority := regexp_replace(authority, '^(www|m|mobile|amp)[.]', '');
  authority := regexp_replace(authority, CASE WHEN lower(parts[1]) = 'https' THEN ':443$' ELSE ':80$' END, '');
  path_text := CASE WHEN parts[3] = '' THEN '/' ELSE parts[3] END;
  SELECT string_agg(param, '&' ORDER BY param) INTO query_text
    FROM unnest(string_to_array(ltrim(parts[4], '?'), '&')) param
    WHERE param <> '' AND lower(split_part(param, '=', 1)) !~ '^(utm_.*|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|spm|igshid|_hsenc|_hsmi)$';
  RETURN lower(parts[1]) || '://' || authority || path_text || CASE WHEN query_text IS NULL THEN '' ELSE '?' || query_text END;
END $_$;

CREATE FUNCTION mirabase_chunk_lexemes_drop(p_tenant text, p_entry text, p_chunk text, p_version text) RETURNS integer
    LANGUAGE plpgsql
    AS $$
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
$$;

CREATE FUNCTION mirabase_chunk_lexemes_removed() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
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
$$;

CREATE FUNCTION mirabase_chunk_lexemes_sync() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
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
  SELECT e.tenant, e.collection_id, e.current_version_id, (e.memory_scope IS NULL AND e.deleted = FALSE AND e.superseded_by IS NULL)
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
$$;

CREATE FUNCTION mirabase_derived_tenant(table_name text, parent_id text) RETURNS text
    LANGUAGE plpgsql STABLE
    AS $$
DECLARE
  derived_tenant TEXT;
BEGIN
  CASE table_name
    WHEN 'artifact_derivations' THEN
      SELECT tenant INTO derived_tenant FROM processing_runs WHERE id = parent_id COLLATE "default";
    WHEN 'artifact_invalidations' THEN
      SELECT tenant INTO derived_tenant FROM artifacts WHERE id = parent_id COLLATE "default";
    WHEN 'captures' THEN
      SELECT entry.tenant INTO derived_tenant
        FROM versions AS version
        JOIN entries AS entry ON entry.id = version.entry_id
       WHERE version.id = parent_id COLLATE "default";
    WHEN 'chunks' THEN
      SELECT tenant INTO derived_tenant FROM entries WHERE id = parent_id COLLATE "default";
    WHEN 'doc_embeddings' THEN
      SELECT tenant INTO derived_tenant FROM entries WHERE id = parent_id COLLATE "default";
    WHEN 'documents' THEN
      SELECT entry.tenant INTO derived_tenant
        FROM versions AS version
        JOIN entries AS entry ON entry.id = version.entry_id
       WHERE version.id = parent_id COLLATE "default";
    WHEN 'embeddings' THEN
      SELECT entry.tenant INTO derived_tenant
        FROM chunks AS chunk
        JOIN entries AS entry ON entry.id = chunk.entry_id
       WHERE chunk.id = parent_id COLLATE "default";
    WHEN 'job_runs' THEN
      SELECT tenant INTO derived_tenant FROM jobs WHERE id = parent_id COLLATE "default";
    WHEN 'principal_identities' THEN
      SELECT tenant INTO derived_tenant FROM principals WHERE id = parent_id COLLATE "default";
    WHEN 'processing_dependencies' THEN
      SELECT tenant INTO derived_tenant FROM artifacts WHERE id = parent_id COLLATE "default";
    WHEN 'purge_blob_candidates' THEN
      SELECT tenant INTO derived_tenant FROM lifecycle_purges WHERE id = parent_id COLLATE "default";
    WHEN 'purged_derivation_hashes' THEN
      SELECT tenant INTO derived_tenant FROM lifecycle_purges WHERE id = parent_id COLLATE "default";
    WHEN 'reprocess_jobs' THEN
      SELECT tenant INTO derived_tenant FROM jobs WHERE id = parent_id COLLATE "default";
    WHEN 'versions' THEN
      SELECT tenant INTO derived_tenant FROM entries WHERE id = parent_id COLLATE "default";
    ELSE
      RAISE EXCEPTION 'unclassified derived tenant lifecycle table';
  END CASE;
  RETURN derived_tenant;
END;
$$;

CREATE FUNCTION mirabase_derived_tenant_lifecycle_write_fence() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  old_tenant TEXT;
  new_tenant TEXT;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    old_tenant := mirabase_derived_tenant(TG_TABLE_NAME, to_jsonb(OLD) ->> TG_ARGV[0]);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    new_tenant := mirabase_derived_tenant(TG_TABLE_NAME, to_jsonb(NEW) ->> TG_ARGV[0]);
  END IF;

  IF old_tenant IS NOT NULL AND (new_tenant IS NULL OR old_tenant <= new_tenant) THEN
    PERFORM mirabase_guard_tenant_lifecycle_write(old_tenant);
  END IF;
  IF new_tenant IS NOT NULL AND new_tenant IS DISTINCT FROM old_tenant THEN
    PERFORM mirabase_guard_tenant_lifecycle_write(new_tenant);
  END IF;
  IF old_tenant IS NOT NULL AND new_tenant IS NOT NULL AND old_tenant > new_tenant THEN
    PERFORM mirabase_guard_tenant_lifecycle_write(old_tenant);
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

CREATE FUNCTION mirabase_direct_space_transition_write_fence() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  old_tenant TEXT;
  new_tenant TEXT;
  old_space TEXT;
  new_space TEXT;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    old_tenant := to_jsonb(OLD) ->> 'tenant';
    old_space := CASE
      WHEN TG_TABLE_NAME = 'sources' THEN
        COALESCE(
          NULLIF(to_jsonb(OLD) ->> 'space_id', ''),
          to_jsonb(OLD) #>> '{config,cloud,mapping,library_id}'
        )
      ELSE to_jsonb(OLD) ->> TG_ARGV[0]
    END;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    new_tenant := to_jsonb(NEW) ->> 'tenant';
    new_space := CASE
      WHEN TG_TABLE_NAME = 'sources' THEN
        COALESCE(
          NULLIF(to_jsonb(NEW) ->> 'space_id', ''),
          to_jsonb(NEW) #>> '{config,cloud,mapping,library_id}'
        )
      ELSE to_jsonb(NEW) ->> TG_ARGV[0]
    END;
  END IF;

  -- Lock (tenant, space) pairs lexicographically so a reverse cross-Space UPDATE
  -- cannot take the opposite collection order and deadlock.
  IF old_tenant IS NOT NULL
     AND (
       new_tenant IS NULL
       OR (old_tenant, COALESCE(old_space, '')) <= (new_tenant, COALESCE(new_space, ''))
     ) THEN
    PERFORM mirabase_guard_space_transition(old_tenant, old_space);
  END IF;
  IF new_tenant IS NOT NULL
     AND (new_tenant, new_space) IS DISTINCT FROM (old_tenant, old_space) THEN
    PERFORM mirabase_guard_space_transition(new_tenant, new_space);
  END IF;
  IF old_tenant IS NOT NULL
     AND new_tenant IS NOT NULL
     AND (old_tenant, COALESCE(old_space, '')) > (new_tenant, COALESCE(new_space, '')) THEN
    PERFORM mirabase_guard_space_transition(old_tenant, old_space);
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

CREATE FUNCTION mirabase_direct_tenant_lifecycle_write_fence() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  old_tenant TEXT;
  new_tenant TEXT;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    old_tenant := to_jsonb(OLD) ->> 'tenant';
  END IF;
  IF TG_OP <> 'DELETE' THEN
    new_tenant := to_jsonb(NEW) ->> 'tenant';
  END IF;

  -- Stable order makes the otherwise-invalid cross-tenant UPDATE shape deadlock-safe too.
  IF old_tenant IS NOT NULL AND (new_tenant IS NULL OR old_tenant <= new_tenant) THEN
    PERFORM mirabase_guard_tenant_lifecycle_write(old_tenant);
  END IF;
  IF new_tenant IS NOT NULL AND new_tenant IS DISTINCT FROM old_tenant THEN
    PERFORM mirabase_guard_tenant_lifecycle_write(new_tenant);
  END IF;
  IF old_tenant IS NOT NULL AND new_tenant IS NOT NULL AND old_tenant > new_tenant THEN
    PERFORM mirabase_guard_tenant_lifecycle_write(old_tenant);
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

CREATE FUNCTION mirabase_entry_lexemes_rekey(p_entry text, p_limit integer) RETURNS integer
    LANGUAGE plpgsql
    AS $$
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
  SELECT e.tenant, e.collection_id, e.current_version_id, (e.memory_scope IS NULL AND e.deleted = FALSE AND e.superseded_by IS NULL)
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
$$;

CREATE FUNCTION mirabase_entry_lexemes_sync() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  was_indexable BOOLEAN := (OLD.memory_scope IS NULL AND OLD.deleted = FALSE AND OLD.superseded_by IS NULL);
  now_indexable BOOLEAN := (NEW.memory_scope IS NULL AND NEW.deleted = FALSE AND NEW.superseded_by IS NULL);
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
    SELECT count(*) INTO size FROM (SELECT 1 FROM chunks AS c WHERE c.entry_id = NEW.id LIMIT 5001) AS counted;
    IF size <= 5000 THEN
      PERFORM mirabase_chunk_lexemes_drop(OLD.tenant, OLD.id, NULL, NULL);
      DELETE FROM chunk_lexeme_rekeys AS r WHERE r.entry_id = NEW.id;
      RETURN NULL;
    END IF;
  ELSIF same_place AND was_indexable THEN
    -- A new current version (publish). The old version's rows go, the new version's chunks get theirs. Both are
    -- bounded here: when either version has more than 2000 chunks the entry is queued instead.
    -- Only the version that was current has rows, so only its chunk ids are read.
    SELECT count(*) INTO size FROM (SELECT 1 FROM chunks AS c WHERE c.version_id = NEW.current_version_id LIMIT 2001) AS counted;
    SELECT count(*) INTO old_size
      FROM (SELECT 1 FROM chunks AS c WHERE c.version_id = OLD.current_version_id LIMIT 2001) AS counted;
    IF size <= 2000 AND old_size <= 2000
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
$$;

CREATE FUNCTION mirabase_entry_owner_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.owner_actor IS DISTINCT FROM OLD.owner_actor THEN
    RAISE EXCEPTION 'entry owner is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION mirabase_fts_candidate_ids(p_spaces text[], p_query text) RETURNS text[]
    LANGUAGE plpgsql STABLE
    SET enable_seqscan TO 'off'
    SET enable_indexscan TO 'off'
    SET jit TO 'off'
    AS $$
DECLARE
  probe TEXT;
  ids TEXT[];
BEGIN
  -- NULL means "do not use me": the caller runs the statement that reads chunks directly.
  IF p_query IS NULL OR p_spaces IS NULL OR cardinality(p_spaces) NOT BETWEEN 1 AND 16 THEN
    RETURN NULL;
  END IF;
  -- The start-up sample found a chunk whose row is missing or wrong (db/db-lexical-guard.ts): nobody uses the
  -- table until an operator has repaired it and removed the flag.
  IF EXISTS (SELECT 1 FROM meta AS m WHERE m.key = 'chunk_lexemes:distrusted') THEN
    RETURN NULL;
  END IF;
  -- Rows of a named Space were removed and no vacuum that started afterwards has finished: the index still leads to
  -- them, and following them would cost work that depends on content this caller cannot search. Until the worker
  -- has seen such a vacuum finish (recall/lexeme-removals.ts), the Space is read without this table.
  IF EXISTS (SELECT 1 FROM chunk_lexeme_removals AS m
              WHERE m.tenant = current_setting('mirabase.tenant', true)
                AND m.scope = ANY(ARRAY(SELECT COALESCE(char_length(named.id)::text || ':' || named.id, '-') FROM unnest(p_spaces) AS named(id)))) THEN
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
    FROM (SELECT l.chunk_id
            FROM chunk_lexemes AS l
           WHERE l.tenant = current_setting('mirabase.tenant', true)
           LIMIT 20001) AS picked;
  PERFORM set_config('mirabase.fts_probe', '', true);
  IF cardinality(ids) > 20000 THEN
    RETURN NULL;
  END IF;
  RETURN COALESCE(ids, ARRAY[]::TEXT[]);
END;
$$;

CREATE FUNCTION mirabase_fts_keys(p_tenant text, p_space text, p_entry text, p_fts tsvector) RETURNS bigint[]
    LANGUAGE plpgsql
    AS $_$
DECLARE
  lexemes TEXT[];
  space_scope TEXT;
  space_no BIGINT;
  keys BIGINT[];
BEGIN
  -- NULL means "this chunk has no row": no lexemes, or a tenant outside the scope alphabet (it can never be a
  -- session tenant, so it is always read by the statement that does not use this table).
  IF p_fts IS NULL OR p_entry IS NULL OR NOT (p_tenant IS NOT NULL AND char_length(p_tenant) <= 256 AND p_tenant ~ '^[A-Za-z0-9._:@-]+$') THEN
    RETURN NULL;
  END IF;
  lexemes := tsvector_to_array(p_fts);
  IF COALESCE(cardinality(lexemes), 0) = 0 THEN
    RETURN NULL;
  END IF;
  -- The Space's number: assigned once, by the database, never derived from the Space id. Two Spaces never share
  -- one, so keys of different Spaces never collide.
  space_scope := COALESCE(char_length(p_space)::text || ':' || p_space, '-');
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
             FROM (SELECT ((space_no) << 32) | ('x' || encode(substring(sha256(s.secret || convert_to(p_tenant || chr(31) || 'l' || space_scope || lexeme, 'UTF8')) FROM 1 FOR 4), 'hex'))::bit(32)::bigint AS value FROM unnest(lexemes) AS lexeme
                   UNION ALL
                   SELECT ('x' || encode(substring(sha256(s.secret || convert_to(p_tenant || chr(31) || 'e' || p_entry, 'UTF8')) FROM 1 FOR 8), 'hex'))::bit(64)::bigint | (-9223372036854775807 - 1)) AS key
            ORDER BY key.value)
    INTO keys
    FROM chunk_lexeme_secret AS s;
  IF keys IS NULL THEN
    RAISE EXCEPTION 'chunk_lexeme_secret has no row' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN keys;
END;
$_$;

CREATE FUNCTION mirabase_fts_probe_keys(p_tenant text, p_probe text) RETURNS bigint[]
    LANGUAGE plpgsql STABLE
    AS $_$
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
  -- no Space or more than 16 of them, a query that is not a plain boolean of lexemes.
  IF p_probe IS NULL OR NOT (p_tenant IS NOT NULL AND char_length(p_tenant) <= 256 AND p_tenant ~ '^[A-Za-z0-9._:@-]+$') THEN
    RETURN NULL;
  END IF;
  -- The secret is read inside each statement, never held in a variable or passed as an argument. No secret row:
  -- the statements below return no row and the result is NULL.
  IF left(p_probe, 1) = 'e' AND char_length(p_probe) > 1 THEN
    SELECT ARRAY[('x' || encode(substring(sha256(s.secret || convert_to(p_tenant || chr(31) || 'e' || substr(p_probe, 2), 'UTF8')) FROM 1 FOR 8), 'hex'))::bit(64)::bigint | (-9223372036854775807 - 1)] INTO keys FROM chunk_lexeme_secret AS s;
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
  SELECT array_agg(DISTINCT COALESCE(char_length(space.id)::text || ':' || space.id, '-'))
    INTO scopes
    FROM jsonb_array_elements_text(spaces::jsonb) AS space(id);
  IF scopes IS NULL OR cardinality(scopes) > 16 THEN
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
  SELECT ARRAY(SELECT DISTINCT ((n.no) << 32) | ('x' || encode(substring(sha256(s.secret || convert_to(p_tenant || chr(31) || 'l' || n.scope || lexeme, 'UTF8')) FROM 1 FOR 4), 'hex'))::bit(32)::bigint
                 FROM chunk_lexeme_spaces AS n CROSS JOIN unnest(lexemes) AS lexeme
                WHERE n.tenant = p_tenant AND n.scope = ANY(scopes))
    INTO keys
    FROM chunk_lexeme_secret AS s;
  RETURN keys;
END;
$_$;

CREATE FUNCTION mirabase_guard_related_space_transition(table_name text, row_data jsonb) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE
  row_tenant TEXT COLLATE "default";
  guarded_space TEXT COLLATE "default";
BEGIN
  row_tenant := row_data ->> 'tenant';
  FOR guarded_space IN
    SELECT entry.collection_id
      FROM entries AS entry
     WHERE entry.tenant = row_tenant
       AND entry.id = row_data ->> 'entry_id'
       AND table_name IN ('entry_folders', 'entry_user_tags', 'structured_rows')
    UNION
    SELECT folder.collection_id
      FROM folders AS folder
     WHERE folder.tenant = row_tenant
       AND folder.id = row_data ->> 'folder_id'
       AND table_name = 'entry_folders'
    UNION
    SELECT tag.collection_id
      FROM user_tags AS tag
     WHERE tag.tenant = row_tenant
       AND tag.id = row_data ->> 'tag_id'
       AND table_name = 'entry_user_tags'
    UNION
    SELECT list.collection_id
      FROM structured_lists AS list
     WHERE list.tenant = row_tenant
       AND list.id = row_data ->> 'list_id'
       AND table_name = 'structured_rows'
    ORDER BY 1
  LOOP
    PERFORM mirabase_guard_space_transition(row_tenant, guarded_space);
  END LOOP;
END;
$$;

CREATE FUNCTION mirabase_guard_space_transition(guarded_tenant text, guarded_space text) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE
  guarded_state TEXT;
BEGIN
  IF guarded_tenant IS NULL OR guarded_space IS NULL OR guarded_space = '' THEN
    RETURN;
  END IF;
  IF current_setting('mirabase.tenant_teardown', true) = guarded_tenant
     OR current_setting('mirabase.space_relocation', true) = guarded_space THEN
    RETURN;
  END IF;
  -- Trigger names fire space_transition before tenant_lifecycle. Take the tenant
  -- KEY SHARE first so this lock cannot invert tenant.delete's exclusive-then-row order.
  PERFORM mirabase_guard_tenant_lifecycle_write(guarded_tenant);
  SELECT state INTO guarded_state
    FROM collections
   WHERE tenant = guarded_tenant AND id = guarded_space
   FOR UPDATE;
  IF guarded_state = 'transitioning' THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P7502',
      MESSAGE = 'Space relocation fence rejected mutation';
  END IF;
END;
$$;

CREATE FUNCTION mirabase_guard_tenant_lifecycle_write(guarded_tenant text) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE
  lifecycle_state TEXT;
BEGIN
  IF guarded_tenant IS NULL OR guarded_tenant = '' THEN
    RETURN;
  END IF;
  IF current_setting('mirabase.tenant_teardown', true) = guarded_tenant THEN
    RETURN;
  END IF;

  INSERT INTO tenant_lifecycle_state (tenant, state)
  VALUES (guarded_tenant, 'active')
  ON CONFLICT (tenant) DO NOTHING;

  SELECT state INTO lifecycle_state
    FROM tenant_lifecycle_state
   WHERE tenant = guarded_tenant
   FOR KEY SHARE;
  IF lifecycle_state IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P7501',
      MESSAGE = 'tenant lifecycle write fence rejected mutation';
  END IF;
END;
$$;

CREATE FUNCTION mirabase_invalidate_generated_sources() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.current_version_id IS NOT DISTINCT FROM OLD.current_version_id THEN RETURN NEW; END IF;
  INSERT INTO artifact_invalidations (id, artifact_id, reason_code)
    SELECT DISTINCT 'inv_' || md5(g.id || ':source_version_changed'), g.id, 'source_version_changed'
    FROM artifacts source JOIN artifact_derivations d ON d.input_artifact_id = source.id AND d.relation = 'generated_from'
    JOIN artifacts g ON g.id = d.output_artifact_id AND g.kind = 'generated' AND g.tenant = NEW.tenant
    WHERE source.entry_id = NEW.id AND source.tenant = NEW.tenant AND source.version_id IS DISTINCT FROM NEW.current_version_id
    ON CONFLICT (id) DO NOTHING;
  RETURN NEW;
END $$;

CREATE FUNCTION mirabase_related_space_transition_write_fence() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    PERFORM mirabase_guard_related_space_transition(TG_TABLE_NAME, to_jsonb(OLD));
  END IF;
  IF TG_OP <> 'DELETE' AND (TG_OP = 'INSERT' OR to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD)) THEN
    PERFORM mirabase_guard_related_space_transition(TG_TABLE_NAME, to_jsonb(NEW));
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

CREATE FUNCTION mirabase_take_rate_tokens(p_buckets text[], p_capacities double precision[]) RETURNS TABLE(out_position integer, out_tokens double precision, out_allowed boolean)
    LANGUAGE plpgsql
    AS $$
DECLARE
  taken_at TIMESTAMPTZ := clock_timestamp();
  refilled DOUBLE PRECISION[];
  enough BOOLEAN;
BEGIN
  IF coalesce(array_length(p_buckets, 1), 0) = 0 OR array_length(p_buckets, 1) <> array_length(p_capacities, 1)
     OR array_length(p_buckets, 1) <> (SELECT count(DISTINCT given) FROM unnest(p_buckets) AS given) THEN
    RAISE EXCEPTION 'mirabase_take_rate_tokens: buckets must be distinct, non-empty and match capacities';
  END IF;
  INSERT INTO developer_rate_buckets (bucket, tokens, updated_at)
    SELECT given.bucket, given.capacity, taken_at FROM unnest(p_buckets, p_capacities) AS given(bucket, capacity)
  ON CONFLICT (bucket) DO NOTHING;
  PERFORM 1 FROM developer_rate_buckets WHERE bucket = ANY (p_buckets) ORDER BY bucket FOR UPDATE;
  SELECT array_agg(
           LEAST(given.capacity, stored.tokens
             + GREATEST(0, extract(epoch FROM taken_at - stored.updated_at)) * given.capacity / 60.0)
           ORDER BY given.pos)
    INTO refilled
    FROM unnest(p_buckets, p_capacities) WITH ORDINALITY AS given(bucket, capacity, pos)
    JOIN developer_rate_buckets AS stored ON stored.bucket = given.bucket;
  SELECT bool_and(value >= 1) INTO enough FROM unnest(refilled) AS value;
  UPDATE developer_rate_buckets AS stored
     SET tokens = given.refilled - CASE WHEN enough THEN 1 ELSE 0 END, updated_at = taken_at
    FROM unnest(p_buckets, refilled) AS given(bucket, refilled)
   WHERE stored.bucket = given.bucket;
  RETURN QUERY SELECT given.pos::int, given.refilled, enough FROM unnest(refilled) WITH ORDINALITY AS given(refilled, pos);
END
$$;

CREATE FUNCTION mirabase_take_slots(p_slots text[], p_limits integer[], p_lease text, p_holder text, p_ttl_seconds integer) RETURNS integer
    LANGUAGE plpgsql
    AS $$
DECLARE
  slot_index INTEGER;
  held INTEGER;
BEGIN
  IF coalesce(array_length(p_slots, 1), 0) = 0 OR array_length(p_slots, 1) <> array_length(p_limits, 1) THEN
    RAISE EXCEPTION 'mirabase_take_slots: slots and limits must be non-empty and the same length';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(ordered.slot, 130))
     FROM (SELECT DISTINCT given.slot FROM unnest(p_slots) AS given(slot) ORDER BY given.slot) AS ordered;
  FOR slot_index IN 1 .. array_length(p_slots, 1) LOOP
    SELECT count(*) INTO held FROM developer_slot_leases
     WHERE slot = p_slots[slot_index] AND expires_at > clock_timestamp();
    IF held >= p_limits[slot_index] THEN
      RETURN slot_index;
    END IF;
  END LOOP;
  INSERT INTO developer_slot_leases (slot, lease_id, holder, expires_at)
    SELECT given.slot, p_lease, p_holder, clock_timestamp() + make_interval(secs => p_ttl_seconds)
      FROM unnest(p_slots) AS given(slot);
  RETURN 0;
END
$$;

CREATE FUNCTION mirabase_version_metadata_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE erasing BOOLEAN;
BEGIN
  -- version_metadata_purge_erasure: only a prepared purge can erase fingerprints.
  erasing := NEW.content_sha256 IS NULL AND NEW.original_sha256 IS NULL
    AND NEW.status = 'deleted' AND NEW.capture_id IS NULL
    AND EXISTS (SELECT 1 FROM entries e JOIN lifecycle_purges p ON p.entry_id = e.id AND p.tenant = e.tenant
      WHERE e.id = OLD.entry_id AND e.deleted = TRUE AND p.phase = 'prepared');
  IF ROW(NEW.actor_kind,NEW.actor_ref,NEW.parent_version_ids,NEW.restored_from,NEW.index_state)
    IS DISTINCT FROM ROW(OLD.actor_kind,OLD.actor_ref,OLD.parent_version_ids,OLD.restored_from,OLD.index_state)
    OR (ROW(NEW.content_sha256,NEW.original_sha256) IS DISTINCT FROM ROW(OLD.content_sha256,OLD.original_sha256)
      AND NOT erasing) THEN
    RAISE EXCEPTION 'version metadata is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION protect_job_run() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  row_tenant TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT tenant INTO row_tenant FROM jobs WHERE id = OLD.job_id;
    IF current_setting('mirabase.tenant_teardown', true) = row_tenant
       AND current_setting('mirabase.tenant', true) = row_tenant THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'job run history is immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD.status <> 'running' THEN
    RAISE EXCEPTION 'terminal job run is immutable' USING ERRCODE = '55000';
  END IF;
  IF ROW(NEW.id, NEW.job_id, NEW.attempt, NEW.lease_token, NEW.worker_id, NEW.started_at)
     IS DISTINCT FROM
     ROW(OLD.id, OLD.job_id, OLD.attempt, OLD.lease_token, OLD.worker_id, OLD.started_at) THEN
    RAISE EXCEPTION 'job run identity is immutable' USING ERRCODE = '55000';
  END IF;
  IF NEW.heartbeat_at < OLD.heartbeat_at OR NEW.lease_expires_at < OLD.lease_expires_at THEN
    RAISE EXCEPTION 'job run lease time cannot move backwards' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION protect_processing_run() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND current_setting('mirabase.tenant_teardown', true) = OLD.tenant
     AND current_setting('mirabase.tenant', true) = OLD.tenant THEN
    RETURN OLD;
  END IF;
  IF OLD.status <> 'running' THEN
    RAISE EXCEPTION 'terminal processing run is immutable' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF ROW(NEW.id, NEW.tenant, NEW.entry_id, NEW.version_id, NEW.job_id, NEW.operation,
         NEW.input_hash, NEW.processor_name, NEW.processor_version, NEW.model_id,
         NEW.config_hash, NEW.started_at, NEW.created_at)
     IS DISTINCT FROM
     ROW(OLD.id, OLD.tenant, OLD.entry_id, OLD.version_id, OLD.job_id, OLD.operation,
         OLD.input_hash, OLD.processor_name, OLD.processor_version, OLD.model_id,
         OLD.config_hash, OLD.started_at, OLD.created_at) THEN
    RAISE EXCEPTION 'processing run identity is immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION protect_space_fork() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF space_publication_teardown_allowed(OLD.tenant) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'Space fork lineage is durable' USING ERRCODE = '55000';
  END IF;
  IF OLD.state = 'ready' THEN
    RAISE EXCEPTION 'completed Space fork is immutable' USING ERRCODE = '55000';
  END IF;
  IF ROW(NEW.id, NEW.tenant, NEW.source_publication_id, NEW.source_publication_version,
         NEW.source_manifest_hash, NEW.target_owner_principal_id, NEW.request_hash,
         NEW.idempotency_key, NEW.id_map, NEW.created_at)
     IS DISTINCT FROM
     ROW(OLD.id, OLD.tenant, OLD.source_publication_id, OLD.source_publication_version,
         OLD.source_manifest_hash, OLD.target_owner_principal_id, OLD.request_hash,
         OLD.idempotency_key, OLD.id_map, OLD.created_at) THEN
    RAISE EXCEPTION 'Space fork identity and remap are immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD.target_space_id IS NOT NULL AND NEW.target_space_id IS DISTINCT FROM OLD.target_space_id THEN
    RAISE EXCEPTION 'Space fork target is immutable once materialized' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION protect_space_publication() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF space_publication_teardown_allowed(OLD.tenant) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'Space publications are append-only' USING ERRCODE = '55000';
  END IF;
  IF ROW(NEW.id, NEW.tenant, NEW.space_id, NEW.version, NEW.source_revision,
         NEW.visibility, NEW.slug, NEW.requested_by, NEW.created_at)
     IS DISTINCT FROM
     ROW(OLD.id, OLD.tenant, OLD.space_id, OLD.version, OLD.source_revision,
         OLD.visibility, OLD.slug, OLD.requested_by, OLD.created_at) THEN
    RAISE EXCEPTION 'Space publication identity is immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD.state = 'building' AND NEW.state = 'ready' THEN
    RETURN NEW;
  END IF;
  IF OLD.state = 'ready' AND NEW.state = 'revoked'
     AND ROW(NEW.manifest_hash, NEW.snapshot_ref, NEW.entry_count, NEW.version_count, NEW.blob_count,
             NEW.taxonomy_count, NEW.list_count, NEW.ready_at)
         IS NOT DISTINCT FROM
         ROW(OLD.manifest_hash, OLD.snapshot_ref, OLD.entry_count, OLD.version_count, OLD.blob_count,
             OLD.taxonomy_count, OLD.list_count, OLD.ready_at) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'ready or revoked Space publication is immutable' USING ERRCODE = '55000';
END;
$$;

CREATE FUNCTION protect_space_publication_snapshot() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'DELETE' AND space_publication_teardown_allowed(OLD.tenant) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'ready Space publication snapshots are append-only'
    USING ERRCODE = '55000';
END;
$$;

CREATE FUNCTION reject_derivation_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  row_tenant TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT tenant INTO row_tenant FROM processing_runs WHERE id = OLD.run_id;
    IF current_setting('mirabase.tenant_teardown', true) = row_tenant
       AND current_setting('mirabase.tenant', true) = row_tenant THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'artifact derivation is immutable' USING ERRCODE = '55000';
END;
$$;

CREATE FUNCTION reject_tier_identity_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.tier IS DISTINCT FROM OLD.tier
     OR NEW.write_intent IS DISTINCT FROM OLD.write_intent
     OR NEW.memory_confirmed IS DISTINCT FROM OLD.memory_confirmed THEN
    RAISE EXCEPTION 'tier identity is immutable; create a reviewed copy'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION require_globally_indexable_chunk() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  eligible BOOLEAN;
BEGIN
  SELECT e.tier = 'knowledge' OR (e.tier = 'memory' AND e.memory_confirmed = TRUE)
    INTO eligible
    FROM chunks c
    JOIN entries e ON e.id = c.entry_id
   WHERE c.id = NEW.chunk_id;
  IF eligible IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'chunk tier is not eligible for durable global indexing'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION require_globally_indexable_entry() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  eligible BOOLEAN;
BEGIN
  SELECT tier = 'knowledge' OR (tier = 'memory' AND memory_confirmed = TRUE)
    INTO eligible
    FROM entries
   WHERE id = NEW.entry_id;
  IF eligible IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'entry tier is not eligible for durable global indexing'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION resolve_legacy_default_space_reference() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path FROM CURRENT
    AS $$
DECLARE
  resolved_space TEXT;
BEGIN
  IF NEW.collection_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.collection_id <> '__mirabase_legacy_default__' THEN
    RETURN NEW;
  END IF;

  SELECT id INTO resolved_space
    FROM collections
   WHERE tenant = NEW.tenant AND legacy_default_space = TRUE
     AND state = 'active' AND deleted = FALSE;

  IF resolved_space IS NULL THEN
    SELECT min(id) INTO resolved_space
      FROM collections
     WHERE tenant = NEW.tenant AND is_default = TRUE
       AND state = 'active' AND deleted = FALSE
    HAVING count(*) = 1;
  END IF;

  IF resolved_space IS NULL THEN
    INSERT INTO collections (
      id, tenant, name, description, metadata, owner_principal_id,
      is_default, legacy_default_space, state
    ) VALUES (
      'col_legacy_' || md5(NEW.tenant), NEW.tenant, 'Personal', NULL, '{}'::jsonb, NULL,
      FALSE, TRUE, 'active'
    )
    ON CONFLICT (tenant) WHERE legacy_default_space DO NOTHING;

    SELECT id INTO resolved_space
      FROM collections
     WHERE tenant = NEW.tenant AND legacy_default_space = TRUE
       AND state = 'active' AND deleted = FALSE;
  END IF;

  IF resolved_space IS NULL THEN
    RAISE EXCEPTION 'legacy default Space could not be resolved'
      USING ERRCODE = '23514', CONSTRAINT = 'legacy_default_space_resolution_ck';
  END IF;
  NEW.collection_id := resolved_space;
  RETURN NEW;
END;
$$;

CREATE FUNCTION scoped_row_publication_revision_trigger() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  old_tenant TEXT;
  old_space TEXT;
  new_tenant TEXT;
  new_space TEXT;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    old_tenant := to_jsonb(OLD)->>'tenant';
    old_space := to_jsonb(OLD)->>'collection_id';
    PERFORM bump_space_publication_revision(old_tenant, old_space);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    new_tenant := to_jsonb(NEW)->>'tenant';
    new_space := to_jsonb(NEW)->>'collection_id';
    IF TG_OP = 'INSERT' OR ROW(new_tenant, new_space) IS DISTINCT FROM ROW(old_tenant, old_space) THEN
      PERFORM bump_space_publication_revision(new_tenant, new_space);
    END IF;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

CREATE FUNCTION space_owner_membership_constraint_trigger() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path FROM CURRENT
    AS $$
BEGIN
  IF TG_TABLE_NAME = 'collections' THEN
    PERFORM assert_space_owner_membership(NEW.tenant, NEW.id);
  ELSE
    IF TG_OP <> 'INSERT' THEN
      PERFORM assert_space_owner_membership(OLD.tenant, OLD.space_id);
    END IF;
    IF TG_OP <> 'DELETE' THEN
      PERFORM assert_space_owner_membership(NEW.tenant, NEW.space_id);
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION space_publication_teardown_allowed(p_tenant text) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
  SELECT COALESCE(
    current_setting('mirabase.tenant_teardown', true) = p_tenant
    AND current_setting('mirabase.tenant', true) = p_tenant,
    FALSE
  )
$$;

CREATE FUNCTION structured_row_publication_revision_trigger() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  row_tenant TEXT;
  row_list TEXT;
BEGIN
  row_tenant := CASE WHEN TG_OP = 'DELETE' THEN OLD.tenant ELSE NEW.tenant END;
  row_list := CASE WHEN TG_OP = 'DELETE' THEN OLD.list_id ELSE NEW.list_id END;
  UPDATE collections AS space
     SET publication_revision = space.publication_revision + 1
   WHERE space.tenant = row_tenant
     AND EXISTS (
       SELECT 1 FROM structured_lists AS list
        WHERE list.tenant = row_tenant AND list.id = row_list
          AND list.collection_id = space.id
     );
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

CREATE FUNCTION sync_space_owner_membership_trigger() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path FROM CURRENT
    AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND OLD.owner_principal_id IS NOT NULL
     AND OLD.owner_principal_id IS DISTINCT FROM NEW.owner_principal_id THEN
    DELETE FROM space_acl
     WHERE tenant = OLD.tenant AND space_id = OLD.id
       AND principal_id = OLD.owner_principal_id AND role = 'owner';
  END IF;

  IF NEW.owner_principal_id IS NOT NULL THEN
    INSERT INTO space_acl (tenant, space_id, principal_id, role)
    VALUES (NEW.tenant, NEW.id, NEW.owner_principal_id, 'owner')
    ON CONFLICT (tenant, space_id, principal_id) DO UPDATE
      SET role = 'owner', updated_at = now();
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION validate_space_publication_snapshot() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  expected_ref TEXT;
  expected_hash TEXT;
BEGIN
  SELECT snapshot_ref, manifest_hash
    INTO expected_ref, expected_hash
    FROM space_publications
   WHERE tenant = NEW.tenant AND id = NEW.publication_id AND state = 'ready';
  IF expected_ref IS NULL OR expected_ref <> NEW.id OR expected_hash <> NEW.manifest_hash THEN
    RAISE EXCEPTION 'Space publication snapshot does not match its ready publication'
      USING ERRCODE = '23514', CONSTRAINT = 'space_publication_snapshot_match_ck';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION version_content_publication_revision_trigger() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  source_row JSONB;
  affected_version TEXT;
BEGIN
  source_row := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  IF TG_TABLE_NAME = 'versions' THEN
    affected_version := source_row->>'id';
    UPDATE collections AS space
       SET publication_revision = space.publication_revision + 1
     WHERE EXISTS (
       SELECT 1 FROM entries AS entry
        WHERE entry.id = source_row->>'entry_id'
          AND entry.current_version_id = affected_version
          AND entry.collection_id = space.id
          AND entry.tenant = space.tenant
     );
  ELSE
    affected_version := source_row->>'version_id';
    UPDATE collections AS space
       SET publication_revision = space.publication_revision + 1
     WHERE EXISTS (
       SELECT 1
         FROM versions AS version
         JOIN entries AS entry ON entry.id = version.entry_id
        WHERE version.id = affected_version
          AND entry.current_version_id = version.id
          AND entry.collection_id = space.id
          AND entry.tenant = space.tenant
     );
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;


SET default_tablespace = '';

SET default_table_access_method = heap;

CREATE TABLE access_events (
    id text NOT NULL,
    tenant text NOT NULL,
    principal_id text NOT NULL,
    client_id text,
    grant_id text,
    action text NOT NULL,
    resource_kind text NOT NULL,
    resource_id text,
    version_id text,
    request_id text,
    trace_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    key_id text,
    space_id text,
    outcome text DEFAULT 'allowed'::text NOT NULL,
    client text,
    client_name text,
    client_version text,
    CONSTRAINT access_events_outcome_ck CHECK ((outcome = ANY (ARRAY['allowed'::text, 'denied'::text, 'failed'::text])))
);

ALTER TABLE ONLY access_events FORCE ROW LEVEL SECURITY;

CREATE TABLE account_memory_items (
    id text NOT NULL,
    tenant text NOT NULL,
    principal_id text NOT NULL,
    kind text NOT NULL,
    status text NOT NULL,
    entry_id text,
    fact_id text,
    claim_id text,
    candidate_id text,
    provenance jsonb,
    value jsonb DEFAULT '{}'::jsonb NOT NULL,
    confidence double precision NOT NULL,
    valid_from timestamp with time zone NOT NULL,
    valid_to timestamp with time zone,
    sensitive boolean DEFAULT false NOT NULL,
    superseded_by text,
    supersedes_id text,
    predecessor_valid_to timestamp with time zone,
    undo_expires_at timestamp with time zone,
    forgotten_key text NOT NULL,
    purge_entry_ids jsonb DEFAULT '[]'::jsonb NOT NULL,
    idempotency_key text NOT NULL,
    input_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT account_memory_items_check CHECK (((valid_to IS NULL) OR (valid_to >= valid_from))),
    CONSTRAINT account_memory_items_check1 CHECK (((status = 'forgotten'::text) OR ((provenance IS NOT NULL) AND (jsonb_typeof(provenance) = 'object'::text)))),
    CONSTRAINT account_memory_items_check2 CHECK (((status <> ALL (ARRAY['candidate'::text, 'rejected'::text])) OR (candidate_id IS NOT NULL))),
    CONSTRAINT account_memory_items_check3 CHECK (((status <> 'forgotten'::text) OR ((entry_id IS NULL) AND (fact_id IS NULL) AND (claim_id IS NULL) AND (candidate_id IS NULL) AND (provenance IS NULL) AND (value = '{}'::jsonb) AND (undo_expires_at IS NULL)))),
    CONSTRAINT account_memory_items_confidence_check CHECK (((confidence >= (0)::double precision) AND (confidence <= (1)::double precision))),
    CONSTRAINT account_memory_items_forgotten_key_check CHECK ((forgotten_key ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT account_memory_items_input_hash_check CHECK ((input_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT account_memory_items_kind_check CHECK ((kind = ANY (ARRAY['role'::text, 'project'::text, 'commitment'::text, 'preference'::text, 'person'::text, 'fact'::text, 'episode_summary'::text, 'interview_answer'::text, 'first_screen_pin'::text, 'ask_less'::text]))),
    CONSTRAINT account_memory_items_purge_entry_ids_check CHECK ((jsonb_typeof(purge_entry_ids) = 'array'::text)),
    CONSTRAINT account_memory_items_status_check CHECK ((status = ANY (ARRAY['active'::text, 'candidate'::text, 'rejected'::text, 'forgotten'::text]))),
    CONSTRAINT account_memory_items_value_check CHECK ((jsonb_typeof(value) = 'object'::text))
);

ALTER TABLE ONLY account_memory_items FORCE ROW LEVEL SECURITY;

CREATE TABLE annotations (
    id text NOT NULL,
    tenant text NOT NULL,
    space_id text NOT NULL,
    entry_id text NOT NULL,
    version_id text NOT NULL,
    kind text NOT NULL,
    body text,
    locators jsonb DEFAULT '[]'::jsonb NOT NULL,
    quote text,
    source_content_hash text NOT NULL,
    anchor_status text DEFAULT 'resolved'::text NOT NULL,
    author_principal_id text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    revision integer DEFAULT 1 NOT NULL,
    CONSTRAINT annotations_anchor_status_ck CHECK ((anchor_status = ANY (ARRAY['resolved'::text, 'orphaned'::text]))),
    CONSTRAINT annotations_edit_after_create_ck CHECK ((updated_at >= created_at)),
    CONSTRAINT annotations_highlight_anchor_ck CHECK (((kind <> 'highlight'::text) OR (jsonb_array_length(locators) > 0))),
    CONSTRAINT annotations_kind_ck CHECK ((kind = ANY (ARRAY['highlight'::text, 'note'::text]))),
    CONSTRAINT annotations_locators_array_ck CHECK ((jsonb_typeof(locators) = 'array'::text)),
    CONSTRAINT annotations_note_body_ck CHECK (((kind <> 'note'::text) OR (btrim(COALESCE(body, ''::text)) <> ''::text))),
    CONSTRAINT annotations_orphan_needs_anchor_ck CHECK (((anchor_status <> 'orphaned'::text) OR (jsonb_array_length(locators) > 0))),
    CONSTRAINT annotations_quote_follows_anchor_ck CHECK (((jsonb_array_length(locators) > 0) = (quote IS NOT NULL))),
    CONSTRAINT annotations_revision_ck CHECK ((revision >= 1))
);

ALTER TABLE ONLY annotations FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE annotations IS 'Version-bound user annotations; mirabase.annotation/1. highlight and note are distinct kinds, not one record with an optional note field. Legacy highlights table stays untouched.';

COMMENT ON COLUMN annotations.version_id IS 'The exact source version this annotation was made against. Never a moving reference to the current version.';

COMMENT ON COLUMN annotations.author_principal_id IS 'Server-verified principal. Request-declared authorship is not an audit fact.';

CREATE TABLE answer_question_log (
    id text NOT NULL,
    tenant text NOT NULL,
    principal_id text NOT NULL,
    trace_id text NOT NULL,
    question text NOT NULL,
    status text NOT NULL,
    reason text,
    history_turns integer DEFAULT 0 NOT NULL,
    scope_fallback boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT answer_question_log_history_turns_check CHECK ((history_turns >= 0)),
    CONSTRAINT answer_question_log_principal_id_check CHECK (((char_length(principal_id) >= 1) AND (char_length(principal_id) <= 256))),
    CONSTRAINT answer_question_log_question_check CHECK (((char_length(question) >= 1) AND (char_length(question) <= 8000))),
    CONSTRAINT answer_question_log_reason_check CHECK (((char_length(reason) >= 1) AND (char_length(reason) <= 64))),
    CONSTRAINT answer_question_log_status_check CHECK ((status = ANY (ARRAY['answered'::text, 'abstained'::text, 'error'::text]))),
    CONSTRAINT answer_question_log_trace_id_check CHECK (((char_length(trace_id) >= 1) AND (char_length(trace_id) <= 128)))
);

ALTER TABLE ONLY answer_question_log FORCE ROW LEVEL SECURITY;

CREATE TABLE answer_question_log_settings (
    tenant text NOT NULL,
    enabled boolean DEFAULT false NOT NULL,
    retention_days integer DEFAULT 30 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT answer_question_log_settings_retention_days_check CHECK (((retention_days >= 1) AND (retention_days <= 365)))
);

ALTER TABLE ONLY answer_question_log_settings FORCE ROW LEVEL SECURITY;

CREATE TABLE api_keys (
    tenant text NOT NULL,
    id text NOT NULL,
    principal_id text NOT NULL,
    name text NOT NULL,
    prefix text NOT NULL,
    secret_hash bytea NOT NULL,
    capabilities text[] NOT NULL,
    allowed_space_ids text[],
    expires_at timestamp with time zone,
    revoked_at timestamp with time zone,
    created_by text NOT NULL,
    issued_by_key_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_used_at timestamp with time zone,
    metadata_scope jsonb,
    CONSTRAINT api_keys_allowed_space_ids_check CHECK (((allowed_space_ids IS NULL) OR (((cardinality(allowed_space_ids) >= 1) AND (cardinality(allowed_space_ids) <= 100)) AND (array_position(allowed_space_ids, NULL::text) IS NULL)))),
    CONSTRAINT api_keys_capabilities_check CHECK (((array_position(capabilities, NULL::text) IS NULL) AND (capabilities <@ ARRAY['knowledge:read'::text, 'knowledge:answer'::text, 'knowledge:write'::text, 'knowledge:manage'::text, 'memory:candidate'::text, 'memory:confirm'::text]))),
    CONSTRAINT api_keys_metadata_scope_ck CHECK (((metadata_scope IS NULL) OR ((jsonb_typeof(metadata_scope) = 'array'::text) AND (jsonb_array_length(metadata_scope) >= 1)))),
    CONSTRAINT api_keys_name_check CHECK (((length(name) >= 1) AND (length(name) <= 256))),
    CONSTRAINT api_keys_prefix_check CHECK (((length(prefix) >= 1) AND (length(prefix) <= 32))),
    CONSTRAINT api_keys_secret_hash_check CHECK ((octet_length(secret_hash) = 32))
);

ALTER TABLE ONLY api_keys FORCE ROW LEVEL SECURITY;

CREATE TABLE api_request_logs (
    tenant text NOT NULL,
    id text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    method text NOT NULL,
    route text NOT NULL,
    status smallint NOT NULL,
    error_code text,
    duration_ms integer NOT NULL,
    auth_kind text NOT NULL,
    principal_id text NOT NULL,
    key_id text,
    space_id text,
    request_id text NOT NULL,
    trace_id text,
    client text NOT NULL,
    client_version text,
    client_name text,
    CONSTRAINT api_request_logs_auth_kind_check CHECK ((auth_kind = ANY (ARRAY['api_key'::text, 'console'::text, 'token'::text]))),
    CONSTRAINT api_request_logs_client_check CHECK (((char_length(client) >= 1) AND (char_length(client) <= 32))),
    CONSTRAINT api_request_logs_client_version_check CHECK (((char_length(client_version) >= 1) AND (char_length(client_version) <= 32))),
    CONSTRAINT api_request_logs_duration_ms_check CHECK ((duration_ms >= 0)),
    CONSTRAINT api_request_logs_error_code_check CHECK (((char_length(error_code) >= 1) AND (char_length(error_code) <= 64))),
    CONSTRAINT api_request_logs_method_check CHECK ((method = ANY (ARRAY['GET'::text, 'HEAD'::text, 'POST'::text, 'PUT'::text, 'PATCH'::text, 'DELETE'::text, 'OPTIONS'::text]))),
    CONSTRAINT api_request_logs_request_id_check CHECK (((char_length(request_id) >= 1) AND (char_length(request_id) <= 128))),
    CONSTRAINT api_request_logs_route_check CHECK (((char_length(route) >= 1) AND (char_length(route) <= 200))),
    CONSTRAINT api_request_logs_status_check CHECK (((status >= 100) AND (status <= 599))),
    CONSTRAINT api_request_logs_trace_id_check CHECK (((char_length(trace_id) >= 1) AND (char_length(trace_id) <= 128)))
);

ALTER TABLE ONLY api_request_logs FORCE ROW LEVEL SECURITY;

CREATE TABLE api_usage_counters (
    tenant text NOT NULL,
    space_id text NOT NULL,
    metric text NOT NULL,
    window_start timestamp with time zone NOT NULL,
    used bigint NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT api_usage_counters_metric_check CHECK ((metric ~ '^[a-z][a-z0-9_]{0,63}$'::text)),
    CONSTRAINT api_usage_counters_used_check CHECK ((used >= 0))
);

ALTER TABLE ONLY api_usage_counters FORCE ROW LEVEL SECURITY;

CREATE TABLE artifact_derivations (
    id text NOT NULL,
    run_id text NOT NULL,
    input_artifact_id text NOT NULL,
    output_artifact_id text NOT NULL,
    relation text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT artifact_derivations_check CHECK ((input_artifact_id <> output_artifact_id)),
    CONSTRAINT artifact_derivations_relation_check CHECK ((relation = ANY (ARRAY['normalized'::text, 'chunked'::text, 'embedded'::text, 'snapshotted'::text, 'published'::text, 'semantically_derived'::text, 'cached'::text, 'traced'::text, 'highlighted'::text, 'tagged'::text, 'generated_from'::text])))
);

ALTER TABLE ONLY artifact_derivations FORCE ROW LEVEL SECURITY;

CREATE TABLE artifact_invalidations (
    id text NOT NULL,
    artifact_id text NOT NULL,
    invalidated_by_run_id text,
    reason_code text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY artifact_invalidations FORCE ROW LEVEL SECURITY;

CREATE TABLE artifacts (
    id text NOT NULL,
    tenant text NOT NULL,
    entry_id text NOT NULL,
    version_id text NOT NULL,
    kind text NOT NULL,
    boundary text NOT NULL,
    source_table text NOT NULL,
    source_id text NOT NULL,
    content_hash text NOT NULL,
    media_type text,
    model_id text,
    created_by_run_id text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT artifacts_boundary_check CHECK ((boundary = ANY (ARRAY['l0_raw'::text, 'l1_normalized'::text, 'l2_index'::text, 'l2_semantic'::text]))),
    CONSTRAINT artifacts_check CHECK ((((kind = ANY (ARRAY['capture'::text, 'snapshot'::text])) AND (boundary = 'l0_raw'::text)) OR ((kind = 'document'::text) AND (boundary = 'l1_normalized'::text)) OR ((kind = ANY (ARRAY['chunk'::text, 'embedding'::text, 'publication'::text, 'cache'::text])) AND (boundary = 'l2_index'::text)) OR ((kind = ANY (ARRAY['semantic'::text, 'trace'::text, 'highlight'::text, 'tag'::text, 'generated'::text])) AND (boundary = 'l2_semantic'::text)))),
    CONSTRAINT artifacts_content_hash_check CHECK ((content_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT artifacts_kind_check CHECK ((kind = ANY (ARRAY['capture'::text, 'document'::text, 'chunk'::text, 'embedding'::text, 'snapshot'::text, 'publication'::text, 'semantic'::text, 'cache'::text, 'trace'::text, 'highlight'::text, 'tag'::text, 'generated'::text]))),
    CONSTRAINT artifacts_source_table_check CHECK ((source_table = ANY (ARRAY['captures'::text, 'documents'::text, 'chunks'::text, 'embeddings'::text, 'snapshots'::text, 'versions'::text, 'facts'::text, 'processing_cache'::text, 'recall_traces'::text, 'highlights'::text, 'event_tags'::text, 'purged_hashes'::text])))
);

ALTER TABLE ONLY artifacts FORCE ROW LEVEL SECURITY;

CREATE TABLE backfill_checkpoints (
    name text NOT NULL,
    cursor_version_id text,
    processed_count integer DEFAULT 0 NOT NULL,
    state_hash text,
    completed boolean DEFAULT false NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT backfill_checkpoints_check CHECK (((completed = false) OR (state_hash IS NOT NULL))),
    CONSTRAINT backfill_checkpoints_processed_count_check CHECK ((processed_count >= 0)),
    CONSTRAINT backfill_checkpoints_state_hash_check CHECK ((state_hash ~ '^[0-9a-f]{64}$'::text))
);

CREATE TABLE branch_checkpoint_nodes (
    tenant text NOT NULL,
    checkpoint_id text NOT NULL,
    path_key text NOT NULL,
    parent_key text NOT NULL,
    path text NOT NULL,
    path_norm text NOT NULL COLLATE pg_catalog."C",
    op text NOT NULL,
    kind text NOT NULL,
    l0_path text,
    object_ref text,
    sha256 text,
    size_bytes bigint,
    mode text,
    media_type text,
    link_target text,
    base_entry_id text,
    base_version_id text,
    updated_by text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT branch_checkpoint_nodes_kind_check CHECK ((kind = ANY (ARRAY['file'::text, 'symlink'::text, 'dir'::text]))),
    CONSTRAINT branch_checkpoint_nodes_link_target_check CHECK (((octet_length(link_target) >= 1) AND (octet_length(link_target) <= 4096))),
    CONSTRAINT branch_checkpoint_nodes_mode_check CHECK ((mode = ANY (ARRAY['644'::text, '755'::text]))),
    CONSTRAINT branch_checkpoint_nodes_op_check CHECK ((op = ANY (ARRAY['put'::text, 'delete'::text]))),
    CONSTRAINT branch_checkpoint_nodes_parent_key_check CHECK ((parent_key ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT branch_checkpoint_nodes_path_check CHECK (((octet_length(path) >= 2) AND (octet_length(path) <= 4096))),
    CONSTRAINT branch_checkpoint_nodes_path_key_check CHECK ((path_key ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT branch_checkpoint_nodes_sha256_check CHECK ((sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT branch_checkpoint_nodes_shape_ck CHECK ((((op = 'put'::text) AND (kind = 'file'::text) AND (num_nonnulls(l0_path, object_ref) = 1) AND (sha256 IS NOT NULL) AND (size_bytes IS NOT NULL) AND (mode IS NOT NULL) AND (media_type IS NOT NULL) AND (link_target IS NULL)) OR ((op = 'put'::text) AND (kind = 'symlink'::text) AND (link_target IS NOT NULL) AND (num_nonnulls(l0_path, object_ref, sha256, size_bytes, media_type) = 0)) OR (((op = 'delete'::text) OR (kind = 'dir'::text)) AND (num_nonnulls(l0_path, object_ref, sha256, size_bytes, media_type, link_target) = 0)))),
    CONSTRAINT branch_checkpoint_nodes_size_bytes_check CHECK ((size_bytes >= 0))
);

ALTER TABLE ONLY branch_checkpoint_nodes FORCE ROW LEVEL SECURITY;

CREATE TABLE branch_checkpoints (
    tenant text NOT NULL,
    id text NOT NULL,
    branch_id text NOT NULL,
    name text NOT NULL,
    git jsonb,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT branch_checkpoints_name_check CHECK (((octet_length(name) >= 1) AND (octet_length(name) <= 255)))
);

ALTER TABLE ONLY branch_checkpoints FORCE ROW LEVEL SECURITY;

CREATE TABLE branch_nodes (
    tenant text NOT NULL,
    branch_id text NOT NULL,
    path_key text NOT NULL,
    parent_key text NOT NULL,
    path text NOT NULL,
    path_norm text NOT NULL COLLATE pg_catalog."C",
    op text NOT NULL,
    kind text NOT NULL,
    l0_path text,
    object_ref text,
    sha256 text,
    size_bytes bigint,
    mode text,
    media_type text,
    link_target text,
    base_entry_id text,
    base_version_id text,
    updated_by text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    change_seq bigint NOT NULL,
    CONSTRAINT branch_nodes_kind_check CHECK ((kind = ANY (ARRAY['file'::text, 'symlink'::text, 'dir'::text]))),
    CONSTRAINT branch_nodes_link_target_check CHECK (((octet_length(link_target) >= 1) AND (octet_length(link_target) <= 4096))),
    CONSTRAINT branch_nodes_mode_check CHECK ((mode = ANY (ARRAY['644'::text, '755'::text]))),
    CONSTRAINT branch_nodes_op_check CHECK ((op = ANY (ARRAY['put'::text, 'delete'::text]))),
    CONSTRAINT branch_nodes_parent_key_check CHECK ((parent_key ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT branch_nodes_path_check CHECK (((octet_length(path) >= 2) AND (octet_length(path) <= 4096))),
    CONSTRAINT branch_nodes_path_key_check CHECK ((path_key ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT branch_nodes_sha256_check CHECK ((sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT branch_nodes_shape_ck CHECK ((((op = 'put'::text) AND (kind = 'file'::text) AND (num_nonnulls(l0_path, object_ref) = 1) AND (sha256 IS NOT NULL) AND (size_bytes IS NOT NULL) AND (mode IS NOT NULL) AND (media_type IS NOT NULL) AND (link_target IS NULL)) OR ((op = 'put'::text) AND (kind = 'symlink'::text) AND (link_target IS NOT NULL) AND (num_nonnulls(l0_path, object_ref, sha256, size_bytes, media_type) = 0)) OR (((op = 'delete'::text) OR (kind = 'dir'::text)) AND (num_nonnulls(l0_path, object_ref, sha256, size_bytes, media_type, link_target) = 0)))),
    CONSTRAINT branch_nodes_size_bytes_check CHECK ((size_bytes >= 0))
);

ALTER TABLE ONLY branch_nodes FORCE ROW LEVEL SECURITY;

CREATE TABLE branch_objects (
    tenant text NOT NULL,
    branch_id text NOT NULL,
    sha256 text NOT NULL,
    l0_path text,
    object_ref text,
    size_bytes bigint NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT branch_objects_location_ck CHECK ((num_nonnulls(l0_path, object_ref) = 1)),
    CONSTRAINT branch_objects_sha256_check CHECK ((sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT branch_objects_size_bytes_check CHECK ((size_bytes >= 0))
);

ALTER TABLE ONLY branch_objects FORCE ROW LEVEL SECURITY;

CREATE TABLE branch_released_blobs (
    tenant text NOT NULL,
    id text NOT NULL,
    l0_path text,
    object_ref text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT branch_released_blobs_location_ck CHECK ((num_nonnulls(l0_path, object_ref) = 1))
);

ALTER TABLE ONLY branch_released_blobs FORCE ROW LEVEL SECURITY;

CREATE TABLE branches (
    tenant text NOT NULL,
    id text NOT NULL,
    space_id text NOT NULL,
    name text NOT NULL,
    parent_branch_id text,
    base_change_seq bigint NOT NULL,
    state text DEFAULT 'active'::text NOT NULL,
    created_by text NOT NULL,
    ttl_days integer NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    closed_at timestamp with time zone,
    change_seq bigint DEFAULT 0 NOT NULL,
    reset_seq bigint DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT branches_base_change_seq_check CHECK ((base_change_seq >= 0)),
    CONSTRAINT branches_closed_ck CHECK (((state = 'active'::text) = (closed_at IS NULL))),
    CONSTRAINT branches_name_check CHECK (((octet_length(name) >= 1) AND (octet_length(name) <= 255))),
    CONSTRAINT branches_state_check CHECK ((state = ANY (ARRAY['active'::text, 'merged'::text, 'abandoned'::text]))),
    CONSTRAINT branches_ttl_days_check CHECK ((ttl_days > 0))
);

ALTER TABLE ONLY branches FORCE ROW LEVEL SECURITY;

CREATE TABLE canonical_entities (
    id text NOT NULL,
    tenant text NOT NULL,
    entity_type text NOT NULL,
    display_name text NOT NULL,
    normalized_name text NOT NULL,
    normalizer_version text NOT NULL,
    first_observed_at timestamp with time zone,
    last_observed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY canonical_entities FORCE ROW LEVEL SECURITY;

CREATE TABLE captures (
    id text NOT NULL,
    version_id text NOT NULL,
    kind text NOT NULL,
    l0_path text,
    meta jsonb,
    provenance jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    object_ref text,
    CONSTRAINT captures_origin_ck CHECK ((num_nonnulls(l0_path, object_ref) = 1))
);

ALTER TABLE ONLY captures FORCE ROW LEVEL SECURITY;

CREATE TABLE change_proposals (
    id text NOT NULL,
    tenant text NOT NULL,
    entry_id text NOT NULL,
    base_version_id text NOT NULL,
    actor_kind text NOT NULL,
    actor_ref text,
    title text NOT NULL,
    description text,
    proposed_version_id text NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    accepted_version_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    handled_at timestamp with time zone,
    handled_by text,
    CONSTRAINT change_proposals_actor_kind_check CHECK ((actor_kind = ANY (ARRAY['user'::text, 'pi'::text, 'agent'::text, 'import'::text, 'system'::text]))),
    CONSTRAINT change_proposals_status_ck CHECK ((status = ANY (ARRAY['open'::text, 'accepted'::text, 'rejected'::text, 'superseded'::text, 'withdrawn'::text])))
);

ALTER TABLE ONLY change_proposals FORCE ROW LEVEL SECURITY;

CREATE TABLE chunk_lexeme_rekeys (
    tenant text NOT NULL,
    entry_id text NOT NULL,
    from_space text NOT NULL,
    to_space text NOT NULL,
    requested_at timestamp with time zone DEFAULT now() NOT NULL,
    resume_after text,
    attempted_at timestamp with time zone
);

ALTER TABLE ONLY chunk_lexeme_rekeys FORCE ROW LEVEL SECURITY;

CREATE TABLE chunk_lexeme_removals (
    tenant text NOT NULL,
    scope text NOT NULL,
    dirty boolean DEFAULT true NOT NULL,
    floor xid8,
    marked_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT chunk_lexeme_removals_floor_ck CHECK (((NOT dirty) OR (floor IS NULL)))
);

ALTER TABLE ONLY chunk_lexeme_removals FORCE ROW LEVEL SECURITY;

CREATE TABLE chunk_lexeme_secret (
    only_row boolean DEFAULT true NOT NULL,
    secret bytea NOT NULL,
    CONSTRAINT chunk_lexeme_secret_only_row_check CHECK (only_row),
    CONSTRAINT chunk_lexeme_secret_secret_check CHECK ((octet_length(secret) = 32))
);

CREATE TABLE chunk_lexeme_spaces (
    tenant text NOT NULL,
    scope text NOT NULL,
    no bigint NOT NULL
);

ALTER TABLE ONLY chunk_lexeme_spaces FORCE ROW LEVEL SECURITY;

ALTER TABLE chunk_lexeme_spaces ALTER COLUMN no ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME chunk_lexeme_spaces_no_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    MAXVALUE 2147483647
    CACHE 1
);

CREATE TABLE chunk_lexemes (
    chunk_id text NOT NULL,
    tenant text NOT NULL,
    keys bigint[] NOT NULL
)
WITH (autovacuum_vacuum_scale_factor='0', autovacuum_vacuum_threshold='2000', vacuum_index_cleanup='on');

ALTER TABLE ONLY chunk_lexemes FORCE ROW LEVEL SECURITY;

CREATE TABLE chunks (
    id text NOT NULL,
    entry_id text NOT NULL,
    version_id text NOT NULL,
    document_id text NOT NULL,
    seq integer NOT NULL,
    text text NOT NULL,
    fts tsvector,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    page integer,
    start_ms integer,
    end_ms integer,
    char_start integer,
    char_end integer,
    evidence_meta jsonb,
    CONSTRAINT chunks_evidence_meta_object CHECK (((evidence_meta IS NULL) OR (jsonb_typeof(evidence_meta) = 'object'::text)))
);

ALTER TABLE ONLY chunks FORCE ROW LEVEL SECURITY;

COMMENT ON COLUMN chunks.page IS 'PDF/扫描件页码（1 起）。只有 pdf 与扫描件模态可填；Office 的幻灯片/工作表走 heading_path。';

COMMENT ON COLUMN chunks.start_ms IS '音视频转写区间起点（毫秒）。';

COMMENT ON COLUMN chunks.end_ms IS '音视频转写区间终点（毫秒，开区间）。';

COMMENT ON COLUMN chunks.char_start IS '块在 documents.content 内的起点，单位 UTF-8 字节（半开区间）。';

COMMENT ON COLUMN chunks.char_end IS '块在 documents.content 内的终点，单位 UTF-8 字节（半开区间）。';

COMMENT ON COLUMN chunks.evidence_meta IS 'Version-bound source evidence locations, text hash and neighbors; mirabase.chunk-evidence/1. Identity, text and Space remain authoritative relational columns.';

CREATE TABLE claim_evidence (
    claim_id text NOT NULL,
    observation_id text NOT NULL,
    tenant text NOT NULL
);

ALTER TABLE ONLY claim_evidence FORCE ROW LEVEL SECURITY;

CREATE TABLE claim_links (
    id text NOT NULL,
    tenant text NOT NULL,
    kind text NOT NULL,
    subject_claim_id text NOT NULL,
    object_claim_id text NOT NULL,
    rule text NOT NULL,
    rule_version text NOT NULL,
    evidence jsonb NOT NULL,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT claim_links_check CHECK ((subject_claim_id <> object_claim_id)),
    CONSTRAINT claim_links_kind_check CHECK ((kind = ANY (ARRAY['supports'::text, 'refutes'::text, 'updates'::text, 'supersedes'::text, 'derived_from'::text])))
);

ALTER TABLE ONLY claim_links FORCE ROW LEVEL SECURITY;

CREATE TABLE claims (
    id text NOT NULL,
    tenant text NOT NULL,
    source_fact_id text NOT NULL,
    statement text NOT NULL,
    content_hash text NOT NULL,
    typing text NOT NULL,
    predicate jsonb,
    polarity text,
    modality text,
    explicitness text,
    valid_from timestamp with time zone,
    valid_to timestamp with time zone,
    recorded_from timestamp with time zone DEFAULT now() NOT NULL,
    recorded_to timestamp with time zone,
    confidence double precision,
    extraction_activity text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT claims_check CHECK (((typing <> 'typed'::text) OR ((predicate IS NOT NULL) AND (polarity IS NOT NULL) AND (modality IS NOT NULL) AND (explicitness IS NOT NULL)))),
    CONSTRAINT claims_check1 CHECK (((typing <> 'untyped'::text) OR ((predicate IS NULL) AND (polarity IS NULL) AND (modality IS NULL) AND (explicitness IS NULL)))),
    CONSTRAINT claims_check2 CHECK (((recorded_to IS NULL) OR (recorded_to >= recorded_from))),
    CONSTRAINT claims_check3 CHECK (((valid_to IS NULL) OR (valid_from IS NOT NULL))),
    CONSTRAINT claims_confidence_check CHECK (((confidence >= (0)::double precision) AND (confidence <= (1)::double precision))),
    CONSTRAINT claims_explicitness_check CHECK ((explicitness = ANY (ARRAY['explicit'::text, 'inferred'::text]))),
    CONSTRAINT claims_modality_check CHECK ((modality = ANY (ARRAY['observed'::text, 'stated'::text, 'planned'::text, 'attempted'::text, 'completed'::text, 'hypothetical'::text, 'inferred'::text]))),
    CONSTRAINT claims_polarity_check CHECK ((polarity = ANY (ARRAY['positive'::text, 'negative'::text]))),
    CONSTRAINT claims_typing_check CHECK ((typing = ANY (ARRAY['untyped'::text, 'typed'::text])))
);

ALTER TABLE ONLY claims FORCE ROW LEVEL SECURITY;

CREATE TABLE cloud_idempotency_ledger (
    tenant text NOT NULL,
    principal_id text NOT NULL,
    idempotency_key text NOT NULL,
    request_fingerprint text NOT NULL,
    response_status integer NOT NULL,
    response_body jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT cloud_idempotency_ledger_expiry_ck CHECK ((expires_at > created_at)),
    CONSTRAINT cloud_idempotency_ledger_fingerprint_ck CHECK ((request_fingerprint ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT cloud_idempotency_ledger_key_ck CHECK (((char_length(idempotency_key) >= 1) AND (char_length(idempotency_key) <= 256))),
    CONSTRAINT cloud_idempotency_ledger_status_ck CHECK (((response_status >= 100) AND (response_status <= 599)))
);

ALTER TABLE ONLY cloud_idempotency_ledger FORCE ROW LEVEL SECURITY;

CREATE TABLE collections (
    id text NOT NULL,
    tenant text NOT NULL,
    name text NOT NULL,
    description text,
    metadata jsonb,
    deleted boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    owner_principal_id text,
    is_default boolean DEFAULT false NOT NULL,
    state text DEFAULT 'active'::text NOT NULL,
    deleted_at timestamp with time zone,
    revision bigint DEFAULT 1 NOT NULL,
    publication_revision bigint DEFAULT 1 NOT NULL,
    legacy_default_space boolean DEFAULT false NOT NULL,
    external_id text,
    CONSTRAINT collections_default_ck CHECK (((NOT is_default) OR ((owner_principal_id IS NOT NULL) AND (state = 'active'::text)))),
    CONSTRAINT collections_deleted_at_ck CHECK ((((state = ANY (ARRAY['active'::text, 'transitioning'::text])) AND (deleted_at IS NULL)) OR ((state = 'deleted'::text) AND (deleted_at IS NOT NULL)))),
    CONSTRAINT collections_deleted_state_ck CHECK ((deleted = (state = 'deleted'::text))),
    CONSTRAINT collections_legacy_default_space_ck CHECK (((NOT legacy_default_space) OR ((owner_principal_id IS NULL) AND (NOT is_default) AND (state = 'active'::text) AND (NOT deleted)))),
    CONSTRAINT collections_publication_revision_ck CHECK ((publication_revision >= 1)),
    CONSTRAINT collections_revision_ck CHECK ((revision >= 1)),
    CONSTRAINT collections_state_ck CHECK ((state = ANY (ARRAY['active'::text, 'transitioning'::text, 'deleted'::text])))
);

ALTER TABLE ONLY collections FORCE ROW LEVEL SECURITY;

CREATE TABLE consolidation_runs (
    id text NOT NULL,
    tenant text NOT NULL,
    status text NOT NULL,
    stage text NOT NULL,
    total_items integer DEFAULT 0 NOT NULL,
    processed_items integer DEFAULT 0 NOT NULL,
    organized_count integer DEFAULT 0 NOT NULL,
    total_days integer DEFAULT 0 NOT NULL,
    processed_days integer DEFAULT 0 NOT NULL,
    fact_count integer DEFAULT 0 NOT NULL,
    last_error text,
    worker_id text,
    lease_token text,
    heartbeat_at timestamp with time zone,
    lease_expires_at timestamp with time zone,
    cancel_requested_at timestamp with time zone,
    trace_id text,
    request_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone,
    CONSTRAINT consolidation_runs_fact_count_check CHECK ((fact_count >= 0)),
    CONSTRAINT consolidation_runs_lease_ck CHECK ((((status = 'running'::text) AND (worker_id IS NOT NULL) AND (lease_token IS NOT NULL) AND (lease_expires_at IS NOT NULL) AND (finished_at IS NULL)) OR ((status <> 'running'::text) AND (lease_token IS NULL) AND (lease_expires_at IS NULL) AND (finished_at IS NOT NULL)))),
    CONSTRAINT consolidation_runs_organized_count_check CHECK ((organized_count >= 0)),
    CONSTRAINT consolidation_runs_processed_days_check CHECK ((processed_days >= 0)),
    CONSTRAINT consolidation_runs_processed_items_check CHECK ((processed_items >= 0)),
    CONSTRAINT consolidation_runs_stage_check CHECK ((stage = ANY (ARRAY['idle'::text, 'indexing'::text, 'classifying'::text, 'understanding'::text]))),
    CONSTRAINT consolidation_runs_status_check CHECK ((status = ANY (ARRAY['running'::text, 'succeeded'::text, 'cancelled'::text, 'failed'::text]))),
    CONSTRAINT consolidation_runs_total_days_check CHECK ((total_days >= 0)),
    CONSTRAINT consolidation_runs_total_items_check CHECK ((total_items >= 0))
);

ALTER TABLE ONLY consolidation_runs FORCE ROW LEVEL SECURITY;

CREATE TABLE context_pack_feedback (
    pack_id text NOT NULL,
    tenant text NOT NULL,
    principal_id text NOT NULL,
    used_citation_ids text[] NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT context_pack_feedback_used_ck CHECK (((cardinality(used_citation_ids) >= 1) AND (cardinality(used_citation_ids) <= 256)))
);

ALTER TABLE ONLY context_pack_feedback FORCE ROW LEVEL SECURITY;

CREATE TABLE cost_alert_deliveries (
    alert_key text NOT NULL,
    day date NOT NULL,
    channel text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone NOT NULL,
    last_attempt_at timestamp with time zone,
    delivered_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT cost_alert_deliveries_attempts_check CHECK ((attempts >= 0)),
    CONSTRAINT cost_alert_deliveries_channel_check CHECK (((char_length(channel) >= 1) AND (char_length(channel) <= 40)))
);

CREATE TABLE cost_alert_notifications (
    alert_key text NOT NULL,
    day date NOT NULL,
    severity text NOT NULL,
    detail jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    delivered_at timestamp with time zone,
    CONSTRAINT cost_alert_notifications_alert_key_check CHECK (((char_length(alert_key) >= 1) AND (char_length(alert_key) <= 200))),
    CONSTRAINT cost_alert_notifications_severity_check CHECK ((severity = ANY (ARRAY['warning'::text, 'critical'::text])))
);

CREATE TABLE cutover_ledger (
    id text NOT NULL,
    chunk_drift_snapshot_id text NOT NULL,
    centroid_drift_snapshot_id text NOT NULL,
    embeddings_pending_count integer NOT NULL,
    doc_embeddings_pending_count integer NOT NULL,
    signed_by text NOT NULL,
    signature text NOT NULL,
    approved_at timestamp with time zone NOT NULL,
    CONSTRAINT cutover_ledger_doc_embeddings_pending_count_check CHECK ((doc_embeddings_pending_count = 0)),
    CONSTRAINT cutover_ledger_embeddings_pending_count_check CHECK ((embeddings_pending_count = 0))
);

CREATE TABLE developer_rate_buckets (
    bucket text NOT NULL,
    tokens double precision NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT developer_rate_buckets_bucket_check CHECK ((bucket ~ '^[0-9a-f]{64}$'::text))
);

CREATE TABLE developer_slot_leases (
    slot text NOT NULL,
    lease_id text NOT NULL,
    holder text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT developer_slot_leases_holder_check CHECK (((char_length(holder) >= 1) AND (char_length(holder) <= 64))),
    CONSTRAINT developer_slot_leases_lease_id_check CHECK (((char_length(lease_id) >= 1) AND (char_length(lease_id) <= 64))),
    CONSTRAINT developer_slot_leases_slot_check CHECK ((slot ~ '^[0-9a-f]{64}$'::text))
);

CREATE TABLE doc_embeddings (
    version_id text NOT NULL,
    entry_id text NOT NULL,
    model text NOT NULL,
    vec_f32 real[]
);

ALTER TABLE ONLY doc_embeddings FORCE ROW LEVEL SECURITY;

CREATE TABLE documents (
    id text NOT NULL,
    version_id text NOT NULL,
    title text,
    content text NOT NULL,
    content_format text DEFAULT 'text'::text NOT NULL,
    meta jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY documents FORCE ROW LEVEL SECURITY;

CREATE TABLE embeddings (
    chunk_id text NOT NULL,
    model text NOT NULL,
    vec_f32 real[]
);

ALTER TABLE ONLY embeddings FORCE ROW LEVEL SECURITY;

CREATE TABLE entity_mentions (
    id text NOT NULL,
    tenant text NOT NULL,
    entity_id text NOT NULL,
    observation_id text NOT NULL,
    surface_text text NOT NULL,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    extraction_activity text NOT NULL
);

ALTER TABLE ONLY entity_mentions FORCE ROW LEVEL SECURITY;

CREATE TABLE entries (
    id text NOT NULL,
    tenant text NOT NULL,
    collection_id text DEFAULT '__mirabase_legacy_default__'::text NOT NULL,
    source_id text,
    source_type text DEFAULT 'api'::text NOT NULL,
    external_id text,
    canonical_url text,
    occurred_at timestamp with time zone,
    current_version_id text,
    latest_version_id text,
    deleted boolean DEFAULT false NOT NULL,
    deletion_status text,
    idempotency_key text,
    input_hash text NOT NULL,
    superseded_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    tier text DEFAULT 'knowledge'::text NOT NULL,
    write_intent text NOT NULL,
    memory_confirmed boolean DEFAULT false NOT NULL,
    deletion_mode text,
    summary text,
    owner_actor text DEFAULT 'user'::text NOT NULL,
    memory_kind text,
    memory_scope text,
    memory_pinned boolean DEFAULT false NOT NULL,
    labels text[] DEFAULT '{}'::text[] NOT NULL,
    memory_exclude boolean DEFAULT false NOT NULL,
    CONSTRAINT entries_deletion_mode_check CHECK ((deletion_mode = ANY (ARRAY['delete'::text, 'purge'::text]))),
    CONSTRAINT entries_memory_confirmation_check CHECK ((((tier = 'memory'::text) AND (memory_confirmed = (write_intent = ANY (ARRAY['confirm'::text, 'promote'::text, 'correct'::text])))) OR ((tier <> 'memory'::text) AND (memory_confirmed = false)))),
    CONSTRAINT entries_memory_kind_check CHECK ((memory_kind = ANY (ARRAY['preference'::text, 'decision'::text, 'progress'::text]))),
    CONSTRAINT entries_memory_pin_kind_ck CHECK (((NOT memory_pinned) OR (memory_kind IS NOT NULL))),
    CONSTRAINT entries_memory_scope_check CHECK (((memory_scope = ANY (ARRAY['project'::text, 'owner'::text])) OR (memory_scope ~ '^agent:.+'::text))),
    CONSTRAINT entries_memory_scope_ck CHECK (((memory_kind IS NULL) OR (memory_scope IS NOT NULL))),
    CONSTRAINT entries_owner_actor_check CHECK (((owner_actor = 'user'::text) OR (owner_actor ~ '^agent:.+'::text))),
    CONSTRAINT entries_tier_check CHECK ((tier = ANY (ARRAY['knowledge'::text, 'memory'::text, 'footprint'::text]))),
    CONSTRAINT entries_write_intent_check CHECK ((((tier = 'knowledge'::text) AND (write_intent = ANY (ARRAY['append'::text, 'upsert'::text, 'publish'::text]))) OR ((tier = 'memory'::text) AND (write_intent = ANY (ARRAY['propose'::text, 'confirm'::text, 'promote'::text, 'correct'::text]))) OR ((tier = 'footprint'::text) AND (write_intent = 'session'::text))))
);

ALTER TABLE ONLY entries FORCE ROW LEVEL SECURITY;

CREATE TABLE entry_delegations (
    tenant text NOT NULL,
    principal_id text NOT NULL,
    grant_id text NOT NULL,
    purpose text NOT NULL,
    actions text[] NOT NULL,
    space_ids text[] NOT NULL,
    expires_at timestamp with time zone,
    revoked_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT entry_delegations_actions_check CHECK (((actions <@ ARRAY['entries.create'::text]) AND (cardinality(actions) <= 1))),
    CONSTRAINT entry_delegations_purpose_check CHECK ((purpose = 'rss'::text)),
    CONSTRAINT entry_delegations_space_ids_check CHECK ((cardinality(space_ids) <= 100))
);

ALTER TABLE ONLY entry_delegations FORCE ROW LEVEL SECURITY;

CREATE TABLE entry_distillations (
    tenant text NOT NULL,
    entry_id text NOT NULL,
    version_id text NOT NULL,
    content_hash text NOT NULL,
    fingerprint text NOT NULL,
    fact_ids text[] DEFAULT '{}'::text[] NOT NULL,
    distilled_at timestamp with time zone DEFAULT now() NOT NULL,
    resumed_at timestamp with time zone
);

ALTER TABLE ONLY entry_distillations FORCE ROW LEVEL SECURITY;

CREATE TABLE entry_folders (
    tenant text NOT NULL,
    entry_id text NOT NULL,
    folder_id text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY entry_folders FORCE ROW LEVEL SECURITY;

CREATE TABLE entry_fresh_text (
    entry_id text NOT NULL,
    tenant text NOT NULL,
    space_id text NOT NULL,
    version_id text NOT NULL,
    text text NOT NULL,
    fts tsvector NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT entry_fresh_text_size_ck CHECK ((octet_length(text) <= 65536))
);

ALTER TABLE ONLY entry_fresh_text FORCE ROW LEVEL SECURITY;

CREATE TABLE entry_user_tags (
    tenant text NOT NULL,
    entry_id text NOT NULL,
    tag_id text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY entry_user_tags FORCE ROW LEVEL SECURITY;

CREATE TABLE episode_relation_embeddings (
    relation_id text NOT NULL,
    tenant text NOT NULL,
    model text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY episode_relation_embeddings FORCE ROW LEVEL SECURITY;

CREATE TABLE episode_relations (
    id text NOT NULL,
    tenant text NOT NULL,
    subject_fact_id text NOT NULL,
    predicate text NOT NULL,
    object_fact_id text NOT NULL,
    valid_from timestamp with time zone,
    sources jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT episode_relations_check CHECK ((subject_fact_id <> object_fact_id))
);

ALTER TABLE ONLY episode_relations FORCE ROW LEVEL SECURITY;

CREATE TABLE episodes (
    id text NOT NULL,
    tenant text NOT NULL,
    entry_id text NOT NULL,
    narrative text NOT NULL,
    model text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    source_hash text,
    fact_ids jsonb
);

ALTER TABLE ONLY episodes FORCE ROW LEVEL SECURITY;

CREATE TABLE event_tags (
    tenant text NOT NULL,
    entry_id text NOT NULL,
    collection text NOT NULL,
    topics jsonb,
    content_role text,
    user_relation text,
    relation_reason text,
    source_metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    analysis_version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    confidence real,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    reading_suitability text,
    CONSTRAINT event_tags_reading_suitability_ck CHECK ((reading_suitability = ANY (ARRAY['readable'::text, 'not_readable'::text, 'uncertain'::text])))
);

ALTER TABLE ONLY event_tags FORCE ROW LEVEL SECURITY;

CREATE TABLE fact_embeddings (
    fact_id text NOT NULL,
    tenant text NOT NULL,
    model text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY fact_embeddings FORCE ROW LEVEL SECURITY;

CREATE TABLE fact_suppressions (
    tenant text NOT NULL,
    scope text NOT NULL,
    fingerprint text NOT NULL,
    space_id text NOT NULL,
    reason text NOT NULL,
    created_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT fact_suppressions_fingerprint_ck CHECK ((fingerprint ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT fact_suppressions_reason_ck CHECK ((reason = ANY (ARRAY['forget'::text, 'correct'::text])))
);

ALTER TABLE ONLY fact_suppressions FORCE ROW LEVEL SECURITY;

CREATE TABLE facts (
    id text NOT NULL,
    tenant text NOT NULL,
    kind text NOT NULL,
    statement text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    review_state text,
    valid_from timestamp with time zone,
    sources jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY facts FORCE ROW LEVEL SECURITY;

CREATE TABLE folder_migration_log (
    tenant text NOT NULL,
    collection_id text NOT NULL,
    entry_id text NOT NULL,
    from_kind text NOT NULL,
    from_id text NOT NULL,
    to_folder_id text NOT NULL,
    decision text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    resolution_status text,
    resolved_at timestamp with time zone,
    CONSTRAINT folder_migration_log_decision_check CHECK ((decision = ANY (ARRAY['kept'::text, 'suggested'::text]))),
    CONSTRAINT folder_migration_log_from_kind_check CHECK ((from_kind = ANY (ARRAY['tag'::text, 'category'::text]))),
    CONSTRAINT folder_migration_resolution_ck CHECK ((((resolution_status IS NULL) AND (resolved_at IS NULL)) OR ((decision = 'suggested'::text) AND (resolution_status IS NOT NULL) AND (resolution_status = ANY (ARRAY['adopted'::text, 'dismissed'::text])) AND (resolved_at IS NOT NULL))))
);

ALTER TABLE ONLY folder_migration_log FORCE ROW LEVEL SECURITY;

CREATE TABLE folders (
    id text NOT NULL,
    tenant text NOT NULL,
    name text NOT NULL,
    parent_id text,
    "position" integer DEFAULT 0 NOT NULL,
    deleted boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    collection_id text DEFAULT '__mirabase_legacy_default__'::text NOT NULL,
    system_key text,
    agent_disconnected boolean DEFAULT false NOT NULL,
    favorite_at timestamp with time zone,
    note text,
    CONSTRAINT folders_note_length_ck CHECK ((char_length(note) <= 200))
);

ALTER TABLE ONLY folders FORCE ROW LEVEL SECURITY;

CREATE TABLE footprints (
    entry_id text NOT NULL,
    version_id text NOT NULL,
    tenant text NOT NULL,
    client_id text NOT NULL,
    session_id text NOT NULL,
    source_type text NOT NULL,
    text text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL
);

ALTER TABLE ONLY footprints FORCE ROW LEVEL SECURITY;

CREATE TABLE highlights (
    id text NOT NULL,
    tenant text NOT NULL,
    entry_id text NOT NULL,
    variant text DEFAULT 'original'::text NOT NULL,
    start_offset integer NOT NULL,
    length integer NOT NULL,
    quote text NOT NULL,
    color text NOT NULL,
    note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    stale_at timestamp with time zone
);

ALTER TABLE ONLY highlights FORCE ROW LEVEL SECURITY;

CREATE TABLE host_content_blob_cleanup_outbox (
    tenant text NOT NULL,
    generation_id text NOT NULL,
    space_id text NOT NULL,
    ref text NOT NULL,
    local_key text NOT NULL,
    object_ref text NOT NULL,
    meta_object_ref text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    last_error text,
    processed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    claim_token text,
    claim_expires_at timestamp with time zone,
    CONSTRAINT host_content_blob_cleanup_attempts_ck CHECK ((attempts >= 0)),
    CONSTRAINT host_content_blob_cleanup_claim_ck CHECK ((((claim_token IS NULL) AND (claim_expires_at IS NULL)) OR ((claim_token IS NOT NULL) AND (claim_expires_at IS NOT NULL))))
);

ALTER TABLE ONLY host_content_blob_cleanup_outbox FORCE ROW LEVEL SECURITY;

CREATE TABLE host_content_blobs (
    tenant text NOT NULL,
    space_id text NOT NULL,
    ref text NOT NULL,
    local_key text NOT NULL,
    object_ref text NOT NULL,
    meta_object_ref text NOT NULL,
    mime text NOT NULL,
    filename text,
    size_bytes bigint NOT NULL,
    checksum_sha256 text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT host_content_blobs_checksum_ck CHECK ((checksum_sha256 <> ''::text)),
    CONSTRAINT host_content_blobs_ref_ck CHECK ((ref ~ '^[a-f0-9]{32}$'::text)),
    CONSTRAINT host_content_blobs_size_ck CHECK ((size_bytes >= 0))
);

ALTER TABLE ONLY host_content_blobs FORCE ROW LEVEL SECURITY;

CREATE TABLE import_identities (
    tenant text NOT NULL,
    source_kind text NOT NULL,
    external_id text NOT NULL,
    content_hash text NOT NULL,
    tier text NOT NULL,
    entry_id text NOT NULL,
    first_run_id text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT import_identities_content_hash_check CHECK ((content_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT import_identities_tier_check CHECK ((tier = ANY (ARRAY['knowledge'::text, 'memory'::text])))
);

ALTER TABLE ONLY import_identities FORCE ROW LEVEL SECURITY;

CREATE TABLE import_items (
    tenant text NOT NULL,
    run_id text NOT NULL,
    "position" integer NOT NULL,
    external_id text NOT NULL,
    content_hash text NOT NULL,
    tier text NOT NULL,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    occurred_at text,
    canonical_url text,
    status text DEFAULT 'pending'::text NOT NULL,
    attempt_count integer DEFAULT 0 NOT NULL,
    claim_token uuid,
    claimed_at timestamp with time zone,
    entry_id text,
    error_code text,
    error_message text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT import_items_attempt_count_check CHECK ((attempt_count >= 0)),
    CONSTRAINT import_items_check CHECK ((((status = 'processing'::text) AND (claim_token IS NOT NULL) AND (claimed_at IS NOT NULL)) OR ((status <> 'processing'::text) AND (claim_token IS NULL) AND (claimed_at IS NULL)))),
    CONSTRAINT import_items_content_hash_check CHECK ((content_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT import_items_position_check CHECK (("position" >= 0)),
    CONSTRAINT import_items_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'processing'::text, 'succeeded'::text, 'skipped'::text, 'failed'::text]))),
    CONSTRAINT import_items_tier_check CHECK ((tier = ANY (ARRAY['knowledge'::text, 'memory'::text])))
);

ALTER TABLE ONLY import_items FORCE ROW LEVEL SECURITY;

CREATE TABLE import_runs (
    id text NOT NULL,
    tenant text NOT NULL,
    source_kind text NOT NULL,
    status text DEFAULT 'queued'::text NOT NULL,
    cancel_requested boolean DEFAULT false NOT NULL,
    total_items integer NOT NULL,
    completed_items integer DEFAULT 0 NOT NULL,
    failed_items integer DEFAULT 0 NOT NULL,
    skipped_items integer DEFAULT 0 NOT NULL,
    checkpoint_position integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    principal_id text,
    library_id text,
    cloud_import_kind text,
    cloud_idempotency_key text,
    cloud_input_hash text,
    cloud_delegation jsonb,
    manifest_ref text,
    CONSTRAINT import_runs_check CHECK ((((completed_items + failed_items) + skipped_items) <= total_items)),
    CONSTRAINT import_runs_check1 CHECK ((checkpoint_position <= total_items)),
    CONSTRAINT import_runs_checkpoint_position_check CHECK ((checkpoint_position >= 0)),
    CONSTRAINT import_runs_cloud_scope_ck CHECK ((((principal_id IS NULL) AND (library_id IS NULL) AND (cloud_import_kind IS NULL) AND (cloud_idempotency_key IS NULL) AND (cloud_input_hash IS NULL) AND (cloud_delegation IS NULL) AND (manifest_ref IS NULL)) OR ((principal_id IS NOT NULL) AND (library_id IS NOT NULL) AND (cloud_import_kind IS NOT NULL) AND (cloud_idempotency_key IS NOT NULL) AND (cloud_input_hash IS NOT NULL) AND ((char_length(principal_id) >= 1) AND (char_length(principal_id) <= 256)) AND ((char_length(library_id) >= 1) AND (char_length(library_id) <= 256)) AND (cloud_import_kind = ANY (ARRAY['urls'::text, 'uploads'::text])) AND ((char_length(cloud_idempotency_key) >= 1) AND (char_length(cloud_idempotency_key) <= 256)) AND (cloud_input_hash ~ '^[0-9a-f]{64}$'::text) AND ((cloud_delegation IS NULL) OR (jsonb_typeof(cloud_delegation) = 'object'::text)) AND (((cloud_import_kind = 'urls'::text) AND (manifest_ref IS NULL)) OR ((cloud_import_kind = 'uploads'::text) AND (manifest_ref IS NOT NULL) AND (manifest_ref ~ '^imf_[a-zA-Z0-9_-]+$'::text)))))),
    CONSTRAINT import_runs_completed_items_check CHECK ((completed_items >= 0)),
    CONSTRAINT import_runs_failed_items_check CHECK ((failed_items >= 0)),
    CONSTRAINT import_runs_skipped_items_check CHECK ((skipped_items >= 0)),
    CONSTRAINT import_runs_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'completed'::text, 'cancelled'::text, 'failed'::text]))),
    CONSTRAINT import_runs_total_items_check CHECK ((total_items >= 0))
);

ALTER TABLE ONLY import_runs FORCE ROW LEVEL SECURITY;

CREATE TABLE infra_cost_daily (
    source text NOT NULL,
    day date NOT NULL,
    service text NOT NULL,
    amount numeric NOT NULL,
    currency text NOT NULL,
    imported_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT infra_cost_daily_currency_check CHECK ((currency ~ '^[A-Z]{3}$'::text)),
    CONSTRAINT infra_cost_daily_service_check CHECK (((char_length(service) >= 1) AND (char_length(service) <= 200))),
    CONSTRAINT infra_cost_daily_source_check CHECK ((source = 'aws_cost_explorer'::text))
);

CREATE TABLE job_fair_frontier (
    fair_class smallint NOT NULL,
    fair_rank bigint NOT NULL,
    CONSTRAINT job_fair_frontier_fair_class_check CHECK ((fair_class = ANY (ARRAY[0, 1, 2])))
);

CREATE TABLE job_queue_pauses (
    tenant text NOT NULL,
    paused_at timestamp with time zone DEFAULT now() NOT NULL,
    paused_by text NOT NULL,
    reason text,
    CONSTRAINT job_queue_pauses_paused_by_check CHECK (((char_length(paused_by) >= 1) AND (char_length(paused_by) <= 256))),
    CONSTRAINT job_queue_pauses_reason_check CHECK (((reason IS NULL) OR ((char_length(reason) >= 1) AND (char_length(reason) <= 500))))
);

ALTER TABLE ONLY job_queue_pauses FORCE ROW LEVEL SECURITY;

CREATE TABLE job_runs (
    id text NOT NULL,
    job_id text NOT NULL,
    attempt integer NOT NULL,
    lease_token text NOT NULL,
    worker_id text NOT NULL,
    status text NOT NULL,
    error_code text,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    heartbeat_at timestamp with time zone DEFAULT now() NOT NULL,
    lease_expires_at timestamp with time zone NOT NULL,
    finished_at timestamp with time zone,
    CONSTRAINT job_runs_attempt_check CHECK ((attempt > 0)),
    CONSTRAINT job_runs_check CHECK ((((status = 'running'::text) AND (finished_at IS NULL) AND (error_code IS NULL)) OR ((status = 'succeeded'::text) AND (finished_at IS NOT NULL) AND (error_code IS NULL)) OR ((status = ANY (ARRAY['failed'::text, 'cancelled'::text, 'abandoned'::text, 'not_configured'::text])) AND (finished_at IS NOT NULL) AND (error_code IS NOT NULL)))),
    CONSTRAINT job_runs_status_check CHECK ((status = ANY (ARRAY['running'::text, 'succeeded'::text, 'failed'::text, 'cancelled'::text, 'abandoned'::text, 'not_configured'::text])))
);

ALTER TABLE ONLY job_runs FORCE ROW LEVEL SECURITY;

CREATE TABLE job_worker_processes (
    process_id text NOT NULL,
    version text NOT NULL,
    started_at timestamp with time zone NOT NULL,
    heartbeat_at timestamp with time zone DEFAULT now() NOT NULL,
    slots integer NOT NULL,
    busy integer NOT NULL,
    stats jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT job_worker_processes_busy_check CHECK ((busy >= 0)),
    CONSTRAINT job_worker_processes_process_id_check CHECK (((char_length(process_id) >= 1) AND (char_length(process_id) <= 64))),
    CONSTRAINT job_worker_processes_slots_check CHECK ((slots >= 0)),
    CONSTRAINT job_worker_processes_version_check CHECK (((char_length(version) >= 1) AND (char_length(version) <= 64)))
);

CREATE TABLE jobs (
    id text NOT NULL,
    entry_id text NOT NULL,
    version_id text NOT NULL,
    stage text NOT NULL,
    status text DEFAULT 'queued'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    run_after timestamp with time zone DEFAULT now() NOT NULL,
    error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    claim_sequence integer DEFAULT 0 NOT NULL,
    worker_id text,
    lease_token text,
    heartbeat_at timestamp with time zone,
    lease_expires_at timestamp with time zone,
    cancel_requested_at timestamp with time zone,
    tenant text NOT NULL,
    trace_id text,
    request_id text,
    fair_rank bigint NOT NULL,
    api_key_id text,
    principal_id text,
    route text,
    dead_reason text,
    retry_rounds smallint DEFAULT 0 NOT NULL,
    fair_flow text DEFAULT ''::text NOT NULL,
    fair_class smallint DEFAULT 0 NOT NULL,
    parked boolean DEFAULT false NOT NULL,
    slot_at timestamp with time zone,
    moved_from_version_id text
);

ALTER TABLE ONLY jobs FORCE ROW LEVEL SECURITY;

CREATE TABLE knowledge_fact_vectors (
    tenant text NOT NULL,
    fact_id text NOT NULL,
    model text NOT NULL,
    text_key text NOT NULL,
    vec_f32 real[] NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT knowledge_fact_vectors_model_check CHECK (((octet_length(model) >= 1) AND (octet_length(model) <= 256))),
    CONSTRAINT knowledge_fact_vectors_text_key_check CHECK ((text_key ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT knowledge_fact_vectors_vec_f32_check CHECK (((cardinality(vec_f32) >= 1) AND (cardinality(vec_f32) <= 8192)))
);

ALTER TABLE ONLY knowledge_fact_vectors FORCE ROW LEVEL SECURITY;

CREATE TABLE knowledge_runs (
    tenant text NOT NULL,
    id text NOT NULL,
    space_id text NOT NULL,
    kind text NOT NULL,
    trigger text NOT NULL,
    principal_id text,
    key_id text,
    status text DEFAULT 'queued'::text NOT NULL,
    phase text,
    cursor text,
    counts jsonb DEFAULT '{}'::jsonb NOT NULL,
    change_seq bigint,
    pending_units integer DEFAULT 0 NOT NULL,
    error_code text,
    error_field text,
    lease_token text,
    lease_expires_at timestamp with time zone,
    attempts integer DEFAULT 0 NOT NULL,
    next_run_at timestamp with time zone DEFAULT now() NOT NULL,
    request_id text,
    trace_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    started_at timestamp with time zone,
    finished_at timestamp with time zone,
    undone_at timestamp with time zone,
    undone_by text,
    CONSTRAINT knowledge_runs_attempts_check CHECK ((attempts >= 0)),
    CONSTRAINT knowledge_runs_change_seq_check CHECK ((change_seq >= 0)),
    CONSTRAINT knowledge_runs_counts_check CHECK ((jsonb_typeof(counts) = 'object'::text)),
    CONSTRAINT knowledge_runs_cursor_check CHECK (((octet_length(cursor) >= 1) AND (octet_length(cursor) <= 4096))),
    CONSTRAINT knowledge_runs_error_ck CHECK (((error_code IS NULL) OR (status = 'failed'::text))),
    CONSTRAINT knowledge_runs_error_code_check CHECK (((octet_length(error_code) >= 1) AND (octet_length(error_code) <= 64))),
    CONSTRAINT knowledge_runs_error_field_check CHECK (((octet_length(error_field) >= 1) AND (octet_length(error_field) <= 256))),
    CONSTRAINT knowledge_runs_error_field_ck CHECK (((error_field IS NULL) OR (error_code IS NOT NULL))),
    CONSTRAINT knowledge_runs_finished_ck CHECK (((status = ANY (ARRAY['succeeded'::text, 'failed'::text])) = (finished_at IS NOT NULL))),
    CONSTRAINT knowledge_runs_key_ck CHECK (((key_id IS NULL) OR (principal_id IS NOT NULL))),
    CONSTRAINT knowledge_runs_kind_check CHECK ((kind = 'topics'::text)),
    CONSTRAINT knowledge_runs_lease_ck CHECK (((lease_token IS NULL) = (lease_expires_at IS NULL))),
    CONSTRAINT knowledge_runs_pending_units_check CHECK ((pending_units >= 0)),
    CONSTRAINT knowledge_runs_phase_check CHECK (((octet_length(phase) >= 1) AND (octet_length(phase) <= 64))),
    CONSTRAINT knowledge_runs_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'succeeded'::text, 'failed'::text]))),
    CONSTRAINT knowledge_runs_trigger_check CHECK ((trigger = ANY (ARRAY['manual'::text, 'schedule'::text]))),
    CONSTRAINT knowledge_runs_trigger_ck CHECK (((trigger = 'manual'::text) = (principal_id IS NOT NULL))),
    CONSTRAINT knowledge_runs_undone_ck CHECK ((((undone_at IS NULL) = (undone_by IS NULL)) AND ((undone_at IS NULL) OR (status = 'succeeded'::text))))
);

ALTER TABLE ONLY knowledge_runs FORCE ROW LEVEL SECURITY;

CREATE TABLE knowledge_settings (
    tenant text NOT NULL,
    space_id text NOT NULL,
    topics text DEFAULT 'on'::text NOT NULL,
    concepts text DEFAULT 'off'::text NOT NULL,
    conflicts text DEFAULT 'off'::text NOT NULL,
    daily_token_cap integer,
    updated_by text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT knowledge_settings_concepts_check CHECK ((concepts = ANY (ARRAY['off'::text, 'shadow'::text, 'on'::text]))),
    CONSTRAINT knowledge_settings_conflicts_check CHECK ((conflicts = ANY (ARRAY['off'::text, 'shadow'::text, 'propose'::text]))),
    CONSTRAINT knowledge_settings_daily_token_cap_check CHECK (((daily_token_cap IS NULL) OR ((daily_token_cap >= 0) AND (daily_token_cap <= 100000000)))),
    CONSTRAINT knowledge_settings_topics_check CHECK ((topics = ANY (ARRAY['off'::text, 'on'::text])))
);

ALTER TABLE ONLY knowledge_settings FORCE ROW LEVEL SECURITY;

CREATE TABLE knowledge_topic_fact_members (
    tenant text NOT NULL,
    topic_id text NOT NULL,
    fact_id text NOT NULL,
    entry_id text NOT NULL,
    unit_key text NOT NULL,
    score real NOT NULL,
    run_id text NOT NULL,
    CONSTRAINT knowledge_topic_fact_members_unit_key_check CHECK ((unit_key ~ '^[0-9a-f]{64}$'::text))
);

ALTER TABLE ONLY knowledge_topic_fact_members FORCE ROW LEVEL SECURITY;

CREATE TABLE knowledge_topic_members (
    tenant text NOT NULL,
    topic_id text NOT NULL,
    entry_id text NOT NULL,
    version_id text NOT NULL,
    unit_key text NOT NULL,
    score real NOT NULL,
    run_id text NOT NULL,
    CONSTRAINT knowledge_topic_members_unit_key_check CHECK (((octet_length(unit_key) >= 1) AND (octet_length(unit_key) <= 256)))
);

ALTER TABLE ONLY knowledge_topic_members FORCE ROW LEVEL SECURITY;

CREATE TABLE knowledge_topic_snapshots (
    tenant text NOT NULL,
    run_id text NOT NULL,
    topic_id text NOT NULL,
    existed boolean NOT NULL,
    lane_key text,
    label text,
    description text,
    label_source text,
    label_language text,
    label_key text,
    label_locked boolean,
    derived_from_entry_ids text[] DEFAULT '{}'::text[] NOT NULL,
    centroid real[],
    generation integer,
    prior_run_id text,
    retired_at timestamp with time zone,
    members jsonb DEFAULT '[]'::jsonb NOT NULL,
    derived_from_fact_ids text[] DEFAULT '{}'::text[] NOT NULL,
    fact_members jsonb DEFAULT '[]'::jsonb NOT NULL,
    CONSTRAINT knowledge_topic_snapshots_fact_members_check CHECK ((jsonb_typeof(fact_members) = 'array'::text)),
    CONSTRAINT knowledge_topic_snapshots_members_check CHECK ((jsonb_typeof(members) = 'array'::text))
);

ALTER TABLE ONLY knowledge_topic_snapshots FORCE ROW LEVEL SECURITY;

CREATE TABLE knowledge_topics (
    tenant text NOT NULL,
    id text NOT NULL,
    space_id text NOT NULL,
    lane_key text NOT NULL,
    label text,
    description text,
    label_source text,
    label_language text,
    label_key text,
    label_locked boolean DEFAULT false NOT NULL,
    derived_from_entry_ids text[] DEFAULT '{}'::text[] NOT NULL,
    centroid real[],
    generation integer DEFAULT 1 NOT NULL,
    run_id text NOT NULL,
    created_run_id text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    retired_at timestamp with time zone,
    derived_from_fact_ids text[] DEFAULT '{}'::text[] NOT NULL,
    stale_at timestamp with time zone,
    CONSTRAINT knowledge_topics_description_check CHECK (((char_length(description) >= 1) AND (char_length(description) <= 400))),
    CONSTRAINT knowledge_topics_description_ck CHECK (((description IS NULL) OR (label IS NOT NULL))),
    CONSTRAINT knowledge_topics_generation_check CHECK ((generation >= 1)),
    CONSTRAINT knowledge_topics_label_check CHECK (((char_length(label) >= 1) AND (char_length(label) <= 120))),
    CONSTRAINT knowledge_topics_label_ck CHECK (((label IS NULL) = (label_source IS NULL))),
    CONSTRAINT knowledge_topics_label_key_check CHECK ((label_key ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT knowledge_topics_label_language_check CHECK ((label_language ~ '^[a-z]{2,3}$'::text)),
    CONSTRAINT knowledge_topics_label_source_check CHECK ((label_source = ANY (ARRAY['model'::text, 'owner'::text]))),
    CONSTRAINT knowledge_topics_lane_key_check CHECK ((octet_length(lane_key) <= 4096)),
    CONSTRAINT knowledge_topics_locked_ck CHECK (((NOT label_locked) OR (label_source = 'owner'::text)))
);

ALTER TABLE ONLY knowledge_topics FORCE ROW LEVEL SECURITY;

CREATE TABLE lifecycle_imports (
    manifest_hash text NOT NULL,
    tenant text NOT NULL,
    format_version integer NOT NULL,
    entry_count integer NOT NULL,
    imported_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT lifecycle_imports_entry_count_check CHECK ((entry_count >= 0)),
    CONSTRAINT lifecycle_imports_format_version_check CHECK ((format_version = 1)),
    CONSTRAINT lifecycle_imports_manifest_hash_check CHECK ((manifest_hash ~ '^[0-9a-f]{64}$'::text))
);

ALTER TABLE ONLY lifecycle_imports FORCE ROW LEVEL SECURITY;

CREATE TABLE lifecycle_purges (
    id text NOT NULL,
    tenant text NOT NULL,
    entry_id text NOT NULL,
    phase text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    CONSTRAINT lifecycle_purges_phase_check CHECK ((phase = ANY (ARRAY['prepared'::text, 'relational_completed'::text, 'blob_cleanup'::text, 'completed'::text])))
);

ALTER TABLE ONLY lifecycle_purges FORCE ROW LEVEL SECURITY;

CREATE TABLE llm_usage_events (
    id text NOT NULL,
    tenant text NOT NULL,
    stage text NOT NULL,
    job_id text NOT NULL,
    model_calls integer NOT NULL,
    prompt_chars integer NOT NULL,
    completion_chars integer NOT NULL,
    estimated_tokens integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    media_ms integer DEFAULT 0 NOT NULL,
    rate_exempt boolean DEFAULT false NOT NULL,
    CONSTRAINT llm_usage_events_completion_chars_check CHECK ((completion_chars >= 0)),
    CONSTRAINT llm_usage_events_estimated_tokens_check CHECK ((estimated_tokens >= 0)),
    CONSTRAINT llm_usage_events_media_ms_check CHECK ((media_ms >= 0)),
    CONSTRAINT llm_usage_events_model_calls_check CHECK ((model_calls >= 0)),
    CONSTRAINT llm_usage_events_prompt_chars_check CHECK ((prompt_chars >= 0))
);

ALTER TABLE ONLY llm_usage_events FORCE ROW LEVEL SECURITY;

CREATE TABLE memory_candidates (
    id text NOT NULL,
    tenant text NOT NULL,
    principal_id text NOT NULL,
    title text NOT NULL,
    content text NOT NULL,
    source_reference text,
    supporting_entry_ids jsonb DEFAULT '[]'::jsonb NOT NULL,
    status text DEFAULT 'candidate'::text NOT NULL,
    idempotency_key text NOT NULL,
    confirmed_entry_id text,
    confirmed_version_id text,
    confirmed_job_id text,
    governance_note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    confirmed_at timestamp with time zone,
    CONSTRAINT memory_candidates_check CHECK (((status <> 'confirmed'::text) OR ((confirmed_entry_id IS NOT NULL) AND (confirmed_version_id IS NOT NULL) AND (confirmed_job_id IS NOT NULL) AND (confirmed_at IS NOT NULL)))),
    CONSTRAINT memory_candidates_status_check CHECK ((status = ANY (ARRAY['candidate'::text, 'confirmed'::text, 'rejected'::text]))),
    CONSTRAINT memory_candidates_supporting_entry_ids_check CHECK ((jsonb_typeof(supporting_entry_ids) = 'array'::text))
);

ALTER TABLE ONLY memory_candidates FORCE ROW LEVEL SECURITY;

CREATE TABLE memory_dream_actions (
    tenant text NOT NULL,
    run_id text NOT NULL,
    seq integer NOT NULL,
    fact_id text NOT NULL,
    entry_id text NOT NULL,
    action text NOT NULL,
    reason text NOT NULL,
    version_id text NOT NULL,
    review_state_at text,
    state text DEFAULT 'applied'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    fact_digest text,
    proposal_id text,
    target_fact_id text,
    target_version_id text,
    target_digest text,
    CONSTRAINT memory_dream_actions_action_ck CHECK ((action = ANY (ARRAY['dormant'::text, 'supersede'::text, 'merge'::text]))),
    CONSTRAINT memory_dream_actions_digest_ck CHECK ((fact_digest ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT memory_dream_actions_landed_ck CHECK (
CASE
    WHEN (action = ANY (ARRAY['supersede'::text, 'merge'::text])) THEN ((reason = 'proposal'::text) AND (num_nonnulls(proposal_id, target_fact_id, target_version_id, target_digest) = 4))
    ELSE ((reason <> 'proposal'::text) AND (num_nulls(proposal_id, target_fact_id, target_version_id, target_digest) = 4))
END),
    CONSTRAINT memory_dream_actions_reason_ck CHECK ((reason = ANY (ARRAY['quote_missing'::text, 'unused'::text, 'proposal'::text]))),
    CONSTRAINT memory_dream_actions_reported_ck CHECK (((state <> 'reported'::text) OR (reason = 'unused'::text))),
    CONSTRAINT memory_dream_actions_seq_check CHECK ((seq >= 1)),
    CONSTRAINT memory_dream_actions_state_ck CHECK ((state = ANY (ARRAY['applied'::text, 'undone'::text, 'conflict_skipped'::text, 'reported'::text]))),
    CONSTRAINT memory_dream_actions_target_digest_ck CHECK ((target_digest ~ '^[0-9a-f]{64}$'::text))
);

ALTER TABLE ONLY memory_dream_actions FORCE ROW LEVEL SECURITY;

CREATE TABLE memory_dream_proposals (
    tenant text NOT NULL,
    id text NOT NULL,
    space_id text NOT NULL,
    cell text NOT NULL,
    dream_run_id text NOT NULL,
    kind text,
    member_ids text[] NOT NULL,
    entry_ids text[] NOT NULL,
    member_digest text NOT NULL,
    proposed_text text,
    evidence jsonb,
    state text DEFAULT 'open'::text NOT NULL,
    decided_by text,
    decided_at timestamp with time zone,
    closed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    plan jsonb,
    members_state jsonb,
    judgment jsonb,
    times jsonb,
    content_digest text,
    discard_reason text,
    signals text[],
    CONSTRAINT memory_dream_proposals_cell_check CHECK (((cell = 'project'::text) OR (("left"(cell, 6) = 'agent:'::text) AND ((octet_length(cell) >= 7) AND (octet_length(cell) <= 262))))),
    CONSTRAINT memory_dream_proposals_closed_ck CHECK (((state = 'open'::text) = (closed_at IS NULL))),
    CONSTRAINT memory_dream_proposals_content_digest_ck CHECK ((content_digest ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT memory_dream_proposals_decided_ck CHECK ((((decided_at IS NULL) = (decided_by IS NULL)) AND ((decided_at IS NOT NULL) = (state = ANY (ARRAY['approved'::text, 'rejected'::text]))))),
    CONSTRAINT memory_dream_proposals_discard_reason_ck CHECK ((discard_reason = ANY (ARRAY['too_large'::text, 'model_output'::text, 'model_failed'::text, 'unrelated'::text, 'both_confirmed'::text, 'quote_unverified'::text, 'quote_not_in_sources'::text, 'time_unverified'::text, 'guard_number'::text, 'guard_negation'::text, 'guard_entity'::text, 'suppressed'::text]))),
    CONSTRAINT memory_dream_proposals_discarded_ck CHECK ((((state = 'discarded'::text) = (discard_reason IS NOT NULL)) AND ((state <> 'discarded'::text) OR ((evidence IS NULL) AND (times IS NULL) AND (plan IS NULL) AND (proposed_text IS NULL))))),
    CONSTRAINT memory_dream_proposals_entry_ids_check CHECK ((((cardinality(entry_ids) >= 1) AND (cardinality(entry_ids) <= 100)) AND (array_position(entry_ids, NULL::text) IS NULL))),
    CONSTRAINT memory_dream_proposals_evidence_check CHECK ((jsonb_typeof(evidence) = 'array'::text)),
    CONSTRAINT memory_dream_proposals_judgment_shape_ck CHECK ((jsonb_typeof(judgment) = 'object'::text)),
    CONSTRAINT memory_dream_proposals_kind_check CHECK ((kind = ANY (ARRAY['merge'::text, 'supersede'::text, 'conflict'::text, 'promote'::text]))),
    CONSTRAINT memory_dream_proposals_kind_present_ck CHECK (((state = 'discarded'::text) OR (kind IS NOT NULL))),
    CONSTRAINT memory_dream_proposals_member_digest_check CHECK ((member_digest ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT memory_dream_proposals_member_ids_check CHECK ((((cardinality(member_ids) >= 1) AND (cardinality(member_ids) <= 100)) AND (array_position(member_ids, NULL::text) IS NULL))),
    CONSTRAINT memory_dream_proposals_members_state_shape_ck CHECK ((jsonb_typeof(members_state) = 'array'::text)),
    CONSTRAINT memory_dream_proposals_plan_ck CHECK (((state <> ALL (ARRAY['open'::text, 'shadow'::text])) OR (kind <> ALL (ARRAY['merge'::text, 'supersede'::text])) OR (plan IS NOT NULL))),
    CONSTRAINT memory_dream_proposals_plan_shape_ck CHECK ((jsonb_typeof(plan) = 'object'::text)),
    CONSTRAINT memory_dream_proposals_proposed_text_check CHECK (((octet_length(proposed_text) >= 1) AND (octet_length(proposed_text) <= 8192))),
    CONSTRAINT memory_dream_proposals_signals_ck CHECK ((array_position(signals, NULL::text) IS NULL)),
    CONSTRAINT memory_dream_proposals_state_ck CHECK ((state = ANY (ARRAY['open'::text, 'approved'::text, 'rejected'::text, 'stale'::text, 'withdrawn'::text, 'shadow'::text, 'discarded'::text]))),
    CONSTRAINT memory_dream_proposals_text_ck CHECK (((kind <> 'conflict'::text) OR (proposed_text IS NULL))),
    CONSTRAINT memory_dream_proposals_times_shape_ck CHECK ((jsonb_typeof(times) = 'array'::text))
);

ALTER TABLE ONLY memory_dream_proposals FORCE ROW LEVEL SECURITY;

CREATE TABLE memory_dream_runs (
    tenant text NOT NULL,
    id text NOT NULL,
    space_id text NOT NULL,
    cell text NOT NULL,
    trigger text NOT NULL,
    principal_id text,
    key_id text,
    status text DEFAULT 'queued'::text NOT NULL,
    phase text,
    cursor text,
    counts jsonb DEFAULT '{}'::jsonb NOT NULL,
    view jsonb,
    fact_watermark timestamp with time zone,
    error_code text,
    error_field text,
    lease_token text,
    lease_expires_at timestamp with time zone,
    attempts integer DEFAULT 0 NOT NULL,
    next_run_at timestamp with time zone DEFAULT now() NOT NULL,
    request_id text,
    trace_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    started_at timestamp with time zone,
    finished_at timestamp with time zone,
    undone_at timestamp with time zone,
    undone_by text,
    CONSTRAINT memory_dream_runs_attempts_check CHECK ((attempts >= 0)),
    CONSTRAINT memory_dream_runs_cell_check CHECK (((cell = 'project'::text) OR (("left"(cell, 6) = 'agent:'::text) AND ((octet_length(cell) >= 7) AND (octet_length(cell) <= 262))))),
    CONSTRAINT memory_dream_runs_counts_check CHECK ((jsonb_typeof(counts) = 'object'::text)),
    CONSTRAINT memory_dream_runs_cursor_check CHECK (((octet_length(cursor) >= 1) AND (octet_length(cursor) <= 1024))),
    CONSTRAINT memory_dream_runs_error_ck CHECK (((error_code IS NULL) OR (status = 'failed'::text))),
    CONSTRAINT memory_dream_runs_error_code_check CHECK (((octet_length(error_code) >= 1) AND (octet_length(error_code) <= 64))),
    CONSTRAINT memory_dream_runs_error_field_check CHECK (((octet_length(error_field) >= 1) AND (octet_length(error_field) <= 256))),
    CONSTRAINT memory_dream_runs_error_field_ck CHECK (((error_field IS NULL) OR (error_code IS NOT NULL))),
    CONSTRAINT memory_dream_runs_finished_ck CHECK (((status = ANY (ARRAY['succeeded'::text, 'failed'::text])) = (finished_at IS NOT NULL))),
    CONSTRAINT memory_dream_runs_key_ck CHECK (((key_id IS NULL) OR (principal_id IS NOT NULL))),
    CONSTRAINT memory_dream_runs_lease_ck CHECK (((lease_token IS NULL) = (lease_expires_at IS NULL))),
    CONSTRAINT memory_dream_runs_phase_check CHECK (((octet_length(phase) >= 1) AND (octet_length(phase) <= 64))),
    CONSTRAINT memory_dream_runs_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'succeeded'::text, 'failed'::text]))),
    CONSTRAINT memory_dream_runs_trigger_check CHECK ((trigger = ANY (ARRAY['manual'::text, 'schedule'::text]))),
    CONSTRAINT memory_dream_runs_trigger_ck CHECK (((trigger = 'manual'::text) = (principal_id IS NOT NULL))),
    CONSTRAINT memory_dream_runs_undone_ck CHECK ((((undone_at IS NULL) = (undone_by IS NULL)) AND ((undone_at IS NULL) OR (status = ANY (ARRAY['succeeded'::text, 'failed'::text]))))),
    CONSTRAINT memory_dream_runs_view_check CHECK ((jsonb_typeof(view) = 'object'::text))
);

ALTER TABLE ONLY memory_dream_runs FORCE ROW LEVEL SECURITY;

CREATE TABLE memory_dream_settings (
    tenant text NOT NULL,
    space_id text NOT NULL,
    mode text NOT NULL,
    updated_by text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    dormancy text,
    d4 text,
    CONSTRAINT memory_dream_settings_d4_ck CHECK ((d4 = ANY (ARRAY['off'::text, 'shadow'::text, 'propose'::text]))),
    CONSTRAINT memory_dream_settings_dormancy_ck CHECK ((dormancy = ANY (ARRAY['report'::text, 'apply'::text]))),
    CONSTRAINT memory_dream_settings_mode_check CHECK ((mode = ANY (ARRAY['off'::text, 'propose'::text])))
);

ALTER TABLE ONLY memory_dream_settings FORCE ROW LEVEL SECURITY;

CREATE TABLE memory_dream_vetoes (
    tenant text NOT NULL,
    space_id text NOT NULL,
    cell text NOT NULL,
    action text NOT NULL,
    subject text NOT NULL,
    dream_run_id text NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT memory_dream_vetoes_action_ck CHECK ((action = ANY (ARRAY['dormant'::text, 'dormant:unused'::text, 'proposal:merge'::text, 'proposal:supersede'::text, 'proposal:conflict'::text, 'proposal:promote'::text]))),
    CONSTRAINT memory_dream_vetoes_cell_check CHECK (((cell = 'project'::text) OR (("left"(cell, 6) = 'agent:'::text) AND ((octet_length(cell) >= 7) AND (octet_length(cell) <= 262))))),
    CONSTRAINT memory_dream_vetoes_subject_check CHECK (((octet_length(subject) >= 1) AND (octet_length(subject) <= 1024)))
);

ALTER TABLE ONLY memory_dream_vetoes FORCE ROW LEVEL SECURITY;

CREATE TABLE memory_fact_links (
    tenant text NOT NULL,
    fact_id text NOT NULL,
    target_fact_id text NOT NULL,
    space_id text NOT NULL,
    cell text NOT NULL,
    kind text NOT NULL,
    dream_run_id text NOT NULL,
    proposal_id text NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    fact_digest text,
    fact_version_id text,
    target_digest text,
    CONSTRAINT memory_fact_links_cell_check CHECK (((cell = 'project'::text) OR (("left"(cell, 6) = 'agent:'::text) AND ((octet_length(cell) >= 7) AND (octet_length(cell) <= 262))))),
    CONSTRAINT memory_fact_links_distinct_ck CHECK ((fact_id <> target_fact_id)),
    CONSTRAINT memory_fact_links_fact_digest_ck CHECK ((fact_digest ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT memory_fact_links_kind_check CHECK ((kind = ANY (ARRAY['supersede'::text, 'merge'::text]))),
    CONSTRAINT memory_fact_links_target_digest_ck CHECK ((target_digest ~ '^[0-9a-f]{64}$'::text))
);

ALTER TABLE ONLY memory_fact_links FORCE ROW LEVEL SECURITY;

CREATE TABLE memory_fact_marks (
    tenant text NOT NULL,
    fact_id text NOT NULL,
    space_id text NOT NULL,
    cell text NOT NULL,
    entry_id text NOT NULL,
    version_id text NOT NULL,
    state text NOT NULL,
    reason text NOT NULL,
    dream_run_id text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    fact_digest text,
    CONSTRAINT memory_fact_marks_cell_check CHECK (((cell = 'project'::text) OR (("left"(cell, 6) = 'agent:'::text) AND ((octet_length(cell) >= 7) AND (octet_length(cell) <= 262))))),
    CONSTRAINT memory_fact_marks_digest_ck CHECK ((fact_digest ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT memory_fact_marks_reason_ck CHECK ((reason = ANY (ARRAY['quote_missing'::text, 'unused'::text]))),
    CONSTRAINT memory_fact_marks_state_check CHECK ((state = 'dormant'::text))
);

ALTER TABLE ONLY memory_fact_marks FORCE ROW LEVEL SECURITY;

CREATE TABLE memory_provenance (
    tenant text NOT NULL,
    memory_kind text NOT NULL,
    memory_id text NOT NULL,
    entry_id text NOT NULL,
    quote_hash text NOT NULL,
    version_id text,
    byte_start integer,
    byte_end integer,
    state text DEFAULT 'live'::text NOT NULL,
    reason text,
    origin text DEFAULT 'source'::text NOT NULL,
    via_memory_id text,
    memory_status text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    state_changed_at timestamp with time zone DEFAULT now() NOT NULL,
    written_version_id text,
    CONSTRAINT memory_provenance_kind_ck CHECK ((memory_kind ~ '^[a-z][a-z_]{0,31}$'::text)),
    CONSTRAINT memory_provenance_merge_ck CHECK (((origin = 'merge'::text) = (via_memory_id IS NOT NULL))),
    CONSTRAINT memory_provenance_origin_ck CHECK ((origin = ANY (ARRAY['source'::text, 'merge'::text]))),
    CONSTRAINT memory_provenance_quote_hash_ck CHECK ((quote_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT memory_provenance_span_ck CHECK ((((byte_start IS NULL) AND (byte_end IS NULL)) OR ((byte_start >= 0) AND (byte_end > byte_start)))),
    CONSTRAINT memory_provenance_state_ck CHECK ((state = ANY (ARRAY['live'::text, 'stale'::text, 'trashed'::text, 'retired'::text])))
);

ALTER TABLE ONLY memory_provenance FORCE ROW LEVEL SECURITY;

CREATE TABLE memory_relations (
    tenant text NOT NULL,
    memory_id text NOT NULL,
    related_memory_id text NOT NULL,
    relation text NOT NULL,
    reason text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    erase_attempts integer,
    erase_retry_at timestamp with time zone,
    CONSTRAINT memory_relations_distinct_ck CHECK ((memory_id <> related_memory_id)),
    CONSTRAINT memory_relations_relation_ck CHECK ((relation ~ '^[a-z][a-z_]{0,31}$'::text))
);

ALTER TABLE ONLY memory_relations FORCE ROW LEVEL SECURITY;

CREATE TABLE memory_served (
    tenant text NOT NULL,
    fact_id text NOT NULL,
    space_id text NOT NULL,
    served_count bigint DEFAULT 1 NOT NULL,
    last_served_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT memory_served_served_count_check CHECK ((served_count >= 1))
);

ALTER TABLE ONLY memory_served FORCE ROW LEVEL SECURITY;

CREATE TABLE meta (
    key text NOT NULL,
    value text NOT NULL
);

CREATE TABLE model_budget_reservations (
    tenant text NOT NULL,
    id text NOT NULL,
    stage text NOT NULL,
    model_tokens bigint NOT NULL,
    spend_micro_usd bigint NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT model_budget_reservations_id_check CHECK (((char_length(id) >= 1) AND (char_length(id) <= 64))),
    CONSTRAINT model_budget_reservations_model_tokens_check CHECK ((model_tokens >= 0)),
    CONSTRAINT model_budget_reservations_spend_micro_usd_check CHECK ((spend_micro_usd >= 0)),
    CONSTRAINT model_budget_reservations_stage_check CHECK (((char_length(stage) >= 1) AND (char_length(stage) <= 40)))
);

ALTER TABLE ONLY model_budget_reservations FORCE ROW LEVEL SECURITY;

CREATE TABLE observations (
    id text NOT NULL,
    tenant text NOT NULL,
    entry_id text NOT NULL,
    quote text,
    quote_hash text,
    actor text,
    content_role text,
    observed_at timestamp with time zone,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    sensitivity text,
    retention_class text,
    extraction_activity text NOT NULL,
    CONSTRAINT observations_check CHECK (((quote IS NULL) = (quote_hash IS NULL)))
);

ALTER TABLE ONLY observations FORCE ROW LEVEL SECURITY;

CREATE TABLE operator_notifications (
    kind text NOT NULL,
    dedupe_key text NOT NULL,
    first_at timestamp with time zone DEFAULT now() NOT NULL,
    last_at timestamp with time zone DEFAULT now() NOT NULL,
    count integer DEFAULT 1 NOT NULL,
    claimed_at timestamp with time zone DEFAULT now() NOT NULL,
    sent_at timestamp with time zone,
    claim_token text,
    CONSTRAINT operator_notifications_claim_token_check CHECK (((char_length(claim_token) >= 1) AND (char_length(claim_token) <= 64))),
    CONSTRAINT operator_notifications_count_check CHECK ((count >= 1)),
    CONSTRAINT operator_notifications_dedupe_key_check CHECK (((char_length(dedupe_key) >= 1) AND (char_length(dedupe_key) <= 512))),
    CONSTRAINT operator_notifications_kind_check CHECK (((char_length(kind) >= 1) AND (char_length(kind) <= 64)))
);

CREATE TABLE path_nodes (
    tenant text NOT NULL,
    id text NOT NULL,
    space_id text NOT NULL,
    parent_id text,
    name text NOT NULL,
    name_key text NOT NULL COLLATE pg_catalog."C",
    kind text NOT NULL,
    entry_id text,
    ancestor_ids text[] DEFAULT '{}'::text[] NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT path_nodes_depth_ck CHECK (((cardinality(ancestor_ids) < 64) AND ((parent_id IS NULL) = (cardinality(ancestor_ids) = 0)))),
    CONSTRAINT path_nodes_kind_check CHECK ((kind = ANY (ARRAY['dir'::text, 'file'::text]))),
    CONSTRAINT path_nodes_kind_ck CHECK (((kind = 'file'::text) = (entry_id IS NOT NULL))),
    CONSTRAINT path_nodes_name_ck CHECK ((((octet_length(name) >= 1) AND (octet_length(name) <= 255)) AND ((octet_length(name_key) >= 1) AND (octet_length(name_key) <= 765))))
);

ALTER TABLE ONLY path_nodes FORCE ROW LEVEL SECURITY;

CREATE TABLE path_tombstones (
    tenant text NOT NULL,
    id text NOT NULL,
    space_id text NOT NULL,
    delete_batch_id text NOT NULL,
    kind text NOT NULL,
    entry_id text,
    path text NOT NULL,
    path_digest text NOT NULL,
    deleted_by text NOT NULL,
    deleted_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT path_tombstones_kind_check CHECK ((kind = ANY (ARRAY['dir'::text, 'file'::text]))),
    CONSTRAINT path_tombstones_kind_ck CHECK (((kind = 'file'::text) = (entry_id IS NOT NULL))),
    CONSTRAINT path_tombstones_path_ck CHECK (((octet_length(path) >= 2) AND (octet_length(path) <= 4096)))
);

ALTER TABLE ONLY path_tombstones FORCE ROW LEVEL SECURITY;

CREATE TABLE principal_identities (
    issuer text NOT NULL,
    subject text NOT NULL,
    principal_id text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT principal_identities_issuer_ck CHECK (((length(issuer) >= 1) AND (length(issuer) <= 2048))),
    CONSTRAINT principal_identities_subject_ck CHECK (((length(subject) >= 1) AND (length(subject) <= 256)))
);

ALTER TABLE ONLY principal_identities FORCE ROW LEVEL SECURITY;

CREATE TABLE principals (
    id text NOT NULL,
    tenant text NOT NULL,
    roles text[] DEFAULT '{}'::text[] NOT NULL,
    entitlements text[] DEFAULT '{}'::text[] NOT NULL,
    capabilities text[] DEFAULT '{}'::text[] NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text,
    CONSTRAINT principals_capabilities_ck CHECK (((array_position(capabilities, NULL::text) IS NULL) AND (capabilities <@ ARRAY['knowledge:read'::text, 'knowledge:answer'::text, 'knowledge:write'::text, 'knowledge:manage'::text, 'memory:candidate'::text, 'memory:confirm'::text]))),
    CONSTRAINT principals_entitlements_ck CHECK (((cardinality(entitlements) <= 64) AND (array_position(entitlements, NULL::text) IS NULL))),
    CONSTRAINT principals_id_ck CHECK (((length(id) >= 1) AND (length(id) <= 256))),
    CONSTRAINT principals_roles_ck CHECK (((cardinality(roles) <= 64) AND (array_position(roles, NULL::text) IS NULL))),
    CONSTRAINT principals_tenant_ck CHECK (((length(tenant) >= 1) AND (length(tenant) <= 256)))
);

ALTER TABLE ONLY principals FORCE ROW LEVEL SECURITY;

CREATE TABLE processing_cache (
    cache_key text NOT NULL,
    run_id text NOT NULL,
    artifact_id text NOT NULL,
    input_hash text NOT NULL,
    dependency_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    tenant text NOT NULL,
    entry_id text NOT NULL,
    CONSTRAINT processing_cache_cache_key_check CHECK ((cache_key ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT processing_cache_dependency_hash_check CHECK ((dependency_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT processing_cache_input_hash_check CHECK ((input_hash ~ '^[0-9a-f]{64}$'::text))
);

ALTER TABLE ONLY processing_cache FORCE ROW LEVEL SECURITY;

CREATE TABLE processing_dependencies (
    id text NOT NULL,
    consumer_run_id text NOT NULL,
    artifact_id text NOT NULL,
    dependency_kind text NOT NULL,
    dependency_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT processing_dependencies_dependency_hash_check CHECK ((dependency_hash ~ '^[0-9a-f]{64}$'::text))
);

ALTER TABLE ONLY processing_dependencies FORCE ROW LEVEL SECURITY;

CREATE TABLE processing_runs (
    id text NOT NULL,
    tenant text NOT NULL,
    entry_id text NOT NULL,
    version_id text NOT NULL,
    job_id text,
    operation text NOT NULL,
    status text NOT NULL,
    input_hash text NOT NULL,
    output_hash text,
    processor_name text NOT NULL,
    processor_version text,
    model_id text,
    config_hash text,
    error_code text,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT processing_runs_check CHECK ((((status = 'running'::text) AND (finished_at IS NULL) AND (output_hash IS NULL) AND (error_code IS NULL)) OR ((status = 'succeeded'::text) AND (finished_at IS NOT NULL) AND (output_hash IS NOT NULL) AND (error_code IS NULL)) OR ((status = ANY (ARRAY['failed'::text, 'cancelled'::text, 'not_configured'::text])) AND (finished_at IS NOT NULL) AND (output_hash IS NULL) AND (error_code IS NOT NULL)))),
    CONSTRAINT processing_runs_config_hash_check CHECK ((config_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT processing_runs_input_hash_check CHECK ((input_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT processing_runs_operation_check CHECK ((operation = ANY (ARRAY['capture'::text, 'normalize'::text, 'index'::text, 'snapshot'::text, 'publish'::text, 'legacy_backfill'::text]))),
    CONSTRAINT processing_runs_output_hash_check CHECK ((output_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT processing_runs_status_check CHECK ((status = ANY (ARRAY['running'::text, 'succeeded'::text, 'failed'::text, 'cancelled'::text, 'not_configured'::text])))
);

ALTER TABLE ONLY processing_runs FORCE ROW LEVEL SECURITY;

CREATE TABLE provider_call_events (
    id text NOT NULL,
    tenant text,
    stage text NOT NULL,
    provider text NOT NULL,
    model text NOT NULL,
    input_tokens bigint,
    output_tokens bigint,
    total_tokens bigint,
    units numeric,
    unit text,
    estimated boolean DEFAULT false NOT NULL,
    outcome text NOT NULL,
    client text,
    request_id text,
    job_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    latency_ms integer,
    api_key_id text,
    principal_id text,
    route text,
    CONSTRAINT provider_call_events_client_check CHECK (((char_length(client) >= 1) AND (char_length(client) <= 64))),
    CONSTRAINT provider_call_events_input_tokens_check CHECK ((input_tokens >= 0)),
    CONSTRAINT provider_call_events_job_id_check CHECK (((char_length(job_id) >= 1) AND (char_length(job_id) <= 256))),
    CONSTRAINT provider_call_events_model_check CHECK (((char_length(model) >= 1) AND (char_length(model) <= 128))),
    CONSTRAINT provider_call_events_outcome_check CHECK ((outcome = ANY (ARRAY['ok'::text, 'error'::text]))),
    CONSTRAINT provider_call_events_output_tokens_check CHECK ((output_tokens >= 0)),
    CONSTRAINT provider_call_events_provider_check CHECK ((provider ~ '^[a-z][a-z0-9_]{0,63}$'::text)),
    CONSTRAINT provider_call_events_request_id_check CHECK (((char_length(request_id) >= 1) AND (char_length(request_id) <= 128))),
    CONSTRAINT provider_call_events_stage_check CHECK ((stage ~ '^[a-z][a-z0-9_]{0,63}$'::text)),
    CONSTRAINT provider_call_events_total_tokens_check CHECK ((total_tokens >= 0)),
    CONSTRAINT provider_call_events_unit_check CHECK ((unit = ANY (ARRAY['calls'::text, 'images'::text, 'pages'::text, 'seconds'::text]))),
    CONSTRAINT provider_call_events_units_check CHECK ((units >= (0)::numeric))
);

ALTER TABLE ONLY provider_call_events FORCE ROW LEVEL SECURITY;

CREATE TABLE purge_blob_candidates (
    purge_id text NOT NULL,
    l0_path text NOT NULL,
    content_hash text NOT NULL,
    kind text NOT NULL,
    disposition text DEFAULT 'pending'::text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT purge_blob_candidates_content_hash_check CHECK ((content_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT purge_blob_candidates_disposition_check CHECK ((disposition = ANY (ARRAY['pending'::text, 'deleted'::text, 'shared'::text]))),
    CONSTRAINT purge_blob_candidates_kind_check CHECK ((kind = ANY (ARRAY['capture'::text, 'snapshot'::text])))
);

ALTER TABLE ONLY purge_blob_candidates FORCE ROW LEVEL SECURITY;

CREATE TABLE purged_derivation_hashes (
    purge_id text NOT NULL,
    input_hash text NOT NULL,
    output_hash text NOT NULL,
    relation text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT purged_derivation_hashes_input_hash_check CHECK ((input_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT purged_derivation_hashes_output_hash_check CHECK ((output_hash ~ '^[0-9a-f]{64}$'::text))
);

ALTER TABLE ONLY purged_derivation_hashes FORCE ROW LEVEL SECURITY;

CREATE TABLE reading_states (
    tenant text NOT NULL,
    entry_id text NOT NULL,
    progress real DEFAULT 0 NOT NULL,
    archived boolean DEFAULT false NOT NULL,
    archived_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY reading_states FORCE ROW LEVEL SECURITY;

CREATE TABLE recall_traces (
    id text NOT NULL,
    tenant text NOT NULL,
    question text NOT NULL,
    mode text NOT NULL,
    answer text,
    citations jsonb,
    retrieval jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    principal_id text,
    key_id text,
    client text,
    client_name text,
    client_version text,
    final_count integer
);

ALTER TABLE ONLY recall_traces FORCE ROW LEVEL SECURITY;

CREATE TABLE reflect_candidates (
    id text NOT NULL,
    tenant text NOT NULL,
    topic text NOT NULL,
    content text NOT NULL,
    citations jsonb NOT NULL,
    processor text NOT NULL,
    status text NOT NULL,
    verification jsonb,
    promoted_fact_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT reflect_candidates_check CHECK (((status <> ALL (ARRAY['promoted'::text, 'rolled_back'::text])) OR (promoted_fact_id IS NOT NULL))),
    CONSTRAINT reflect_candidates_status_check CHECK ((status = ANY (ARRAY['shadow'::text, 'verified'::text, 'rejected'::text, 'promoted'::text, 'rolled_back'::text])))
);

ALTER TABLE ONLY reflect_candidates FORCE ROW LEVEL SECURITY;

CREATE TABLE reprocess_jobs (
    reprocess_id text NOT NULL,
    job_id text NOT NULL,
    root_stage text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT reprocess_jobs_root_stage_check CHECK ((root_stage = ANY (ARRAY['parse'::text, 'index'::text])))
);

ALTER TABLE ONLY reprocess_jobs FORCE ROW LEVEL SECURITY;

CREATE TABLE reprocess_requests (
    id text NOT NULL,
    tenant text NOT NULL,
    entry_id text NOT NULL,
    source_version_id text NOT NULL,
    target_version_id text NOT NULL,
    idempotency_key text NOT NULL,
    request_hash text NOT NULL,
    cache_key text NOT NULL,
    source_hash text NOT NULL,
    fingerprint_components jsonb NOT NULL,
    affected_stages jsonb NOT NULL,
    cache_hit boolean DEFAULT false NOT NULL,
    cancel_requested_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT reprocess_requests_affected_stages_check CHECK ((jsonb_typeof(affected_stages) = 'array'::text)),
    CONSTRAINT reprocess_requests_cache_key_check CHECK ((cache_key ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT reprocess_requests_fingerprint_components_check CHECK ((jsonb_typeof(fingerprint_components) = 'object'::text)),
    CONSTRAINT reprocess_requests_request_hash_check CHECK ((request_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT reprocess_requests_source_hash_check CHECK ((source_hash ~ '^[0-9a-f]{64}$'::text))
);

ALTER TABLE ONLY reprocess_requests FORCE ROW LEVEL SECURITY;

CREATE TABLE request_usage_hourly (
    tenant text NOT NULL,
    hour timestamp with time zone NOT NULL,
    route text NOT NULL,
    api_key_id text DEFAULT ''::text NOT NULL,
    requests bigint DEFAULT 0 NOT NULL,
    client_errors bigint DEFAULT 0 NOT NULL,
    server_errors bigint DEFAULT 0 NOT NULL,
    CONSTRAINT request_usage_hourly_api_key_id_check CHECK ((char_length(api_key_id) <= 128)),
    CONSTRAINT request_usage_hourly_client_errors_check CHECK ((client_errors >= 0)),
    CONSTRAINT request_usage_hourly_requests_check CHECK ((requests >= 0)),
    CONSTRAINT request_usage_hourly_route_check CHECK (((char_length(route) >= 1) AND (char_length(route) <= 200))),
    CONSTRAINT request_usage_hourly_server_errors_check CHECK ((server_errors >= 0))
);

ALTER TABLE ONLY request_usage_hourly FORCE ROW LEVEL SECURITY;

CREATE TABLE resolution_assertions (
    id text NOT NULL,
    tenant text NOT NULL,
    kind text NOT NULL,
    subject_entity_id text NOT NULL,
    object_entity_id text NOT NULL,
    method text NOT NULL,
    method_version text NOT NULL,
    confidence double precision,
    evidence jsonb NOT NULL,
    status text NOT NULL,
    reverted_reason text,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    reverted_at timestamp with time zone,
    CONSTRAINT resolution_assertions_check CHECK ((subject_entity_id <> object_entity_id)),
    CONSTRAINT resolution_assertions_check1 CHECK (((status = 'reverted'::text) = (reverted_at IS NOT NULL))),
    CONSTRAINT resolution_assertions_confidence_check CHECK (((confidence >= (0)::double precision) AND (confidence <= (1)::double precision))),
    CONSTRAINT resolution_assertions_kind_check CHECK ((kind = ANY (ARRAY['same_as'::text, 'different_from'::text, 'alias'::text]))),
    CONSTRAINT resolution_assertions_status_check CHECK ((status = ANY (ARRAY['active'::text, 'reverted'::text])))
);

ALTER TABLE ONLY resolution_assertions FORCE ROW LEVEL SECURITY;

CREATE TABLE search_projection_backfill_checkpoint (
    tenant text NOT NULL,
    cursor_entry_id text,
    processed_count bigint DEFAULT 0 NOT NULL,
    completed_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT search_projection_backfill_checkpoint_processed_count_check CHECK ((processed_count >= 0))
);

ALTER TABLE ONLY search_projection_backfill_checkpoint FORCE ROW LEVEL SECURITY;

CREATE TABLE search_projection_drift_snapshots (
    id text NOT NULL,
    tenant text NOT NULL,
    collection text NOT NULL,
    observed_at timestamp with time zone DEFAULT now() NOT NULL,
    missing_count integer NOT NULL,
    stale_count integer NOT NULL,
    orphan_count integer NOT NULL,
    affected_entries integer NOT NULL,
    drift_count integer GENERATED ALWAYS AS (((missing_count + stale_count) + orphan_count)) STORED NOT NULL,
    CONSTRAINT search_projection_drift_snapshots_affected_entries_check CHECK ((affected_entries >= 0)),
    CONSTRAINT search_projection_drift_snapshots_collection_check CHECK ((collection = ANY (ARRAY['chunk'::text, 'centroid'::text]))),
    CONSTRAINT search_projection_drift_snapshots_missing_count_check CHECK ((missing_count >= 0)),
    CONSTRAINT search_projection_drift_snapshots_orphan_count_check CHECK ((orphan_count >= 0)),
    CONSTRAINT search_projection_drift_snapshots_stale_count_check CHECK ((stale_count >= 0))
);

ALTER TABLE ONLY search_projection_drift_snapshots FORCE ROW LEVEL SECURITY;

CREATE TABLE search_projection_entries (
    tenant text NOT NULL,
    entry_id text NOT NULL,
    projection_version bigint NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT search_projection_entries_projection_version_check CHECK ((projection_version > 0))
);

ALTER TABLE ONLY search_projection_entries FORCE ROW LEVEL SECURITY;

CREATE TABLE search_projection_outbox (
    entry_id text NOT NULL,
    tenant text NOT NULL,
    work_id text NOT NULL,
    source_version_id text,
    projection_version bigint NOT NULL,
    action text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    applied_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT search_projection_outbox_action_ck CHECK ((((action = 'upsert'::text) AND (source_version_id IS NOT NULL)) OR ((action = 'delete'::text) AND (source_version_id IS NULL)))),
    CONSTRAINT search_projection_outbox_projection_version_check CHECK ((projection_version > 0))
);

ALTER TABLE ONLY search_projection_outbox FORCE ROW LEVEL SECURITY;

CREATE TABLE search_projection_points (
    point_id text NOT NULL,
    tenant text NOT NULL,
    entry_id text NOT NULL,
    source_version_id text NOT NULL,
    projection_version bigint NOT NULL,
    chunk_id text NOT NULL,
    seq integer NOT NULL,
    text text NOT NULL,
    text_hash text NOT NULL,
    vector text NOT NULL,
    vector_hash text NOT NULL,
    model_id text NOT NULL,
    chunk_artifact_id text NOT NULL,
    embedding_artifact_id text NOT NULL,
    filter_tier text NOT NULL,
    filter_collection_id text,
    filter_source_type text NOT NULL,
    filter_language text,
    filter_tag_collection text,
    filter_topics jsonb DEFAULT '[]'::jsonb NOT NULL,
    filter_entry_time text NOT NULL,
    sparse_indices jsonb DEFAULT '[]'::jsonb NOT NULL,
    sparse_values jsonb DEFAULT '[]'::jsonb NOT NULL,
    filter_path_ancestors text[],
    filter_labels text[],
    CONSTRAINT search_projection_points_projection_version_check CHECK ((projection_version > 0))
);

ALTER TABLE ONLY search_projection_points FORCE ROW LEVEL SECURITY;

CREATE TABLE semantic_events (
    id text NOT NULL,
    tenant text NOT NULL,
    event_type text NOT NULL,
    participants jsonb DEFAULT '[]'::jsonb NOT NULL,
    occurred_from timestamp with time zone,
    occurred_to timestamp with time zone,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    idempotency_key text,
    schema_version text NOT NULL,
    CONSTRAINT semantic_events_check CHECK (((occurred_to IS NULL) OR (occurred_from IS NOT NULL)))
);

ALTER TABLE ONLY semantic_events FORCE ROW LEVEL SECURITY;

CREATE TABLE sources (
    id text NOT NULL,
    tenant text NOT NULL,
    source_type text NOT NULL,
    name text,
    config jsonb,
    sync_status text DEFAULT 'idle'::text NOT NULL,
    deleted boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    space_id text NOT NULL
);

ALTER TABLE ONLY sources FORCE ROW LEVEL SECURITY;

CREATE TABLE space_acl (
    tenant text NOT NULL,
    space_id text NOT NULL,
    principal_id text NOT NULL,
    role text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    write_mode text DEFAULT 'proposal'::text NOT NULL,
    write_root_node_id text,
    read_root_node_id text,
    CONSTRAINT space_acl_role_ck CHECK ((role = ANY (ARRAY['owner'::text, 'editor'::text, 'viewer'::text]))),
    CONSTRAINT space_acl_write_mode_ck CHECK ((write_mode = ANY (ARRAY['proposal'::text, 'direct'::text])))
);

ALTER TABLE ONLY space_acl FORCE ROW LEVEL SECURITY;

CREATE TABLE space_change_events (
    tenant text NOT NULL,
    space_id text NOT NULL,
    seq bigint NOT NULL,
    entry_id text NOT NULL,
    op text NOT NULL,
    path text,
    version_id text,
    actor_principal_id text,
    created_at timestamp with time zone NOT NULL,
    ancestor_ids text[],
    prior_ancestor_ids text[],
    detail jsonb,
    CONSTRAINT space_change_events_path_ck CHECK (((path IS NULL) OR ((octet_length(path) >= 2) AND (octet_length(path) <= 4096))))
);

ALTER TABLE ONLY space_change_events FORCE ROW LEVEL SECURITY;

CREATE TABLE space_change_heads (
    tenant text NOT NULL,
    space_id text NOT NULL,
    seq bigint NOT NULL,
    CONSTRAINT space_change_heads_seq_check CHECK ((seq > 0))
);

ALTER TABLE ONLY space_change_heads FORCE ROW LEVEL SECURITY;

CREATE TABLE space_forks (
    id text NOT NULL,
    tenant text NOT NULL,
    source_publication_id text NOT NULL,
    source_publication_version bigint NOT NULL,
    source_manifest_hash text NOT NULL,
    target_owner_principal_id text NOT NULL,
    target_space_id text,
    state text NOT NULL,
    phase text NOT NULL,
    request_hash text NOT NULL,
    idempotency_key text NOT NULL,
    id_map jsonb NOT NULL,
    copied_entries integer DEFAULT 0 NOT NULL,
    copied_versions integer DEFAULT 0 NOT NULL,
    copied_blobs integer DEFAULT 0 NOT NULL,
    retry_count integer DEFAULT 0 NOT NULL,
    lease_token text,
    lease_expires_at timestamp with time zone,
    error_code text,
    error_message text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    CONSTRAINT space_forks_counts_ck CHECK (((copied_entries >= 0) AND (copied_versions >= 0) AND (copied_blobs >= 0) AND (retry_count >= 0))),
    CONSTRAINT space_forks_lease_ck CHECK ((((lease_token IS NULL) AND (lease_expires_at IS NULL)) OR ((lease_token IS NOT NULL) AND (lease_expires_at IS NOT NULL)))),
    CONSTRAINT space_forks_phase_ck CHECK ((phase = ANY (ARRAY['prepare'::text, 'objects'::text, 'database'::text, 'projection'::text, 'complete'::text]))),
    CONSTRAINT space_forks_ready_ck CHECK ((((state = 'ready'::text) AND (phase = 'complete'::text) AND (target_space_id IS NOT NULL) AND (completed_at IS NOT NULL) AND (lease_token IS NULL) AND (lease_expires_at IS NULL) AND (error_code IS NULL) AND (error_message IS NULL)) OR (state <> 'ready'::text))),
    CONSTRAINT space_forks_request_hash_ck CHECK ((request_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT space_forks_source_hash_ck CHECK ((source_manifest_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT space_forks_source_version_ck CHECK ((source_publication_version >= 1)),
    CONSTRAINT space_forks_state_ck CHECK ((state = ANY (ARRAY['pending'::text, 'copying'::text, 'ready'::text, 'failed'::text])))
);

ALTER TABLE ONLY space_forks FORCE ROW LEVEL SECURITY;

CREATE TABLE space_lifecycle_receipts (
    tenant text NOT NULL,
    source_space_id text NOT NULL,
    principal_id text NOT NULL,
    idempotency_digest text NOT NULL,
    input_fingerprint text NOT NULL,
    mode text NOT NULL,
    destination_space_id text,
    source_revision bigint NOT NULL,
    receipt jsonb NOT NULL,
    completed_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT space_lifecycle_receipts_destination_ck CHECK ((((mode = 'relocate'::text) AND (destination_space_id IS NOT NULL)) OR ((mode = 'purge'::text) AND (destination_space_id IS NULL)))),
    CONSTRAINT space_lifecycle_receipts_digest_ck CHECK (((idempotency_digest ~ '^[a-f0-9]{64}$'::text) AND (input_fingerprint ~ '^[a-f0-9]{64}$'::text))),
    CONSTRAINT space_lifecycle_receipts_mode_ck CHECK ((mode = ANY (ARRAY['relocate'::text, 'purge'::text]))),
    CONSTRAINT space_lifecycle_receipts_revision_ck CHECK ((source_revision >= 1))
);

ALTER TABLE ONLY space_lifecycle_receipts FORCE ROW LEVEL SECURITY;

CREATE TABLE space_publication_blobs (
    id text NOT NULL,
    tenant text NOT NULL,
    publication_id text NOT NULL,
    blob_hash text NOT NULL,
    media_type text,
    byte_length bigint NOT NULL,
    object_ref text,
    l0_path text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT space_publication_blobs_hash_ck CHECK ((blob_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT space_publication_blobs_location_ck CHECK ((((object_ref IS NOT NULL) AND (l0_path IS NULL)) OR ((object_ref IS NULL) AND (l0_path IS NOT NULL)))),
    CONSTRAINT space_publication_blobs_size_ck CHECK ((byte_length >= 0))
);

ALTER TABLE ONLY space_publication_blobs FORCE ROW LEVEL SECURITY;

CREATE TABLE space_publication_operations (
    tenant text NOT NULL,
    space_id text NOT NULL,
    principal_id text NOT NULL,
    idempotency_storage_key text NOT NULL,
    input_fingerprint text NOT NULL,
    publication_id text NOT NULL,
    snapshot_id text NOT NULL,
    version bigint NOT NULL,
    source_revision bigint NOT NULL,
    visibility text NOT NULL,
    slug text NOT NULL,
    manifest_hash text NOT NULL,
    manifest jsonb NOT NULL,
    blobs jsonb NOT NULL,
    placements jsonb,
    claim_token text,
    claim_expires_at timestamp with time zone,
    last_error jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT space_publication_operations_claim_ck CHECK ((((claim_token IS NULL) AND (claim_expires_at IS NULL)) OR ((claim_token IS NOT NULL) AND (claim_expires_at IS NOT NULL)))),
    CONSTRAINT space_publication_operations_hash_ck CHECK (((input_fingerprint ~ '^[0-9a-f]{64}$'::text) AND (manifest_hash ~ '^[0-9a-f]{64}$'::text))),
    CONSTRAINT space_publication_operations_slug_ck CHECK ((slug ~ '^[0-9a-f]{32}$'::text)),
    CONSTRAINT space_publication_operations_version_ck CHECK (((version >= 1) AND (source_revision >= 1))),
    CONSTRAINT space_publication_operations_visibility_ck CHECK ((visibility = ANY (ARRAY['unlisted'::text, 'public'::text])))
);

ALTER TABLE ONLY space_publication_operations FORCE ROW LEVEL SECURITY;

CREATE TABLE space_publication_snapshots (
    id text NOT NULL,
    tenant text NOT NULL,
    publication_id text NOT NULL,
    manifest_hash text NOT NULL,
    manifest jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT space_publication_snapshots_hash_ck CHECK ((manifest_hash ~ '^[0-9a-f]{64}$'::text))
);

ALTER TABLE ONLY space_publication_snapshots FORCE ROW LEVEL SECURITY;

CREATE TABLE space_publications (
    id text NOT NULL,
    tenant text NOT NULL,
    space_id text NOT NULL,
    version bigint NOT NULL,
    source_revision bigint NOT NULL,
    visibility text NOT NULL,
    slug text NOT NULL,
    state text NOT NULL,
    manifest_hash text,
    snapshot_ref text,
    entry_count integer DEFAULT 0 NOT NULL,
    version_count integer DEFAULT 0 NOT NULL,
    blob_count integer DEFAULT 0 NOT NULL,
    taxonomy_count integer DEFAULT 0 NOT NULL,
    list_count integer DEFAULT 0 NOT NULL,
    requested_by text NOT NULL,
    ready_at timestamp with time zone,
    revoked_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT space_publications_counts_ck CHECK (((entry_count >= 0) AND (version_count >= 0) AND (blob_count >= 0) AND (taxonomy_count >= 0) AND (list_count >= 0))),
    CONSTRAINT space_publications_hash_ck CHECK (((manifest_hash IS NULL) OR (manifest_hash ~ '^[0-9a-f]{64}$'::text))),
    CONSTRAINT space_publications_ready_ck CHECK ((((state = 'building'::text) AND (manifest_hash IS NULL) AND (snapshot_ref IS NULL) AND (ready_at IS NULL) AND (revoked_at IS NULL)) OR ((state = 'ready'::text) AND (manifest_hash IS NOT NULL) AND (snapshot_ref IS NOT NULL) AND (ready_at IS NOT NULL) AND (revoked_at IS NULL)) OR ((state = 'revoked'::text) AND (manifest_hash IS NOT NULL) AND (snapshot_ref IS NOT NULL) AND (ready_at IS NOT NULL) AND (revoked_at IS NOT NULL)))),
    CONSTRAINT space_publications_slug_ck CHECK ((slug ~ '^[0-9a-f]{32}$'::text)),
    CONSTRAINT space_publications_state_ck CHECK ((state = ANY (ARRAY['building'::text, 'ready'::text, 'revoked'::text]))),
    CONSTRAINT space_publications_version_ck CHECK (((version >= 1) AND (source_revision >= 1))),
    CONSTRAINT space_publications_visibility_ck CHECK ((visibility = ANY (ARRAY['unlisted'::text, 'public'::text])))
);

ALTER TABLE ONLY space_publications FORCE ROW LEVEL SECURITY;

CREATE TABLE space_relocation_operations (
    tenant text NOT NULL,
    source_space_id text NOT NULL,
    destination_space_id text NOT NULL,
    principal_id text NOT NULL,
    idempotency_digest text NOT NULL,
    input_fingerprint text NOT NULL,
    source_revision bigint NOT NULL,
    manifest_fingerprint text NOT NULL,
    manifest jsonb NOT NULL,
    counts jsonb NOT NULL,
    phase text DEFAULT 'copy_pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    claim_token text,
    claim_expires_at timestamp with time zone,
    CONSTRAINT space_relocation_operations_claim_ck CHECK ((((claim_token IS NULL) AND (claim_expires_at IS NULL)) OR ((claim_token IS NOT NULL) AND (claim_expires_at IS NOT NULL)))),
    CONSTRAINT space_relocation_operations_digest_ck CHECK (((idempotency_digest ~ '^[a-f0-9]{64}$'::text) AND (input_fingerprint ~ '^[a-f0-9]{64}$'::text) AND (manifest_fingerprint ~ '^[a-f0-9]{64}$'::text))),
    CONSTRAINT space_relocation_operations_phase_ck CHECK ((phase = 'copy_pending'::text)),
    CONSTRAINT space_relocation_operations_revision_ck CHECK ((source_revision >= 1)),
    CONSTRAINT space_relocation_operations_spaces_ck CHECK ((source_space_id <> destination_space_id))
);

ALTER TABLE ONLY space_relocation_operations FORCE ROW LEVEL SECURITY;

CREATE TABLE space_snapshot_files (
    tenant text NOT NULL,
    snapshot_id text NOT NULL,
    path_key text NOT NULL,
    parent_key text NOT NULL,
    path text NOT NULL,
    path_norm text NOT NULL COLLATE pg_catalog."C",
    entry_id text NOT NULL,
    version_id text NOT NULL,
    ancestor_ids text[] NOT NULL,
    size_bytes bigint NOT NULL,
    media_type text NOT NULL,
    sha256 text,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT space_snapshot_files_parent_key_check CHECK ((parent_key ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT space_snapshot_files_path_check CHECK ((octet_length(path) >= 2)),
    CONSTRAINT space_snapshot_files_path_key_check CHECK ((path_key ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT space_snapshot_files_path_norm_check CHECK ((octet_length(path_norm) >= 2)),
    CONSTRAINT space_snapshot_files_sha256_check CHECK ((sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT space_snapshot_files_size_bytes_check CHECK ((size_bytes >= 0))
);

ALTER TABLE ONLY space_snapshot_files FORCE ROW LEVEL SECURITY;

CREATE TABLE space_snapshots (
    tenant text NOT NULL,
    id text NOT NULL,
    space_id text NOT NULL,
    name text NOT NULL,
    file_count integer NOT NULL,
    change_seq bigint NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT space_snapshots_change_seq_check CHECK ((change_seq >= 0)),
    CONSTRAINT space_snapshots_file_count_check CHECK ((file_count >= 0)),
    CONSTRAINT space_snapshots_name_check CHECK (((octet_length(name) >= 1) AND (octet_length(name) <= 255)))
);

ALTER TABLE ONLY space_snapshots FORCE ROW LEVEL SECURITY;

CREATE TABLE structured_lists (
    id text NOT NULL,
    tenant text NOT NULL,
    name text NOT NULL,
    fields jsonb DEFAULT '[]'::jsonb NOT NULL,
    deleted boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    collection_id text DEFAULT '__mirabase_legacy_default__'::text NOT NULL
);

ALTER TABLE ONLY structured_lists FORCE ROW LEVEL SECURITY;

CREATE TABLE structured_rows (
    id text NOT NULL,
    tenant text NOT NULL,
    list_id text NOT NULL,
    entry_id text,
    cell_values jsonb DEFAULT '{}'::jsonb NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY structured_rows FORCE ROW LEVEL SECURITY;

CREATE TABLE task_states (
    fact_id text NOT NULL,
    tenant text NOT NULL,
    state text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY task_states FORCE ROW LEVEL SECURITY;

CREATE TABLE tenant_deletion_cleanup_outbox (
    tenant text NOT NULL,
    kind text NOT NULL,
    locator text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    last_error jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    claim_token text,
    claim_expires_at timestamp with time zone,
    CONSTRAINT tenant_deletion_cleanup_claim_ck CHECK ((((claim_token IS NULL) AND (claim_expires_at IS NULL)) OR ((claim_token IS NOT NULL) AND (claim_expires_at IS NOT NULL)))),
    CONSTRAINT tenant_deletion_cleanup_outbox_attempts_check CHECK ((attempts >= 0)),
    CONSTRAINT tenant_deletion_cleanup_outbox_kind_check CHECK ((kind = ANY (ARRAY['object'::text, 'l0'::text, 'projection'::text, 'multipart'::text])))
);

ALTER TABLE ONLY tenant_deletion_cleanup_outbox FORCE ROW LEVEL SECURITY;

CREATE TABLE tenant_distill_settings (
    tenant text NOT NULL,
    paused_until timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY tenant_distill_settings FORCE ROW LEVEL SECURITY;

CREATE TABLE tenant_lifecycle_receipts (
    tenant text NOT NULL,
    idempotency_digest text NOT NULL,
    input_fingerprint text NOT NULL,
    receipt jsonb NOT NULL,
    completed_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT tenant_lifecycle_receipts_digest_ck CHECK (((idempotency_digest ~ '^[a-f0-9]{64}$'::text) AND (input_fingerprint ~ '^[a-f0-9]{64}$'::text)))
);

ALTER TABLE ONLY tenant_lifecycle_receipts FORCE ROW LEVEL SECURITY;

CREATE TABLE tenant_lifecycle_state (
    tenant text NOT NULL,
    state text DEFAULT 'active'::text NOT NULL,
    deletion_summary jsonb,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    cleanup_owner_token text,
    cleanup_owner_pid integer,
    cleanup_lease_expires_at timestamp with time zone,
    deletion_requested_at timestamp with time zone,
    deletion_attempts integer,
    deletion_last_attempt_at timestamp with time zone,
    deletion_last_error text,
    CONSTRAINT tenant_lifecycle_cleanup_owner_ck CHECK ((((cleanup_owner_token IS NULL) AND (cleanup_owner_pid IS NULL) AND (cleanup_lease_expires_at IS NULL)) OR ((cleanup_owner_token IS NOT NULL) AND (cleanup_owner_pid IS NOT NULL) AND (cleanup_lease_expires_at IS NOT NULL)))),
    CONSTRAINT tenant_lifecycle_state_state_ck CHECK ((state = ANY (ARRAY['active'::text, 'deleting'::text, 'deleted'::text])))
);

ALTER TABLE ONLY tenant_lifecycle_state FORCE ROW LEVEL SECURITY;

CREATE TABLE tier_review_events (
    id text NOT NULL,
    tenant text NOT NULL,
    review_id text NOT NULL,
    action text NOT NULL,
    source_tier text,
    source_entry_id text,
    target_entry_id text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT tier_review_events_action_check CHECK ((action = ANY (ARRAY['confirm'::text, 'promote'::text]))),
    CONSTRAINT tier_review_events_check CHECK ((((action = 'confirm'::text) AND (source_tier IS NULL) AND (source_entry_id IS NULL)) OR ((action = 'promote'::text) AND (source_tier IS NOT NULL) AND (source_entry_id IS NOT NULL)))),
    CONSTRAINT tier_review_events_source_tier_check CHECK ((source_tier = ANY (ARRAY['knowledge'::text, 'memory'::text])))
);

ALTER TABLE ONLY tier_review_events FORCE ROW LEVEL SECURITY;

CREATE TABLE tier_reviews (
    tenant text NOT NULL,
    review_id text NOT NULL,
    action text NOT NULL,
    status text NOT NULL,
    request_hash text,
    source_entry_id text,
    target_entry_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    decided_at timestamp with time zone,
    consumed_at timestamp with time zone,
    CONSTRAINT tier_reviews_action_check CHECK ((action = ANY (ARRAY['confirm'::text, 'promote'::text]))),
    CONSTRAINT tier_reviews_check CHECK ((((action = 'confirm'::text) AND (request_hash IS NOT NULL) AND (source_entry_id IS NULL)) OR ((action = 'promote'::text) AND (request_hash IS NULL) AND (source_entry_id IS NOT NULL)))),
    CONSTRAINT tier_reviews_check1 CHECK ((((status = 'consumed'::text) AND (target_entry_id IS NOT NULL) AND (consumed_at IS NOT NULL)) OR ((status <> 'consumed'::text) AND (target_entry_id IS NULL) AND (consumed_at IS NULL)))),
    CONSTRAINT tier_reviews_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text, 'consumed'::text])))
);

ALTER TABLE ONLY tier_reviews FORCE ROW LEVEL SECURITY;

CREATE TABLE tree_jobs (
    tenant text NOT NULL,
    id text NOT NULL,
    space_id text NOT NULL,
    kind text NOT NULL,
    status text DEFAULT 'queued'::text NOT NULL,
    principal_id text NOT NULL,
    key_id text,
    branch_id text,
    request jsonb,
    phase text,
    cursor text,
    done_count integer DEFAULT 0 NOT NULL,
    total_count integer,
    result jsonb,
    error_code text,
    error_field text,
    lease_token text,
    lease_expires_at timestamp with time zone,
    attempts integer DEFAULT 0 NOT NULL,
    next_run_at timestamp with time zone DEFAULT now() NOT NULL,
    request_id text,
    trace_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone,
    artifact_object_ref text,
    artifact_size_bytes bigint,
    artifact_sha256 text,
    artifact_expires_at timestamp with time zone,
    CONSTRAINT tree_jobs_artifact_ck CHECK (((kind = 'export'::text) OR ((artifact_object_ref IS NULL) AND (artifact_size_bytes IS NULL) AND (artifact_sha256 IS NULL) AND (artifact_expires_at IS NULL)))),
    CONSTRAINT tree_jobs_artifact_shape_ck CHECK (((artifact_object_ref IS NULL) OR (((octet_length(artifact_object_ref) >= 1) AND (octet_length(artifact_object_ref) <= 1024)) AND (artifact_size_bytes >= 0) AND (artifact_sha256 ~ '^[0-9a-f]{64}$'::text) AND (artifact_expires_at IS NOT NULL)))),
    CONSTRAINT tree_jobs_attempts_check CHECK ((attempts >= 0)),
    CONSTRAINT tree_jobs_branch_ck CHECK (((kind = 'merge'::text) = (branch_id IS NOT NULL))),
    CONSTRAINT tree_jobs_done_count_check CHECK ((done_count >= 0)),
    CONSTRAINT tree_jobs_error_ck CHECK (((error_code IS NULL) OR (status = 'failed'::text))),
    CONSTRAINT tree_jobs_error_code_check CHECK (((octet_length(error_code) >= 1) AND (octet_length(error_code) <= 64))),
    CONSTRAINT tree_jobs_error_field_check CHECK (((octet_length(error_field) >= 1) AND (octet_length(error_field) <= 256))),
    CONSTRAINT tree_jobs_finished_ck CHECK (((status = ANY (ARRAY['succeeded'::text, 'failed'::text])) = (finished_at IS NOT NULL))),
    CONSTRAINT tree_jobs_kind_ck CHECK ((kind = ANY (ARRAY['move'::text, 'delete'::text, 'restore'::text, 'copy'::text, 'merge'::text, 'export'::text, 'import'::text]))),
    CONSTRAINT tree_jobs_request_cleared_ck CHECK (((finished_at IS NULL) OR (request IS NULL))),
    CONSTRAINT tree_jobs_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'succeeded'::text, 'failed'::text]))),
    CONSTRAINT tree_jobs_total_count_check CHECK ((total_count >= 0))
);

ALTER TABLE ONLY tree_jobs FORCE ROW LEVEL SECURITY;

CREATE TABLE upload_ledger (
    id text NOT NULL,
    tenant text NOT NULL,
    principal_id text NOT NULL,
    object_ref text,
    library_id text NOT NULL,
    operation text NOT NULL,
    source_type text NOT NULL,
    title text NOT NULL,
    file_name text NOT NULL,
    media_type text NOT NULL,
    content_length bigint NOT NULL,
    checksum_sha256 text NOT NULL,
    target_entry_id text,
    target_base_version_id text,
    correction_reason text,
    status text DEFAULT 'pending'::text NOT NULL,
    idempotency_key text NOT NULL,
    completion_idempotency_key text,
    entry_id text,
    version_id text,
    job_id text,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    multipart_upload_id text,
    transfer_mode text DEFAULT 'single'::text NOT NULL,
    cleanup_claim_token text,
    cleanup_claim_expires_at timestamp with time zone,
    cleanup_attempts integer DEFAULT 0 NOT NULL,
    cleanup_last_error text,
    cleanup_next_attempt_at timestamp with time zone DEFAULT now() NOT NULL,
    cleanup_terminal_at timestamp with time zone,
    cleanup_terminal_reason text,
    completion_receipt jsonb,
    unused_origin boolean DEFAULT false NOT NULL,
    target_path text,
    target_branch_id text,
    target_mode text,
    CONSTRAINT upload_ledger_check CHECK (((status <> 'completed'::text) OR ((object_ref IS NOT NULL) AND (completion_idempotency_key IS NOT NULL)))),
    CONSTRAINT upload_ledger_check1 CHECK (((operation = 'create'::text) = (target_entry_id IS NULL))),
    CONSTRAINT upload_ledger_check2 CHECK (((target_entry_id IS NULL) = (target_base_version_id IS NULL))),
    CONSTRAINT upload_ledger_check3 CHECK (((operation <> 'correct'::text) OR (correction_reason IS NOT NULL))),
    CONSTRAINT upload_ledger_cleanup_attempts_ck CHECK ((cleanup_attempts >= 0)),
    CONSTRAINT upload_ledger_cleanup_claim_ck CHECK ((((cleanup_claim_token IS NULL) AND (cleanup_claim_expires_at IS NULL)) OR ((cleanup_claim_token IS NOT NULL) AND (cleanup_claim_expires_at IS NOT NULL)))),
    CONSTRAINT upload_ledger_cleanup_terminal_ck CHECK ((((cleanup_terminal_at IS NULL) AND (cleanup_terminal_reason IS NULL)) OR ((cleanup_terminal_at IS NOT NULL) AND (cleanup_terminal_reason IS NOT NULL)))),
    CONSTRAINT upload_ledger_content_length_check CHECK ((content_length > 0)),
    CONSTRAINT upload_ledger_multipart_upload_id_ck CHECK (((multipart_upload_id IS NULL) OR (transfer_mode = 'multipart'::text))),
    CONSTRAINT upload_ledger_operation_check CHECK ((operation = ANY (ARRAY['create'::text, 'append'::text, 'replace'::text, 'correct'::text]))),
    CONSTRAINT upload_ledger_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'completed'::text, 'aborted'::text]))),
    CONSTRAINT upload_ledger_target_mode_check CHECK ((target_mode = ANY (ARRAY['644'::text, '755'::text]))),
    CONSTRAINT upload_ledger_transfer_mode_ck CHECK ((transfer_mode = ANY (ARRAY['single'::text, 'multipart'::text])))
);

ALTER TABLE ONLY upload_ledger FORCE ROW LEVEL SECURITY;

CREATE TABLE user_tags (
    id text NOT NULL,
    tenant text NOT NULL,
    name text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    collection_id text DEFAULT '__mirabase_legacy_default__'::text NOT NULL
);

ALTER TABLE ONLY user_tags FORCE ROW LEVEL SECURITY;

CREATE TABLE version_embedding_handoff (
    version_id text NOT NULL,
    tenant text NOT NULL,
    model text NOT NULL,
    text_sha256 text NOT NULL,
    vec_f32 real[] NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY version_embedding_handoff FORCE ROW LEVEL SECURITY;

CREATE TABLE versions (
    id text NOT NULL,
    entry_id text NOT NULL,
    status text DEFAULT 'accepted'::text NOT NULL,
    error text,
    capture_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    published_at timestamp with time zone,
    actor_kind text DEFAULT 'user'::text NOT NULL,
    actor_ref text,
    message text,
    message_by text,
    parent_version_ids text[] DEFAULT '{}'::text[] NOT NULL,
    checkpoint boolean DEFAULT false NOT NULL,
    content_sha256 text,
    original_sha256 text,
    restored_from text,
    index_state text DEFAULT 'indexed'::text NOT NULL,
    key_id text,
    client text,
    client_name text,
    client_version text,
    CONSTRAINT versions_actor_kind_check CHECK ((actor_kind = ANY (ARRAY['user'::text, 'pi'::text, 'agent'::text, 'import'::text, 'system'::text]))),
    CONSTRAINT versions_index_state_check CHECK ((index_state = ANY (ARRAY['indexed'::text, 'held'::text]))),
    CONSTRAINT versions_message_by_check CHECK ((message_by = ANY (ARRAY['user'::text, 'pi'::text]))),
    CONSTRAINT versions_message_check CHECK ((char_length(message) <= 120))
);

ALTER TABLE ONLY versions FORCE ROW LEVEL SECURITY;

CREATE TABLE webhook_deliveries (
    tenant text NOT NULL,
    id text NOT NULL,
    webhook_id text NOT NULL,
    delivery_id text NOT NULL,
    first_seq bigint NOT NULL,
    last_seq bigint NOT NULL,
    event_count integer NOT NULL,
    attempt integer NOT NULL,
    outcome text NOT NULL,
    http_status integer,
    error_code text,
    duration_ms integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT webhook_deliveries_attempt_check CHECK ((attempt >= 1)),
    CONSTRAINT webhook_deliveries_duration_ms_check CHECK ((duration_ms >= 0)),
    CONSTRAINT webhook_deliveries_error_code_check CHECK ((error_code = ANY (ARRAY['timeout'::text, 'network'::text, 'blocked_address'::text, 'http_status'::text, 'tls'::text]))),
    CONSTRAINT webhook_deliveries_event_count_check CHECK ((event_count >= 0)),
    CONSTRAINT webhook_deliveries_first_seq_check CHECK ((first_seq >= 1)),
    CONSTRAINT webhook_deliveries_http_status_check CHECK (((http_status >= 100) AND (http_status <= 599))),
    CONSTRAINT webhook_deliveries_outcome_check CHECK ((outcome = ANY (ARRAY['delivered'::text, 'failed'::text]))),
    CONSTRAINT webhook_deliveries_outcome_ck CHECK (((outcome = 'delivered'::text) = (error_code IS NULL))),
    CONSTRAINT webhook_deliveries_range_ck CHECK ((last_seq >= first_seq))
);

ALTER TABLE ONLY webhook_deliveries FORCE ROW LEVEL SECURITY;

CREATE TABLE webhooks (
    tenant text NOT NULL,
    id text NOT NULL,
    space_id text NOT NULL,
    url text NOT NULL,
    description text,
    ops text[] NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    disabled_reason text,
    principal_id text NOT NULL,
    key_id text,
    secret_ciphertext bytea NOT NULL,
    secret_nonce bytea NOT NULL,
    cursor_seq bigint NOT NULL,
    batch_first_seq bigint,
    batch_last_seq bigint,
    batch_delivery_id text,
    consecutive_failures integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone,
    lease_token text,
    lease_expires_at timestamp with time zone,
    last_success_at timestamp with time zone,
    last_failure_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT webhooks_batch_ck CHECK ((((batch_first_seq IS NULL) = (batch_last_seq IS NULL)) AND ((batch_first_seq IS NULL) = (batch_delivery_id IS NULL)) AND ((batch_first_seq IS NULL) OR ((batch_first_seq = (cursor_seq + 1)) AND (batch_last_seq >= batch_first_seq))))),
    CONSTRAINT webhooks_consecutive_failures_check CHECK ((consecutive_failures >= 0)),
    CONSTRAINT webhooks_cursor_seq_check CHECK ((cursor_seq >= 0)),
    CONSTRAINT webhooks_description_check CHECK ((char_length(description) <= 256)),
    CONSTRAINT webhooks_disabled_ck CHECK (((status = 'disabled'::text) = (disabled_reason IS NOT NULL))),
    CONSTRAINT webhooks_disabled_reason_check CHECK ((disabled_reason = ANY (ARRAY['failing'::text, 'receiver_gone'::text, 'cursor_expired'::text, 'credential_revoked'::text, 'access_lost'::text, 'manual'::text]))),
    CONSTRAINT webhooks_lease_ck CHECK (((lease_token IS NULL) = (lease_expires_at IS NULL))),
    CONSTRAINT webhooks_schedule_ck CHECK (((status = 'active'::text) = (next_attempt_at IS NOT NULL))),
    CONSTRAINT webhooks_secret_ciphertext_check CHECK (((octet_length(secret_ciphertext) >= 17) AND (octet_length(secret_ciphertext) <= 256))),
    CONSTRAINT webhooks_secret_nonce_check CHECK ((octet_length(secret_nonce) = 12)),
    CONSTRAINT webhooks_status_check CHECK ((status = ANY (ARRAY['active'::text, 'disabled'::text]))),
    CONSTRAINT webhooks_url_check CHECK (((octet_length(url) >= 9) AND (octet_length(url) <= 2048)))
);

ALTER TABLE ONLY webhooks FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY access_events
    ADD CONSTRAINT access_events_pkey PRIMARY KEY (id);

ALTER TABLE ONLY account_memory_items
    ADD CONSTRAINT account_memory_idempotency_uq UNIQUE (tenant, principal_id, idempotency_key);

ALTER TABLE ONLY account_memory_items
    ADD CONSTRAINT account_memory_items_pkey PRIMARY KEY (id);

ALTER TABLE ONLY annotations
    ADD CONSTRAINT annotations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY answer_question_log
    ADD CONSTRAINT answer_question_log_pkey PRIMARY KEY (id);

ALTER TABLE ONLY answer_question_log_settings
    ADD CONSTRAINT answer_question_log_settings_pkey PRIMARY KEY (tenant);

ALTER TABLE ONLY api_keys
    ADD CONSTRAINT api_keys_pkey PRIMARY KEY (tenant, id);

ALTER TABLE ONLY api_keys
    ADD CONSTRAINT api_keys_secret_hash_key UNIQUE (secret_hash);

ALTER TABLE ONLY api_request_logs
    ADD CONSTRAINT api_request_logs_pkey PRIMARY KEY (tenant, id);

ALTER TABLE ONLY api_usage_counters
    ADD CONSTRAINT api_usage_counters_pkey PRIMARY KEY (tenant, space_id, metric, window_start);

ALTER TABLE ONLY artifact_derivations
    ADD CONSTRAINT artifact_derivations_input_artifact_id_output_artifact_id_r_key UNIQUE (input_artifact_id, output_artifact_id, relation);

ALTER TABLE ONLY artifact_derivations
    ADD CONSTRAINT artifact_derivations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY artifact_invalidations
    ADD CONSTRAINT artifact_invalidations_artifact_id_invalidated_by_run_id_re_key UNIQUE (artifact_id, invalidated_by_run_id, reason_code);

ALTER TABLE ONLY artifact_invalidations
    ADD CONSTRAINT artifact_invalidations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY artifacts
    ADD CONSTRAINT artifacts_kind_source_table_source_id_created_by_run_id_key UNIQUE (kind, source_table, source_id, created_by_run_id);

ALTER TABLE ONLY artifacts
    ADD CONSTRAINT artifacts_pkey PRIMARY KEY (id);

ALTER TABLE ONLY backfill_checkpoints
    ADD CONSTRAINT backfill_checkpoints_pkey PRIMARY KEY (name);

ALTER TABLE ONLY branch_checkpoint_nodes
    ADD CONSTRAINT branch_checkpoint_nodes_pkey PRIMARY KEY (tenant, checkpoint_id, path_key);

ALTER TABLE ONLY branch_checkpoints
    ADD CONSTRAINT branch_checkpoints_pkey PRIMARY KEY (tenant, id);

ALTER TABLE ONLY branch_nodes
    ADD CONSTRAINT branch_nodes_pkey PRIMARY KEY (tenant, branch_id, path_key);

ALTER TABLE ONLY branch_objects
    ADD CONSTRAINT branch_objects_pkey PRIMARY KEY (tenant, branch_id, sha256);

ALTER TABLE ONLY branch_released_blobs
    ADD CONSTRAINT branch_released_blobs_pkey PRIMARY KEY (tenant, id);

ALTER TABLE ONLY branches
    ADD CONSTRAINT branches_pkey PRIMARY KEY (tenant, id);

ALTER TABLE ONLY branches
    ADD CONSTRAINT branches_space_id_uq UNIQUE (tenant, space_id, id);

ALTER TABLE ONLY canonical_entities
    ADD CONSTRAINT canonical_entities_pkey PRIMARY KEY (id);

ALTER TABLE ONLY canonical_entities
    ADD CONSTRAINT canonical_entities_tenant_entity_type_normalized_name_key UNIQUE (tenant, entity_type, normalized_name);

ALTER TABLE ONLY captures
    ADD CONSTRAINT captures_pkey PRIMARY KEY (id);

ALTER TABLE ONLY change_proposals
    ADD CONSTRAINT change_proposals_pkey PRIMARY KEY (id);

ALTER TABLE ONLY change_proposals
    ADD CONSTRAINT change_proposals_proposed_version_id_key UNIQUE (proposed_version_id);

ALTER TABLE ONLY chunk_lexeme_rekeys
    ADD CONSTRAINT chunk_lexeme_rekeys_pkey PRIMARY KEY (entry_id, from_space, to_space);

ALTER TABLE ONLY chunk_lexeme_removals
    ADD CONSTRAINT chunk_lexeme_removals_pkey PRIMARY KEY (tenant, scope);

ALTER TABLE ONLY chunk_lexeme_secret
    ADD CONSTRAINT chunk_lexeme_secret_pkey PRIMARY KEY (only_row);

ALTER TABLE ONLY chunk_lexeme_spaces
    ADD CONSTRAINT chunk_lexeme_spaces_no_key UNIQUE (no);

ALTER TABLE ONLY chunk_lexeme_spaces
    ADD CONSTRAINT chunk_lexeme_spaces_pkey PRIMARY KEY (tenant, scope);

ALTER TABLE ONLY chunk_lexemes
    ADD CONSTRAINT chunk_lexemes_pkey PRIMARY KEY (chunk_id);

ALTER TABLE ONLY chunks
    ADD CONSTRAINT chunks_pkey PRIMARY KEY (id);

ALTER TABLE ONLY claim_evidence
    ADD CONSTRAINT claim_evidence_pkey PRIMARY KEY (claim_id, observation_id);

ALTER TABLE ONLY claim_links
    ADD CONSTRAINT claim_links_pkey PRIMARY KEY (id);

ALTER TABLE ONLY claims
    ADD CONSTRAINT claims_pkey PRIMARY KEY (id);

ALTER TABLE ONLY cloud_idempotency_ledger
    ADD CONSTRAINT cloud_idempotency_ledger_pkey PRIMARY KEY (tenant, principal_id, idempotency_key);

ALTER TABLE ONLY collections
    ADD CONSTRAINT collections_pkey PRIMARY KEY (id);

ALTER TABLE ONLY collections
    ADD CONSTRAINT collections_tenant_id_uq UNIQUE (tenant, id);

ALTER TABLE ONLY consolidation_runs
    ADD CONSTRAINT consolidation_runs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY context_pack_feedback
    ADD CONSTRAINT context_pack_feedback_pkey PRIMARY KEY (pack_id);

ALTER TABLE ONLY cost_alert_deliveries
    ADD CONSTRAINT cost_alert_deliveries_pkey PRIMARY KEY (alert_key, day, channel);

ALTER TABLE ONLY cost_alert_notifications
    ADD CONSTRAINT cost_alert_notifications_pkey PRIMARY KEY (alert_key, day);

ALTER TABLE ONLY cutover_ledger
    ADD CONSTRAINT cutover_ledger_pkey PRIMARY KEY (id);

ALTER TABLE ONLY developer_rate_buckets
    ADD CONSTRAINT developer_rate_buckets_pkey PRIMARY KEY (bucket);

ALTER TABLE ONLY developer_slot_leases
    ADD CONSTRAINT developer_slot_leases_pkey PRIMARY KEY (slot, lease_id);

ALTER TABLE ONLY doc_embeddings
    ADD CONSTRAINT doc_embeddings_pkey PRIMARY KEY (version_id);

ALTER TABLE doc_embeddings
    ADD CONSTRAINT doc_embeddings_vec_f32_dim_range_ck CHECK (((vec_f32 IS NULL) OR ((array_length(vec_f32, 1) >= 8) AND (array_length(vec_f32, 1) <= 4096)))) NOT VALID;

ALTER TABLE ONLY documents
    ADD CONSTRAINT documents_pkey PRIMARY KEY (id);

ALTER TABLE ONLY embeddings
    ADD CONSTRAINT embeddings_pkey PRIMARY KEY (chunk_id);

ALTER TABLE embeddings
    ADD CONSTRAINT embeddings_vec_f32_dim_range_ck CHECK (((vec_f32 IS NULL) OR ((array_length(vec_f32, 1) >= 8) AND (array_length(vec_f32, 1) <= 4096)))) NOT VALID;

ALTER TABLE ONLY entity_mentions
    ADD CONSTRAINT entity_mentions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY entries
    ADD CONSTRAINT entries_pkey PRIMARY KEY (id);

ALTER TABLE ONLY entry_delegations
    ADD CONSTRAINT entry_delegations_pkey PRIMARY KEY (tenant, principal_id, grant_id);

ALTER TABLE ONLY entry_distillations
    ADD CONSTRAINT entry_distillations_pkey PRIMARY KEY (tenant, entry_id);

ALTER TABLE ONLY entry_folders
    ADD CONSTRAINT entry_folders_pkey PRIMARY KEY (entry_id);

ALTER TABLE ONLY entry_fresh_text
    ADD CONSTRAINT entry_fresh_text_pkey PRIMARY KEY (entry_id);

ALTER TABLE ONLY entry_user_tags
    ADD CONSTRAINT entry_user_tags_pkey PRIMARY KEY (entry_id, tag_id);

ALTER TABLE ONLY episode_relation_embeddings
    ADD CONSTRAINT episode_relation_embeddings_pkey PRIMARY KEY (relation_id);

ALTER TABLE ONLY episode_relations
    ADD CONSTRAINT episode_relations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY episodes
    ADD CONSTRAINT episodes_pkey PRIMARY KEY (id);

ALTER TABLE ONLY event_tags
    ADD CONSTRAINT event_tags_pkey PRIMARY KEY (tenant, entry_id);

ALTER TABLE ONLY fact_embeddings
    ADD CONSTRAINT fact_embeddings_pkey PRIMARY KEY (fact_id);

ALTER TABLE ONLY fact_suppressions
    ADD CONSTRAINT fact_suppressions_pkey PRIMARY KEY (tenant, scope, fingerprint);

ALTER TABLE ONLY facts
    ADD CONSTRAINT facts_pkey PRIMARY KEY (id);

ALTER TABLE ONLY folder_migration_log
    ADD CONSTRAINT folder_migration_log_pkey PRIMARY KEY (tenant, collection_id, entry_id, from_kind, from_id);

ALTER TABLE ONLY folders
    ADD CONSTRAINT folders_pkey PRIMARY KEY (id);

ALTER TABLE ONLY footprints
    ADD CONSTRAINT footprints_pkey PRIMARY KEY (entry_id);

ALTER TABLE ONLY highlights
    ADD CONSTRAINT highlights_pkey PRIMARY KEY (id);

ALTER TABLE ONLY host_content_blob_cleanup_outbox
    ADD CONSTRAINT host_content_blob_cleanup_outbox_pkey PRIMARY KEY (tenant, generation_id);

ALTER TABLE ONLY host_content_blobs
    ADD CONSTRAINT host_content_blobs_pkey PRIMARY KEY (tenant, space_id, ref);

ALTER TABLE ONLY import_identities
    ADD CONSTRAINT import_identities_pkey PRIMARY KEY (tenant, source_kind, external_id, content_hash, tier);

ALTER TABLE ONLY import_items
    ADD CONSTRAINT import_items_pkey PRIMARY KEY (tenant, run_id, "position");

ALTER TABLE ONLY import_items
    ADD CONSTRAINT import_items_tenant_run_id_external_id_content_hash_tier_key UNIQUE (tenant, run_id, external_id, content_hash, tier);

ALTER TABLE ONLY import_runs
    ADD CONSTRAINT import_runs_pkey PRIMARY KEY (tenant, id);

ALTER TABLE ONLY infra_cost_daily
    ADD CONSTRAINT infra_cost_daily_pkey PRIMARY KEY (source, day, service);

ALTER TABLE ONLY job_fair_frontier
    ADD CONSTRAINT job_fair_frontier_pkey PRIMARY KEY (fair_class);

ALTER TABLE ONLY job_queue_pauses
    ADD CONSTRAINT job_queue_pauses_pkey PRIMARY KEY (tenant);

ALTER TABLE ONLY job_runs
    ADD CONSTRAINT job_runs_lease_token_key UNIQUE (lease_token);

ALTER TABLE ONLY job_runs
    ADD CONSTRAINT job_runs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY job_worker_processes
    ADD CONSTRAINT job_worker_processes_pkey PRIMARY KEY (process_id);

ALTER TABLE ONLY jobs
    ADD CONSTRAINT jobs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY knowledge_fact_vectors
    ADD CONSTRAINT knowledge_fact_vectors_pkey PRIMARY KEY (tenant, fact_id, model);

ALTER TABLE ONLY knowledge_runs
    ADD CONSTRAINT knowledge_runs_pkey PRIMARY KEY (tenant, id);

ALTER TABLE ONLY knowledge_settings
    ADD CONSTRAINT knowledge_settings_pkey PRIMARY KEY (tenant, space_id);

ALTER TABLE ONLY knowledge_topic_fact_members
    ADD CONSTRAINT knowledge_topic_fact_members_pkey PRIMARY KEY (tenant, topic_id, fact_id);

ALTER TABLE ONLY knowledge_topic_members
    ADD CONSTRAINT knowledge_topic_members_pkey PRIMARY KEY (tenant, topic_id, entry_id);

ALTER TABLE ONLY knowledge_topic_snapshots
    ADD CONSTRAINT knowledge_topic_snapshots_pkey PRIMARY KEY (tenant, run_id, topic_id);

ALTER TABLE ONLY knowledge_topics
    ADD CONSTRAINT knowledge_topics_pkey PRIMARY KEY (tenant, id);

ALTER TABLE ONLY lifecycle_imports
    ADD CONSTRAINT lifecycle_imports_pkey PRIMARY KEY (manifest_hash);

ALTER TABLE ONLY lifecycle_purges
    ADD CONSTRAINT lifecycle_purges_entry_id_key UNIQUE (entry_id);

ALTER TABLE ONLY lifecycle_purges
    ADD CONSTRAINT lifecycle_purges_pkey PRIMARY KEY (id);

ALTER TABLE ONLY llm_usage_events
    ADD CONSTRAINT llm_usage_events_pkey PRIMARY KEY (id);

ALTER TABLE ONLY memory_candidates
    ADD CONSTRAINT memory_candidates_pkey PRIMARY KEY (id);

ALTER TABLE ONLY memory_candidates
    ADD CONSTRAINT memory_candidates_tenant_principal_idempotency_key_key UNIQUE (tenant, principal_id, idempotency_key);

ALTER TABLE ONLY memory_dream_actions
    ADD CONSTRAINT memory_dream_actions_pkey PRIMARY KEY (tenant, run_id, seq);

ALTER TABLE ONLY memory_dream_proposals
    ADD CONSTRAINT memory_dream_proposals_pkey PRIMARY KEY (tenant, id);

ALTER TABLE ONLY memory_dream_runs
    ADD CONSTRAINT memory_dream_runs_pkey PRIMARY KEY (tenant, id);

ALTER TABLE ONLY memory_dream_settings
    ADD CONSTRAINT memory_dream_settings_pkey PRIMARY KEY (tenant, space_id);

ALTER TABLE ONLY memory_dream_vetoes
    ADD CONSTRAINT memory_dream_vetoes_pkey PRIMARY KEY (tenant, space_id, cell, action, subject);

ALTER TABLE ONLY memory_fact_links
    ADD CONSTRAINT memory_fact_links_pkey PRIMARY KEY (tenant, fact_id);

ALTER TABLE ONLY memory_fact_marks
    ADD CONSTRAINT memory_fact_marks_pkey PRIMARY KEY (tenant, fact_id, reason);

ALTER TABLE ONLY memory_provenance
    ADD CONSTRAINT memory_provenance_pkey PRIMARY KEY (tenant, memory_kind, memory_id, entry_id, quote_hash);

ALTER TABLE ONLY memory_relations
    ADD CONSTRAINT memory_relations_pkey PRIMARY KEY (tenant, memory_id, related_memory_id, relation);

ALTER TABLE ONLY memory_served
    ADD CONSTRAINT memory_served_pkey PRIMARY KEY (tenant, fact_id);

ALTER TABLE ONLY meta
    ADD CONSTRAINT meta_pkey PRIMARY KEY (key);

ALTER TABLE ONLY model_budget_reservations
    ADD CONSTRAINT model_budget_reservations_pkey PRIMARY KEY (tenant, id);

ALTER TABLE ONLY observations
    ADD CONSTRAINT observations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY operator_notifications
    ADD CONSTRAINT operator_notifications_pkey PRIMARY KEY (kind, dedupe_key);

ALTER TABLE ONLY path_nodes
    ADD CONSTRAINT path_nodes_pkey PRIMARY KEY (tenant, id);

ALTER TABLE ONLY path_nodes
    ADD CONSTRAINT path_nodes_space_id_uq UNIQUE (tenant, space_id, id);

ALTER TABLE ONLY path_tombstones
    ADD CONSTRAINT path_tombstones_pkey PRIMARY KEY (tenant, id);

ALTER TABLE ONLY principal_identities
    ADD CONSTRAINT principal_identities_pkey PRIMARY KEY (issuer, subject);

ALTER TABLE ONLY principals
    ADD CONSTRAINT principals_pkey PRIMARY KEY (id);

ALTER TABLE ONLY principals
    ADD CONSTRAINT principals_tenant_id_uq UNIQUE (tenant, id);

ALTER TABLE ONLY processing_cache
    ADD CONSTRAINT processing_cache_pkey PRIMARY KEY (tenant, entry_id, cache_key);

ALTER TABLE ONLY processing_dependencies
    ADD CONSTRAINT processing_dependencies_consumer_run_id_artifact_id_depende_key UNIQUE (consumer_run_id, artifact_id, dependency_kind);

ALTER TABLE ONLY processing_dependencies
    ADD CONSTRAINT processing_dependencies_pkey PRIMARY KEY (id);

ALTER TABLE ONLY processing_runs
    ADD CONSTRAINT processing_runs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY provider_call_events
    ADD CONSTRAINT provider_call_events_pkey PRIMARY KEY (id);

ALTER TABLE ONLY purge_blob_candidates
    ADD CONSTRAINT purge_blob_candidates_pkey PRIMARY KEY (purge_id, l0_path);

ALTER TABLE ONLY purged_derivation_hashes
    ADD CONSTRAINT purged_derivation_hashes_pkey PRIMARY KEY (purge_id, input_hash, output_hash, relation);

ALTER TABLE ONLY reading_states
    ADD CONSTRAINT reading_states_pkey PRIMARY KEY (entry_id);

ALTER TABLE ONLY recall_traces
    ADD CONSTRAINT recall_traces_pkey PRIMARY KEY (id);

ALTER TABLE ONLY reflect_candidates
    ADD CONSTRAINT reflect_candidates_pkey PRIMARY KEY (id);

ALTER TABLE ONLY reprocess_jobs
    ADD CONSTRAINT reprocess_jobs_job_id_key UNIQUE (job_id);

ALTER TABLE ONLY reprocess_jobs
    ADD CONSTRAINT reprocess_jobs_pkey PRIMARY KEY (reprocess_id, job_id);

ALTER TABLE ONLY reprocess_requests
    ADD CONSTRAINT reprocess_requests_pkey PRIMARY KEY (id);

ALTER TABLE ONLY reprocess_requests
    ADD CONSTRAINT reprocess_requests_tenant_entry_id_idempotency_key_key UNIQUE (tenant, entry_id, idempotency_key);

ALTER TABLE ONLY request_usage_hourly
    ADD CONSTRAINT request_usage_hourly_pkey PRIMARY KEY (tenant, hour, route, api_key_id);

ALTER TABLE ONLY resolution_assertions
    ADD CONSTRAINT resolution_assertions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY search_projection_backfill_checkpoint
    ADD CONSTRAINT search_projection_backfill_checkpoint_pkey PRIMARY KEY (tenant);

ALTER TABLE ONLY search_projection_drift_snapshots
    ADD CONSTRAINT search_projection_drift_snapshots_pkey PRIMARY KEY (id);

ALTER TABLE ONLY search_projection_entries
    ADD CONSTRAINT search_projection_entries_pkey PRIMARY KEY (entry_id);

ALTER TABLE ONLY search_projection_outbox
    ADD CONSTRAINT search_projection_outbox_pkey PRIMARY KEY (entry_id);

ALTER TABLE search_projection_outbox
    ADD CONSTRAINT search_projection_outbox_status_ck CHECK ((((status = 'pending'::text) AND (applied_at IS NULL)) OR ((status = 'applied'::text) AND (applied_at IS NOT NULL)) OR ((status = 'dead'::text) AND (applied_at IS NULL)))) NOT VALID;

ALTER TABLE ONLY search_projection_outbox
    ADD CONSTRAINT search_projection_outbox_work_id_key UNIQUE (work_id);

ALTER TABLE ONLY search_projection_points
    ADD CONSTRAINT search_projection_points_pkey PRIMARY KEY (point_id);

ALTER TABLE ONLY semantic_events
    ADD CONSTRAINT semantic_events_pkey PRIMARY KEY (id);

ALTER TABLE ONLY sources
    ADD CONSTRAINT sources_pkey PRIMARY KEY (id);

ALTER TABLE ONLY space_acl
    ADD CONSTRAINT space_acl_pkey PRIMARY KEY (tenant, space_id, principal_id);

ALTER TABLE space_change_events
    ADD CONSTRAINT space_change_events_op_ck CHECK ((op = ANY (ARRAY['create'::text, 'update'::text, 'move'::text, 'delete'::text, 'restore'::text, 'searchable'::text, 'processed'::text, 'processing_failed'::text]))) NOT VALID;

ALTER TABLE ONLY space_change_events
    ADD CONSTRAINT space_change_events_pkey PRIMARY KEY (tenant, space_id, seq);

ALTER TABLE ONLY space_change_heads
    ADD CONSTRAINT space_change_heads_pkey PRIMARY KEY (tenant, space_id);

ALTER TABLE ONLY space_forks
    ADD CONSTRAINT space_forks_idempotency_uq UNIQUE (tenant, target_owner_principal_id, idempotency_key);

ALTER TABLE ONLY space_forks
    ADD CONSTRAINT space_forks_pkey PRIMARY KEY (id);

ALTER TABLE ONLY space_forks
    ADD CONSTRAINT space_forks_tenant_id_uq UNIQUE (tenant, id);

ALTER TABLE ONLY space_lifecycle_receipts
    ADD CONSTRAINT space_lifecycle_receipts_idempotency_uq UNIQUE (tenant, principal_id, idempotency_digest);

ALTER TABLE ONLY space_lifecycle_receipts
    ADD CONSTRAINT space_lifecycle_receipts_pkey PRIMARY KEY (tenant, source_space_id);

ALTER TABLE ONLY space_publication_blobs
    ADD CONSTRAINT space_publication_blobs_hash_uq UNIQUE (tenant, publication_id, blob_hash);

ALTER TABLE ONLY space_publication_blobs
    ADD CONSTRAINT space_publication_blobs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY space_publication_blobs
    ADD CONSTRAINT space_publication_blobs_tenant_id_uq UNIQUE (tenant, id);

ALTER TABLE ONLY space_publication_operations
    ADD CONSTRAINT space_publication_operations_pkey PRIMARY KEY (tenant, idempotency_storage_key);

ALTER TABLE ONLY space_publication_operations
    ADD CONSTRAINT space_publication_operations_publication_uq UNIQUE (tenant, publication_id);

ALTER TABLE ONLY space_publication_operations
    ADD CONSTRAINT space_publication_operations_revision_uq UNIQUE (tenant, space_id, source_revision);

ALTER TABLE ONLY space_publication_operations
    ADD CONSTRAINT space_publication_operations_snapshot_uq UNIQUE (tenant, snapshot_id);

ALTER TABLE ONLY space_publication_snapshots
    ADD CONSTRAINT space_publication_snapshots_pkey PRIMARY KEY (id);

ALTER TABLE ONLY space_publication_snapshots
    ADD CONSTRAINT space_publication_snapshots_publication_uq UNIQUE (tenant, publication_id);

ALTER TABLE ONLY space_publication_snapshots
    ADD CONSTRAINT space_publication_snapshots_tenant_id_uq UNIQUE (tenant, id);

ALTER TABLE ONLY space_publications
    ADD CONSTRAINT space_publications_pkey PRIMARY KEY (id);

ALTER TABLE ONLY space_publications
    ADD CONSTRAINT space_publications_slug_uq UNIQUE (slug);

ALTER TABLE ONLY space_publications
    ADD CONSTRAINT space_publications_space_revision_uq UNIQUE (tenant, space_id, source_revision);

ALTER TABLE ONLY space_publications
    ADD CONSTRAINT space_publications_space_version_uq UNIQUE (tenant, space_id, version);

ALTER TABLE ONLY space_publications
    ADD CONSTRAINT space_publications_tenant_id_uq UNIQUE (tenant, id);

ALTER TABLE ONLY space_relocation_operations
    ADD CONSTRAINT space_relocation_operations_idempotency_uq UNIQUE (tenant, principal_id, idempotency_digest);

ALTER TABLE ONLY space_relocation_operations
    ADD CONSTRAINT space_relocation_operations_pkey PRIMARY KEY (tenant, source_space_id);

ALTER TABLE ONLY space_snapshot_files
    ADD CONSTRAINT space_snapshot_files_pkey PRIMARY KEY (tenant, snapshot_id, path_key);

ALTER TABLE ONLY space_snapshots
    ADD CONSTRAINT space_snapshots_name_uq UNIQUE (tenant, space_id, name);

ALTER TABLE ONLY space_snapshots
    ADD CONSTRAINT space_snapshots_pkey PRIMARY KEY (tenant, id);

ALTER TABLE ONLY structured_lists
    ADD CONSTRAINT structured_lists_pkey PRIMARY KEY (id);

ALTER TABLE ONLY structured_rows
    ADD CONSTRAINT structured_rows_pkey PRIMARY KEY (id);

ALTER TABLE ONLY task_states
    ADD CONSTRAINT task_states_pkey PRIMARY KEY (fact_id);

ALTER TABLE ONLY tenant_deletion_cleanup_outbox
    ADD CONSTRAINT tenant_deletion_cleanup_outbox_pkey PRIMARY KEY (tenant, kind, locator);

ALTER TABLE ONLY tenant_distill_settings
    ADD CONSTRAINT tenant_distill_settings_pkey PRIMARY KEY (tenant);

ALTER TABLE ONLY tenant_lifecycle_receipts
    ADD CONSTRAINT tenant_lifecycle_receipts_pkey PRIMARY KEY (tenant, idempotency_digest);

ALTER TABLE ONLY tenant_lifecycle_state
    ADD CONSTRAINT tenant_lifecycle_state_pkey PRIMARY KEY (tenant);

ALTER TABLE ONLY tier_review_events
    ADD CONSTRAINT tier_review_events_pkey PRIMARY KEY (id);

ALTER TABLE ONLY tier_review_events
    ADD CONSTRAINT tier_review_events_tenant_review_id_key UNIQUE (tenant, review_id);

ALTER TABLE ONLY tier_reviews
    ADD CONSTRAINT tier_reviews_pkey PRIMARY KEY (tenant, review_id);

ALTER TABLE ONLY tree_jobs
    ADD CONSTRAINT tree_jobs_pkey PRIMARY KEY (tenant, id);

ALTER TABLE ONLY upload_ledger
    ADD CONSTRAINT upload_ledger_pkey PRIMARY KEY (id);

ALTER TABLE ONLY upload_ledger
    ADD CONSTRAINT upload_ledger_tenant_principal_idempotency_key_key UNIQUE (tenant, principal_id, idempotency_key);

ALTER TABLE ONLY user_tags
    ADD CONSTRAINT user_tags_pkey PRIMARY KEY (id);

ALTER TABLE ONLY version_embedding_handoff
    ADD CONSTRAINT version_embedding_handoff_pkey PRIMARY KEY (version_id, model, text_sha256);

ALTER TABLE ONLY versions
    ADD CONSTRAINT versions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY webhook_deliveries
    ADD CONSTRAINT webhook_deliveries_pkey PRIMARY KEY (tenant, id);

ALTER TABLE webhooks
    ADD CONSTRAINT webhooks_ops_ck CHECK ((((cardinality(ops) >= 1) AND (cardinality(ops) <= 8)) AND (ops <@ ARRAY['create'::text, 'update'::text, 'move'::text, 'delete'::text, 'restore'::text, 'searchable'::text, 'processed'::text, 'processing_failed'::text]))) NOT VALID;

ALTER TABLE ONLY webhooks
    ADD CONSTRAINT webhooks_pkey PRIMARY KEY (tenant, id);

CREATE INDEX access_events_audit_key_ix ON access_events USING btree (tenant, key_id, created_at DESC, id DESC) WHERE (key_id IS NOT NULL);

CREATE INDEX access_events_audit_space_ix ON access_events USING btree (tenant, space_id, created_at DESC, id DESC) WHERE (space_id IS NOT NULL);

CREATE INDEX access_events_principal_ix ON access_events USING btree (tenant, principal_id, created_at DESC);

CREATE UNIQUE INDEX account_memory_candidate_uq ON account_memory_items USING btree (candidate_id) WHERE (candidate_id IS NOT NULL);

CREATE UNIQUE INDEX account_memory_entry_ix ON account_memory_items USING btree (tenant, entry_id) WHERE (entry_id IS NOT NULL);

CREATE INDEX account_memory_forgotten_ix ON account_memory_items USING btree (tenant, principal_id, forgotten_key) WHERE (status = 'forgotten'::text);

CREATE INDEX account_memory_owner_page_ix ON account_memory_items USING btree (tenant, principal_id, created_at DESC, id DESC);

CREATE INDEX annotations_entry_ix ON annotations USING btree (tenant, entry_id);

CREATE INDEX annotations_space_ix ON annotations USING btree (tenant, space_id);

CREATE INDEX annotations_version_ix ON annotations USING btree (tenant, version_id);

CREATE INDEX answer_question_log_tenant_created_ix ON answer_question_log USING btree (tenant, created_at);

CREATE INDEX api_keys_principal_ix ON api_keys USING btree (tenant, principal_id);

CREATE INDEX api_request_logs_key_ix ON api_request_logs USING btree (tenant, key_id, created_at DESC, id DESC) WHERE (key_id IS NOT NULL);

CREATE INDEX api_request_logs_retention_ix ON api_request_logs USING btree (created_at);

CREATE INDEX api_request_logs_time_ix ON api_request_logs USING btree (tenant, created_at DESC, id DESC);

CREATE INDEX api_usage_counters_tenant_ix ON api_usage_counters USING btree (tenant, metric, window_start);

CREATE INDEX artifact_derivations_input_ix ON artifact_derivations USING btree (input_artifact_id);

CREATE INDEX artifact_derivations_output_ix ON artifact_derivations USING btree (output_artifact_id);

CREATE INDEX artifacts_entry_ix ON artifacts USING btree (entry_id);

CREATE INDEX artifacts_source_ix ON artifacts USING btree (source_table, source_id);

CREATE INDEX artifacts_version_ix ON artifacts USING btree (tenant, version_id, kind);

CREATE INDEX branch_checkpoint_nodes_entry_ix ON branch_checkpoint_nodes USING btree (tenant, base_entry_id) WHERE (base_entry_id IS NOT NULL);

CREATE INDEX branch_checkpoint_nodes_l0_ix ON branch_checkpoint_nodes USING btree (tenant, l0_path) WHERE (l0_path IS NOT NULL);

CREATE INDEX branch_checkpoint_nodes_object_ix ON branch_checkpoint_nodes USING btree (tenant, object_ref) WHERE (object_ref IS NOT NULL);

CREATE INDEX branch_checkpoint_nodes_sha_ix ON branch_checkpoint_nodes USING btree (tenant, sha256) WHERE (sha256 IS NOT NULL);

CREATE INDEX branch_checkpoints_branch_ix ON branch_checkpoints USING btree (tenant, branch_id, created_at DESC, id DESC);

CREATE INDEX branch_nodes_entry_ix ON branch_nodes USING btree (tenant, base_entry_id) WHERE (base_entry_id IS NOT NULL);

CREATE INDEX branch_nodes_l0_ix ON branch_nodes USING btree (tenant, l0_path) WHERE (l0_path IS NOT NULL);

CREATE INDEX branch_nodes_object_ix ON branch_nodes USING btree (tenant, object_ref) WHERE (object_ref IS NOT NULL);

CREATE INDEX branch_nodes_parent_ix ON branch_nodes USING btree (tenant, branch_id, parent_key);

CREATE INDEX branch_nodes_seq_ix ON branch_nodes USING btree (tenant, branch_id, change_seq);

CREATE INDEX branch_nodes_sha_ix ON branch_nodes USING btree (tenant, sha256) WHERE (sha256 IS NOT NULL);

CREATE INDEX branch_objects_l0_ix ON branch_objects USING btree (tenant, l0_path) WHERE (l0_path IS NOT NULL);

CREATE INDEX branch_objects_object_ix ON branch_objects USING btree (tenant, object_ref) WHERE (object_ref IS NOT NULL);

CREATE INDEX branch_objects_sha_ix ON branch_objects USING btree (tenant, sha256);

CREATE INDEX branch_released_blobs_created_ix ON branch_released_blobs USING btree (created_at);

CREATE UNIQUE INDEX branches_active_name_uq ON branches USING btree (tenant, space_id, name) WHERE (state = 'active'::text);

CREATE INDEX branches_expiry_ix ON branches USING btree (expires_at) WHERE (state = 'active'::text);

CREATE INDEX branches_reclaim_ix ON branches USING btree (closed_at) WHERE (closed_at IS NOT NULL);

CREATE INDEX canonical_entities_name_ix ON canonical_entities USING btree (tenant, normalized_name);

CREATE INDEX captures_object_ref_ix ON captures USING btree (object_ref) WHERE (object_ref IS NOT NULL);

CREATE INDEX captures_version_ix ON captures USING btree (version_id);

CREATE INDEX change_proposals_entry_idx ON change_proposals USING btree (tenant, entry_id, id);

CREATE INDEX chunk_lexeme_rekeys_from_ix ON chunk_lexeme_rekeys USING btree (tenant, from_space);

CREATE INDEX chunk_lexeme_rekeys_queue_ix ON chunk_lexeme_rekeys USING btree (tenant, attempted_at NULLS FIRST, requested_at);

CREATE INDEX chunk_lexeme_rekeys_to_ix ON chunk_lexeme_rekeys USING btree (tenant, to_space);

CREATE INDEX chunk_lexemes_keys_ix ON chunk_lexemes USING gin (keys) WITH (fastupdate=off);

CREATE INDEX chunks_entry_ix ON chunks USING btree (entry_id);

CREATE INDEX chunks_version_ix ON chunks USING btree (version_id);

CREATE INDEX claim_evidence_observation_ix ON claim_evidence USING btree (tenant, observation_id);

CREATE INDEX claim_links_object_ix ON claim_links USING btree (tenant, object_claim_id);

CREATE INDEX claim_links_subject_ix ON claim_links USING btree (tenant, subject_claim_id);

CREATE INDEX claims_fact_ix ON claims USING btree (tenant, source_fact_id);

CREATE UNIQUE INDEX claims_fact_open_uq ON claims USING btree (tenant, source_fact_id) WHERE (recorded_to IS NULL);

CREATE INDEX cloud_idempotency_ledger_expiry_idx ON cloud_idempotency_ledger USING btree (expires_at, tenant, principal_id, idempotency_key);

CREATE UNIQUE INDEX collections_account_memory_owner_uq ON collections USING btree (tenant, owner_principal_id) WHERE (((metadata ->> 'account_memory'::text) = 'true'::text) AND (deleted = false));

CREATE UNIQUE INDEX collections_active_default_owner_uq ON collections USING btree (tenant, owner_principal_id) WHERE ((owner_principal_id IS NOT NULL) AND is_default AND (state = 'active'::text));

CREATE UNIQUE INDEX collections_external_id_uq ON collections USING btree (tenant, external_id) WHERE ((external_id IS NOT NULL) AND (state = 'active'::text) AND (deleted = false));

CREATE UNIQUE INDEX collections_legacy_default_tenant_uq ON collections USING btree (tenant) WHERE legacy_default_space;

CREATE INDEX collections_owner_active_ix ON collections USING btree (tenant, owner_principal_id, id) WHERE (state = 'active'::text);

CREATE UNIQUE INDEX consolidation_runs_active_uq ON consolidation_runs USING btree (tenant) WHERE (status = 'running'::text);

CREATE INDEX consolidation_runs_latest_ix ON consolidation_runs USING btree (tenant, created_at DESC, id DESC);

CREATE UNIQUE INDEX consolidation_runs_lease_token_uq ON consolidation_runs USING btree (lease_token) WHERE (lease_token IS NOT NULL);

CREATE INDEX context_pack_feedback_tenant_ix ON context_pack_feedback USING btree (tenant, created_at DESC);

CREATE INDEX cost_alert_deliveries_due_ix ON cost_alert_deliveries USING btree (channel, next_attempt_at) WHERE (delivered_at IS NULL);

CREATE INDEX cost_alert_notifications_created_ix ON cost_alert_notifications USING btree (created_at);

CREATE INDEX cutover_ledger_approved_at_ix ON cutover_ledger USING btree (approved_at DESC);

CREATE INDEX developer_slot_leases_expires_ix ON developer_slot_leases USING btree (expires_at);

CREATE INDEX developer_slot_leases_holder_ix ON developer_slot_leases USING btree (holder);

CREATE INDEX developer_slot_leases_lease_ix ON developer_slot_leases USING btree (lease_id);

CREATE INDEX doc_embeddings_entry_ix ON doc_embeddings USING btree (entry_id);

CREATE INDEX documents_version_ix ON documents USING btree (version_id);

CREATE INDEX entity_mentions_entity_ix ON entity_mentions USING btree (tenant, entity_id);

CREATE INDEX entity_mentions_observation_ix ON entity_mentions USING btree (tenant, observation_id);

CREATE INDEX entries_agent_memory_idx ON entries USING btree (tenant, collection_id, memory_scope, memory_kind) WHERE ((memory_scope IS NOT NULL) AND (deleted = false));

CREATE INDEX entries_canonical_source_idx ON entries USING btree (tenant, collection_id, mirabase_canonical_source(canonical_url)) WHERE ((deleted = false) AND (canonical_url IS NOT NULL));

CREATE INDEX entries_collection_ix ON entries USING btree (tenant, collection_id);

CREATE INDEX entries_hash_ix ON entries USING btree (tenant, input_hash);

CREATE UNIQUE INDEX entries_idem_uq ON entries USING btree (tenant, idempotency_key) WHERE (idempotency_key IS NOT NULL);

CREATE INDEX entries_superseded_by_ix ON entries USING btree (tenant, superseded_by) WHERE (superseded_by IS NOT NULL);

CREATE INDEX entries_tier_hash_ix ON entries USING btree (tenant, tier, input_hash);

CREATE INDEX entries_updated_ix ON entries USING btree (tenant, updated_at);

CREATE INDEX entry_folders_folder_ix ON entry_folders USING btree (tenant, folder_id);

CREATE INDEX entry_fresh_text_fts_ix ON entry_fresh_text USING gin (fts);

CREATE INDEX entry_fresh_text_space_ix ON entry_fresh_text USING btree (tenant, space_id);

CREATE INDEX entry_user_tags_tag_ix ON entry_user_tags USING btree (tenant, tag_id);

CREATE INDEX episode_relation_embeddings_tenant_model_ix ON episode_relation_embeddings USING btree (tenant, model);

CREATE INDEX episode_relations_object_ix ON episode_relations USING btree (tenant, object_fact_id);

CREATE INDEX episode_relations_predicate_trgm_ix ON episode_relations USING gin (predicate gin_trgm_ops);

CREATE INDEX episode_relations_subject_ix ON episode_relations USING btree (tenant, subject_fact_id);

CREATE INDEX episode_relations_tenant_ix ON episode_relations USING btree (tenant);

CREATE UNIQUE INDEX episodes_entry_uq ON episodes USING btree (tenant, entry_id);

CREATE INDEX fact_embeddings_tenant_model_ix ON fact_embeddings USING btree (tenant, model);

CREATE INDEX fact_suppressions_space_ix ON fact_suppressions USING btree (tenant, space_id);

CREATE INDEX facts_kind_ix ON facts USING btree (tenant, kind);

CREATE INDEX facts_statement_trgm_ix ON facts USING gin (statement gin_trgm_ops);

CREATE INDEX folder_migration_log_entry_idx ON folder_migration_log USING btree (entry_id);

CREATE INDEX folder_migration_log_folder_idx ON folder_migration_log USING btree (to_folder_id);

CREATE INDEX folder_migration_log_pending_idx ON folder_migration_log USING btree (tenant, collection_id, entry_id COLLATE "C") WHERE ((decision = 'suggested'::text) AND (resolution_status IS NULL));

CREATE INDEX folder_migration_log_suggestions_idx ON folder_migration_log USING btree (tenant, collection_id, decision, entry_id);

CREATE INDEX folders_collection_ix ON folders USING btree (tenant, collection_id);

CREATE UNIQUE INDEX folders_system_key_uq ON folders USING btree (tenant, collection_id, system_key) WHERE (system_key IS NOT NULL);

CREATE INDEX folders_tenant_ix ON folders USING btree (tenant, deleted, "position");

CREATE INDEX footprints_expiry_ix ON footprints USING btree (expires_at);

CREATE INDEX footprints_scope_created_ix ON footprints USING btree (tenant, client_id, session_id, created_at DESC);

CREATE INDEX highlights_entry_ix ON highlights USING btree (tenant, entry_id);

CREATE INDEX host_content_blob_cleanup_claimable_ix ON host_content_blob_cleanup_outbox USING btree (tenant, created_at, space_id, ref, generation_id) WHERE ((processed_at IS NULL) AND (claim_token IS NULL));

CREATE INDEX host_content_blob_cleanup_pending_ix ON host_content_blob_cleanup_outbox USING btree (tenant, created_at, ref) WHERE (processed_at IS NULL);

CREATE INDEX host_content_blobs_space_ix ON host_content_blobs USING btree (tenant, space_id, ref);

CREATE INDEX import_identities_entry_ix ON import_identities USING btree (tenant, entry_id);

CREATE INDEX import_items_resume_ix ON import_items USING btree (tenant, run_id, status, "position");

CREATE UNIQUE INDEX import_runs_cloud_idempotency_uq ON import_runs USING btree (tenant, principal_id, cloud_idempotency_key) WHERE (principal_id IS NOT NULL);

CREATE INDEX import_runs_cloud_pending_ix ON import_runs USING btree (updated_at, tenant, id) WHERE ((principal_id IS NOT NULL) AND (cloud_import_kind = 'urls'::text) AND (status = ANY (ARRAY['queued'::text, 'running'::text])));

CREATE UNIQUE INDEX import_runs_manifest_ref_uq ON import_runs USING btree (tenant, manifest_ref) WHERE (manifest_ref IS NOT NULL);

CREATE INDEX import_runs_tenant_status_ix ON import_runs USING btree (tenant, status, updated_at);

CREATE INDEX job_runs_job_ix ON job_runs USING btree (job_id, started_at);

CREATE INDEX job_worker_processes_heartbeat_ix ON job_worker_processes USING btree (heartbeat_at);

CREATE UNIQUE INDEX jobs_active_classify_entry_uq ON jobs USING btree (tenant, entry_id) WHERE ((stage = 'classify'::text) AND (status = ANY (ARRAY['queued'::text, 'running'::text, 'not_configured'::text])));

CREATE UNIQUE INDEX jobs_active_distill_entry_uq ON jobs USING btree (tenant, entry_id) WHERE ((stage = 'distill'::text) AND (status = ANY (ARRAY['queued'::text, 'running'::text, 'not_configured'::text])));

CREATE INDEX jobs_active_entry_ix ON jobs USING btree (entry_id) WHERE (status = ANY (ARRAY['queued'::text, 'running'::text]));

CREATE UNIQUE INDEX jobs_active_stage_uq ON jobs USING btree (version_id, stage) WHERE (status = ANY (ARRAY['queued'::text, 'running'::text, 'not_configured'::text]));

CREATE UNIQUE INDEX jobs_active_summarize_entry_uq ON jobs USING btree (tenant, entry_id) WHERE ((stage = 'summarize'::text) AND (status = ANY (ARRAY['queued'::text, 'running'::text, 'not_configured'::text])));

CREATE INDEX jobs_attention_ix ON jobs USING btree (updated_at) WHERE ((status = 'failed'::text) OR ((status = 'dead'::text) AND (dead_reason IS NOT NULL)));

CREATE INDEX jobs_distill_pacing_ix ON jobs USING btree (tenant, run_after) WHERE ((stage = 'distill'::text) AND (status = 'queued'::text));

CREATE INDEX jobs_distill_running_ix ON jobs USING btree (tenant) WHERE ((stage = 'distill'::text) AND (status = 'running'::text));

CREATE INDEX jobs_distill_slot_ix ON jobs USING btree (tenant, fair_flow, run_after) WHERE ((stage = 'distill'::text) AND (status = 'queued'::text) AND (slot_at = run_after));

CREATE INDEX jobs_entry_history_ix ON jobs USING btree (entry_id);

CREATE INDEX jobs_expired_lease_ix ON jobs USING btree (lease_expires_at) WHERE (status = 'running'::text);

CREATE INDEX jobs_fair_claim_ix ON jobs USING btree (fair_class, fair_rank, created_at, id) WHERE ((status = 'queued'::text) AND (NOT parked));

CREATE INDEX jobs_flow_backlog_ix ON jobs USING btree (tenant, fair_flow, fair_class, fair_rank) WHERE (status = 'queued'::text);

CREATE UNIQUE INDEX jobs_lease_token_uq ON jobs USING btree (lease_token) WHERE (lease_token IS NOT NULL);

CREATE INDEX jobs_moved_from_ix ON jobs USING btree (moved_from_version_id) WHERE (moved_from_version_id IS NOT NULL);

CREATE INDEX jobs_parked_due_ix ON jobs USING btree (fair_class, run_after, id) WHERE ((status = 'queued'::text) AND parked);

CREATE INDEX jobs_tenant_claim_ix ON jobs USING btree (tenant, fair_class, parked, fair_rank, created_at, id) WHERE (status = 'queued'::text);

CREATE INDEX jobs_version_outcome_ix ON jobs USING btree (version_id) WHERE (status = ANY (ARRAY['failed'::text, 'dead'::text]));

CREATE INDEX knowledge_fact_vectors_fact_fk_ix ON knowledge_fact_vectors USING btree (fact_id);

CREATE UNIQUE INDEX knowledge_runs_active_uq ON knowledge_runs USING btree (tenant, space_id, kind) WHERE (status = ANY (ARRAY['queued'::text, 'running'::text]));

CREATE INDEX knowledge_runs_claim_ix ON knowledge_runs USING btree (next_run_at) WHERE (status = ANY (ARRAY['queued'::text, 'running'::text]));

CREATE INDEX knowledge_runs_list_ix ON knowledge_runs USING btree (tenant, space_id, kind, created_at DESC, id DESC);

CREATE INDEX knowledge_runs_retention_ix ON knowledge_runs USING btree (finished_at) WHERE (finished_at IS NOT NULL);

CREATE INDEX knowledge_topic_fact_members_entry_fk_ix ON knowledge_topic_fact_members USING btree (entry_id);

CREATE INDEX knowledge_topic_fact_members_fact_fk_ix ON knowledge_topic_fact_members USING btree (fact_id);

CREATE INDEX knowledge_topic_fact_members_tenant_entry_ix ON knowledge_topic_fact_members USING btree (tenant, entry_id);

CREATE INDEX knowledge_topic_members_entry_fk_ix ON knowledge_topic_members USING btree (entry_id);

CREATE INDEX knowledge_topic_members_entry_ix ON knowledge_topic_members USING btree (tenant, entry_id);

CREATE INDEX knowledge_topic_snapshots_topic_ix ON knowledge_topic_snapshots USING btree (tenant, topic_id);

CREATE INDEX knowledge_topics_space_ix ON knowledge_topics USING btree (tenant, space_id, lane_key) WHERE (retired_at IS NULL);

CREATE INDEX lifecycle_purges_tenant_phase_ix ON lifecycle_purges USING btree (tenant, phase, updated_at);

CREATE INDEX llm_usage_events_tenant_ix ON llm_usage_events USING btree (tenant, created_at, id);

CREATE INDEX memory_candidates_principal_ix ON memory_candidates USING btree (tenant, principal_id, updated_at DESC, id);

CREATE INDEX memory_candidates_tenant_status_ix ON memory_candidates USING btree (tenant, status, updated_at DESC, id);

CREATE INDEX memory_dream_proposals_content_ix ON memory_dream_proposals USING btree (tenant, space_id, cell, content_digest) WHERE (content_digest IS NOT NULL);

CREATE INDEX memory_dream_proposals_entries_ix ON memory_dream_proposals USING gin (entry_ids);

CREATE INDEX memory_dream_proposals_list_ix ON memory_dream_proposals USING btree (tenant, space_id, created_at, id);

CREATE INDEX memory_dream_proposals_members_ix ON memory_dream_proposals USING gin (member_ids);

CREATE UNIQUE INDEX memory_dream_proposals_open_uq ON memory_dream_proposals USING btree (tenant, space_id, cell, kind, member_digest) WHERE (state = 'open'::text);

CREATE INDEX memory_dream_proposals_retention_ix ON memory_dream_proposals USING btree (closed_at) WHERE (closed_at IS NOT NULL);

CREATE INDEX memory_dream_proposals_run_ix ON memory_dream_proposals USING btree (tenant, dream_run_id);

CREATE UNIQUE INDEX memory_dream_runs_cell_active_uq ON memory_dream_runs USING btree (tenant, space_id, cell) WHERE (status = ANY (ARRAY['queued'::text, 'running'::text]));

CREATE INDEX memory_dream_runs_claim_ix ON memory_dream_runs USING btree (next_run_at) WHERE (status = ANY (ARRAY['queued'::text, 'running'::text]));

CREATE INDEX memory_dream_runs_list_ix ON memory_dream_runs USING btree (tenant, space_id, created_at DESC, id DESC);

CREATE INDEX memory_dream_runs_retention_ix ON memory_dream_runs USING btree (finished_at) WHERE (finished_at IS NOT NULL);

CREATE INDEX memory_fact_links_space_ix ON memory_fact_links USING btree (tenant, space_id);

CREATE INDEX memory_fact_links_target_ix ON memory_fact_links USING btree (tenant, target_fact_id);

CREATE INDEX memory_fact_marks_cell_ix ON memory_fact_marks USING btree (tenant, space_id, cell);

CREATE INDEX memory_provenance_entry_ix ON memory_provenance USING btree (tenant, entry_id);

CREATE INDEX memory_provenance_pending_ix ON memory_provenance USING btree (state, state_changed_at) WHERE (state = ANY (ARRAY['stale'::text, 'retired'::text]));

CREATE INDEX memory_provenance_version_ix ON memory_provenance USING btree (tenant, version_id);

CREATE INDEX memory_provenance_via_ix ON memory_provenance USING btree (tenant, via_memory_id) WHERE (via_memory_id IS NOT NULL);

CREATE INDEX memory_relations_related_ix ON memory_relations USING btree (tenant, related_memory_id);

CREATE INDEX memory_served_space_ix ON memory_served USING btree (tenant, space_id);

CREATE INDEX model_budget_reservations_expiry_ix ON model_budget_reservations USING btree (tenant, expires_at);

CREATE INDEX observations_tenant_entry_ix ON observations USING btree (tenant, entry_id);

CREATE INDEX operator_notifications_first_ix ON operator_notifications USING btree (first_at);

CREATE INDEX path_nodes_ancestors_ix ON path_nodes USING gin (ancestor_ids);

CREATE UNIQUE INDEX path_nodes_entry_uq ON path_nodes USING btree (entry_id) WHERE (entry_id IS NOT NULL);

CREATE UNIQUE INDEX path_nodes_name_uq ON path_nodes USING btree (tenant, space_id, COALESCE(parent_id, ''::text), name_key);

CREATE INDEX path_nodes_parent_ix ON path_nodes USING btree (tenant, space_id, parent_id) WHERE (parent_id IS NOT NULL);

CREATE INDEX path_tombstones_batch_ix ON path_tombstones USING btree (tenant, space_id, delete_batch_id);

CREATE INDEX path_tombstones_entry_ix ON path_tombstones USING btree (entry_id) WHERE (entry_id IS NOT NULL);

CREATE INDEX path_tombstones_path_ix ON path_tombstones USING btree (tenant, space_id, path_digest, deleted_at DESC, id DESC);

CREATE INDEX principal_identities_principal_ix ON principal_identities USING btree (principal_id);

CREATE UNIQUE INDEX processing_runs_job_attempt_uq ON processing_runs USING btree (job_id, operation, input_hash) WHERE (job_id IS NOT NULL);

CREATE INDEX processing_runs_version_ix ON processing_runs USING btree (tenant, version_id, created_at);

CREATE INDEX provider_call_events_created_ix ON provider_call_events USING btree (created_at, id);

CREATE INDEX provider_call_events_tenant_created_ix ON provider_call_events USING btree (tenant, created_at);

CREATE INDEX provider_call_events_tenant_ix ON provider_call_events USING btree (tenant);

CREATE INDEX reading_states_tenant_ix ON reading_states USING btree (tenant, archived);

CREATE INDEX recall_traces_principal_ix ON recall_traces USING btree (tenant, principal_id, created_at DESC);

CREATE INDEX recall_traces_query_retention_ix ON recall_traces USING btree (created_at) WHERE (question <> ''::text);

CREATE INDEX recall_traces_zero_result_ix ON recall_traces USING btree (tenant, mode, created_at) WHERE (final_count = 0);

CREATE INDEX reflect_candidates_tenant_status_ix ON reflect_candidates USING btree (tenant, status);

CREATE INDEX reprocess_requests_cache_ix ON reprocess_requests USING btree (tenant, entry_id, cache_key, created_at);

CREATE INDEX reprocess_requests_target_ix ON reprocess_requests USING btree (target_version_id, created_at);

CREATE INDEX request_usage_hourly_hour_ix ON request_usage_hourly USING btree (hour);

CREATE INDEX resolution_assertions_object_ix ON resolution_assertions USING btree (tenant, object_entity_id);

CREATE INDEX resolution_assertions_subject_ix ON resolution_assertions USING btree (tenant, subject_entity_id);

CREATE INDEX search_projection_drift_snapshots_latest_ix ON search_projection_drift_snapshots USING btree (tenant, collection, observed_at DESC);

CREATE INDEX search_projection_outbox_dead_ix ON search_projection_outbox USING btree (tenant, entry_id) WHERE (status = 'dead'::text);

CREATE INDEX search_projection_outbox_pending_ix ON search_projection_outbox USING btree (tenant, updated_at, entry_id) WHERE (status = 'pending'::text);

CREATE INDEX search_projection_points_entry_ix ON search_projection_points USING btree (tenant, entry_id);

CREATE UNIQUE INDEX semantic_events_idem_uq ON semantic_events USING btree (tenant, idempotency_key) WHERE (idempotency_key IS NOT NULL);

CREATE INDEX semantic_events_tenant_type_ix ON semantic_events USING btree (tenant, event_type);

CREATE INDEX sources_space_ix ON sources USING btree (tenant, space_id, id);

CREATE INDEX space_acl_principal_ix ON space_acl USING btree (tenant, principal_id, space_id);

CREATE INDEX space_acl_read_root_ix ON space_acl USING btree (tenant, space_id, read_root_node_id) WHERE (read_root_node_id IS NOT NULL);

CREATE INDEX space_acl_write_root_ix ON space_acl USING btree (tenant, space_id, write_root_node_id) WHERE (write_root_node_id IS NOT NULL);

CREATE INDEX space_change_events_created_ix ON space_change_events USING btree (created_at);

CREATE INDEX space_change_events_entry_ix ON space_change_events USING btree (tenant, entry_id) WHERE (path IS NOT NULL);

CREATE INDEX space_forks_source_ix ON space_forks USING btree (source_publication_id, source_publication_version);

CREATE INDEX space_publications_owner_list_ix ON space_publications USING btree (tenant, space_id, version DESC);

CREATE INDEX space_publications_public_list_ix ON space_publications USING btree (created_at DESC, id DESC) WHERE ((state = 'ready'::text) AND (visibility = 'public'::text));

CREATE INDEX space_snapshot_files_entry_ix ON space_snapshot_files USING btree (tenant, entry_id);

CREATE INDEX space_snapshots_list_ix ON space_snapshots USING btree (tenant, space_id, created_at DESC, id DESC);

CREATE INDEX structured_lists_collection_ix ON structured_lists USING btree (tenant, collection_id);

CREATE INDEX structured_lists_tenant_ix ON structured_lists USING btree (tenant, deleted);

CREATE INDEX structured_rows_list_ix ON structured_rows USING btree (tenant, list_id, "position");

CREATE INDEX tenant_deletion_cleanup_claimable_ix ON tenant_deletion_cleanup_outbox USING btree (tenant, created_at, kind, locator) WHERE (claim_token IS NULL);

CREATE INDEX tier_review_events_source_ix ON tier_review_events USING btree (tenant, source_entry_id);

CREATE INDEX tier_reviews_status_ix ON tier_reviews USING btree (tenant, status, action);

CREATE INDEX tree_jobs_artifact_expiry_ix ON tree_jobs USING btree (artifact_expires_at) WHERE (artifact_object_ref IS NOT NULL);

CREATE UNIQUE INDEX tree_jobs_branch_merge_uq ON tree_jobs USING btree (tenant, branch_id) WHERE ((kind = 'merge'::text) AND (status = ANY (ARRAY['queued'::text, 'running'::text])));

CREATE INDEX tree_jobs_claim_ix ON tree_jobs USING btree (next_run_at, id) WHERE (status = ANY (ARRAY['queued'::text, 'running'::text]));

CREATE INDEX tree_jobs_retention_ix ON tree_jobs USING btree (finished_at) WHERE (finished_at IS NOT NULL);

CREATE INDEX tree_jobs_space_active_ix ON tree_jobs USING btree (tenant, space_id) WHERE (status = ANY (ARRAY['queued'::text, 'running'::text]));

CREATE INDEX upload_ledger_expired_cleanup_claim_ix ON upload_ledger USING btree (cleanup_next_attempt_at, expires_at, id) WHERE ((status = 'pending'::text) AND (cleanup_terminal_at IS NULL));

CREATE INDEX upload_ledger_orphan_ix ON upload_ledger USING btree (tenant, status, expires_at);

CREATE UNIQUE INDEX user_tags_default_name_uq ON user_tags USING btree (tenant, name) WHERE (collection_id IS NULL);

CREATE UNIQUE INDEX user_tags_scoped_name_uq ON user_tags USING btree (tenant, collection_id, name) WHERE (collection_id IS NOT NULL);

CREATE INDEX version_embedding_handoff_created_ix ON version_embedding_handoff USING btree (created_at);

CREATE INDEX versions_entry_ix ON versions USING btree (entry_id);

CREATE INDEX versions_history_idx ON versions USING btree (entry_id, created_at DESC, id DESC);

CREATE INDEX versions_original_sha256_ix ON versions USING btree (original_sha256) WHERE (original_sha256 IS NOT NULL);

CREATE INDEX versions_updated_ix ON versions USING btree (updated_at);

CREATE INDEX webhook_deliveries_list_ix ON webhook_deliveries USING btree (tenant, webhook_id, created_at DESC, id DESC);

CREATE INDEX webhook_deliveries_retention_ix ON webhook_deliveries USING btree (created_at);

CREATE INDEX webhooks_claim_ix ON webhooks USING btree (next_attempt_at) WHERE (status = 'active'::text);

CREATE INDEX webhooks_list_ix ON webhooks USING btree (tenant, space_id, created_at DESC, id DESC);

CREATE TRIGGER artifact_derivations_immutable BEFORE DELETE OR UPDATE ON artifact_derivations FOR EACH ROW EXECUTE FUNCTION reject_derivation_change();

CREATE TRIGGER captures_publication_revision_bump AFTER INSERT OR DELETE OR UPDATE ON captures FOR EACH ROW EXECUTE FUNCTION version_content_publication_revision_trigger();

CREATE TRIGGER chunks_publication_revision_bump AFTER INSERT OR DELETE OR UPDATE ON chunks FOR EACH ROW EXECUTE FUNCTION version_content_publication_revision_trigger();

CREATE TRIGGER chunks_tier_gate BEFORE INSERT OR UPDATE OF entry_id ON chunks FOR EACH ROW EXECUTE FUNCTION require_globally_indexable_entry();

CREATE CONSTRAINT TRIGGER collections_default_invariant AFTER INSERT OR DELETE OR UPDATE ON collections DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION collections_default_invariant_trigger();

CREATE TRIGGER collections_lifecycle_sync BEFORE INSERT OR DELETE OR UPDATE OF deleted, state, deleted_at, is_default, owner_principal_id ON collections FOR EACH ROW EXECUTE FUNCTION collections_lifecycle_sync_trigger();

CREATE CONSTRAINT TRIGGER collections_owner_membership_invariant AFTER INSERT OR UPDATE OF owner_principal_id ON collections DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION space_owner_membership_constraint_trigger();

CREATE TRIGGER collections_owner_membership_sync AFTER INSERT OR UPDATE OF owner_principal_id ON collections FOR EACH ROW EXECUTE FUNCTION sync_space_owner_membership_trigger();

CREATE TRIGGER collections_publication_revision_bump BEFORE UPDATE OF name, description, state, deleted ON collections FOR EACH ROW EXECUTE FUNCTION collections_publication_revision_trigger();

CREATE TRIGGER doc_embeddings_publication_revision_bump AFTER INSERT OR DELETE OR UPDATE ON doc_embeddings FOR EACH ROW EXECUTE FUNCTION version_content_publication_revision_trigger();

CREATE TRIGGER doc_embeddings_tier_gate BEFORE INSERT OR UPDATE OF entry_id ON doc_embeddings FOR EACH ROW EXECUTE FUNCTION require_globally_indexable_entry();

CREATE TRIGGER documents_publication_revision_bump AFTER INSERT OR DELETE OR UPDATE ON documents FOR EACH ROW EXECUTE FUNCTION version_content_publication_revision_trigger();

CREATE TRIGGER embeddings_publication_revision_bump AFTER INSERT OR DELETE OR UPDATE ON embeddings FOR EACH ROW EXECUTE FUNCTION embedding_publication_revision_trigger();

CREATE TRIGGER embeddings_tier_gate BEFORE INSERT OR UPDATE OF chunk_id ON embeddings FOR EACH ROW EXECUTE FUNCTION require_globally_indexable_chunk();

CREATE TRIGGER entries_legacy_default_space BEFORE INSERT ON entries FOR EACH ROW EXECUTE FUNCTION resolve_legacy_default_space_reference();

CREATE TRIGGER entries_publication_revision_bump AFTER INSERT OR DELETE OR UPDATE ON entries FOR EACH ROW EXECUTE FUNCTION scoped_row_publication_revision_trigger();

CREATE TRIGGER entries_tier_identity_immutable BEFORE UPDATE OF tier, write_intent, memory_confirmed ON entries FOR EACH ROW EXECUTE FUNCTION reject_tier_identity_mutation();

CREATE TRIGGER entry_folders_publication_revision_bump AFTER INSERT OR DELETE OR UPDATE ON entry_folders FOR EACH ROW EXECUTE FUNCTION entry_link_publication_revision_trigger();

CREATE TRIGGER entry_generated_sources_changed AFTER UPDATE OF current_version_id ON entries FOR EACH ROW EXECUTE FUNCTION mirabase_invalidate_generated_sources();

CREATE TRIGGER entry_owner_immutable BEFORE UPDATE ON entries FOR EACH ROW EXECUTE FUNCTION mirabase_entry_owner_immutable();

CREATE TRIGGER entry_user_tags_publication_revision_bump AFTER INSERT OR DELETE OR UPDATE ON entry_user_tags FOR EACH ROW EXECUTE FUNCTION entry_link_publication_revision_trigger();

CREATE TRIGGER event_tags_publication_revision_bump AFTER INSERT OR DELETE OR UPDATE ON event_tags FOR EACH ROW EXECUTE FUNCTION entry_link_publication_revision_trigger();

CREATE TRIGGER folders_legacy_default_space BEFORE INSERT ON folders FOR EACH ROW EXECUTE FUNCTION resolve_legacy_default_space_reference();

CREATE TRIGGER folders_publication_revision_bump AFTER INSERT OR DELETE OR UPDATE ON folders FOR EACH ROW EXECUTE FUNCTION scoped_row_publication_revision_trigger();

CREATE TRIGGER job_runs_immutable BEFORE DELETE OR UPDATE ON job_runs FOR EACH ROW EXECUTE FUNCTION protect_job_run();

CREATE TRIGGER jobs_cancelled_reprocess_guard BEFORE INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION cancel_future_reprocess_job();

CREATE TRIGGER jobs_fair_rank_assign BEFORE INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION assign_job_fair_rank();

CREATE TRIGGER processing_runs_immutable BEFORE DELETE OR UPDATE ON processing_runs FOR EACH ROW EXECUTE FUNCTION protect_processing_run();

CREATE CONSTRAINT TRIGGER space_acl_owner_membership_invariant AFTER INSERT OR DELETE OR UPDATE ON space_acl DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION space_owner_membership_constraint_trigger();

CREATE TRIGGER space_forks_state_machine BEFORE DELETE OR UPDATE ON space_forks FOR EACH ROW EXECUTE FUNCTION protect_space_fork();

CREATE TRIGGER space_publication_blobs_immutable BEFORE DELETE OR UPDATE ON space_publication_blobs FOR EACH ROW EXECUTE FUNCTION protect_space_publication_snapshot();

CREATE TRIGGER space_publication_snapshots_immutable BEFORE DELETE OR UPDATE ON space_publication_snapshots FOR EACH ROW EXECUTE FUNCTION protect_space_publication_snapshot();

CREATE TRIGGER space_publication_snapshots_match BEFORE INSERT ON space_publication_snapshots FOR EACH ROW EXECUTE FUNCTION validate_space_publication_snapshot();

CREATE TRIGGER space_publication_transition_write_fence BEFORE INSERT OR DELETE OR UPDATE ON space_publication_operations FOR EACH ROW EXECUTE FUNCTION mirabase_direct_space_transition_write_fence('space_id');

CREATE TRIGGER space_publications_state_machine BEFORE DELETE OR UPDATE ON space_publications FOR EACH ROW EXECUTE FUNCTION protect_space_publication();

CREATE TRIGGER space_transition_write_fence BEFORE INSERT OR DELETE OR UPDATE ON collections FOR EACH ROW EXECUTE FUNCTION mirabase_direct_space_transition_write_fence('id');

CREATE TRIGGER space_transition_write_fence BEFORE INSERT OR DELETE OR UPDATE ON entries FOR EACH ROW EXECUTE FUNCTION mirabase_direct_space_transition_write_fence('collection_id');

CREATE TRIGGER space_transition_write_fence BEFORE INSERT OR DELETE OR UPDATE ON entry_folders FOR EACH ROW EXECUTE FUNCTION mirabase_related_space_transition_write_fence();

CREATE TRIGGER space_transition_write_fence BEFORE INSERT OR DELETE OR UPDATE ON entry_user_tags FOR EACH ROW EXECUTE FUNCTION mirabase_related_space_transition_write_fence();

CREATE TRIGGER space_transition_write_fence BEFORE INSERT OR DELETE OR UPDATE ON folders FOR EACH ROW EXECUTE FUNCTION mirabase_direct_space_transition_write_fence('collection_id');

CREATE TRIGGER space_transition_write_fence BEFORE INSERT OR DELETE OR UPDATE ON host_content_blobs FOR EACH ROW EXECUTE FUNCTION mirabase_direct_space_transition_write_fence('space_id');

CREATE TRIGGER space_transition_write_fence BEFORE INSERT OR DELETE OR UPDATE ON sources FOR EACH ROW EXECUTE FUNCTION mirabase_direct_space_transition_write_fence('space_id');

CREATE TRIGGER space_transition_write_fence BEFORE INSERT OR DELETE OR UPDATE ON space_acl FOR EACH ROW EXECUTE FUNCTION mirabase_direct_space_transition_write_fence('space_id');

CREATE TRIGGER space_transition_write_fence BEFORE INSERT OR DELETE OR UPDATE ON space_forks FOR EACH ROW EXECUTE FUNCTION mirabase_direct_space_transition_write_fence('target_space_id');

CREATE TRIGGER space_transition_write_fence BEFORE INSERT OR DELETE OR UPDATE ON space_publications FOR EACH ROW EXECUTE FUNCTION mirabase_direct_space_transition_write_fence('space_id');

CREATE TRIGGER space_transition_write_fence BEFORE INSERT OR DELETE OR UPDATE ON structured_lists FOR EACH ROW EXECUTE FUNCTION mirabase_direct_space_transition_write_fence('collection_id');

CREATE TRIGGER space_transition_write_fence BEFORE INSERT OR DELETE OR UPDATE ON structured_rows FOR EACH ROW EXECUTE FUNCTION mirabase_related_space_transition_write_fence();

CREATE TRIGGER space_transition_write_fence BEFORE INSERT OR DELETE OR UPDATE ON user_tags FOR EACH ROW EXECUTE FUNCTION mirabase_direct_space_transition_write_fence('collection_id');

CREATE TRIGGER structured_lists_legacy_default_space BEFORE INSERT ON structured_lists FOR EACH ROW EXECUTE FUNCTION resolve_legacy_default_space_reference();

CREATE TRIGGER structured_lists_publication_revision_bump AFTER INSERT OR DELETE OR UPDATE ON structured_lists FOR EACH ROW EXECUTE FUNCTION scoped_row_publication_revision_trigger();

CREATE TRIGGER structured_rows_publication_revision_bump AFTER INSERT OR DELETE OR UPDATE ON structured_rows FOR EACH ROW EXECUTE FUNCTION structured_row_publication_revision_trigger();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON account_memory_items FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON annotations FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON answer_question_log FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON answer_question_log_settings FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON api_keys FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON api_request_logs FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON api_usage_counters FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON artifact_derivations FOR EACH ROW EXECUTE FUNCTION mirabase_derived_tenant_lifecycle_write_fence('run_id');

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON artifact_invalidations FOR EACH ROW EXECUTE FUNCTION mirabase_derived_tenant_lifecycle_write_fence('artifact_id');

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON artifacts FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON branch_checkpoint_nodes FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON branch_checkpoints FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON branch_nodes FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON branch_objects FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON branch_released_blobs FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON branches FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON canonical_entities FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON captures FOR EACH ROW EXECUTE FUNCTION mirabase_derived_tenant_lifecycle_write_fence('version_id');

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON chunks FOR EACH ROW EXECUTE FUNCTION mirabase_derived_tenant_lifecycle_write_fence('entry_id');

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON claim_evidence FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON claim_links FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON claims FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON cloud_idempotency_ledger FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON collections FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON consolidation_runs FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON context_pack_feedback FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON doc_embeddings FOR EACH ROW EXECUTE FUNCTION mirabase_derived_tenant_lifecycle_write_fence('entry_id');

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON documents FOR EACH ROW EXECUTE FUNCTION mirabase_derived_tenant_lifecycle_write_fence('version_id');

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON embeddings FOR EACH ROW EXECUTE FUNCTION mirabase_derived_tenant_lifecycle_write_fence('chunk_id');

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON entity_mentions FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON entries FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON entry_delegations FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON entry_distillations FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON entry_folders FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON entry_fresh_text FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON entry_user_tags FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON episode_relation_embeddings FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON episode_relations FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON episodes FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON event_tags FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON fact_embeddings FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON fact_suppressions FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON facts FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON folders FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON footprints FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON highlights FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON host_content_blob_cleanup_outbox FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON host_content_blobs FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON import_identities FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON import_items FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON import_runs FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON job_queue_pauses FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON job_runs FOR EACH ROW EXECUTE FUNCTION mirabase_derived_tenant_lifecycle_write_fence('job_id');

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON knowledge_fact_vectors FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON knowledge_runs FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON knowledge_settings FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON knowledge_topic_fact_members FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON knowledge_topic_members FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON knowledge_topic_snapshots FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON knowledge_topics FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON lifecycle_imports FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON lifecycle_purges FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON llm_usage_events FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON memory_candidates FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON memory_dream_actions FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON memory_dream_proposals FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON memory_dream_runs FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON memory_dream_settings FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON memory_dream_vetoes FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON memory_fact_links FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON memory_fact_marks FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON memory_provenance FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON memory_relations FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON memory_served FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON model_budget_reservations FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON observations FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON path_nodes FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON path_tombstones FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON principal_identities FOR EACH ROW EXECUTE FUNCTION mirabase_derived_tenant_lifecycle_write_fence('principal_id');

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON principals FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON processing_cache FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON processing_dependencies FOR EACH ROW EXECUTE FUNCTION mirabase_derived_tenant_lifecycle_write_fence('artifact_id');

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON processing_runs FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON provider_call_events FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON purge_blob_candidates FOR EACH ROW EXECUTE FUNCTION mirabase_derived_tenant_lifecycle_write_fence('purge_id');

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON purged_derivation_hashes FOR EACH ROW EXECUTE FUNCTION mirabase_derived_tenant_lifecycle_write_fence('purge_id');

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON reading_states FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON recall_traces FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON reflect_candidates FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON reprocess_jobs FOR EACH ROW EXECUTE FUNCTION mirabase_derived_tenant_lifecycle_write_fence('job_id');

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON reprocess_requests FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON request_usage_hourly FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON resolution_assertions FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON search_projection_backfill_checkpoint FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON search_projection_drift_snapshots FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON search_projection_entries FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON search_projection_outbox FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON search_projection_points FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON semantic_events FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON sources FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON space_acl FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON space_change_events FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON space_change_heads FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON space_forks FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON space_lifecycle_receipts FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON space_publication_blobs FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON space_publication_operations FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON space_publication_snapshots FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON space_publications FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON space_relocation_operations FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON space_snapshot_files FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON space_snapshots FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON structured_lists FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON structured_rows FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON task_states FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON tenant_deletion_cleanup_outbox FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON tenant_distill_settings FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON tenant_lifecycle_receipts FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON tier_review_events FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON tier_reviews FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON tree_jobs FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON upload_ledger FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON user_tags FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON version_embedding_handoff FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON versions FOR EACH ROW EXECUTE FUNCTION mirabase_derived_tenant_lifecycle_write_fence('entry_id');

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON webhook_deliveries FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER tenant_lifecycle_write_fence BEFORE INSERT OR DELETE OR UPDATE ON webhooks FOR EACH ROW EXECUTE FUNCTION mirabase_direct_tenant_lifecycle_write_fence();

CREATE TRIGGER user_tags_legacy_default_space BEFORE INSERT ON user_tags FOR EACH ROW EXECUTE FUNCTION resolve_legacy_default_space_reference();

CREATE TRIGGER user_tags_publication_revision_bump AFTER INSERT OR DELETE OR UPDATE ON user_tags FOR EACH ROW EXECUTE FUNCTION scoped_row_publication_revision_trigger();

CREATE TRIGGER version_metadata_immutable BEFORE UPDATE ON versions FOR EACH ROW EXECUTE FUNCTION mirabase_version_metadata_immutable();

CREATE TRIGGER versions_publication_revision_bump AFTER INSERT OR DELETE OR UPDATE ON versions FOR EACH ROW EXECUTE FUNCTION version_content_publication_revision_trigger();

ALTER TABLE ONLY account_memory_items
    ADD CONSTRAINT account_memory_items_candidate_id_fkey FOREIGN KEY (candidate_id) REFERENCES memory_candidates(id) ON DELETE SET NULL;

ALTER TABLE ONLY account_memory_items
    ADD CONSTRAINT account_memory_items_claim_id_fkey FOREIGN KEY (claim_id) REFERENCES claims(id) ON DELETE SET NULL;

ALTER TABLE ONLY account_memory_items
    ADD CONSTRAINT account_memory_items_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE SET NULL;

ALTER TABLE ONLY account_memory_items
    ADD CONSTRAINT account_memory_items_fact_id_fkey FOREIGN KEY (fact_id) REFERENCES facts(id) ON DELETE SET NULL;

ALTER TABLE ONLY account_memory_items
    ADD CONSTRAINT account_memory_items_superseded_by_fkey FOREIGN KEY (superseded_by) REFERENCES account_memory_items(id) ON DELETE SET NULL;

ALTER TABLE ONLY account_memory_items
    ADD CONSTRAINT account_memory_items_supersedes_id_fkey FOREIGN KEY (supersedes_id) REFERENCES account_memory_items(id) ON DELETE SET NULL;

ALTER TABLE ONLY account_memory_items
    ADD CONSTRAINT account_memory_owner_fkey FOREIGN KEY (tenant, principal_id) REFERENCES principals(tenant, id) ON DELETE CASCADE;

ALTER TABLE ONLY api_keys
    ADD CONSTRAINT api_keys_principal_fkey FOREIGN KEY (tenant, principal_id) REFERENCES principals(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY api_usage_counters
    ADD CONSTRAINT api_usage_counters_space_fkey FOREIGN KEY (tenant, space_id) REFERENCES collections(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY artifact_derivations
    ADD CONSTRAINT artifact_derivations_input_artifact_id_fkey FOREIGN KEY (input_artifact_id) REFERENCES artifacts(id);

ALTER TABLE ONLY artifact_derivations
    ADD CONSTRAINT artifact_derivations_output_artifact_id_fkey FOREIGN KEY (output_artifact_id) REFERENCES artifacts(id);

ALTER TABLE ONLY artifact_derivations
    ADD CONSTRAINT artifact_derivations_run_id_fkey FOREIGN KEY (run_id) REFERENCES processing_runs(id);

ALTER TABLE ONLY artifact_invalidations
    ADD CONSTRAINT artifact_invalidations_artifact_id_fkey FOREIGN KEY (artifact_id) REFERENCES artifacts(id);

ALTER TABLE ONLY artifact_invalidations
    ADD CONSTRAINT artifact_invalidations_invalidated_by_run_id_fkey FOREIGN KEY (invalidated_by_run_id) REFERENCES processing_runs(id);

ALTER TABLE ONLY artifacts
    ADD CONSTRAINT artifacts_created_by_run_id_fkey FOREIGN KEY (created_by_run_id) REFERENCES processing_runs(id);

ALTER TABLE ONLY artifacts
    ADD CONSTRAINT artifacts_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES entries(id);

ALTER TABLE ONLY artifacts
    ADD CONSTRAINT artifacts_version_id_fkey FOREIGN KEY (version_id) REFERENCES versions(id);

ALTER TABLE ONLY branch_checkpoint_nodes
    ADD CONSTRAINT branch_checkpoint_nodes_checkpoint_fkey FOREIGN KEY (tenant, checkpoint_id) REFERENCES branch_checkpoints(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY branch_checkpoints
    ADD CONSTRAINT branch_checkpoints_branch_fkey FOREIGN KEY (tenant, branch_id) REFERENCES branches(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY branch_nodes
    ADD CONSTRAINT branch_nodes_branch_fkey FOREIGN KEY (tenant, branch_id) REFERENCES branches(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY branch_objects
    ADD CONSTRAINT branch_objects_branch_fkey FOREIGN KEY (tenant, branch_id) REFERENCES branches(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY branches
    ADD CONSTRAINT branches_space_fkey FOREIGN KEY (tenant, space_id) REFERENCES collections(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY captures
    ADD CONSTRAINT captures_version_id_fkey FOREIGN KEY (version_id) REFERENCES versions(id);

ALTER TABLE ONLY change_proposals
    ADD CONSTRAINT change_proposals_accepted_version_id_fkey FOREIGN KEY (accepted_version_id) REFERENCES versions(id) ON DELETE SET NULL;

ALTER TABLE ONLY change_proposals
    ADD CONSTRAINT change_proposals_base_version_id_fkey FOREIGN KEY (base_version_id) REFERENCES versions(id) ON DELETE CASCADE;

ALTER TABLE ONLY change_proposals
    ADD CONSTRAINT change_proposals_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE;

ALTER TABLE ONLY change_proposals
    ADD CONSTRAINT change_proposals_proposed_version_id_fkey FOREIGN KEY (proposed_version_id) REFERENCES versions(id) ON DELETE CASCADE;

ALTER TABLE ONLY chunk_lexeme_rekeys
    ADD CONSTRAINT chunk_lexeme_rekeys_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE;

ALTER TABLE ONLY chunk_lexemes
    ADD CONSTRAINT chunk_lexemes_chunk_id_fkey FOREIGN KEY (chunk_id) REFERENCES chunks(id) ON DELETE CASCADE;

ALTER TABLE ONLY claim_evidence
    ADD CONSTRAINT claim_evidence_claim_id_fkey FOREIGN KEY (claim_id) REFERENCES claims(id) ON DELETE CASCADE;

ALTER TABLE ONLY claim_evidence
    ADD CONSTRAINT claim_evidence_observation_id_fkey FOREIGN KEY (observation_id) REFERENCES observations(id) ON DELETE CASCADE;

ALTER TABLE ONLY claim_links
    ADD CONSTRAINT claim_links_object_claim_id_fkey FOREIGN KEY (object_claim_id) REFERENCES claims(id) ON DELETE CASCADE;

ALTER TABLE ONLY claim_links
    ADD CONSTRAINT claim_links_subject_claim_id_fkey FOREIGN KEY (subject_claim_id) REFERENCES claims(id) ON DELETE CASCADE;

ALTER TABLE ONLY claims
    ADD CONSTRAINT claims_source_fact_id_fkey FOREIGN KEY (source_fact_id) REFERENCES facts(id) ON DELETE CASCADE;

ALTER TABLE ONLY collections
    ADD CONSTRAINT collections_owner_principal_fkey FOREIGN KEY (tenant, owner_principal_id) REFERENCES principals(tenant, id);

ALTER TABLE ONLY context_pack_feedback
    ADD CONSTRAINT context_pack_feedback_trace_fkey FOREIGN KEY (pack_id) REFERENCES recall_traces(id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY cost_alert_deliveries
    ADD CONSTRAINT cost_alert_deliveries_alert_key_day_fkey FOREIGN KEY (alert_key, day) REFERENCES cost_alert_notifications(alert_key, day) ON DELETE CASCADE;

ALTER TABLE ONLY cutover_ledger
    ADD CONSTRAINT cutover_ledger_centroid_drift_snapshot_id_fkey FOREIGN KEY (centroid_drift_snapshot_id) REFERENCES search_projection_drift_snapshots(id);

ALTER TABLE ONLY cutover_ledger
    ADD CONSTRAINT cutover_ledger_chunk_drift_snapshot_id_fkey FOREIGN KEY (chunk_drift_snapshot_id) REFERENCES search_projection_drift_snapshots(id);

ALTER TABLE ONLY documents
    ADD CONSTRAINT documents_version_id_fkey FOREIGN KEY (version_id) REFERENCES versions(id);

ALTER TABLE ONLY embeddings
    ADD CONSTRAINT embeddings_chunk_id_fkey FOREIGN KEY (chunk_id) REFERENCES chunks(id) ON DELETE CASCADE;

ALTER TABLE ONLY entity_mentions
    ADD CONSTRAINT entity_mentions_entity_id_fkey FOREIGN KEY (entity_id) REFERENCES canonical_entities(id) ON DELETE CASCADE;

ALTER TABLE ONLY entity_mentions
    ADD CONSTRAINT entity_mentions_observation_id_fkey FOREIGN KEY (observation_id) REFERENCES observations(id) ON DELETE CASCADE;

ALTER TABLE ONLY entries
    ADD CONSTRAINT entries_space_fkey FOREIGN KEY (tenant, collection_id) REFERENCES collections(tenant, id);

ALTER TABLE ONLY entry_delegations
    ADD CONSTRAINT entry_delegations_owner_fkey FOREIGN KEY (tenant, principal_id) REFERENCES principals(tenant, id) ON DELETE CASCADE;

ALTER TABLE ONLY entry_folders
    ADD CONSTRAINT entry_folders_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES entries(id);

ALTER TABLE ONLY entry_folders
    ADD CONSTRAINT entry_folders_folder_id_fkey FOREIGN KEY (folder_id) REFERENCES folders(id);

ALTER TABLE ONLY entry_fresh_text
    ADD CONSTRAINT entry_fresh_text_entry_fkey FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY entry_fresh_text
    ADD CONSTRAINT entry_fresh_text_space_fkey FOREIGN KEY (tenant, space_id) REFERENCES collections(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY entry_user_tags
    ADD CONSTRAINT entry_user_tags_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES entries(id);

ALTER TABLE ONLY entry_user_tags
    ADD CONSTRAINT entry_user_tags_tag_id_fkey FOREIGN KEY (tag_id) REFERENCES user_tags(id) ON DELETE CASCADE;

ALTER TABLE ONLY episode_relation_embeddings
    ADD CONSTRAINT episode_relation_embeddings_relation_id_fkey FOREIGN KEY (relation_id) REFERENCES episode_relations(id) ON DELETE CASCADE;

ALTER TABLE ONLY episode_relations
    ADD CONSTRAINT episode_relations_object_fact_id_fkey FOREIGN KEY (object_fact_id) REFERENCES facts(id) ON DELETE CASCADE;

ALTER TABLE ONLY episode_relations
    ADD CONSTRAINT episode_relations_subject_fact_id_fkey FOREIGN KEY (subject_fact_id) REFERENCES facts(id) ON DELETE CASCADE;

ALTER TABLE ONLY fact_embeddings
    ADD CONSTRAINT fact_embeddings_fact_id_fkey FOREIGN KEY (fact_id) REFERENCES facts(id) ON DELETE CASCADE;

ALTER TABLE ONLY fact_suppressions
    ADD CONSTRAINT fact_suppressions_space_fkey FOREIGN KEY (tenant, space_id) REFERENCES collections(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY folder_migration_log
    ADD CONSTRAINT folder_migration_log_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE;

ALTER TABLE ONLY folder_migration_log
    ADD CONSTRAINT folder_migration_log_tenant_collection_id_fkey FOREIGN KEY (tenant, collection_id) REFERENCES collections(tenant, id) ON DELETE CASCADE;

ALTER TABLE ONLY folder_migration_log
    ADD CONSTRAINT folder_migration_log_to_folder_id_fkey FOREIGN KEY (to_folder_id) REFERENCES folders(id) ON DELETE CASCADE;

ALTER TABLE ONLY folders
    ADD CONSTRAINT folders_collection_id_fkey FOREIGN KEY (collection_id) REFERENCES collections(id);

ALTER TABLE ONLY folders
    ADD CONSTRAINT folders_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES folders(id);

ALTER TABLE ONLY folders
    ADD CONSTRAINT folders_space_fkey FOREIGN KEY (tenant, collection_id) REFERENCES collections(tenant, id);

ALTER TABLE ONLY host_content_blobs
    ADD CONSTRAINT host_content_blobs_space_fkey FOREIGN KEY (tenant, space_id) REFERENCES collections(tenant, id);

ALTER TABLE ONLY import_identities
    ADD CONSTRAINT import_identities_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES entries(id);

ALTER TABLE ONLY import_identities
    ADD CONSTRAINT import_identities_tenant_first_run_id_fkey FOREIGN KEY (tenant, first_run_id) REFERENCES import_runs(tenant, id);

ALTER TABLE ONLY import_items
    ADD CONSTRAINT import_items_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES entries(id);

ALTER TABLE ONLY import_items
    ADD CONSTRAINT import_items_tenant_run_id_fkey FOREIGN KEY (tenant, run_id) REFERENCES import_runs(tenant, id) ON DELETE CASCADE;

ALTER TABLE ONLY job_runs
    ADD CONSTRAINT job_runs_job_id_fkey FOREIGN KEY (job_id) REFERENCES jobs(id);

ALTER TABLE ONLY knowledge_fact_vectors
    ADD CONSTRAINT knowledge_fact_vectors_fact_fkey FOREIGN KEY (fact_id) REFERENCES facts(id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY knowledge_runs
    ADD CONSTRAINT knowledge_runs_space_fkey FOREIGN KEY (tenant, space_id) REFERENCES collections(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY knowledge_settings
    ADD CONSTRAINT knowledge_settings_space_fkey FOREIGN KEY (tenant, space_id) REFERENCES collections(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY knowledge_topic_fact_members
    ADD CONSTRAINT knowledge_topic_fact_members_entry_fkey FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY knowledge_topic_fact_members
    ADD CONSTRAINT knowledge_topic_fact_members_fact_fkey FOREIGN KEY (fact_id) REFERENCES facts(id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY knowledge_topic_fact_members
    ADD CONSTRAINT knowledge_topic_fact_members_topic_fkey FOREIGN KEY (tenant, topic_id) REFERENCES knowledge_topics(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY knowledge_topic_members
    ADD CONSTRAINT knowledge_topic_members_entry_fkey FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY knowledge_topic_members
    ADD CONSTRAINT knowledge_topic_members_topic_fkey FOREIGN KEY (tenant, topic_id) REFERENCES knowledge_topics(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY knowledge_topic_snapshots
    ADD CONSTRAINT knowledge_topic_snapshots_run_fkey FOREIGN KEY (tenant, run_id) REFERENCES knowledge_runs(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY knowledge_topics
    ADD CONSTRAINT knowledge_topics_space_fkey FOREIGN KEY (tenant, space_id) REFERENCES collections(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY lifecycle_purges
    ADD CONSTRAINT lifecycle_purges_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES entries(id);

ALTER TABLE ONLY memory_candidates
    ADD CONSTRAINT memory_candidates_confirmed_entry_id_fkey FOREIGN KEY (confirmed_entry_id) REFERENCES entries(id);

ALTER TABLE ONLY memory_candidates
    ADD CONSTRAINT memory_candidates_confirmed_job_id_fkey FOREIGN KEY (confirmed_job_id) REFERENCES jobs(id);

ALTER TABLE ONLY memory_candidates
    ADD CONSTRAINT memory_candidates_confirmed_version_id_fkey FOREIGN KEY (confirmed_version_id) REFERENCES versions(id);

ALTER TABLE ONLY memory_dream_actions
    ADD CONSTRAINT memory_dream_actions_run_fkey FOREIGN KEY (tenant, run_id) REFERENCES memory_dream_runs(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY memory_dream_proposals
    ADD CONSTRAINT memory_dream_proposals_run_fkey FOREIGN KEY (tenant, dream_run_id) REFERENCES memory_dream_runs(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY memory_dream_proposals
    ADD CONSTRAINT memory_dream_proposals_space_fkey FOREIGN KEY (tenant, space_id) REFERENCES collections(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY memory_dream_runs
    ADD CONSTRAINT memory_dream_runs_space_fkey FOREIGN KEY (tenant, space_id) REFERENCES collections(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY memory_dream_settings
    ADD CONSTRAINT memory_dream_settings_space_fkey FOREIGN KEY (tenant, space_id) REFERENCES collections(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY memory_dream_vetoes
    ADD CONSTRAINT memory_dream_vetoes_space_fkey FOREIGN KEY (tenant, space_id) REFERENCES collections(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY memory_fact_links
    ADD CONSTRAINT memory_fact_links_space_fkey FOREIGN KEY (tenant, space_id) REFERENCES collections(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY memory_fact_marks
    ADD CONSTRAINT memory_fact_marks_space_fkey FOREIGN KEY (tenant, space_id) REFERENCES collections(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY memory_provenance
    ADD CONSTRAINT memory_provenance_entry_fkey FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY memory_served
    ADD CONSTRAINT memory_served_space_fkey FOREIGN KEY (tenant, space_id) REFERENCES collections(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY observations
    ADD CONSTRAINT observations_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE;

ALTER TABLE ONLY path_nodes
    ADD CONSTRAINT path_nodes_entry_fkey FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY path_nodes
    ADD CONSTRAINT path_nodes_parent_fkey FOREIGN KEY (tenant, space_id, parent_id) REFERENCES path_nodes(tenant, space_id, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY path_nodes
    ADD CONSTRAINT path_nodes_space_fkey FOREIGN KEY (tenant, space_id) REFERENCES collections(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY path_tombstones
    ADD CONSTRAINT path_tombstones_entry_fkey FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY path_tombstones
    ADD CONSTRAINT path_tombstones_space_fkey FOREIGN KEY (tenant, space_id) REFERENCES collections(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY principal_identities
    ADD CONSTRAINT principal_identities_principal_id_fkey FOREIGN KEY (principal_id) REFERENCES principals(id) ON DELETE CASCADE;

ALTER TABLE ONLY processing_cache
    ADD CONSTRAINT processing_cache_artifact_id_fkey FOREIGN KEY (artifact_id) REFERENCES artifacts(id);

ALTER TABLE ONLY processing_cache
    ADD CONSTRAINT processing_cache_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES entries(id);

ALTER TABLE ONLY processing_cache
    ADD CONSTRAINT processing_cache_run_id_fkey FOREIGN KEY (run_id) REFERENCES processing_runs(id);

ALTER TABLE ONLY processing_dependencies
    ADD CONSTRAINT processing_dependencies_artifact_id_fkey FOREIGN KEY (artifact_id) REFERENCES artifacts(id);

ALTER TABLE ONLY processing_dependencies
    ADD CONSTRAINT processing_dependencies_consumer_run_id_fkey FOREIGN KEY (consumer_run_id) REFERENCES processing_runs(id);

ALTER TABLE ONLY processing_runs
    ADD CONSTRAINT processing_runs_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES entries(id);

ALTER TABLE ONLY processing_runs
    ADD CONSTRAINT processing_runs_version_id_fkey FOREIGN KEY (version_id) REFERENCES versions(id);

ALTER TABLE ONLY purge_blob_candidates
    ADD CONSTRAINT purge_blob_candidates_purge_id_fkey FOREIGN KEY (purge_id) REFERENCES lifecycle_purges(id);

ALTER TABLE ONLY purged_derivation_hashes
    ADD CONSTRAINT purged_derivation_hashes_purge_id_fkey FOREIGN KEY (purge_id) REFERENCES lifecycle_purges(id);

ALTER TABLE ONLY reading_states
    ADD CONSTRAINT reading_states_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES entries(id);

ALTER TABLE ONLY reprocess_jobs
    ADD CONSTRAINT reprocess_jobs_job_id_fkey FOREIGN KEY (job_id) REFERENCES jobs(id);

ALTER TABLE ONLY reprocess_jobs
    ADD CONSTRAINT reprocess_jobs_reprocess_id_fkey FOREIGN KEY (reprocess_id) REFERENCES reprocess_requests(id);

ALTER TABLE ONLY reprocess_requests
    ADD CONSTRAINT reprocess_requests_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES entries(id);

ALTER TABLE ONLY reprocess_requests
    ADD CONSTRAINT reprocess_requests_source_version_id_fkey FOREIGN KEY (source_version_id) REFERENCES versions(id);

ALTER TABLE ONLY reprocess_requests
    ADD CONSTRAINT reprocess_requests_target_version_id_fkey FOREIGN KEY (target_version_id) REFERENCES versions(id);

ALTER TABLE ONLY resolution_assertions
    ADD CONSTRAINT resolution_assertions_object_entity_id_fkey FOREIGN KEY (object_entity_id) REFERENCES canonical_entities(id) ON DELETE CASCADE;

ALTER TABLE ONLY resolution_assertions
    ADD CONSTRAINT resolution_assertions_subject_entity_id_fkey FOREIGN KEY (subject_entity_id) REFERENCES canonical_entities(id) ON DELETE CASCADE;

ALTER TABLE ONLY search_projection_outbox
    ADD CONSTRAINT search_projection_outbox_source_version_id_fkey FOREIGN KEY (source_version_id) REFERENCES versions(id);

ALTER TABLE ONLY sources
    ADD CONSTRAINT sources_space_fkey FOREIGN KEY (tenant, space_id) REFERENCES collections(tenant, id);

ALTER TABLE ONLY space_acl
    ADD CONSTRAINT space_acl_principal_fkey FOREIGN KEY (tenant, principal_id) REFERENCES principals(tenant, id) ON DELETE CASCADE;

ALTER TABLE ONLY space_acl
    ADD CONSTRAINT space_acl_read_root_fkey FOREIGN KEY (tenant, space_id, read_root_node_id) REFERENCES path_nodes(tenant, space_id, id) DEFERRABLE;

ALTER TABLE ONLY space_acl
    ADD CONSTRAINT space_acl_space_fkey FOREIGN KEY (tenant, space_id) REFERENCES collections(tenant, id) ON DELETE CASCADE;

ALTER TABLE ONLY space_acl
    ADD CONSTRAINT space_acl_write_root_fkey FOREIGN KEY (tenant, space_id, write_root_node_id) REFERENCES path_nodes(tenant, space_id, id) DEFERRABLE;

ALTER TABLE ONLY space_change_events
    ADD CONSTRAINT space_change_events_head_fkey FOREIGN KEY (tenant, space_id) REFERENCES space_change_heads(tenant, space_id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY space_change_heads
    ADD CONSTRAINT space_change_heads_space_fkey FOREIGN KEY (tenant, space_id) REFERENCES collections(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY space_forks
    ADD CONSTRAINT space_forks_owner_fkey FOREIGN KEY (tenant, target_owner_principal_id) REFERENCES principals(tenant, id);

ALTER TABLE ONLY space_forks
    ADD CONSTRAINT space_forks_target_space_fkey FOREIGN KEY (tenant, target_space_id) REFERENCES collections(tenant, id) DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE ONLY space_lifecycle_receipts
    ADD CONSTRAINT space_lifecycle_receipts_destination_fkey FOREIGN KEY (tenant, destination_space_id) REFERENCES collections(tenant, id);

ALTER TABLE ONLY space_lifecycle_receipts
    ADD CONSTRAINT space_lifecycle_receipts_principal_fkey FOREIGN KEY (tenant, principal_id) REFERENCES principals(tenant, id) ON DELETE CASCADE;

ALTER TABLE ONLY space_lifecycle_receipts
    ADD CONSTRAINT space_lifecycle_receipts_source_fkey FOREIGN KEY (tenant, source_space_id) REFERENCES collections(tenant, id) ON DELETE CASCADE;

ALTER TABLE ONLY space_publication_blobs
    ADD CONSTRAINT space_publication_blobs_publication_fkey FOREIGN KEY (tenant, publication_id) REFERENCES space_publications(tenant, id);

ALTER TABLE ONLY space_publication_operations
    ADD CONSTRAINT space_publication_operations_principal_fkey FOREIGN KEY (tenant, principal_id) REFERENCES principals(tenant, id) ON DELETE CASCADE;

ALTER TABLE ONLY space_publication_operations
    ADD CONSTRAINT space_publication_operations_space_fkey FOREIGN KEY (tenant, space_id) REFERENCES collections(tenant, id) ON DELETE CASCADE;

ALTER TABLE ONLY space_publication_snapshots
    ADD CONSTRAINT space_publication_snapshots_publication_fkey FOREIGN KEY (tenant, publication_id) REFERENCES space_publications(tenant, id);

ALTER TABLE ONLY space_publications
    ADD CONSTRAINT space_publications_requester_fkey FOREIGN KEY (tenant, requested_by) REFERENCES principals(tenant, id);

ALTER TABLE ONLY space_publications
    ADD CONSTRAINT space_publications_snapshot_fkey FOREIGN KEY (tenant, snapshot_ref) REFERENCES space_publication_snapshots(tenant, id) DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE ONLY space_publications
    ADD CONSTRAINT space_publications_space_fkey FOREIGN KEY (tenant, space_id) REFERENCES collections(tenant, id);

ALTER TABLE ONLY space_relocation_operations
    ADD CONSTRAINT space_relocation_operations_principal_fkey FOREIGN KEY (tenant, principal_id) REFERENCES principals(tenant, id) ON DELETE CASCADE;

ALTER TABLE ONLY space_relocation_operations
    ADD CONSTRAINT space_relocation_operations_source_fkey FOREIGN KEY (tenant, source_space_id) REFERENCES collections(tenant, id) ON DELETE CASCADE;

ALTER TABLE ONLY space_snapshot_files
    ADD CONSTRAINT space_snapshot_files_snapshot_fkey FOREIGN KEY (tenant, snapshot_id) REFERENCES space_snapshots(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY space_snapshots
    ADD CONSTRAINT space_snapshots_space_fkey FOREIGN KEY (tenant, space_id) REFERENCES collections(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY structured_lists
    ADD CONSTRAINT structured_lists_collection_id_fkey FOREIGN KEY (collection_id) REFERENCES collections(id);

ALTER TABLE ONLY structured_lists
    ADD CONSTRAINT structured_lists_space_fkey FOREIGN KEY (tenant, collection_id) REFERENCES collections(tenant, id);

ALTER TABLE ONLY structured_rows
    ADD CONSTRAINT structured_rows_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES entries(id);

ALTER TABLE ONLY structured_rows
    ADD CONSTRAINT structured_rows_list_id_fkey FOREIGN KEY (list_id) REFERENCES structured_lists(id);

ALTER TABLE ONLY tier_review_events
    ADD CONSTRAINT tier_review_events_source_entry_id_fkey FOREIGN KEY (source_entry_id) REFERENCES entries(id);

ALTER TABLE ONLY tier_review_events
    ADD CONSTRAINT tier_review_events_target_entry_id_fkey FOREIGN KEY (target_entry_id) REFERENCES entries(id);

ALTER TABLE ONLY tier_review_events
    ADD CONSTRAINT tier_review_events_tenant_review_id_fkey FOREIGN KEY (tenant, review_id) REFERENCES tier_reviews(tenant, review_id);

ALTER TABLE ONLY tier_reviews
    ADD CONSTRAINT tier_reviews_source_entry_id_fkey FOREIGN KEY (source_entry_id) REFERENCES entries(id);

ALTER TABLE ONLY tier_reviews
    ADD CONSTRAINT tier_reviews_target_entry_id_fkey FOREIGN KEY (target_entry_id) REFERENCES entries(id);

ALTER TABLE ONLY tree_jobs
    ADD CONSTRAINT tree_jobs_principal_fkey FOREIGN KEY (tenant, principal_id) REFERENCES principals(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY tree_jobs
    ADD CONSTRAINT tree_jobs_space_fkey FOREIGN KEY (tenant, space_id) REFERENCES collections(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY upload_ledger
    ADD CONSTRAINT upload_ledger_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES entries(id);

ALTER TABLE ONLY upload_ledger
    ADD CONSTRAINT upload_ledger_job_id_fkey FOREIGN KEY (job_id) REFERENCES jobs(id);

ALTER TABLE ONLY upload_ledger
    ADD CONSTRAINT upload_ledger_version_id_fkey FOREIGN KEY (version_id) REFERENCES versions(id);

ALTER TABLE ONLY user_tags
    ADD CONSTRAINT user_tags_collection_id_fkey FOREIGN KEY (collection_id) REFERENCES collections(id);

ALTER TABLE ONLY user_tags
    ADD CONSTRAINT user_tags_space_fkey FOREIGN KEY (tenant, collection_id) REFERENCES collections(tenant, id);

ALTER TABLE ONLY version_embedding_handoff
    ADD CONSTRAINT version_embedding_handoff_version_id_fkey FOREIGN KEY (version_id) REFERENCES versions(id) ON DELETE CASCADE;

ALTER TABLE ONLY versions
    ADD CONSTRAINT versions_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES entries(id);

ALTER TABLE ONLY webhook_deliveries
    ADD CONSTRAINT webhook_deliveries_webhook_fkey FOREIGN KEY (tenant, webhook_id) REFERENCES webhooks(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY webhooks
    ADD CONSTRAINT webhooks_principal_fkey FOREIGN KEY (tenant, principal_id) REFERENCES principals(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE ONLY webhooks
    ADD CONSTRAINT webhooks_space_fkey FOREIGN KEY (tenant, space_id) REFERENCES collections(tenant, id) ON DELETE CASCADE DEFERRABLE;

ALTER TABLE access_events ENABLE ROW LEVEL SECURITY;

ALTER TABLE account_memory_items ENABLE ROW LEVEL SECURITY;

CREATE POLICY agent_folder_export ON folders AS RESTRICTIVE USING (((NULLIF(current_setting('mirabase.export_grant'::text, true), ''::text) IS NULL) OR (system_key IS NULL) OR (system_key !~~ 'agent:%'::text) OR (system_key = ('agent:'::text || current_setting('mirabase.export_grant'::text, true)))));

CREATE POLICY agent_memory_export ON entries AS RESTRICTIVE USING (((NULLIF(current_setting('mirabase.export_grant'::text, true), ''::text) IS NULL) OR (memory_scope IS NULL) OR (memory_scope = 'project'::text) OR (memory_scope = ('agent:'::text || current_setting('mirabase.export_grant'::text, true)))));

ALTER TABLE annotations ENABLE ROW LEVEL SECURITY;

ALTER TABLE answer_question_log ENABLE ROW LEVEL SECURITY;

ALTER TABLE answer_question_log_settings ENABLE ROW LEVEL SECURITY;

ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;

ALTER TABLE api_request_logs ENABLE ROW LEVEL SECURITY;

ALTER TABLE api_usage_counters ENABLE ROW LEVEL SECURITY;

ALTER TABLE artifact_derivations ENABLE ROW LEVEL SECURITY;

ALTER TABLE artifact_invalidations ENABLE ROW LEVEL SECURITY;

ALTER TABLE artifacts ENABLE ROW LEVEL SECURITY;

ALTER TABLE branch_checkpoint_nodes ENABLE ROW LEVEL SECURITY;

ALTER TABLE branch_checkpoints ENABLE ROW LEVEL SECURITY;

ALTER TABLE branch_nodes ENABLE ROW LEVEL SECURITY;

ALTER TABLE branch_objects ENABLE ROW LEVEL SECURITY;

ALTER TABLE branch_released_blobs ENABLE ROW LEVEL SECURITY;

ALTER TABLE branches ENABLE ROW LEVEL SECURITY;

ALTER TABLE canonical_entities ENABLE ROW LEVEL SECURITY;

ALTER TABLE captures ENABLE ROW LEVEL SECURITY;

ALTER TABLE change_proposals ENABLE ROW LEVEL SECURITY;

ALTER TABLE chunk_lexeme_rekeys ENABLE ROW LEVEL SECURITY;

ALTER TABLE chunk_lexeme_removals ENABLE ROW LEVEL SECURITY;

ALTER TABLE chunk_lexeme_spaces ENABLE ROW LEVEL SECURITY;

CREATE POLICY chunk_lexeme_spaces_retire ON chunk_lexeme_spaces AS RESTRICTIVE FOR DELETE USING ((NOT (EXISTS ( SELECT 1
   FROM entries e
  WHERE (e.tenant = chunk_lexeme_spaces.tenant)))));

ALTER TABLE chunk_lexemes ENABLE ROW LEVEL SECURITY;

CREATE POLICY chunk_lexemes_delete ON chunk_lexemes FOR DELETE USING ((tenant = current_setting('mirabase.tenant'::text, true)));

CREATE POLICY chunk_lexemes_insert ON chunk_lexemes FOR INSERT WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

ALTER TABLE chunks ENABLE ROW LEVEL SECURITY;

ALTER TABLE claim_evidence ENABLE ROW LEVEL SECURITY;

ALTER TABLE claim_links ENABLE ROW LEVEL SECURITY;

ALTER TABLE claims ENABLE ROW LEVEL SECURITY;

ALTER TABLE cloud_idempotency_ledger ENABLE ROW LEVEL SECURITY;

ALTER TABLE collections ENABLE ROW LEVEL SECURITY;

ALTER TABLE consolidation_runs ENABLE ROW LEVEL SECURITY;

ALTER TABLE context_pack_feedback ENABLE ROW LEVEL SECURITY;

ALTER TABLE doc_embeddings ENABLE ROW LEVEL SECURITY;

ALTER TABLE documents ENABLE ROW LEVEL SECURITY;

ALTER TABLE embeddings ENABLE ROW LEVEL SECURITY;

ALTER TABLE entity_mentions ENABLE ROW LEVEL SECURITY;

ALTER TABLE entries ENABLE ROW LEVEL SECURITY;

ALTER TABLE entry_delegations ENABLE ROW LEVEL SECURITY;

ALTER TABLE entry_distillations ENABLE ROW LEVEL SECURITY;

ALTER TABLE entry_folders ENABLE ROW LEVEL SECURITY;

ALTER TABLE entry_fresh_text ENABLE ROW LEVEL SECURITY;

ALTER TABLE entry_user_tags ENABLE ROW LEVEL SECURITY;

ALTER TABLE episode_relation_embeddings ENABLE ROW LEVEL SECURITY;

ALTER TABLE episode_relations ENABLE ROW LEVEL SECURITY;

ALTER TABLE episodes ENABLE ROW LEVEL SECURITY;

ALTER TABLE event_tags ENABLE ROW LEVEL SECURITY;

ALTER TABLE fact_embeddings ENABLE ROW LEVEL SECURITY;

ALTER TABLE fact_suppressions ENABLE ROW LEVEL SECURITY;

ALTER TABLE facts ENABLE ROW LEVEL SECURITY;

ALTER TABLE folder_migration_log ENABLE ROW LEVEL SECURITY;

ALTER TABLE folders ENABLE ROW LEVEL SECURITY;

ALTER TABLE footprints ENABLE ROW LEVEL SECURITY;

ALTER TABLE highlights ENABLE ROW LEVEL SECURITY;

ALTER TABLE host_content_blob_cleanup_outbox ENABLE ROW LEVEL SECURITY;

ALTER TABLE host_content_blobs ENABLE ROW LEVEL SECURITY;

ALTER TABLE import_identities ENABLE ROW LEVEL SECURITY;

ALTER TABLE import_items ENABLE ROW LEVEL SECURITY;

ALTER TABLE import_runs ENABLE ROW LEVEL SECURITY;

ALTER TABLE job_queue_pauses ENABLE ROW LEVEL SECURITY;

ALTER TABLE job_runs ENABLE ROW LEVEL SECURITY;

ALTER TABLE jobs ENABLE ROW LEVEL SECURITY;

ALTER TABLE knowledge_fact_vectors ENABLE ROW LEVEL SECURITY;

ALTER TABLE knowledge_runs ENABLE ROW LEVEL SECURITY;

ALTER TABLE knowledge_settings ENABLE ROW LEVEL SECURITY;

ALTER TABLE knowledge_topic_fact_members ENABLE ROW LEVEL SECURITY;

ALTER TABLE knowledge_topic_members ENABLE ROW LEVEL SECURITY;

ALTER TABLE knowledge_topic_snapshots ENABLE ROW LEVEL SECURITY;

ALTER TABLE knowledge_topics ENABLE ROW LEVEL SECURITY;

ALTER TABLE lifecycle_imports ENABLE ROW LEVEL SECURITY;

ALTER TABLE lifecycle_purges ENABLE ROW LEVEL SECURITY;

ALTER TABLE llm_usage_events ENABLE ROW LEVEL SECURITY;

ALTER TABLE memory_candidates ENABLE ROW LEVEL SECURITY;

ALTER TABLE memory_dream_actions ENABLE ROW LEVEL SECURITY;

ALTER TABLE memory_dream_proposals ENABLE ROW LEVEL SECURITY;

ALTER TABLE memory_dream_runs ENABLE ROW LEVEL SECURITY;

ALTER TABLE memory_dream_settings ENABLE ROW LEVEL SECURITY;

ALTER TABLE memory_dream_vetoes ENABLE ROW LEVEL SECURITY;

ALTER TABLE memory_fact_links ENABLE ROW LEVEL SECURITY;

ALTER TABLE memory_fact_marks ENABLE ROW LEVEL SECURITY;

ALTER TABLE memory_provenance ENABLE ROW LEVEL SECURITY;

ALTER TABLE memory_relations ENABLE ROW LEVEL SECURITY;

ALTER TABLE memory_served ENABLE ROW LEVEL SECURITY;

ALTER TABLE model_budget_reservations ENABLE ROW LEVEL SECURITY;

ALTER TABLE observations ENABLE ROW LEVEL SECURITY;

ALTER TABLE path_nodes ENABLE ROW LEVEL SECURITY;

ALTER TABLE path_tombstones ENABLE ROW LEVEL SECURITY;

ALTER TABLE principal_identities ENABLE ROW LEVEL SECURITY;

ALTER TABLE principals ENABLE ROW LEVEL SECURITY;

ALTER TABLE processing_cache ENABLE ROW LEVEL SECURITY;

ALTER TABLE processing_dependencies ENABLE ROW LEVEL SECURITY;

ALTER TABLE processing_runs ENABLE ROW LEVEL SECURITY;

ALTER TABLE provider_call_events ENABLE ROW LEVEL SECURITY;

ALTER TABLE purge_blob_candidates ENABLE ROW LEVEL SECURITY;

ALTER TABLE purged_derivation_hashes ENABLE ROW LEVEL SECURITY;

ALTER TABLE reading_states ENABLE ROW LEVEL SECURITY;

ALTER TABLE recall_traces ENABLE ROW LEVEL SECURITY;

ALTER TABLE reflect_candidates ENABLE ROW LEVEL SECURITY;

ALTER TABLE reprocess_jobs ENABLE ROW LEVEL SECURITY;

ALTER TABLE reprocess_requests ENABLE ROW LEVEL SECURITY;

ALTER TABLE request_usage_hourly ENABLE ROW LEVEL SECURITY;

ALTER TABLE resolution_assertions ENABLE ROW LEVEL SECURITY;

ALTER TABLE search_projection_backfill_checkpoint ENABLE ROW LEVEL SECURITY;

ALTER TABLE search_projection_drift_snapshots ENABLE ROW LEVEL SECURITY;

ALTER TABLE search_projection_entries ENABLE ROW LEVEL SECURITY;

ALTER TABLE search_projection_outbox ENABLE ROW LEVEL SECURITY;

ALTER TABLE search_projection_points ENABLE ROW LEVEL SECURITY;

ALTER TABLE semantic_events ENABLE ROW LEVEL SECURITY;

ALTER TABLE sources ENABLE ROW LEVEL SECURITY;

ALTER TABLE space_acl ENABLE ROW LEVEL SECURITY;

ALTER TABLE space_change_events ENABLE ROW LEVEL SECURITY;

ALTER TABLE space_change_heads ENABLE ROW LEVEL SECURITY;

ALTER TABLE space_forks ENABLE ROW LEVEL SECURITY;

ALTER TABLE space_lifecycle_receipts ENABLE ROW LEVEL SECURITY;

ALTER TABLE space_publication_blobs ENABLE ROW LEVEL SECURITY;

ALTER TABLE space_publication_operations ENABLE ROW LEVEL SECURITY;

ALTER TABLE space_publication_snapshots ENABLE ROW LEVEL SECURITY;

ALTER TABLE space_publications ENABLE ROW LEVEL SECURITY;

ALTER TABLE space_relocation_operations ENABLE ROW LEVEL SECURITY;

ALTER TABLE space_snapshot_files ENABLE ROW LEVEL SECURITY;

ALTER TABLE space_snapshots ENABLE ROW LEVEL SECURITY;

ALTER TABLE structured_lists ENABLE ROW LEVEL SECURITY;

ALTER TABLE structured_rows ENABLE ROW LEVEL SECURITY;

ALTER TABLE task_states ENABLE ROW LEVEL SECURITY;

ALTER TABLE tenant_deletion_cleanup_outbox ENABLE ROW LEVEL SECURITY;

ALTER TABLE tenant_distill_settings ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON access_events USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON account_memory_items USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON annotations USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON answer_question_log USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON answer_question_log_settings USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON api_keys USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON api_request_logs USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON api_usage_counters USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON artifact_derivations USING ((EXISTS ( SELECT 1
   FROM processing_runs p
  WHERE (p.id = artifact_derivations.run_id)))) WITH CHECK ((EXISTS ( SELECT 1
   FROM processing_runs p
  WHERE (p.id = artifact_derivations.run_id))));

CREATE POLICY tenant_isolation ON artifact_invalidations USING ((EXISTS ( SELECT 1
   FROM artifacts p
  WHERE (p.id = artifact_invalidations.artifact_id)))) WITH CHECK ((EXISTS ( SELECT 1
   FROM artifacts p
  WHERE (p.id = artifact_invalidations.artifact_id))));

CREATE POLICY tenant_isolation ON artifacts USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON branch_checkpoint_nodes USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON branch_checkpoints USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON branch_nodes USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON branch_objects USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON branch_released_blobs USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON branches USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON canonical_entities USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON captures USING ((EXISTS ( SELECT 1
   FROM versions p
  WHERE (p.id = captures.version_id)))) WITH CHECK ((EXISTS ( SELECT 1
   FROM versions p
  WHERE (p.id = captures.version_id))));

CREATE POLICY tenant_isolation ON change_proposals USING (((tenant = current_setting('mirabase.tenant'::text, true)) OR (current_setting('mirabase.tenant'::text, true) = '*'::text))) WITH CHECK (((tenant = current_setting('mirabase.tenant'::text, true)) OR (current_setting('mirabase.tenant'::text, true) = '*'::text)));

CREATE POLICY tenant_isolation ON chunk_lexeme_rekeys USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON chunk_lexeme_removals USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON chunk_lexeme_spaces USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON chunk_lexemes FOR SELECT USING (((tenant = current_setting('mirabase.tenant'::text, true)) AND (keys && mirabase_fts_probe_keys(current_setting('mirabase.tenant'::text, true), current_setting('mirabase.fts_probe'::text, true)))));

CREATE POLICY tenant_isolation ON chunks USING ((EXISTS ( SELECT 1
   FROM entries p
  WHERE (p.id = chunks.entry_id)))) WITH CHECK ((EXISTS ( SELECT 1
   FROM entries p
  WHERE (p.id = chunks.entry_id))));

CREATE POLICY tenant_isolation ON claim_evidence USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON claim_links USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON claims USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON cloud_idempotency_ledger USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON collections USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON consolidation_runs USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON context_pack_feedback USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON doc_embeddings USING ((EXISTS ( SELECT 1
   FROM entries p
  WHERE (p.id = doc_embeddings.entry_id)))) WITH CHECK ((EXISTS ( SELECT 1
   FROM entries p
  WHERE (p.id = doc_embeddings.entry_id))));

CREATE POLICY tenant_isolation ON documents USING ((EXISTS ( SELECT 1
   FROM versions p
  WHERE (p.id = documents.version_id)))) WITH CHECK ((EXISTS ( SELECT 1
   FROM versions p
  WHERE (p.id = documents.version_id))));

CREATE POLICY tenant_isolation ON embeddings USING ((EXISTS ( SELECT 1
   FROM chunks p
  WHERE (p.id = embeddings.chunk_id)))) WITH CHECK ((EXISTS ( SELECT 1
   FROM chunks p
  WHERE (p.id = embeddings.chunk_id))));

CREATE POLICY tenant_isolation ON entity_mentions USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON entries USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON entry_delegations USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON entry_distillations USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON entry_folders USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON entry_fresh_text USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON entry_user_tags USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON episode_relation_embeddings USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON episode_relations USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON episodes USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON event_tags USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON fact_embeddings USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON fact_suppressions USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON facts USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON folder_migration_log USING (((tenant = current_setting('mirabase.tenant'::text, true)) OR (current_setting('mirabase.tenant'::text, true) = '*'::text))) WITH CHECK (((tenant = current_setting('mirabase.tenant'::text, true)) OR (current_setting('mirabase.tenant'::text, true) = '*'::text)));

CREATE POLICY tenant_isolation ON folders USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON footprints USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON highlights USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON host_content_blob_cleanup_outbox USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON host_content_blobs USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON import_identities USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON import_items USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON import_runs USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON job_queue_pauses USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON job_runs USING ((EXISTS ( SELECT 1
   FROM jobs p
  WHERE (p.id = job_runs.job_id)))) WITH CHECK ((EXISTS ( SELECT 1
   FROM jobs p
  WHERE (p.id = job_runs.job_id))));

CREATE POLICY tenant_isolation ON jobs USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON knowledge_fact_vectors USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON knowledge_runs USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON knowledge_settings USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON knowledge_topic_fact_members USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON knowledge_topic_members USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON knowledge_topic_snapshots USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON knowledge_topics USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON lifecycle_imports USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON lifecycle_purges USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON llm_usage_events USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON memory_candidates USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON memory_dream_actions USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON memory_dream_proposals USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON memory_dream_runs USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON memory_dream_settings USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON memory_dream_vetoes USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON memory_fact_links USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON memory_fact_marks USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON memory_provenance USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON memory_relations USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON memory_served USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON model_budget_reservations USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON observations USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON path_nodes USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON path_tombstones USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON principal_identities USING ((EXISTS ( SELECT 1
   FROM principals p
  WHERE (p.id = principal_identities.principal_id)))) WITH CHECK ((EXISTS ( SELECT 1
   FROM principals p
  WHERE (p.id = principal_identities.principal_id))));

CREATE POLICY tenant_isolation ON principals USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON processing_cache USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON processing_dependencies USING ((EXISTS ( SELECT 1
   FROM artifacts p
  WHERE (p.id = processing_dependencies.artifact_id)))) WITH CHECK ((EXISTS ( SELECT 1
   FROM artifacts p
  WHERE (p.id = processing_dependencies.artifact_id))));

CREATE POLICY tenant_isolation ON processing_runs USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON provider_call_events USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON purge_blob_candidates USING ((EXISTS ( SELECT 1
   FROM lifecycle_purges p
  WHERE (p.id = purge_blob_candidates.purge_id)))) WITH CHECK ((EXISTS ( SELECT 1
   FROM lifecycle_purges p
  WHERE (p.id = purge_blob_candidates.purge_id))));

CREATE POLICY tenant_isolation ON purged_derivation_hashes USING ((EXISTS ( SELECT 1
   FROM lifecycle_purges p
  WHERE (p.id = purged_derivation_hashes.purge_id)))) WITH CHECK ((EXISTS ( SELECT 1
   FROM lifecycle_purges p
  WHERE (p.id = purged_derivation_hashes.purge_id))));

CREATE POLICY tenant_isolation ON reading_states USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON recall_traces USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON reflect_candidates USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON reprocess_jobs USING ((EXISTS ( SELECT 1
   FROM jobs p
  WHERE (p.id = reprocess_jobs.job_id)))) WITH CHECK ((EXISTS ( SELECT 1
   FROM jobs p
  WHERE (p.id = reprocess_jobs.job_id))));

CREATE POLICY tenant_isolation ON reprocess_requests USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON request_usage_hourly USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON resolution_assertions USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON search_projection_backfill_checkpoint USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON search_projection_drift_snapshots USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON search_projection_entries USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON search_projection_outbox USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON search_projection_points USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON semantic_events USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON sources USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON space_acl USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON space_change_events USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON space_change_heads USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON space_forks USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON space_lifecycle_receipts USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON space_publication_blobs USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON space_publication_operations USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON space_publication_snapshots USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON space_publications USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON space_relocation_operations USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON space_snapshot_files USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON space_snapshots USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON structured_lists USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON structured_rows USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON task_states USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON tenant_deletion_cleanup_outbox USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON tenant_distill_settings USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON tenant_lifecycle_receipts USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON tenant_lifecycle_state USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON tier_review_events USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON tier_reviews USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON tree_jobs USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON upload_ledger USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON user_tags USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON version_embedding_handoff USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON versions USING ((EXISTS ( SELECT 1
   FROM entries p
  WHERE (p.id = versions.entry_id)))) WITH CHECK ((EXISTS ( SELECT 1
   FROM entries p
  WHERE (p.id = versions.entry_id))));

CREATE POLICY tenant_isolation ON webhook_deliveries USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

CREATE POLICY tenant_isolation ON webhooks USING (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true)))) WITH CHECK (((current_setting('mirabase.tenant'::text, true) = '*'::text) OR (tenant = current_setting('mirabase.tenant'::text, true))));

ALTER TABLE tenant_lifecycle_receipts ENABLE ROW LEVEL SECURITY;

ALTER TABLE tenant_lifecycle_state ENABLE ROW LEVEL SECURITY;

ALTER TABLE tier_review_events ENABLE ROW LEVEL SECURITY;

ALTER TABLE tier_reviews ENABLE ROW LEVEL SECURITY;

ALTER TABLE tree_jobs ENABLE ROW LEVEL SECURITY;

ALTER TABLE upload_ledger ENABLE ROW LEVEL SECURITY;

ALTER TABLE user_tags ENABLE ROW LEVEL SECURITY;

ALTER TABLE version_embedding_handoff ENABLE ROW LEVEL SECURITY;

ALTER TABLE versions ENABLE ROW LEVEL SECURITY;

ALTER TABLE webhook_deliveries ENABLE ROW LEVEL SECURITY;

ALTER TABLE webhooks ENABLE ROW LEVEL SECURITY;
`
