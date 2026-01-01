import { afterAll, beforeAll, expect, test } from "vitest"

import type { AnswerProvider } from "../adapters/llm.js"

import { processUntilIdle } from "../ingest.js"
import { BRANCHES } from "./branch-test-support.js"
import { FILES, fileUrl, type Json } from "./file-test-support.js"
import {
  CHANGES, changesCursor, entryIdOf, ENV, jobIdOf, MEMBERS, openReadWorld, OUTSIDE_WORD, readChangesPage, send, setMember, SPACE, TREE,
  type ReadWorld,
} from "./read-root-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"
import { failureOf, ok } from "./write-root-test-support.js"

// Guard test for the read root. Like `write-root-guard.test.ts`, it reconciles against the runtime route table: every
// `/v2` `GET`, `HEAD` and read-path `POST` (retrieval, context) either has a case showing that out-of-root data is 404
// or absent, or is listed in the exemption table with a reason. A new read route without either fails.
// Every case is sent by carol, whose read root is `/team`, at a target outside it that the owner can read with the same
// request.

let world: ReadWorld

/**
 * Copies the evidence it receives into the answer and cites each item, so out-of-root evidence that reached the model
 * is visible in the response.
 */
const echoAnswerer: AnswerProvider = {
  async generateAnswer(_question, contexts) {
    return { kind: "generated", answer: contexts.map((context) => `${context.text} [${context.label ?? ""}]`).join("\n") }
  },
}

beforeAll(async () => { world = await openReadWorld({ answerer: echoAnswerer }) }, 120_000)
afterAll(async () => { await world.fixture.close() })

type Case = (world: ReadWorld) => Promise<void>

const carol = (w: ReadWorld): string => w.carol.token
const ZERO_SHA = "0".repeat(64)

async function notFound(response: Response): Promise<void> {
  expect(await failureOf(response)).toMatchObject({ status: 404, code: "not_found" })
}

async function branchRefused(response: Response): Promise<void> {
  expect(await failureOf(response)).toMatchObject({ status: 403, code: "outside_read_root", action: "ask_owner_to_change_read_root" })
}

async function outsideEntry(w: ReadWorld): Promise<string> {
  return entryIdOf(w, "/outside.md")
}

async function outsideVersion(w: ReadWorld): Promise<{ readonly id: string; readonly version: string }> {
  const id = await outsideEntry(w)
  const entry = await ok<{ latest_version_id: string }>(await send(w, "GET", `/v2/entries/${id}`))
  return { id, version: entry.latest_version_id }
}

let snapshotId: string | undefined
/** Returns a snapshot created by the owner that contains all 4 files of the Space. */
async function ensureSnapshot(w: ReadWorld): Promise<string> {
  if (snapshotId !== undefined) return snapshotId
  snapshotId = (await ok<{ id: string }>(await send(w, "POST", `/v2/spaces/${TREE_SPACE}/snapshots`, { name: "guard" }), 201)).id
  return snapshotId
}

/** Counts the snapshot's files in the whole Space and under `/team`, directly from the snapshot rows. */
async function snapshotCounts(w: ReadWorld): Promise<{ readonly all: number; readonly inside: number }> {
  const id = await ensureSnapshot(w)
  const rows = await w.fixture.admin.query<{ total: number; inside: number }>(
    `SELECT count(*)::int AS total, (count(*) FILTER (WHERE path LIKE '/team/%'))::int AS inside
       FROM space_snapshot_files WHERE snapshot_id = $1`, [id],
  )
  const row = rows.rows[0]
  return { all: row?.total ?? 0, inside: row?.inside ?? 0 }
}

let projectMemoryId: string | undefined
async function projectMemory(w: ReadWorld): Promise<string> {
  if (projectMemoryId !== undefined) return projectMemoryId
  const body = await ok<{ id: string }>(await send(w, "POST", "/v2/memories", { scope: "project", space_id: TREE_SPACE, kind: "decision", text: "没有路径的项目决定" }), 201)
  await processUntilIdle(w.fixture.engine)
  projectMemoryId = body.id
  return body.id
}

