import { afterAll, beforeAll, expect, test } from "vitest"

import { processUntilIdle } from "../ingest.js"
import {
  candidateFact, createUpload, entryIdOf, ENV, failureOf, MEMBERS, memoryPath, ok, openWorld, OPERATIONS, projectMemory, send,
  setMember, SPACE, type Failure, type World,
} from "./write-root-test-support.js"
import { BRANCHES } from "./branch-test-support.js"
import { fileUrl, FILES } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Guard test for the write root. Like `space-write-slot.test.ts`, it reconciles against the runtime route table: every
// `/v2` write route either has a case that returns 403 outside_write_root for an out-of-root target, or is listed in
// the exemption table with a reason. A new write route without either fails.
// Every case is sent by a member with the write root `/team` at a target outside it, so the 403 can only come from the
// root. The in-root half is in `write-root.test.ts`.

let world: World

beforeAll(async () => { world = await openWorld() }, 120_000)
afterAll(async () => { await world.fixture.close() })

type Case = (world: World) => Promise<Response>

const carol = (w: World): string => w.carol.token
const agent = (w: World): string => w.agent.token

async function outsideEntry(w: World): Promise<string> {
  return entryIdOf(w, "/outside.md")
}

/** Returns an out-of-root file the owner has just moved to the trash. */
async function trashedOutside(w: World): Promise<string> {
  await w.files.write("/trashed.md", "gone")
  const id = await entryIdOf(w, "/trashed.md")
  await ok(await w.files.remove("/trashed.md"))
  return id
}

/**
 * Returns a proposal by a `proposal`-mode Agent on an out-of-root file. The reviewer carol has a write root and can
 * neither approve nor reject it.
 */
async function outsideProposal(w: World): Promise<string> {
  await w.fixture.admin.query(
    "UPDATE principals SET roles = ARRAY['agent'], capabilities = ARRAY['knowledge:read', 'knowledge:write'] WHERE id = 'principal-agent'",
  )
  await setMember(w, "principal-agent", { role: "editor" })
  const proposer = await w.fixture.seedKey({ principalId: "principal-agent", capabilities: ["knowledge:read", "knowledge:write"] })
  const receipt = await ok<{ proposal_id: string }>(
    await w.files.put("/outside.md", `proposed ${String(Date.now())}`, { prefer: "handling=proposal" }, proposer.token), 202,
  )
  return receipt.proposal_id
}

