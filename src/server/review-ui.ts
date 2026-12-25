export function renderReviewHtml(projectId: string): string {
  const safeId = projectId.replace(/[<>&"']/g, "");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Revox Review Studio</title>
<style>
:root {
  --bg: #0b0d12;
  --surface: #131720;
  --surface-2: #1a202c;
  --border: #262f3f;
  --text: #eef2f7;
  --muted: #98a4b8;
  --accent: #38bdf8;
  --kept: #10b981;
  --removed: #ef4444;
  --unsure: #f59e0b;
  --font: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --mono: "JetBrains Mono", "Cascadia Code", Consolas, monospace;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font);
  font-size: 14px;
  line-height: 1.5;
}
button, input, select {
  font: inherit;
  color: inherit;
}
button {
  cursor: pointer;
  border: 1px solid var(--border);
  background: var(--surface-2);
  border-radius: 8px;
  padding: 7px 12px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  transition: background 120ms ease, border-color 120ms ease;
}
button:hover { border-color: var(--accent); background: #202838; }
button.primary { background: #0284c7; border-color: #0ea5e9; color: #fff; font-weight: 600; }
button.primary:hover { background: #0369a1; }
button.active { border-color: var(--accent); background: rgba(56, 189, 248, 0.14); }
.topbar {
  position: sticky;
  top: 0;
  z-index: 20;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 20px;
  background: rgba(11, 13, 18, 0.94);
  backdrop-filter: blur(10px);
  border-bottom: 1px solid var(--border);
}
.brand { display: flex; align-items: center; gap: 10px; font-weight: 700; letter-spacing: -0.01em; }
.badge {
  font-family: var(--mono);
  font-size: 12px;
  padding: 3px 8px;
  border-radius: 999px;
  background: var(--surface-2);
  border: 1px solid var(--border);
  color: var(--muted);
}
.actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.layout {
  display: grid;
  grid-template-columns: minmax(340px, 460px) 1fr;
  gap: 16px;
  padding: 16px 20px;
  max-width: 1520px;
  margin: 0 auto;
}
@media (max-width: 980px) {
  .layout { grid-template-columns: 1fr; }
}
.panel {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 16px;
}
.player-wrap { position: sticky; top: 74px; }
video, audio {
  width: 100%;
  border-radius: 8px;
  background: #000;
  display: block;
  max-height: 280px;
}
.timeline {
  position: relative;
  height: 28px;
  background: #090b0f;
  border: 1px solid var(--border);
  border-radius: 6px;
  margin-top: 12px;
  overflow: hidden;
  cursor: pointer;
}
.seg-block {
  position: absolute;
  top: 0;
  bottom: 0;
  opacity: 0.78;
}
.seg-kept { background: rgba(16, 185, 129, 0.35); }
.seg-removed { background: rgba(239, 68, 68, 0.55); }
.seg-unsure { background: rgba(245, 158, 11, 0.7); }
.playhead {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 2px;
  background: #fff;
  pointer-events: none;
}
.stats-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 8px;
  margin-top: 12px;
}
.stat-card {
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 10px;
}
.stat-label { font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
.stat-val { font-family: var(--mono); font-size: 15px; font-weight: 600; margin-top: 2px; }
.controls-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}
.toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 12px;
}
.tabs { display: flex; gap: 6px; flex-wrap: wrap; }
.search {
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 7px 11px;
  min-width: 210px;
}
.list { display: flex; flex-direction: column; gap: 8px; }
.item {
  border: 1px solid var(--border);
  background: var(--surface-2);
  border-radius: 10px;
  padding: 11px 13px;
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 10px;
  align-items: center;
}
.item.removed { border-left: 3px solid var(--removed); opacity: 0.78; }
.item.unsure { border-left: 3px solid var(--unsure); background: rgba(245, 158, 11, 0.07); }
.item.kept { border-left: 3px solid var(--kept); }
.item-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  font-family: var(--mono);
  font-size: 12px;
  color: var(--muted);
  margin-bottom: 4px;
}
.pill {
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
}
.pill.remove { background: rgba(239, 68, 68, 0.18); color: #fca5a5; }
.pill.unsure { background: rgba(245, 158, 11, 0.2); color: #fcd34d; }
.pill.keep { background: rgba(16, 185, 129, 0.18); color: #6ee7b7; }
.pill.locked { background: rgba(56, 189, 248, 0.18); color: #7dd3fc; }
.item-text { font-size: 15px; }
.item.removed .item-text { text-decoration: line-through; color: #cbd5e1; }
.item-actions { display: flex; gap: 6px; flex-wrap: wrap; justify-content: flex-end; }
.group-card {
  border: 1px solid var(--border);
  background: var(--surface-2);
  border-radius: 10px;
  padding: 12px;
  margin-bottom: 10px;
}
.take-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  padding: 7px 9px;
  border-radius: 8px;
  margin-top: 6px;
  background: var(--surface);
  border: 1px solid var(--border);
}
.toast {
  position: fixed;
  bottom: 18px;
  right: 18px;
  background: #0f172a;
  border: 1px solid var(--accent);
  color: var(--text);
  padding: 10px 14px;
  border-radius: 8px;
  display: none;
  z-index: 40;
}
</style>
</head>
<body>
<header class="topbar">
  <div class="brand">
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2" aria-hidden="true">
      <path d="M4 17V7l7 5-7 5zM13 7h2v10h-2zM18 7h2v10h-2z"/>
    </svg>
    <span>Revox Review Studio</span>
    <span class="badge" id="projectBadge">${safeId}</span>
    <span class="badge" id="versionBadge">v0</span>
  </div>
  <div class="actions">
    <button id="undoBtn" type="button" title="Undo last decision">Undo</button>
    <button id="qualityBtn" type="button">Quality Check</button>
    <button id="exportSrtBtn" type="button">Export SRT</button>
    <button id="exportMediaBtn" class="primary" type="button">Render Output</button>
  </div>
</header>

<main class="layout">
  <section class="panel player-wrap">
    <div id="mediaMount"></div>
    <div class="timeline" id="timeline" role="slider" aria-label="Edit timeline" tabindex="0"></div>
    <div class="controls-row">
      <button id="skipToggleBtn" class="active" type="button">Skip Cuts: ON</button>
      <button id="nextUnsureBtn" type="button">Next Unsure (U)</button>
      <button id="playJoinBtn" type="button">Play Join (J)</button>
    </div>
    <div class="stats-grid">
      <div class="stat-card"><div class="stat-label">Source</div><div class="stat-val" id="statSource">0.0s</div></div>
      <div class="stat-card"><div class="stat-label">Output</div><div class="stat-val" id="statOutput">0.0s</div></div>
      <div class="stat-card"><div class="stat-label">Saved</div><div class="stat-val" id="statSaved">0.0s</div></div>
    </div>
    <p id="statusLine" style="color: var(--muted); font-size: 12px; margin-top: 10px;"></p>
  </section>

  <section class="panel">
    <div class="toolbar">
      <div class="tabs">
        <button class="tabBtn active" data-tab="all" type="button">Transcript</button>
        <button class="tabBtn" data-tab="unsure" type="button">Unsure Queue</button>
        <button class="tabBtn" data-tab="cuts" type="button">Removals</button>
        <button class="tabBtn" data-tab="groups" type="button">Take Groups</button>
      </div>
      <input class="search" id="searchInput" type="search" placeholder="Search Hinglish transcript..." aria-label="Search transcript">
    </div>
    <div id="contentList" class="list"></div>
  </section>
</main>

<div class="toast" id="toast" role="status"></div>

<script>
const projectId = ${JSON.stringify(safeId)};
let state = null;
let activeTab = "all";
let skipCuts = true;
let mediaEl = null;
let joinCursor = 0;

function showToast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.style.display = "block";
  setTimeout(() => { el.style.display = "none"; }, 3200);
}

async function api(path, body) {
  const res = await fetch(path, body ? {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  } : undefined);
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || "Request failed");
  }
  return data;
}

async function loadState() {
  state = await api("/api/project/" + encodeURIComponent(projectId));
  renderAll();
}

function mountPlayer() {
  const mount = document.getElementById("mediaMount");
  if (mount.childElementCount > 0) return;
  const src = "/media/" + encodeURIComponent(projectId);
  mediaEl = document.createElement(state.project.source.hasVideo ? "video" : "audio");
  mediaEl.controls = true;
  mediaEl.preload = "metadata";
  mediaEl.src = src;
  mediaEl.addEventListener("timeupdate", onTimeUpdate);
  mount.appendChild(mediaEl);
}

function onTimeUpdate() {
  if (!mediaEl || !state) return;
  const t = mediaEl.currentTime;
  const dur = Math.max(0.1, state.project.source.durationSec);
  const needle = document.getElementById("playhead");
  if (needle) {
    needle.style.left = Math.min(100, (t / dur) * 100) + "%";
  }
  if (skipCuts && !mediaEl.paused) {
    const rem = state.removedRanges.find((r) => t >= r.start && t < r.end - 0.05);
    if (rem) {
      mediaEl.currentTime = Math.min(dur, rem.end + 0.01);
    }
  }
}

function renderTimeline() {
  const tl = document.getElementById("timeline");
  const dur = Math.max(0.1, state.project.source.durationSec);
  tl.innerHTML = "";
  const keptEl = document.createElement("div");
  keptEl.className = "seg-block seg-kept";
  keptEl.style.left = "0%";
  keptEl.style.width = "100%";
  tl.appendChild(keptEl);

  for (const r of state.removedRanges) {
    const div = document.createElement("div");
    div.className = "seg-block seg-removed";
    div.style.left = ((r.start / dur) * 100) + "%";
    div.style.width = (((r.end - r.start) / dur) * 100) + "%";
    tl.appendChild(div);
  }
  for (const u of state.decisions.entries.filter((e) => e.action === "unsure")) {
    const div = document.createElement("div");
    div.className = "seg-block seg-unsure";
    div.style.left = ((u.start / dur) * 100) + "%";
    div.style.width = (((u.end - u.start) / dur) * 100) + "%";
    tl.appendChild(div);
  }
  const needle = document.createElement("div");
  needle.id = "playhead";
  needle.className = "playhead";
  tl.appendChild(needle);
}

function renderAll() {
  mountPlayer();
  document.getElementById("versionBadge").textContent = "v" + state.decisions.version;
  const srcDur = state.project.source.durationSec;
  const saved = state.removedRanges.reduce((a, r) => a + (r.end - r.start), 0);
  document.getElementById("statSource").textContent = srcDur.toFixed(1) + "s";
  document.getElementById("statOutput").textContent = Math.max(0, srcDur - saved).toFixed(1) + "s";
  document.getElementById("statSaved").textContent = saved.toFixed(1) + "s";
  renderTimeline();
  renderList();
}

function seekTo(sec) {
  if (!mediaEl) return;
  mediaEl.currentTime = Math.max(0, sec);
  mediaEl.play().catch(() => {});
}

async function toggleRange(entry) {
  const nextAction = entry.action === "remove" ? "keep" : "remove";
  await api("/api/project/" + encodeURIComponent(projectId) + "/decision", {
    expectedVersion: state.decisions.version,
    operation: {
      id: entry.id,
      start: entry.start,
      end: entry.end,
      action: nextAction,
      reasonType: entry.reasonType || "manual",
      locked: true
    }
  });
  await loadState();
}

async function toggleLock(entry) {
  await api("/api/project/" + encodeURIComponent(projectId) + "/decision", {
    expectedVersion: state.decisions.version,
    operation: {
      id: entry.id,
      start: entry.start,
      end: entry.end,
      action: entry.action,
      locked: !entry.locked
    }
  });
  await loadState();
}

async function swapTake(group, winningSentenceId) {
  const ops = group.takes.map((t) => ({
    sentenceIds: [t.sentenceId],
    groupId: group.id,
    action: t.sentenceId === winningSentenceId ? "keep" : "remove",
    reasonType: "retake",
    note: "Selected in Review Studio",
    locked: true
  }));
  await api("/api/project/" + encodeURIComponent(projectId) + "/decisions-batch", {
    expectedVersion: state.decisions.version,
    operations: ops
  });
  await loadState();
}

async function editSentenceText(sent) {
  const nextText = window.prompt("Edit subtitle text (timings stay locked):", sent.text);
  if (!nextText || nextText.trim() === sent.text) return;
  await api("/api/project/" + encodeURIComponent(projectId) + "/transcript", {
    sentenceId: sent.id,
    text: nextText.trim()
  });
  showToast("Updated transcript text for " + sent.id);
  await loadState();
}

function renderList() {
  const root = document.getElementById("contentList");
  const query = document.getElementById("searchInput").value.trim().toLowerCase();
  root.innerHTML = "";

  if (activeTab === "groups") {
    const groups = (state.candidates && state.candidates.takeGroups) || [];
    if (groups.length === 0) {
      root.innerHTML = '<div style="color:var(--muted)">No repeated take groups detected yet.</div>';
      return;
    }
    for (const group of groups) {
      const card = document.createElement("div");
      card.className = "group-card";
      card.innerHTML = '<div class="item-meta"><span>' + group.id + '</span><span>' + escapeHtml(group.reason) + '</span></div>';
      for (const take of group.takes) {
        const sent = (state.transcript && state.transcript.sentences.find((s) => s.id === take.sentenceId)) || null;
        const row = document.createElement("div");
        row.className = "take-row";
        row.innerHTML =
          '<div><strong>' + take.sentenceId + '</strong> (' + take.start.toFixed(2) + 's - ' + take.end.toFixed(2) + 's) score ' + take.overall +
          '<div style="color:var(--muted);font-size:13px">' + escapeHtml(sent ? sent.text : "") + '</div></div>' +
          '<div style="display:flex;gap:6px"><button type="button" class="playBtn">Play</button><button type="button" class="useBtn primary">Use Take</button></div>';
        row.querySelector(".playBtn").onclick = () => seekTo(take.start);
        row.querySelector(".useBtn").onclick = () => swapTake(group, take.sentenceId);
        card.appendChild(row);
      }
      root.appendChild(card);
    }
    return;
  }

  if (activeTab === "unsure" || activeTab === "cuts") {
    const targetAction = activeTab === "unsure" ? "unsure" : "remove";
    const items = state.decisions.entries
      .filter((e) => e.action === targetAction)
      .filter((e) => !query || e.note.toLowerCase().includes(query) || e.reasonType.toLowerCase().includes(query));
    if (items.length === 0) {
      root.innerHTML = '<div style="color:var(--muted)">No items in this view.</div>';
      return;
    }
    for (const entry of items) {
      const el = document.createElement("div");
      el.className = "item " + (entry.action === "remove" ? "removed" : entry.action === "unsure" ? "unsure" : "kept");
      el.innerHTML =
        '<div><div class="item-meta"><span>' + entry.start.toFixed(2) + 's - ' + entry.end.toFixed(2) + 's</span>' +
        '<span class="pill ' + entry.action + '">' + entry.action + '</span>' +
        '<span>' + escapeHtml(entry.reasonType) + '</span>' +
        (entry.locked ? '<span class="pill locked">locked</span>' : '') +
        '</div><div class="item-text">' + escapeHtml(entry.note) + '</div></div>' +
        '<div class="item-actions">' +
        '<button type="button" class="pBtn">Play</button>' +
        '<button type="button" class="tBtn">' + (entry.action === "remove" ? "Keep" : "Remove") + '</button>' +
        '<button type="button" class="lBtn">' + (entry.locked ? "Unlock" : "Lock") + '</button>' +
        '</div>';
      el.querySelector(".pBtn").onclick = () => seekTo(Math.max(0, entry.start - 0.8));
      el.querySelector(".tBtn").onclick = () => toggleRange(entry);
      el.querySelector(".lBtn").onclick = () => toggleLock(entry);
      root.appendChild(el);
    }
    return;
  }

  const sentences = (state.transcript && state.transcript.sentences) || [];
  if (sentences.length === 0) {
    root.innerHTML = '<div style="color:var(--muted)">Run analyze to populate the transcript.</div>';
    return;
  }
  const filtered = sentences.filter((s) => !query || s.text.toLowerCase().includes(query) || (s.roman && s.roman.toLowerCase().includes(query)));
  for (const sent of filtered) {
    const center = (sent.start + sent.end) / 2;
    const removed = state.removedRanges.some((r) => center >= r.start && center <= r.end);
    const matchingDecision = state.decisions.entries.find((e) => center >= e.start && center <= e.end);
    const cls = removed ? "removed" : matchingDecision && matchingDecision.action === "unsure" ? "unsure" : "kept";
    const el = document.createElement("div");
    el.className = "item " + cls;
    el.innerHTML =
      '<div><div class="item-meta"><span>' + sent.id + '</span><span>' + sent.start.toFixed(2) + 's - ' + sent.end.toFixed(2) + 's</span>' +
      '<span>conf ' + sent.confidence + '</span>' +
      '<span class="pill ' + (removed ? "remove" : cls === "unsure" ? "unsure" : "keep") + '">' + (removed ? "removed" : cls) + '</span></div>' +
      '<div class="item-text">' + escapeHtml(sent.text) + '</div></div>' +
      '<div class="item-actions">' +
      '<button type="button" class="pBtn">Play</button>' +
      '<button type="button" class="eBtn">Edit</button>' +
      '<button type="button" class="tBtn">' + (removed ? "Restore" : "Cut") + '</button>' +
      '</div>';
    el.querySelector(".pBtn").onclick = () => seekTo(sent.start);
    el.querySelector(".eBtn").onclick = () => editSentenceText(sent);
    el.querySelector(".tBtn").onclick = async () => {
      await api("/api/project/" + encodeURIComponent(projectId) + "/decision", {
        expectedVersion: state.decisions.version,
        operation: {
          sentenceIds: [sent.id],
          action: removed ? "keep" : "remove",
          reasonType: "manual",
          note: (removed ? "Restored " : "Cut ") + sent.id,
          locked: true
        }
      });
      await loadState();
    };
    root.appendChild(el);
  }
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

document.getElementById("timeline").onclick = (ev) => {
  if (!state || !mediaEl) return;
  const rect = ev.currentTarget.getBoundingClientRect();
  const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
  seekTo(ratio * state.project.source.durationSec);
};

document.getElementById("skipToggleBtn").onclick = (ev) => {
  skipCuts = !skipCuts;
  ev.currentTarget.textContent = "Skip Cuts: " + (skipCuts ? "ON" : "OFF");
  ev.currentTarget.classList.toggle("active", skipCuts);
};

document.getElementById("nextUnsureBtn").onclick = () => {
  if (!state) return;
  const unsures = state.decisions.entries.filter((e) => e.action === "unsure");
  if (unsures.length === 0) {
    showToast("No unsure items remaining.");
    return;
  }
  const cur = mediaEl ? mediaEl.currentTime : 0;
  const next = unsures.find((u) => u.start > cur + 0.1) || unsures[0];
  seekTo(Math.max(0, next.start - 0.6));
};

document.getElementById("playJoinBtn").onclick = () => {
  if (!state || state.removedRanges.length === 0) {
    showToast("No cut joins yet.");
    return;
  }
  const rem = state.removedRanges[joinCursor % state.removedRanges.length];
  joinCursor += 1;
  skipCuts = true;
  seekTo(Math.max(0, rem.start - 1.8));
};

document.getElementById("undoBtn").onclick = async () => {
  await api("/api/project/" + encodeURIComponent(projectId) + "/undo", {});
  showToast("Restored previous decision version.");
  await loadState();
};

document.getElementById("qualityBtn").onclick = async () => {
  const res = await api("/api/project/" + encodeURIComponent(projectId) + "/quality", {});
  document.getElementById("statusLine").textContent =
    "Quality score: " + res.score + "/100 (" + res.issues.length + " notice(s))";
  showToast("Quality score: " + res.score + "/100");
};

document.getElementById("exportSrtBtn").onclick = async () => {
  const res = await api("/api/project/" + encodeURIComponent(projectId) + "/export", { formats: ["srt", "vtt"] });
  showToast("Exported SRT: " + (res.files && res.files.srt ? res.files.srt : "done"));
};

document.getElementById("exportMediaBtn").onclick = async () => {
  const fmt = state.project.source.hasVideo ? "mp4" : "wav";
  showToast("Rendering " + fmt + " output...");
  const res = await api("/api/project/" + encodeURIComponent(projectId) + "/export", { formats: [fmt, "srt", "report"] });
  showToast("Rendered: " + (res.files && res.files[fmt] ? res.files[fmt] : "done"));
};

document.querySelectorAll(".tabBtn").forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll(".tabBtn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    activeTab = btn.dataset.tab;
    renderList();
  };
});

document.getElementById("searchInput").oninput = () => renderList();

document.addEventListener("keydown", (ev) => {
  if (ev.target && (ev.target.tagName === "INPUT" || ev.target.tagName === "TEXTAREA")) return;
  if (ev.key === "u" || ev.key === "U") document.getElementById("nextUnsureBtn").click();
  if (ev.key === "j" || ev.key === "J") document.getElementById("playJoinBtn").click();
  if (ev.key === " " && mediaEl) {
    ev.preventDefault();
    if (mediaEl.paused) mediaEl.play().catch(() => {});
    else mediaEl.pause();
  }
});

loadState().catch((err) => showToast(err.message));
</script>
</body>
</html>`;
}