let proposalId: string | undefined
/**
 * Returns a proposal by a `proposal`-mode Agent on a file outside the read root. Carol is an unrestricted editor and
 * would otherwise be a reviewer.
 */
async function outsideProposal(w: ReadWorld): Promise<string> {
  if (proposalId !== undefined) return proposalId
  await w.fixture.admin.query(
    "UPDATE principals SET roles = ARRAY['agent'], capabilities = ARRAY['knowledge:read', 'knowledge:write'] WHERE id = 'principal-agent'",
  )
  await setMember(w, "principal-agent", { role: "editor" })
  const proposer = await w.fixture.seedKey({ principalId: "principal-agent", capabilities: ["knowledge:read", "knowledge:write"] })
  const receipt = await ok<{ proposal_id: string }>(
    await w.files.put("/outside.md", "proposed change", { prefer: "handling=proposal" }, proposer.token), 202,
  )
  proposalId = receipt.proposal_id
  // Control: the owner can see this proposal.
  expect((await send(w, "GET", `/v2/proposals/${receipt.proposal_id}`)).status).toBe(200)
  return receipt.proposal_id
}

let branchId: string | undefined
async function ownerBranch(w: ReadWorld): Promise<string> {
  branchId ??= (await w.branches.create("owner-branch")).id
  return branchId
}

