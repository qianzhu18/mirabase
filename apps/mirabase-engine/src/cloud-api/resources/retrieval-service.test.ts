import { afterEach, beforeEach, expect, test, vi } from "vitest"

import type { Engine } from "../../engine.js"
import type { ChunkHit } from "../../recall/chunk-hit.js"
import type { RecallSelectionFunnel } from "@mirabase/retrieval-policy"
import type { RecallSelection } from "../../recall/recall-selection.js"
import type { AuthContext } from "../../access/auth/index.js"
import type { CandidateSet } from "../../recall/retrieval-candidates.js"

const state = vi.hoisted(() => ({
  candidates: undefined as CandidateSet | undefined,
  selection: undefined as RecallSelection | undefined,
}))

vi.mock("../../recall/retrieval-candidates.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../recall/retrieval-candidates.js")>(),
  collectCloudCandidates: async () => state.candidates,
}))

vi.mock("../../recall/recall-selection.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../recall/recall-selection.js")>(),
  selectAuthorizedRecallHits: async () => state.selection,
}))

import { runCloudRetrieval } from "./retrieval-service.js"

const auth: AuthContext = {
  principal_id: "principal-alice" as AuthContext["principal_id"],
  tenant_id: "tenant-acme" as AuthContext["tenant_id"],
  roles: ["member"],
  entitlements: ["plan:test"],
  capabilities: ["knowledge:read"],
}

const engine = {
  env: {},
  embedder: { model: "test:embedder" },
  reranker: { model: "test:reranker" },
} as Engine

const uncalibratedHit: ChunkHit = {
  chunk_id: "chk_visible",
  entry_id: "ent_visible",
  version_id: "ver_visible",
  seq: 0,
  text: "# 可见证据\n尚未重排的融合分数不能被当作相关性分数。",
  title: "可见证据",
  source_type: "markdown",
  source_id: null,
  space_id: null,
  tier: "knowledge",
  content_role: null,
  user_relation: null,
  relation_reason: null,
  score: 0.02,
}

const emptyFunnel: RecallSelectionFunnel = {
  candidate_count: 0, authorized_count: 0,
  rerank: { status: "skipped", reason: "insufficient_candidates" },
  rerank_pool_count: 0, rerank_top_n: null,
  rerank_returned_count: null, rerank_valid_count: null,
  score_floor_removed_count: 0, score_floor_fallback_count: 0, unscored_refill_count: 0,
  ranked_count: 0, truncated_count: 0, final_count: 0,
}

beforeEach(() => {
  state.candidates = {
    hits: [],
    degraded: false,
    vectorCount: 0,
    entryVectorCount: 0,
    ftsCount: 0,
    factProjectionCount: 0,
    relationProjectionCount: 0,
    branchChunkIds: { vector: [], entryVector: [], fts: [], facts: [], relations: [] },
    fusionBranches: [],
  }
  state.selection = {
    rankedCount: 0, hits: [], rerankApplied: false, temporalBoostedCount: 0, recencyBoostedCount: 0, funnel: emptyFunnel,
    authorizedChunkIds: new Set(),
  }
})

afterEach(() => {
  vi.restoreAllMocks()
})

async function retrieve(options: { readonly deadlineMs?: number } = {}) {
  const startedAtMs = Date.now()
  const deadlineMs = options.deadlineMs ?? 5_000
  return runCloudRetrieval({
    engine,
    auth,
    input: { query: "不存在的检索词" },
    libraryIds: ["col-default-alice"],
    deadlineMs,
    deadlineAtMs: startedAtMs + deadlineMs,
    lease: { holdUntil() {}, release() {} },
    startedAtMs,
    traceId: "trc_empty_result",
  })
}

test("returns a complete empty result when healthy candidate branches find nothing", async () => {
  const outcome = await retrieve()

  expect(outcome.results).toEqual([])
  expect(outcome.partial).toBe(false)
  expect(outcome.rerankApplied).toBe(false)
  expect(outcome.metrics).toMatchObject({
    candidatesDegraded: false,
    rerankSkipped: false,
    fusedCount: 0,
  })
})

test("returns a complete empty result when authorization removes all healthy fused candidates", async () => {
  state.candidates = {
    ...state.candidates!,
    hits: [{ chunkId: "chk_stale", entryId: "ent_stale", score: 0.9 }],
    vectorCount: 1,
  }

  const outcome = await retrieve()

  expect(outcome.results).toEqual([])
  expect(outcome.partial).toBe(false)
  expect(outcome.rerankApplied).toBe(false)
  expect(outcome.metrics).toMatchObject({
    candidatesDegraded: false,
    rerankSkipped: false,
    fusedCount: 1,
  })
})

test("keeps partial when a candidate branch is degraded even though no result is emitted", async () => {
  state.candidates = { ...state.candidates!, degraded: true }

  const outcome = await retrieve()

  expect(outcome.results).toEqual([])
  expect(outcome.partial).toBe(true)
  expect(outcome.metrics).toMatchObject({ candidatesDegraded: true, rerankSkipped: false })
})

test("keeps partial when a visible result has no calibrated rerank score", async () => {
  state.candidates = {
    ...state.candidates!,
    hits: [{ chunkId: uncalibratedHit.chunk_id, entryId: uncalibratedHit.entry_id, score: uncalibratedHit.score }],
    vectorCount: 1,
  }
  state.selection = {
    rankedCount: 1, hits: [uncalibratedHit], rerankApplied: false, temporalBoostedCount: 0, recencyBoostedCount: 0,
    funnel: { ...emptyFunnel, candidate_count: 1, authorized_count: 1, ranked_count: 1, truncated_count: 1, final_count: 1 },
    authorizedChunkIds: new Set([uncalibratedHit.chunk_id]),
  }

  const outcome = await retrieve()

  expect(outcome.results).toHaveLength(1)
  expect(outcome.partial).toBe(true)
  expect(outcome.rerankApplied).toBe(false)
  expect(outcome.metrics).toMatchObject({ candidatesDegraded: false, rerankSkipped: false, fusedCount: 1 })
})

test("keeps partial when remaining deadline budget skips reranking", async () => {
  vi.spyOn(Date, "now").mockReturnValue(10_000)

  const outcome = await retrieve({ deadlineMs: 499 })

  expect(outcome.results).toEqual([])
  expect(outcome.partial).toBe(true)
  expect(outcome.metrics).toMatchObject({ candidatesDegraded: false, rerankSkipped: true })
})
