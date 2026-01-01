import type { AuthContext } from "../access/auth/model.js"
import { requireCapability } from "../access/auth/index.js"
import { scopeEngine } from "../access/tenant-scope.js"
import { authSpaceBound, entrySpaceAccessPredicate, spaceAccessMode } from "../access/space-access.js"
import type { MemoryContextRequest, MemoryContextResponse } from "../contracts/memory-context-contract.js"
import { liveMemorySourcesPredicate } from "../memory-store/store.js"
import { agentMemoryRef, agentMemoryVisibilitySql } from "../entries/agent-memory-policy.js"
import { staleGeneratedSourcesSql } from "../entries/generated-sources.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { compileCandidateFilter } from "./recall-scope.js"
import { mayRecallAccountMemory } from "./account-memory-scope.js"
import { fuseMemoryContext, type MemoryFusionItem } from "./memory-fusion.js"

/**
 * Reads the text of all three source kinds and authorizes it within one SQL snapshot. After that only synchronous rules
 * and tokenization run; no model is called.
 */
export async function readMemoryContext(
  engine: Engine,
  auth: AuthContext,
  input: MemoryContextRequest,
  /** Resolved Space set; it can only narrow. `/v1` omits it and the scope is the credential's own limit. */
  spaceIds?: readonly string[],
): Promise<MemoryContextResponse> {
  const { memories, observedAt } = await readVisibleMemories(engine, auth, spaceIds)
  return fuseMemoryContext(input, memories.map((memory) => memory.item), observedAt)
}

/** A memory the reader may see, before any purpose or budget rule, with the version its vectors are stored under. */
export type VisibleMemory = {
  readonly item: MemoryFusionItem
  /**
   * The current version of the entry that holds the memory's text (the evidence entry of an account memory, the memory
   * entry of an agent or project memory); its `doc_embeddings` row and cue rows are the memory's vectors. Null for an
   * unconfirmed candidate, which has no entry.
   */
  readonly vectorVersionId: string | null
}

export type VisibleMemories = { readonly memories: readonly VisibleMemory[]; readonly observedAt: number }

/** The memory view of an `agent_start` context pack, from a read already made. */
export function agentStartMemoryView(visible: VisibleMemories, budgetTokens: number): MemoryContextResponse {
  return fuseMemoryContext({ purpose: "agent_start", budget_tokens: budgetTokens }, visible.memories.map((memory) => memory.item), visible.observedAt)
}

/**
 * The memories of all three source kinds the reader may see, authorized within one SQL snapshot, and the database clock
 * of that snapshot. The memory view (`readMemoryContext`) and the memories for a task
 * (`applicable-memory-read.ts`) both read through here, so they cannot differ on who may see what.
 */