const CASES: Readonly<Record<string, Case>> = {
  "GET /v2/spaces/:space_id/files": async (w) => notFound(await w.scoped.get("/outside.md")),
  "HEAD /v2/spaces/:space_id/files": async (w) => { expect((await w.scoped.head("/outside.md")).status).toBe(404) },
  "GET /v2/spaces/:space_id/files/diff": async (w) => notFound(await send(w, "GET", fileUrl("/outside.md", "", `${FILES}/diff`), undefined, carol(w))),
  "GET /v2/spaces/:space_id/files/lineage": async (w) => notFound(await send(w, "GET", fileUrl("/outside.md", "", `${FILES}/lineage`), undefined, carol(w))),
  "GET /v2/spaces/:space_id/files/versions": async (w) => notFound(await send(w, "GET", fileUrl("/outside.md", "", `${FILES}/versions`), undefined, carol(w))),
  "GET /v2/spaces/:space_id/files/card": async (w) => notFound(await send(w, "GET", fileUrl("/outside.md", "", `${FILES}/card`), undefined, carol(w))),
  "GET /v2/spaces/:space_id/tree": async (w) => notFound(await send(w, "GET", `${TREE}?path=/other`, undefined, carol(w))),
  "GET /v2/spaces/:space_id/changes": async (w) => {
    const cursor = await changesCursor(w, carol(w))
    const written = await w.files.write("/outside-change.md", "x")
    const page = await readChangesPage(w, carol(w), cursor)
    expect(page.data.map((change) => change.entry_id)).not.toContain(written.entry.id)
    expect((await readChangesPage(w, w.admin.token, cursor)).data.map((change) => change.entry_id)).toContain(written.entry.id)
  },
  "GET /v2/spaces/:space_id/activity": async (w) => {
    const written = await w.files.write("/outside-activity.md", "x")
    const changed = async (token: string): Promise<readonly string[]> => {
      const body = await ok<{ data: readonly { files: readonly { entry_id: string }[] }[] }>(await send(w, "GET", `/v2/spaces/${TREE_SPACE}/activity`, undefined, token))
      return body.data.flatMap((actor) => actor.files.map((file) => file.entry_id))
    }
    expect(await changed(carol(w))).not.toContain(written.entry.id)
    expect(await changed(w.admin.token)).toContain(written.entry.id)
  },
  "GET /v2/entries": async (w) => {
    const listed = await ok<{ data: readonly Json[] }>(await send(w, "GET", "/v2/entries?limit=100", undefined, carol(w)))
    expect(listed.data.map((row) => row["id"])).not.toContain(await outsideEntry(w))
  },
  "GET /v2/entries/:entry_id": async (w) => notFound(await send(w, "GET", `/v2/entries/${await outsideEntry(w)}`, undefined, carol(w))),
  "GET /v2/entries/:entry_id/content": async (w) => notFound(await send(w, "GET", `/v2/entries/${await outsideEntry(w)}/content`, undefined, carol(w))),
  "GET /v2/entries/:entry_id/versions": async (w) => notFound(await send(w, "GET", `/v2/entries/${await outsideEntry(w)}/versions`, undefined, carol(w))),
  "GET /v2/entries/:entry_id/versions/:version_id": async (w) => {
    const { id, version } = await outsideVersion(w)
    await notFound(await send(w, "GET", `/v2/entries/${id}/versions/${version}`, undefined, carol(w)))
  },
  "GET /v2/entries/:entry_id/content-url": async (w) => notFound(await send(w, "GET", `/v2/entries/${await outsideEntry(w)}/content-url`, undefined, carol(w))),
  "GET /v2/spaces/:space_id/files/content-url": async (w) => notFound(
    await send(w, "GET", fileUrl("/outside.md", "", `${FILES}/content-url`), undefined, carol(w)),
  ),
  "GET /v2/entries/:entry_id/diff": async (w) => notFound(await send(w, "GET", `/v2/entries/${await outsideEntry(w)}/diff`, undefined, carol(w))),
  "GET /v2/entries/:entry_id/lineage": async (w) => notFound(await send(w, "GET", `/v2/entries/${await outsideEntry(w)}/lineage`, undefined, carol(w))),
  "GET /v2/entries/:entry_id/card": async (w) => notFound(await send(w, "GET", `/v2/entries/${await outsideEntry(w)}/card`, undefined, carol(w))),
  "GET /v2/entries/:entry_id/processing": async (w) => notFound(await send(w, "GET", `/v2/entries/${await outsideEntry(w)}/processing`, undefined, carol(w))),
  "GET /v2/jobs/:job_id": async (w) => notFound(await send(w, "GET", `/v2/jobs/${await jobIdOf(w, await outsideEntry(w))}`, undefined, carol(w))),
  // Processing status by version: a version outside the read root looks missing, 404 for one and not_found per item in
  // a batch.
  "GET /v2/versions/:version_id/status": async (w) => {
    const { version } = await outsideVersion(w)
    await notFound(await send(w, "GET", `/v2/versions/${version}/status`, undefined, carol(w)))
    expect((await send(w, "GET", `/v2/versions/${version}/status`)).status).toBe(200)
  },
  "POST /v2/versions/batch-status": async (w) => {
    const { version } = await outsideVersion(w)
    const body = await ok<{ data: readonly Json[] }>(await send(w, "POST", "/v2/versions/batch-status", { version_ids: [version] }, carol(w)))
    expect(body.data).toEqual([{ version_id: version, error: { code: "not_found" } }])
  },
  "GET /v2/memories": async (w) => {
    const id = await projectMemory(w)
    const listed = await ok<{ data: readonly Json[] }>(await send(w, "GET", `/v2/memories?space_id=${TREE_SPACE}`, undefined, carol(w)))
    expect(listed.data.map((row) => row["id"])).not.toContain(id)
  },
  "GET /v2/memories/:memory_id": async (w) => notFound(await send(w, "GET", `/v2/memories/${encodeURIComponent(await projectMemory(w))}`, undefined, carol(w))),
  "GET /v2/memories/:memory_id/provenance": async (w) => notFound(
    await send(w, "GET", `/v2/memories/${encodeURIComponent(await projectMemory(w))}/provenance`, undefined, carol(w)),
  ),
  "GET /v2/spaces/:space_id/proposals": async (w) => {
    const id = await outsideProposal(w)
    const listed = await ok<{ data: readonly Json[] }>(await send(w, "GET", `${SPACE}/proposals`, undefined, carol(w)))
    expect(listed.data.map((row) => row["id"])).not.toContain(id)
  },
  "GET /v2/proposals/:proposal_id": async (w) => notFound(await send(w, "GET", `/v2/proposals/${await outsideProposal(w)}`, undefined, carol(w))),
  "GET /v2/proposals/:proposal_id/diff": async (w) => notFound(await send(w, "GET", `/v2/proposals/${await outsideProposal(w)}/diff`, undefined, carol(w))),
  // Processing progress counts only Entries visible to the caller: the one outside the read root is not counted.
  "GET /v2/spaces/:space_id/processing": async (w) => {
    await outsideEntry(w)
    type Counts = { counts: Record<string, number> }
    const total = (body: Counts): number => Object.values(body.counts).reduce((sum, count) => sum + count, 0)
    const narrowed = await ok<Counts>(await send(w, "GET", `${SPACE}/processing`, undefined, carol(w)))
    const owner = await ok<Counts>(await send(w, "GET", `${SPACE}/processing`, undefined, w.admin.token))
    expect(total(owner)).toBeGreaterThan(total(narrowed))
  },
  "GET /v2/spaces/:space_id/members": async (w) => {
    await setMember(w, "principal-reader", { role: "viewer", read_root: "/other" })
    const body = await ok<{ data: readonly Json[] }>(await send(w, "GET", MEMBERS, undefined, carol(w)))
    expect(body.data.find((row) => row["principal_id"] === "principal-reader")).not.toHaveProperty("read_root")
  },
  "GET /v2/spaces/:space_id/branches": async (w) => branchRefused(await send(w, "GET", BRANCHES, undefined, carol(w))),
  "GET /v2/spaces/:space_id/branches/:branch_id": async (w) => branchRefused(await send(w, "GET", `${BRANCHES}/${await ownerBranch(w)}`, undefined, carol(w))),
  "GET /v2/spaces/:space_id/branches/:branch_id/checkpoints": async (w) => branchRefused(
    await send(w, "GET", `${BRANCHES}/${await ownerBranch(w)}/checkpoints`, undefined, carol(w)),
  ),
  "GET /v2/spaces/:space_id/branches/:branch_id/diff": async (w) => branchRefused(
    await send(w, "GET", `${BRANCHES}/${await ownerBranch(w)}/diff`, undefined, carol(w)),
  ),
  "GET /v2/spaces/:space_id/branches/:branch_id/objects/:sha256": async (w) => branchRefused(
    await send(w, "GET", `${BRANCHES}/${await ownerBranch(w)}/objects/${ZERO_SHA}`, undefined, carol(w)),
  ),
  "HEAD /v2/spaces/:space_id/branches/:branch_id/objects/:sha256": async (w) => {
    const response = await send(w, "HEAD", `${BRANCHES}/${await ownerBranch(w)}/objects/${ZERO_SHA}`, undefined, carol(w))
    expect(response.status).toBe(403)
  },
  "POST /v2/retrieval/search": async (w) => {
    const body = await ok<{ data: readonly Json[] }>(await send(w, "POST", "/v2/retrieval/search", { query: OUTSIDE_WORD }, carol(w)))
    expect(JSON.stringify(body.data)).not.toContain(OUTSIDE_WORD)
  },
  "GET /v2/spaces/:space_id/snapshots": async (w) => {
    const counts = await snapshotCounts(w)
    const body = await ok<{ data: readonly { file_count: number }[] }>(await send(w, "GET", `/v2/spaces/${TREE_SPACE}/snapshots`, undefined, carol(w)))
    // Files outside the read root are not counted.
    expect(body.data.map((row) => row.file_count)).toEqual([counts.inside])
    expect(counts.all).toBeGreaterThan(counts.inside)
  },
  "GET /v2/snapshots/:snapshot_id": async (w) => {
    const body = await ok<{ file_count: number }>(await send(w, "GET", `/v2/snapshots/${await ensureSnapshot(w)}`, undefined, carol(w)))
    expect(body.file_count).toBe((await snapshotCounts(w)).inside)
    await notFound(await send(w, "GET", fileUrl("/outside.md", `&snapshot=${await ensureSnapshot(w)}`), undefined, carol(w)))
    await notFound(await send(w, "GET", `/v2/spaces/${TREE_SPACE}/tree?snapshot=${await ensureSnapshot(w)}`, undefined, carol(w)))
  },
  "POST /v2/retrieval/answer": async (w) => {
    const body = await ok<Json>(await send(w, "POST", "/v2/retrieval/answer", { question: OUTSIDE_WORD, tier: "fast" }, carol(w)))
    expect(JSON.stringify(body)).not.toContain(OUTSIDE_WORD)
    // Control: the owner asks the same question, the passage outside the read root reaches the model and appears in the
    // answer.
    const owner = await ok<Json>(await send(w, "POST", "/v2/retrieval/answer", { question: OUTSIDE_WORD, tier: "fast" }))
    expect(JSON.stringify(owner["answer"])).toContain(OUTSIDE_WORD)
  },
  "POST /v2/retrieval/context": async (w) => {
    const body = await ok<Json>(await send(w, "POST", "/v2/retrieval/context", { task: OUTSIDE_WORD, tier: "fast" }, carol(w)))
    expect(JSON.stringify(body)).not.toContain(OUTSIDE_WORD)
  },
}