const CASES: Readonly<Record<string, Case>> = {
  "PUT /v2/spaces/:space_id/files": (w) => w.scoped.put("/outside-new.md", "x"),
  "PATCH /v2/spaces/:space_id/files": (w) => w.scoped.patch("/outside.md", [{ old_text: "outside", new_text: "changed" }]),
  "DELETE /v2/spaces/:space_id/files": (w) => w.scoped.remove("/outside.md"),
  "POST /v2/spaces/:space_id/files/batch": (w) => w.scoped.batch([{ op: "put", path: "/batch.md", content: "x" }]),
  "POST /v2/spaces/:space_id/files/revert": async (w) => {
    const entry = await ok<{ latest_version_id: string }>(await send(w, "GET", `/v2/entries/${await outsideEntry(w)}`))
    return send(w, "POST", `${SPACE}/files/revert?path=${encodeURIComponent("/outside.md")}`, { version_id: entry.latest_version_id }, carol(w))
  },
  "POST /v2/spaces/:space_id/uploads": (w) => createUpload(w, "/elsewhere/big.pdf", carol(w)),
  "POST /v2/uploads/:upload_id/complete": async (w) => {
    // In root at creation, then the owner narrows the root: completion checks again inside its transaction and stops
    // before the parts are assembled.
    const upload = await ok<{ id: string }>(await createUpload(w, "/team/big.pdf", carol(w)), 201)
    await setMember(w, "principal-carol", { role: "editor", write_root: "/team/sub" })
    try {
      return await send(w, "POST", `/v2/uploads/${upload.id}/complete`, { parts: [{ part_number: 1, etag: "\"x\"" }] }, carol(w))
    } finally {
      await setMember(w, "principal-carol", { role: "editor", write_root: "/team" })
    }
  },
  "POST /v2/spaces/:space_id/tree/operations": (w) => send(w, "POST", OPERATIONS, { operations: [{ op: "mkdir", path: "/elsewhere" }] }, carol(w)),
  "PATCH /v2/entries/:entry_id": async (w) => send(w, "PATCH", `/v2/entries/${await outsideEntry(w)}`, { memory_exclude: true }, carol(w)),
  "POST /v2/entries/:entry_id/revert": async (w) => {
    const id = await outsideEntry(w)
    const entry = await ok<{ latest_version_id: string }>(await send(w, "GET", `/v2/entries/${id}`))
    return send(w, "POST", `/v2/entries/${id}/revert`, { version_id: entry.latest_version_id }, carol(w))
  },
  "DELETE /v2/entries/:entry_id": async (w) => send(w, "DELETE", `/v2/entries/${await outsideEntry(w)}`, undefined, carol(w)),
  "POST /v2/entries/:entry_id/restore": async (w) => send(w, "POST", `/v2/entries/${await trashedOutside(w)}/restore`, undefined, carol(w)),
  "POST /v2/entries/:entry_id/reprocess": async (w) => {
    await processUntilIdle(w.fixture.engine)
    return send(w, "POST", `/v2/entries/${await outsideEntry(w)}/reprocess`, undefined, carol(w))
  },
  "POST /v2/spaces/:space_id/ingest": (w) => send(w, "POST", `${SPACE}/ingest`, { kind: "text", text: "没有路径的正文" }, carol(w)),
  "POST /v2/memories": (w) => send(w, "POST", "/v2/memories", { scope: "project", space_id: TREE_SPACE, kind: "decision", text: "x" }, carol(w)),
  "PATCH /v2/memories/:memory_id": async (w) => send(w, "PATCH", memoryPath(await projectMemory(w, "钉住它")), { pinned: true }, agent(w)),
  "DELETE /v2/memories/:memory_id": async (w) => send(w, "DELETE", memoryPath(await projectMemory(w, "忘掉它")), undefined, agent(w)),
  "POST /v2/memories/:memory_id/correct": async (w) => send(w, "POST", `${memoryPath(await projectMemory(w, "改正它"))}/correct`, { text: "新说法" }, carol(w)),
  "POST /v2/memories/:memory_id/review": async (w) => send(w, "POST", `${memoryPath(await candidateFact(w))}/review`, { decision: "confirm" }, carol(w)),
  "POST /v2/memories/:memory_id/undo": async (w) => send(w, "POST", `${memoryPath(await projectMemory(w, "撤销它"))}/undo`, undefined, agent(w)),
  "POST /v2/memories/:memory_id/restore": async (w) => {
    // Forgotten by the owner; the Agent's write root does not cover a memory without a path.
    const id = await projectMemory(w, "恢复它")
    await ok(await send(w, "DELETE", memoryPath(id)))
    return send(w, "POST", `${memoryPath(id)}/restore`, undefined, agent(w))
  },
  "POST /v2/spaces/:space_id/branches/:branch_id/merge": async (w) => {
    // Creating a branch and writing in it are not restricted by the write root. Merging writes to main, and one
    // out-of-root entry makes the whole merge 403.
    const branch = await ok<{ id: string }>(await send(w, "POST", BRANCHES, { name: "scoped" }, carol(w)), 201)
    await ok(await w.branches.put(branch.id, "/team/fine.md", "inside", {}, "", carol(w)))
    await ok(await w.branches.put(branch.id, "/elsewhere.md", "outside", {}, "", carol(w)))
    return w.branches.merge(branch.id, { message: "m" }, {}, carol(w))
  },
}

