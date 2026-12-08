const state = {
  spaces: [],
  currentTreePath: "/",
  activeTab: "overview",
};

const tabMeta = {
  overview: ["Overview & Queue", "Engine health, vectorization queue, and storage usage"],
  agents: ["Agents & Permissions", "Connect mainstream coding agents and manage scoped API keys"],
  files: ["Spaces & Files", "Browse Space trees, preview files, and write notes"],
  playground: ["Retrieval Playground", "Test semantic search, context packs, and cited answers"],
};

function showToast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  setTimeout(() => el.classList.add("hidden"), 3200);
}

async function apiJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) {
    const errMsg = data?.error?.message || data?.error || res.statusText;
    throw new Error(`${res.status}: ${errMsg}`);
  }
  return data;
}

function fmtBytes(bytes) {
  if (!bytes) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB"];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function switchTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll(".nav-item").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tab);
  });
  document.querySelectorAll(".tab-panel").forEach((p) => {
    p.classList.toggle("active", p.id === `tab-${tab}`);
  });
  const [title, sub] = tabMeta[tab] || [tab, ""];
  document.getElementById("page-title").textContent = title;
  document.getElementById("page-subtitle").textContent = sub;
  refreshActiveTab();
}

async function loadStatus() {
  const st = await apiJson("/api/status");
  document.getElementById("base-url-badge").textContent = st.base_url;
  document.getElementById("cfg-url").value = st.base_url;
  document.getElementById("cli-version").textContent = `CLI: ${st.cli_version}`;

  const dot = document.getElementById("conn-dot");
  const txt = document.getElementById("conn-text");
  if (st.connected) {
    dot.className = "dot ok";
    txt.textContent = `Key ${st.key_hint}`;
  } else {
    dot.className = "dot err";
    txt.textContent = "No API Key";
  }
  return st;
}

async function loadSpaces() {
  try {
    const res = await apiJson("/api/mirabase/v2/spaces");
    state.spaces = res.data || [];
  } catch {
    state.spaces = [];
  }

  const agentSel = document.getElementById("agent-space-select");
  const filesSel = document.getElementById("files-space-select");
  const pgSel = document.getElementById("pg-space-select");

  const prevFiles = filesSel.value;
  const prevPg = pgSel.value;

  agentSel.innerHTML = '<option value="">All Spaces (unrestricted)</option>';
  filesSel.innerHTML = "";
  pgSel.innerHTML = "";

  for (const sp of state.spaces) {
    const label = `${sp.name || sp.id} (${sp.id})`;
    agentSel.add(new Option(label, sp.id));
    filesSel.add(new Option(label, sp.id));
    pgSel.add(new Option(label, sp.id));
  }
  if (prevFiles && state.spaces.some((s) => s.id === prevFiles)) filesSel.value = prevFiles;
  if (prevPg && state.spaces.some((s) => s.id === prevPg)) pgSel.value = prevPg;
}