/** Read routes that are not checked against the read root, each with a reason. */
const EXEMPT: Readonly<Record<string, string>> = {
  "GET /v2/forget-requests": "请求和它退役的记忆各按自己的来源 Entry 过 entryVisibility，与 GET /v2/memories 同一判据（读范围在里面）",
  "GET /v2/spaces": "列 Space 本身，读范围不藏 Space；调用方自己的 read_root 就在这里",
  "GET /v2/spaces/:space_id": "同上",
  "GET /v2/whoami": "没有路径，身份自己的事实",
  "GET /v2/usage": "按 Space 的计数，没有路径和正文",
  "GET /v2/usage/history": "账号或一把 Key 近 30 天的数量，没有路径和正文：`usage-history.test.ts`",
  "GET /v2/usage/history/export": "同上，CSV",
  "GET /v2/limits": "配额设置，没有路径",
  "GET /v2/queue": "账号的队列计数，没有路径和正文；只给不收窄的管理员：`operator-queue.test.ts`",
  // 这一条不要 knowledge:manage：路由和规格都不要求能力，只要 tenant_admin 和不收窄的 Key。
  "GET /v2/audit/events": "审计只存 id，只给 tenant_admin、不收窄的 Key（不要能力，规格写明 none）",
  "GET /v2/request-logs": "请求流水只有元数据，要 tenant_admin 和 knowledge:manage",
  "GET /v2/request-logs/:log_id": "同上",
  "GET /v2/retrieval/traces/:trace_id": "检索轨迹只给 tenant_admin（与审计同一个读者），收窄的 Key 一律 403",
  "GET /v2/api-keys": "凭据治理，不在 Space 里",
  "GET /v2/api-keys/:key_id": "凭据治理，不在 Space 里",
  "GET /v2/principals": "身份治理，不在 Space 里",
  "GET /v2/principals/:principal_id": "身份治理，不在 Space 里",
  "GET /v2/openapi.yaml": "规格，不要凭据",
  "GET /v2/auth/config": "控制台登录",
  "GET /v2/auth/session": "控制台登录",
  "GET /v2/operator/costs": "运维接口，只认根租户的 root Key，跨租户读成本，不碰 Space：`costs/operator-costs.test.ts`",
  "GET /v2/operator/tenants/:tenant_id/usage": "运维接口，只认根租户的 root Key，跨租户读成本，不碰 Space：`costs/operator-costs.test.ts`",
  "GET /v2/operator/developer-accounts": "运维接口，只认根租户的 root Key，不碰 Space：`account-approval.test.ts`",
  "GET /v2/auth/github/start": "控制台登录",
  "GET /v2/auth/github/callback": "控制台登录",
  "GET /v2/team": "团队管理，只认控制台会话，不碰 Space：`team-invitations.test.ts`",
  "GET /v2/team/members": "同上",
  "GET /v2/team/invitations": "同上",
  "GET /v2/onboarding": "控制台的首次引导，只认会话，读的是本租户的埋点，没有路径和正文：`signup-instant.test.ts`",
  "GET /v2/operator/signup": "运维接口，注册总闸，不碰 Space：`signup-instant.test.ts`",
  "GET /v2/operator/analytics": "运维接口，跨租户的漏斗计数，没有路径和正文：`signup-instant.test.ts`",
  "GET /v2/operator/queue": "运维接口，跨租户的队列计数，没有路径和正文：`operator-queue.test.ts`",
  "GET /v2/spaces/:space_id/webhooks": "只给 Space 主人，主人没有读范围；推送的事件按读范围过滤见 webhooks.test.ts",
  "GET /v2/webhooks/:webhook_id": "同上",
  "GET /v2/webhooks/:webhook_id/deliveries": "同上，投递记录只有序号和状态码",
  "GET /v2/jobs/:job_id/content-url": "只给导出的发起者和主人；归档按发起者的读范围生成，见 transfers.test.ts",
  "GET /v2/spaces/:space_id/memory/settings": "Space 级设置（只在做梦打开时有），没有路径和正文；看得见 Space 就读得到",
  "GET /v2/spaces/:space_id/memory/dreams": "做梦报告（只在做梦打开时有）按读范围过滤，见 dreams.test.ts：只计可见动作，不给全格的数和 view",
  "GET /v2/memory/dreams/:dream_id": "同上",
  "GET /v2/memory/dreams/:dream_id/actions": "同上：只列来源 Entry 可见的动作，见 dreams.test.ts",
  "GET /v2/memory/dreams/:dream_id/judgments": "只列全部来源 Entry 可见的判定（与提案读同一个判据），见 dreams-d4.test.ts",
  "GET /v2/spaces/:space_id/memory/proposals": "做梦提案（只在做梦打开时有）要全部来源 Entry 可见，一个在读范围外就不出现，见 memory-proposals.test.ts",
  "GET /v2/memory/proposals/:proposal_id": "同上：一个来源在读范围外就 404",
  "GET /v2/memories/:memory_id/related": "只在记忆关系打开时有；起点和每一跳都过 GET /v2/memories/{id} 的事实分支（读范围在里面），读范围外的中间记忆不被穿过，见 memory-relations.test.ts",
  "POST /v2/spaces/:space_id/memory/graph": "同上：读范围外的起点被忽略，两端可见、中间不可见时不连，见 memory-relations.test.ts",
  "GET /v2/spaces/:space_id/profile": "只在画像打开时有；每一行都过 GET /v2/memories 的两个分支，读范围外的来源不算行也不计数，见 memory-profile.test.ts",
  "GET /v2/spaces/:space_id/knowledge": "只在知识层打开时有；每个数都在按 Entry 的判据（读范围在里面）之后才聚合，读范围外的文档不改变任何读数，见 knowledge-map.test.ts 的 read root 一条",
  "GET /v2/spaces/:space_id/knowledge/items": "同上：读范围外的事实、表格、待处理项不列，`query` 走检索的同一道复核",
  "GET /v2/knowledge/items/:item_id": "同上：读范围外的事实 404，证据只列读得到的来源",
  "POST /v2/spaces/:space_id/knowledge/tables/:entry_id/aggregate": "同上：读范围外的表 404（`readVisibleTableData` 读前读后各判一次）",
  "GET /v2/entries/:entry_id/dossier": "只在知识层打开时有；Entry 按 GET /v2/entries/{id} 读（读范围外 404，与不存在同一个回答），相关来源逐个过同一判据，见 knowledge-dossier.test.ts 的 read root 一条",
  "GET /v2/spaces/:space_id/files/dossier": "同上：路径按 GET files 解析，读范围外 404",
  "GET /v2/spaces/:space_id/knowledge/entities": "只在知识层打开时有：实体只经读得到的事实出现、只数读得到的事实，读范围外的事实不计，见 knowledge-entities.test.ts 的 read root 一条",
  "GET /v2/knowledge/entities/:entity_id": "同上：只列读范围内的事实；一条都读不到的实体 404",
}