/** Write routes that are not restricted by the write root, each with a reason. */
const EXEMPT: Readonly<Record<string, string>> = {
  "POST /v2/forget-requests/:request_id/undo": "与遗忘提炼事实同一把锁：lockFactEntry 按没有路径的写判写入范围（`forget-requests.ts`）",
  "PATCH /v2/entries/:entry_id/versions/:version_id/message": "要 Space 主人，主人没有范围；判据仍在事务里接着（inWriteRoot）",
  "POST /v2/entries/:entry_id/purge": "要 Space 主人，主人没有范围",
  "POST /v2/spaces/:space_id/trash/purge": "逐条走上面那条按 id 的彻底删除，同样要 Space 主人",
  "POST /v2/spaces": "建 Space，不写任何 Space 的内容",
  "PUT /v2/spaces/:space_id": "按调用方自己的 id 找或建 Space（ext:<id>），和 POST /v2/spaces 一样不写任何 Space 的内容",
  "PATCH /v2/spaces/:space_id": "Space 的名字和说明，要 knowledge:manage + 主人",
  "DELETE /v2/spaces/:space_id": "删除整个 Space，要 knowledge:manage + 主人；有写入范围的成员不是主人",
  "PUT /v2/spaces/:space_id/members/:principal_id": "设范围的接口本身，只有主人",
  "DELETE /v2/spaces/:space_id/members/:principal_id": "成员治理，只有主人",
  "POST /v2/spaces/:space_id/branches": "分支不是主线，开分支不受范围约束",
  "PATCH /v2/spaces/:space_id/branches/:branch_id": "分支不是主线",
  "DELETE /v2/spaces/:space_id/branches/:branch_id": "分支不是主线",
  "POST /v2/spaces/:space_id/branches/:branch_id/checkpoints": "分支不是主线",
  "POST /v2/spaces/:space_id/branches/:branch_id/rollback": "分支不是主线",
  "PUT /v2/spaces/:space_id/branches/:branch_id/objects/:sha256": "分支的不透明对象，不是路径",
  "POST /v2/spaces/:space_id/snapshots": "快照只读树，不改任何文件；读的时候按读范围判",
  "DELETE /v2/snapshots/:snapshot_id": "删快照行，不改任何文件",
  "POST /v2/spaces/:space_id/webhooks": "只给 Space 主人，不改任何文件",
  "PATCH /v2/webhooks/:webhook_id": "同上",
  "DELETE /v2/webhooks/:webhook_id": "同上",
  "POST /v2/webhooks/:webhook_id/rotate-secret": "同上",
  "POST /v2/spaces/:space_id/exports": "导出只读，不改任何文件",
  "POST /v2/spaces/:space_id/imports": "目标目录在建任务时判写入范围（403），每个文件在执行时与 PUT 同一个判据，见 transfers.test.ts",
  "POST /v2/uploads/:upload_id/parts": "只签分片地址，不动树；路径在建上传和 complete 时判",
  "POST /v2/uploads/:upload_id/abort": "放弃上传，不动树",
  "POST /v2/proposals/:proposal_id/withdraw": "只认作者，只改提案行，不动 Entry 和树",
  "POST /v2/proposals/:proposal_id/approve": "范围外的提案对这个 editor 不可见，是 404 不是 403，见下面的提案用例",
  "POST /v2/proposals/:proposal_id/reject": "同上",
  "POST /v2/retrieval/search": "读",
  "POST /v2/versions/batch-status": "读：按版本批量读处理状态（设计 01 §2.2）",
  "POST /v2/retrieval/context": "读",
  "POST /v2/retrieval/answer": "读：只写轨迹和答案列，不写内容",
  "POST /v2/retrieval/context/:pack_id/feedback": "只记 citation 号，不写内容",
  "POST /v2/principals": "身份治理，不在 Space 里",
  "PATCH /v2/principals/:principal_id": "身份治理，不在 Space 里",
  "POST /v2/api-keys": "凭据治理",
  "POST /v2/api-keys/:key_id/rotate": "凭据治理",
  "DELETE /v2/api-keys/:key_id": "凭据治理",
  "POST /v2/auth/email/code": "控制台登录",
  "POST /v2/auth/email/verify": "控制台登录",
  "POST /v2/auth/logout": "控制台登录",
  "POST /v2/auth/terms": "控制台登录",
  "POST /v2/auth/invitations/claim": "控制台登录：认领邀请，不碰 Space",
  "POST /v2/auth/invitations/accept": "控制台登录：接受邀请，建账号行和主体，不写任何文件",
  "PATCH /v2/team": "团队管理，只认控制台会话，不碰 Space：`team-invitations.test.ts`",
  "POST /v2/team/closure": "注销账号，只认控制台会话、只有 Owner，不按 Space 判：`team-closure.test.ts`",
  "POST /v2/team/invitations": "同上",
  "POST /v2/team/invitations/:invitation_id/resend": "同上",
  "DELETE /v2/team/invitations/:invitation_id": "同上",
  "DELETE /v2/team/members/:principal_id": "移除成员，只认控制台会话；转走的是 Space 的主人，不写任何文件：`team-members.test.ts`",
  "PATCH /v2/team/members/:principal_id": "改角色与转让 Owner，只认控制台会话，不碰 Space：`team-members.test.ts`",
  "POST /v2/team/members/:principal_id/role-change-preview": "改角色的预览：只认控制台会话，跑一遍再回滚，不留任何写入：`team-members.test.ts`",
  "POST /v2/team/leave": "离开团队，与移除自己相同：`team-members.test.ts`",
  "POST /v2/operator/costs/infra": "运维接口，只认根租户的 root Key，跨租户读成本，不碰 Space：`costs/operator-costs.test.ts`",
  "POST /v2/operator/developer-accounts/:account_id/approve": "运维接口，只认根租户的 root Key，不碰 Space：`account-approval.test.ts`",
  "POST /v2/operator/developer-accounts/:account_id/reject": "运维接口，只认根租户的 root Key，不碰 Space：`account-approval.test.ts`",
  "POST /v2/operator/developer-accounts/:account_id/suspend": "运维接口，停用账号，不碰 Space：`signup-instant.test.ts`",
  "POST /v2/operator/developer-accounts/:account_id/reinstate": "同上，恢复",
  "PUT /v2/operator/developer-accounts/:account_id/plan": "运维接口，改档位，不碰 Space：`signup-instant.test.ts`",
  "PUT /v2/operator/signup": "运维接口，注册总闸，不碰 Space：`signup-instant.test.ts`",
  "POST /v2/operator/queue/jobs/:job_id/retry": "运维接口，只认根租户的 root Key，动的是任务行，不碰路径：`operator-queue.test.ts`",
  "POST /v2/operator/queue/jobs/:job_id/bump": "同上",
  "POST /v2/operator/queue/tenants/:tenant_id/pause": "同上，动的是队列控制",
  "POST /v2/operator/queue/tenants/:tenant_id/resume": "同上",
  "POST /v2/operator/queue/plans/:plan/pause": "同上",
  "POST /v2/operator/queue/plans/:plan/resume": "同上",
  "POST /v2/operator/queue/tenants/:tenant_id/cancel": "同上，按租户取消排着的任务",
  "POST /v2/operator/queue/tenants/:tenant_id/bump": "同上",
  "POST /v2/operator/queue/tenants/:tenant_id/defer": "同上",
  "POST /v2/onboarding/events": "控制台的首次引导，只认会话，只记一行埋点，不碰 Space：`signup-instant.test.ts`",
  "PATCH /v2/spaces/:space_id/memory/settings": "Space 级设置（只在做梦打开时有），只给主人，主人没有范围；不改任何文件",
  "POST /v2/spaces/:space_id/memory/dreams": "只在做梦打开时有；有写入范围或读范围的成员对项目格 403 outside_write_root，见 dreams.test.ts",
  "POST /v2/memory/dreams/:dream_id/undo": "同上",
  "POST /v2/memory/proposals/:proposal_id/reject": "只在做梦打开时有；与撤销同级，有写入范围或读范围的成员对项目格 403 outside_write_root，见 memory-proposals.test.ts",
  "POST /v2/memory/proposals/:proposal_id/approve": "只在做梦打开时有；与驳回同级，有写入范围或读范围的成员对项目格 403 outside_write_root，见 dreams-approve.test.ts",
  "POST /v2/spaces/:space_id/memory/graph": "只在记忆关系打开时有；是读（起点集合放不进查询串才用 POST），什么都不写，见 memory-relations.test.ts",
  "POST /v2/spaces/:space_id/knowledge/tables/:entry_id/aggregate": "只在知识层打开时有；是读（在整张表上算汇总，条件放在请求体里），除访问事件外什么都不写，见 knowledge-map.test.ts 的 zero writes 一条",
  "POST /v2/spaces/:space_id/tasks": "只在任务记录打开时有；就是 PUT files：有写入范围（或只有读范围）的成员写到 <范围>/.mirabase/tasks/…，范围在锁内重读、范围外 403 outside_write_root，见 task-records.test.ts",
}