async function loadOverview() {
  try {
    const [health, queue, usage] = await Promise.all([
      apiJson("/api/mirabase/health"),
      apiJson("/api/mirabase/v2/queue"),
      apiJson("/api/mirabase/v2/usage"),
    ]);
    document.getElementById("stat-health").textContent = health.ok ? "Healthy" : "Unhealthy";
    document.getElementById("stat-version").textContent = `Engine ${health.service?.version || "--"}`;

    document.getElementById("stat-queue").textContent = `${queue.queued ?? 0} queued`;
    const eta = queue.eta_seconds ? `~${Math.ceil(queue.eta_seconds / 60)}m` : "0m";
    document.getElementById("stat-eta").textContent = `Running: ${queue.running ?? 0} · ETA: ${eta}`;

    const totals = usage.tenant_totals || [];
    const stTotal = totals.find((m) => m.metric === "storage_bytes")?.used || 0;
    const wrTotal = totals.find((m) => m.metric === "writes")?.used || 0;
    document.getElementById("stat-storage").textContent = fmtBytes(stTotal);
    document.getElementById("stat-writes").textContent = `${wrTotal} writes this month`;

    const bySpace = {};
    for (const row of usage.data || []) {
      const sid = row.space_id || "unknown";
      bySpace[sid] = bySpace[sid] || { storage: 0, writes: 0 };
      if (row.metric === "storage_bytes") bySpace[sid].storage = row.used;
      if (row.metric === "writes") bySpace[sid].writes = row.used;
    }
    const nameMap = Object.fromEntries(state.spaces.map((s) => [s.id, s.name || s.external_id || s.id]));
    const tbody = document.getElementById("usage-tbody");
    const rows = Object.entries(bySpace);
    tbody.innerHTML = rows.length
      ? rows.map(([sid, v]) => `<tr><td>${nameMap[sid] || sid}</td><td class="meta-line">${sid}</td><td>${fmtBytes(v.storage)}</td><td>${v.writes}</td></tr>`).join("")
      : '<tr><td colspan="4" class="muted">No usage data yet.</td></tr>';
  } catch (err) {
    document.getElementById("stat-health").textContent = "Disconnected";
    document.getElementById("stat-version").textContent = err.message;
  }
}

async function loadAgents() {
  const project = document.getElementById("agent-project-mode").checked;
  const tools = document.getElementById("agent-tools-mode").value;
  const res = await apiJson(`/api/agents?project=${project}&tools=${encodeURIComponent(tools)}`);
  const grid = document.getElementById("agent-grid");

  grid.innerHTML = (res.data || []).map((ag) => {
    const firstStep = (ag.steps && ag.steps[0]) || {};
    const fileTxt = firstStep.File || firstStep.Note || "";
    const btnLabel = ag.status === "connected" ? "Re-apply" : (ag.status === "manual" ? "Generate Command" : "Connect");
    return `
      <div class="agent-card">
        <div class="agent-head">
          <div class="agent-title">${ag.name}</div>
          <span class="pill pill-${ag.status}">${ag.status}</span>
        </div>
        <div class="agent-file">${fileTxt}</div>
        <div class="controls-inline">
          <button class="btn btn-primary btn-small" onclick="connectAgent('${ag.host}')">${btnLabel}</button>
        </div>
      </div>
    `;
  }).join("");
}

window.connectAgent = async function connectAgent(host) {
  const project = document.getElementById("agent-project-mode").checked;
  const tools = document.getElementById("agent-tools-mode").value;
  const role = document.getElementById("agent-issue-role").value;
  const spaceId = document.getElementById("agent-space-select").value;

  try {
    const res = await apiJson("/api/agents/connect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        host,
        project,
        tools,
        issue_key: Boolean(role),
        role: role || "editor_confirm",
        space_id: spaceId,
      }),
    });
    const banner = document.getElementById("issued-key-banner");
    const snippets = (res.steps || []).map((s) => s.Snippet).filter(Boolean).join("\n");
    if (res.issued_key || snippets) {
      let html = `<strong>${res.name} updated (${res.status})</strong>`;
      if (res.issued_key) {
        html += `<div>Scoped Key (copy now, shown once): <code>${res.issued_key.token}</code></div>`;
      }
      if (res.issue_err) {
        html += `<div class="muted">Key warning: ${res.issue_err}</div>`;
      }
      if (snippets) {
        html += `<pre>${snippets}</pre>`;
      }
      banner.innerHTML = html;
      banner.classList.remove("hidden");
    } else {
      banner.classList.add("hidden");
    }
    showToast(`${res.name}: ${res.status}`);
    await Promise.all([loadAgents(), loadKeys()]);
  } catch (err) {
    showToast(`Connect failed: ${err.message}`);
  }
};