/** Read routes that exist only with the memory linking or the profile switch on. */
const MEMORY_GRAPH_ONLY = new Set([
  "GET /v2/memories/:memory_id/related", "POST /v2/spaces/:space_id/memory/graph", "GET /v2/spaces/:space_id/profile",
])

/** Read routes that exist only with the knowledge layer on (`MIRABASE_KNOWLEDGE_MAP`). */
const KNOWLEDGE_ONLY = new Set([
  "GET /v2/spaces/:space_id/knowledge", "GET /v2/spaces/:space_id/knowledge/items", "GET /v2/knowledge/items/:item_id",
  "POST /v2/spaces/:space_id/knowledge/tables/:entry_id/aggregate", "GET /v2/entries/:entry_id/dossier", "GET /v2/spaces/:space_id/files/dossier",
  "GET /v2/spaces/:space_id/knowledge/entities", "GET /v2/knowledge/entities/:entity_id",
])

/** Read routes that exist only when dreaming is on; with dreaming off these entries are not in the route table. */
const DREAMING_ONLY = new Set([
  "GET /v2/spaces/:space_id/memory/settings",
  "GET /v2/spaces/:space_id/memory/dreams",
  "GET /v2/memory/dreams/:dream_id",
  "GET /v2/memory/dreams/:dream_id/actions",
  "GET /v2/memory/dreams/:dream_id/judgments",
  "GET /v2/spaces/:space_id/memory/proposals",
  "GET /v2/memory/proposals/:proposal_id",
])