/** Task records (`MIRABASE_EXPERIENCE`): a file write through the `PUT files` command, registered only with the switch on. */
const EXPERIENCE_ONLY = new Set(["POST /v2/spaces/:space_id/tasks"])

/** A read that is a POST, registered only with memory linking on: it writes nothing, so no write root applies. */
const MEMORY_GRAPH_ONLY = new Set(["POST /v2/spaces/:space_id/memory/graph"])

/** A read that is a POST, registered only with the knowledge layer on (`MIRABASE_KNOWLEDGE_MAP`). */
const KNOWLEDGE_ONLY = new Set(["POST /v2/spaces/:space_id/knowledge/tables/:entry_id/aggregate"])

/** Write routes that exist only when dreaming is on; with dreaming off these entries are not in the route table. */
const DREAMING_ONLY = new Set([
  "PATCH /v2/spaces/:space_id/memory/settings",
  "POST /v2/spaces/:space_id/memory/dreams",
  "POST /v2/memory/dreams/:dream_id/undo",
  "POST /v2/memory/proposals/:proposal_id/reject",
  "POST /v2/memory/proposals/:proposal_id/approve",
])

/** Routes that only the hosted build registers; see the table check below. */
const HOSTED_ONLY = /^[A-Z]+ \/v2\/(?:auth|onboarding|operator|team)(?:\/|$)/u