async function loadKeys() {
  const tbody = document.getElementById("keys-tbody");
  try {
    const res = await apiJson("/api/mirabase/v2/api-keys");
    const keys = res.data || [];
    tbody.innerHTML = keys.map((k) => `
      <tr>
        <td>${k.name || k.id}</td>
        <td class="meta-line">${k.prefix || "--"}</td>
        <td>${(k.capabilities || []).map((c) => `<span class="cap-tag">${c}</span>`).join("")}</td>
        <td class="meta-line">${k.last_used_at ? k.last_used_at.slice(0, 19).replace("T", " ") : "never"}</td>
        <td><button class="btn btn-danger btn-small" onclick="revokeKey('${k.id}')">Revoke</button></td>
      </tr>
    `).join("") || '<tr><td colspan="5" class="muted">No API keys found.</td></tr>';
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="5" class="muted">${err.message}</td></tr>`;
  }
}

window.revokeKey = async function revokeKey(id) {
  try {
    await apiJson(`/api/mirabase/v2/api-keys/${encodeURIComponent(id)}`, { method: "DELETE" });
    showToast("Key revoked");
    await loadKeys();
  } catch (err) {
    showToast(`Revoke failed: ${err.message}`);
  }
};

async function loadTree(path = state.currentTreePath) {
  const spaceId = document.getElementById("files-space-select").value;
  if (!spaceId) return;
  state.currentTreePath = path;
  document.getElementById("tree-path").textContent = path;
  const list = document.getElementById("tree-list");

  try {
    const q = new URLSearchParams({ path, limit: "200" });
    const res = await apiJson(`/api/mirabase/v2/spaces/${encodeURIComponent(spaceId)}/tree?${q}`);
    const items = res.data || res.items || [];
    if (!items.length) {
      list.innerHTML = '<div class="tree-row muted">Empty directory</div>';
      return;
    }
    list.innerHTML = items.map((it) => {
      const isDir = it.kind === "directory" || it.type === "directory" || (it.path || "").endsWith("/");
      const p = it.path || (path === "/" ? `/${it.name}` : `${path}/${it.name}`);
      return `<div class="tree-row" onclick="${isDir ? `openDir('${p.replace(/'/g, "\\'")}')` : `openFile('${p.replace(/'/g, "\\'")}')`}">
        <span>${isDir ? "📁 " : "📄 "}${it.name || p}</span>
        <span class="meta-line">${isDir ? "dir" : fmtBytes(it.size_bytes || 0)}</span>
      </div>`;
    }).join("");
  } catch (err) {
    list.innerHTML = `<div class="tree-row muted">${err.message}</div>`;
  }
}

window.openDir = function openDir(p) {
  loadTree(p.endsWith("/") && p.length > 1 ? p.slice(0, -1) : p);
};

window.openFile = async function openFile(p) {
  const spaceId = document.getElementById("files-space-select").value;
  document.getElementById("write-path").value = p;
  document.getElementById("preview-title").textContent = p;
  try {
    const res = await fetch(`/api/mirabase/v2/spaces/${encodeURIComponent(spaceId)}/files?path=${encodeURIComponent(p)}`);
    const txt = await res.text();
    document.getElementById("write-content").value = txt;
  } catch (err) {
    document.getElementById("write-content").value = `Failed to load: ${err.message}`;
  }
};

async function runPlayground() {
  const spaceId = document.getElementById("pg-space-select").value;
  const mode = document.getElementById("pg-mode").value;
  const query = document.getElementById("pg-query").value.trim();
  const budget = Number(document.getElementById("pg-budget").value) || 2000;
  if (!query) return;

  const metaEl = document.getElementById("pg-meta");
  const resEl = document.getElementById("pg-results");
  metaEl.innerHTML = '<span class="muted">Running query...</span>';
  resEl.innerHTML = "";

  const t0 = performance.now();
  try {
    let ep = "/api/mirabase/v2/retrieval/search";
    let body = { space_ids: [spaceId], query, limit: 8 };
    if (mode === "context") {
      ep = "/api/mirabase/v2/retrieval/context";
      body = { space_ids: [spaceId], task: query, budget_tokens: budget, render: "compact" };
    } else if (mode === "answer") {
      ep = "/api/mirabase/v2/retrieval/answer";
      body = { space_ids: [spaceId], question: query };
    }
    const data = await apiJson(ep, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const ms = Math.round(performance.now() - t0);
    metaEl.innerHTML = `<span class="mono-badge">Latency: ${ms} ms</span>`;

    if (mode === "search") {
      const hits = data.data || [];
      resEl.innerHTML = hits.map((h, i) => `
        <div class="result-card">
          <div class="result-head">
            <span>#${i + 1} · ${h.path || h.entry_id}</span>
            <span>score: ${(h.score ?? 0).toFixed(3)} · ${h.freshness || ""}</span>
          </div>
          <div class="result-text">${(h.text || "").slice(0, 600)}</div>
        </div>
      `).join("") || '<div class="muted">No hits.</div>';
    } else if (mode === "context") {
      resEl.innerHTML = `<div class="result-card"><div class="result-text">${data.rendered?.text || JSON.stringify(data, null, 2)}</div></div>`;
    } else {
      resEl.innerHTML = `<div class="result-card"><div class="result-head"><span>status: ${data.status}</span><span>citations: ${(data.citations || []).length}</span></div><div class="result-text">${data.answer || data.text || JSON.stringify(data, null, 2)}</div></div>`;
    }
  } catch (err) {
    const ms = Math.round(performance.now() - t0);
    metaEl.innerHTML = `<span class="mono-badge">Failed in ${ms} ms</span>`;
    resEl.innerHTML = `<div class="result-card">${err.message}</div>`;
  }
}

async function refreshActiveTab() {
  await loadStatus();
  await loadSpaces();
  if (state.activeTab === "overview") await loadOverview();
  if (state.activeTab === "agents") await Promise.all([loadAgents(), loadKeys()]);
  if (state.activeTab === "files") await loadTree(state.currentTreePath);
}

document.querySelectorAll(".nav-item").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

document.getElementById("refresh-btn").addEventListener("click", refreshActiveTab);
document.getElementById("agent-project-mode").addEventListener("change", loadAgents);
document.getElementById("agent-tools-mode").addEventListener("change", loadAgents);
document.getElementById("files-space-select").addEventListener("change", () => loadTree("/"));
document.getElementById("tree-up-btn").addEventListener("click", () => {
  const parts = state.currentTreePath.split("/").filter(Boolean);
  parts.pop();
  loadTree("/" + parts.join("/"));
});

document.getElementById("config-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await apiJson("/api/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        base_url: document.getElementById("cfg-url").value.trim(),
        api_key: document.getElementById("cfg-key").value.trim(),
      }),
    });
    document.getElementById("cfg-key").value = "";
    showToast("Connection updated");
    await refreshActiveTab();
  } catch (err) {
    showToast(`Config error: ${err.message}`);
  }
});

document.getElementById("create-space-btn").addEventListener("click", async () => {
  const name = document.getElementById("new-space-name").value.trim();
  if (!name) return;
  try {
    await apiJson("/api/mirabase/v2/spaces", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, external_id: name }),
    });
    document.getElementById("new-space-name").value = "";
    showToast(`Space "${name}" created`);
    await loadSpaces();
  } catch (err) {
    showToast(`Create space failed: ${err.message}`);
  }
});

document.getElementById("save-file-btn").addEventListener("click", async () => {
  const spaceId = document.getElementById("files-space-select").value;
  const p = document.getElementById("write-path").value.trim();
  const content = document.getElementById("write-content").value;
  if (!spaceId || !p) return;
  try {
    await apiJson(`/api/mirabase/v2/spaces/${encodeURIComponent(spaceId)}/files?path=${encodeURIComponent(p)}`, {
      method: "PUT",
      headers: { "Content-Type": "text/markdown" },
      body: content,
    });
    showToast(`Saved ${p}`);
    await loadTree(state.currentTreePath);
  } catch (err) {
    showToast(`Save failed: ${err.message}`);
  }
});

document.getElementById("pg-run-btn").addEventListener("click", runPlayground);

refreshActiveTab();