const READ_POSTS = new Set(["POST /v2/retrieval/search", "POST /v2/retrieval/context", "POST /v2/retrieval/answer", "POST /v2/versions/batch-status", "POST /v2/spaces/:space_id/memory/graph",
  "POST /v2/spaces/:space_id/knowledge/tables/:entry_id/aggregate"])

/** Routes that only the hosted build registers; see the table check below. */
const HOSTED_ONLY = /^[A-Z]+ \/v2\/(?:auth|onboarding|operator|team)(?:\/|$)/u

test.each([["做梦关闭", false, false, false], ["做梦打开", true, false, false], ["记忆关系与画像打开", false, true, false], ["知识层打开", false, false, true]])("%s: every /v2 read route has an out-of-root case or an exemption reason", (_label, dreaming, graph, knowledge) => {
  const app = dreaming ? world.fixture.appWithEnv({ ...ENV, MIRABASE_MEMORY_DREAMING: "on" })
    : graph ? world.fixture.appWithEnv({ ...ENV, MIRABASE_MEMORY_LINKING: "on", MIRABASE_MEMORY_PROFILE: "on" })
    : knowledge ? world.fixture.appWithEnv({ ...ENV, MIRABASE_KNOWLEDGE_MAP: "on" }) : world.app
  const routed = new Set(app.routes
    .map((route) => `${route.method} ${route.path}`)
    .filter((route) => route.startsWith("GET /v2/") || route.startsWith("HEAD /v2/") || READ_POSTS.has(route)))
  const covered = [...Object.keys(CASES), ...Object.keys(EXEMPT)]
  expect(new Set(covered).size).toBe(covered.length)
  // Console sign-in, onboarding, team and operator routes are registered by the hosted build only. A build without
  // them (the open one) still has to account for every route it does register.
  const hosted = app.routes.some((route) => route.path === "/v2/auth/config")
  expect(new Set(covered.filter((route) => (dreaming || !DREAMING_ONLY.has(route)) && (graph || !MEMORY_GRAPH_ONLY.has(route))
    && (knowledge || !KNOWLEDGE_ONLY.has(route)) && (hosted || !HOSTED_ONLY.test(route))))).toEqual(routed)
})

test.each(Object.keys(CASES))("%s: out-of-root data is absent", async (route) => {
  const run = CASES[route]
  if (run === undefined) throw new Error(route)
  await run(world)
}, 60_000)

test("control: the owner can read all of it", async () => {
  expect((await world.files.get("/outside.md")).status).toBe(200)
  expect((await send(world, "GET", `${TREE}?path=/other`)).status).toBe(200)
  expect((await send(world, "GET", `/v2/entries/${await outsideEntry(world)}`)).status).toBe(200)
  expect((await send(world, "GET", `/v2/memories/${encodeURIComponent(await projectMemory(world))}`)).status).toBe(200)
  expect((await send(world, "GET", BRANCHES)).status).toBe(200)
  expect((await send(world, "GET", `${CHANGES}`)).status).toBe(200)
})