test.each([["做梦关闭", false, false, false, false], ["做梦打开", true, false, false, false], ["记忆关系与画像打开", false, true, false, false], ["知识层打开", false, false, true, false], ["任务记录打开", false, false, false, true]])("%s: every /v2 write route has an out-of-root case or an exemption reason", (_label, dreaming, graph, knowledge, experience) => {
  const app = dreaming ? world.fixture.appWithEnv({ ...ENV, MIRABASE_MEMORY_DREAMING: "on" })
    : graph ? world.fixture.appWithEnv({ ...ENV, MIRABASE_MEMORY_LINKING: "on", MIRABASE_MEMORY_PROFILE: "on" })
    : knowledge ? world.fixture.appWithEnv({ ...ENV, MIRABASE_KNOWLEDGE_MAP: "on" })
    : experience ? world.fixture.appWithEnv({ ...ENV, MIRABASE_EXPERIENCE: "on" }) : world.app
  const routed = new Set(app.routes
    .filter((route) => ["POST", "PUT", "PATCH", "DELETE"].includes(route.method) && route.path.startsWith("/v2/"))
    .map((route) => `${route.method} ${route.path}`))
  const covered = [...Object.keys(CASES), ...Object.keys(EXEMPT)]
  expect(new Set(covered).size).toBe(covered.length)
  // Console sign-in, onboarding, team and operator routes are registered by the hosted build only. A build without
  // them (the open one) still has to account for every route it does register.
  const hosted = app.routes.some((route) => route.path === "/v2/auth/config")
  expect(new Set(covered.filter((route) => (dreaming || !DREAMING_ONLY.has(route)) && (graph || !MEMORY_GRAPH_ONLY.has(route))
    && (knowledge || !KNOWLEDGE_ONLY.has(route)) && (experience || !EXPERIENCE_ONLY.has(route))
    && (hosted || !HOSTED_ONLY.test(route))))).toEqual(routed)
})