export async function readVisibleMemories(
  engine: Engine,
  auth: AuthContext,
  spaceIds?: readonly string[],
): Promise<VisibleMemories> {
  requireCapability(auth, "knowledge:read")
  if (auth.delegation !== undefined && !auth.delegation.actions.includes("recall")) {
    throw new EngineError("forbidden", 403, "Memory context requires delegated recall authority")
  }
  const bound = spaceIds ?? authSpaceBound(auth)
  const scope = compileCandidateFilter({ tenant: auth.tenant_id, tiers: ["knowledge"],
    ...(bound === undefined ? {} : { libraries: { ids: [...bound], includeUncollected: false } }),
  })
  const params = [...scope.params]
  const principal = `$${params.push(auth.principal_id)}`
  const visibility = agentMemoryVisibilitySql("en", params, auth.principal_id, agentMemoryRef(auth))
  const access = entrySpaceAccessPredicate("en", principal, spaceAccessMode(auth))
  const accountAllowed = mayRecallAccountMemory(auth, "memory") ? "TRUE" : "FALSE"
  const rows = await scopeEngine(engine, auth).db.query<{ item: MemoryFusionItem; vector_version_id: string | null; observed_at: string }>(`
    WITH reader AS (
      SELECT roles FROM principals WHERE tenant=$1 AND id=${principal} AND 'knowledge:read'=ANY(capabilities)
    ), visible AS (
      SELECT jsonb_strip_nulls(jsonb_build_object(
        'source', CASE WHEN m.status='candidate' THEN 'usage' ELSE 'account' END,
        'kind', m.kind, 'text', CASE WHEN m.status='active' THEN f.statement ELSE candidate.content END,
        'confidence', m.confidence, 'status', m.status, 'sensitive', m.sensitive,
        'pinned', FALSE, 'superseded', m.superseded_by IS NOT NULL,
        'valid_until', CASE WHEN m.status='active' THEN c.valid_to ELSE m.valid_to END,
        'source_ref', jsonb_build_object('memory_id', m.id, 'candidate_id', m.candidate_id,
          'entry_id', m.entry_id, 'claim_id', m.claim_id, 'recorded_at', m.created_at,
          'valid_from', CASE WHEN m.status='active' THEN COALESCE(c.valid_from,m.valid_from) ELSE m.valid_from END)
      )) AS item, e.current_version_id AS vector_version_id
      FROM account_memory_items m
      LEFT JOIN facts f ON f.tenant=m.tenant AND f.id=m.fact_id
      LEFT JOIN claims c ON c.tenant=m.tenant AND c.id=m.claim_id
      LEFT JOIN entries e ON e.tenant=m.tenant AND e.id=m.entry_id
      LEFT JOIN collections evidence_space ON evidence_space.tenant=e.tenant AND evidence_space.id=e.collection_id
      LEFT JOIN memory_candidates candidate ON candidate.tenant=m.tenant AND candidate.id=m.candidate_id
      WHERE ${accountAllowed} AND EXISTS (SELECT 1 FROM reader WHERE NOT ('agent'=ANY(roles)))
        AND m.tenant=$1 AND m.principal_id=${principal}
        AND ${liveMemorySourcesPredicate("m", principal)}
        AND ((m.status='active' AND c.recorded_to IS NULL AND c.id IS NOT NULL
          AND f.status='active' AND f.review_state='confirmed' AND e.deleted=FALSE AND e.superseded_by IS NULL
          AND e.tier='memory' AND e.memory_confirmed=TRUE
          AND evidence_space.deleted=FALSE AND evidence_space.state='active' AND evidence_space.owner_principal_id=${principal})
          OR (m.status='candidate' AND candidate.status='candidate' AND candidate.principal_id=${principal}
            AND m.created_at > now() - interval '7 days'))
      UNION ALL
      SELECT jsonb_build_object(
        'source', CASE WHEN en.memory_scope='project' THEN 'project' ELSE 'agent' END,
        'kind', en.memory_kind, 'text', doc.content, 'confidence', 1,
        'status', 'active', 'sensitive', FALSE, 'pinned', en.memory_pinned,
        'superseded', ${staleGeneratedSourcesSql("en.current_version_id")},
        'source_ref', jsonb_build_object('entry_id', en.id, 'version_id', en.current_version_id,
          'space_id', en.collection_id, 'recorded_at', v.created_at, 'valid_from', v.created_at)
      ) AS item, en.current_version_id AS vector_version_id
      FROM entries en JOIN versions v ON v.id=en.current_version_id AND v.entry_id=en.id
      JOIN documents doc ON doc.version_id=v.id
      WHERE EXISTS (SELECT 1 FROM reader) AND ${scope.clauses.join(" AND ")}
        AND en.memory_kind IS NOT NULL AND v.index_state='indexed' AND ${visibility} AND ${access}
    ) SELECT item, vector_version_id, now()::text AS observed_at FROM visible`, params)
  return {
    memories: rows.rows.map((row) => ({ item: row.item, vectorVersionId: row.vector_version_id })),
    // The database clock of this authoritative read, not the wall clock, which may differ between application and
    // database.
    observedAt: rows.rows[0] === undefined ? Date.now() : Date.parse(rows.rows[0].observed_at),
  }
}