test.each(Object.keys(CASES))("%s: out of root returns 403 outside_write_root with remediation", async (route) => {
  const run = CASES[route]
  if (run === undefined) throw new Error(route)
  const failure: Failure = await failureOf(await run(world))
  expect(failure, route).toMatchObject({ status: 403, code: "outside_write_root", action: "ask_owner_to_change_write_root" })
}, 60_000)

test("proposals: a reviewer must be able to edit the file directly, so an editor cannot see a proposal outside the write root (list, read, diff, approve and reject return 404) while the owner can", async () => {
  const id = await outsideProposal(world)
  const listed = await ok<{ data: readonly { id: string }[] }>(await send(world, "GET", `${SPACE}/proposals?status=open`, undefined, carol(world)))
  expect(listed.data.map((row) => row.id)).not.toContain(id)
  for (const [method, path] of [
    ["GET", `/v2/proposals/${id}`],
    ["GET", `/v2/proposals/${id}/diff?against=base`],
    ["POST", `/v2/proposals/${id}/approve`],
    ["POST", `/v2/proposals/${id}/reject`],
  ] as const) {
    const failure = await failureOf(await send(world, method, path, method === "POST" ? {} : undefined, carol(world)))
    expect(failure.status, `${method} ${path}`).toBe(404)
  }
  const owned = await ok<{ data: readonly { id: string }[] }>(await send(world, "GET", `${SPACE}/proposals?status=open`))
  expect(owned.data.map((row) => row.id)).toContain(id)
  expect((await send(world, "GET", `/v2/proposals/${id}/diff?against=base`)).status).toBe(200)

  // A proposal in root is still visible and can be approved.
  const proposer = await world.fixture.seedKey({ principalId: "principal-agent", capabilities: ["knowledge:read", "knowledge:write"] })
  const inside = await ok<{ proposal_id: string }>(
    await world.files.put("/team/in.md", `proposed ${String(Date.now())}`, { prefer: "handling=proposal" }, proposer.token), 202,
  )
  const scoped = await ok<{ data: readonly { id: string }[] }>(await send(world, "GET", `${SPACE}/proposals?status=open`, undefined, carol(world)))
  expect(scoped.data.map((row) => row.id)).toContain(inside.proposal_id)
  expect((await send(world, "POST", `/v2/proposals/${inside.proposal_id}/reject`, {}, carol(world))).status).toBe(200)
}, 60_000)

test("control: the same writes by the owner never return outside_write_root", async () => {
  expect((await world.files.put("/owner-new.md", "x")).status).toBe(201)
  expect((await send(world, "POST", OPERATIONS, { operations: [{ op: "mkdir", path: "/owner-dir" }] })).status).toBe(200)
  expect((await send(world, "POST", `${SPACE}/ingest`, { kind: "text", text: "主人的正文" })).status).toBe(202)
  expect((await send(world, "GET", MEMBERS)).status).toBe(200)
  // Reads are not restricted by the write root: an out-of-root file is still readable.
  expect((await world.scoped.get("/outside.md")).status).toBe(200)
  expect((await send(world, "GET", fileUrl("/outside.md", "&view=meta", FILES), undefined, world.carol.token)).status).toBe(200)
})
