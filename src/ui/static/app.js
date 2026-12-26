import { $, avatar, escape, formatElapsed, icon, isDrawerBackdropClick, memberRow, messageText, planHtml, speedLabel, states, timestamp } from "./board.js";
import { discussion } from "./discussion.js";
import { relationshipGraph } from "./graph.js";
import { applyStaticTranslations, formatState, formatSwarmStatus, t, toggleLocale } from "./i18n.js";

import { createPanel } from "./panel-client.js";

const panel = document.documentElement.hasAttribute("data-panel") ? createPanel(refresh, () => graph.stop()) : null;
const viewport = $("current-team") ?? document.documentElement;
const confirmStop = text => panel ? panel.confirmStop(text) : confirm(text);
const params = new URLSearchParams(location.search);
const token = params.get("token") || "";
let swarmId = params.get("swarm") || "";
let stream, selectedId;
let knownSwarms = [];
const connState = { status: "connecting", key: "conn.connecting" };
let noticeState = { key: "notice.loading", params: {} };
const state = {
  status: null, plan: null, messages: [], session: 0,
  swarmStatus: null, cwd: "", readOnly: false, hasMoreMessages: false, completedMembers: null,
  deltas: new Map(), diffs: new Map(), tab: "overview",
  dirty: { overview: false, board: false, members: false, graph: false }
};
const tabs = [...document.querySelectorAll('[role="tab"]')];
const drawer = $("member-drawer");
const selector = $("swarm-select");
const board = discussion(state, api, pathFor, () => {
  markOrRender("overview", () => { renderPlan(); renderOverviewTeam(); });
  markOrRender("members", renderMembersList);
  markOrRender("graph", () => graph.render());
});
const graph = relationshipGraph(state);

function pathFor(resource, query = {}) {
  if (panel) return null;
  return `/api/swarms/${encodeURIComponent(swarmId)}/${resource}?${new URLSearchParams({ ...query, token })}`;
}

async function api(resource, body) {
  if (panel) return panel.api(swarmId, resource, body);
  const url = resource.startsWith("/") ? resource : `/api/swarms/${encodeURIComponent(swarmId)}/${resource}`;
  const response = await fetch(url, {
    headers: { "X-Swarm-Ui-Token": token, "Content-Type": "application/json" },
    method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined
  });
  const text = await response.text();
  let result = {};
  try {
    result = text ? JSON.parse(text) : {};
  } catch {
    result = {};
  }
  if (!response.ok) {
    const err = new Error(result.message || result.error || `HTTP ${response.status}`);
    err.code = result.error_code;
    err.status = response.status;
    throw err;
  }
  return result;
}

function connection(status, key) {
  connState.status = status;
  connState.key = key;
  $("connection").dataset.state = status;
  $("connection").textContent = t(key);
}

function setNotice(key = "", params = {}) {
  noticeState = { key, params };
  $("notice").textContent = key ? t(key, params) : "";
}

function rebuildSwarmSelect() {
  selector.replaceChildren();
  for (const s of knownSwarms) {
    const status = formatSwarmStatus(s.status);
    selector.add(new Option(`${s.title} · ${status} · ${s.swarmId.slice(0, 8)}`, s.swarmId, false, s.swarmId === swarmId));
  }
  selector.disabled = knownSwarms.length < 2;
}

function memberById(id) {
  return state.status?.members.find((m) => m.instance_id === id);
}

function memberByName(name) {
  const matches = (state.status?.members || []).filter((m) => m.name === name);
  return matches.find((m) => m.state !== "killed") || matches.sort((a, b) => b.generation - a.generation)[0];
}

function markOrRender(tabName, fn) {
  if (state.tab === tabName) {
    state.dirty[tabName] = false;
    fn();
  } else {
    state.dirty[tabName] = true;
  }
}

function renderHeader() {
  const title = state.status?.title || selector.selectedOptions[0]?.text || "Codex Swarm";
  $("swarm-title").textContent = title;
  document.title = `${title} · Codex Swarm Board`;
  $("member-count").textContent = state.status?.members.filter((m) => m.state !== "killed").length || 0;
  $("message-count").textContent = state.status?.head_seq || 0;
  const badge = $("swarm-status");
  if (state.readOnly) {
    badge.hidden = false;
    badge.dataset.mode = "readonly";
    badge.textContent = state.swarmStatus === "COMPLETED" ? t("badge.readonlyCompleted") : t("badge.readonly");
  } else if (state.swarmStatus === "COMPLETED") {
    badge.hidden = false;
    badge.dataset.mode = "completed";
    badge.textContent = t("badge.completed");
  } else if (state.swarmStatus === "ARCHIVED") {
    badge.hidden = false;
    badge.dataset.mode = "archived";
    badge.textContent = t("badge.archived");
  } else {
    badge.hidden = true;
    badge.textContent = "";
    delete badge.dataset.mode;
  }
}

function renderPlan() {
  const root = $("plan");
  const openKeys = new Set([...root.querySelectorAll("details[open]")].map((d) => d.dataset.detailsKey).filter(Boolean));
  root.innerHTML = planHtml(state.plan, state.status?.members || [], state.messages, state.completedMembers);
  for (const d of root.querySelectorAll("details")) {
    if (d.dataset.detailsKey && openKeys.has(d.dataset.detailsKey)) d.open = true;
  }
  $("activity").innerHTML = !state.plan?.threads?.length && state.messages.length ? `
    <h2>${escape(t("overview.recentActivity"))}<button data-view="board">${escape(t("overview.allMessages"))}${icon("chevron-right")}</button></h2>
    ${state.messages.slice(-3).reverse().map((m) => `<button class="activity" data-seq="${m.seq}">
      ${avatar(m.agent)}<span class="row-content"><span class="row-head"><b>@${escape(m.agent)}</b>
      <span class="meta">${timestamp(m)}</span></span><span class="snippet">${escape(messageText(m))}</span></span>
    </button>`).join("")}` : "";
}

function preview(member) {
  if (member.state !== "working") return "";
  return state.deltas.get(member.instance_id)?.text.slice(-160).replace(/\s+/g, " ").trim();
}

function latestMessageMap() {
  return new Map(state.messages.map((m) => [m.instance_id, m]));
}

function renderOverviewTeam() {
  const members = state.status?.members || [];
  const active = members.filter((m) => m.state !== "killed");
  const latest = latestMessageMap();
  const row = (m, compact) => memberRow(m, latest.get(m.instance_id), preview(m), compact);
  const working = active.filter((m) => m.state === "working").length;
  $("team").innerHTML = !state.status ? "" : `<h2>${escape(t("team.heading"))}${working ? `<small>${escape(t("team.workingCount", { count: working }))}</small>` : ""}
    <button data-view="members">${escape(t("team.allMembers"))}${icon("chevron-right")}</button></h2>
    ${active.map((m) => row(m, true)).join("") || `<p class="empty">${escape(t("team.empty"))}</p>`}`;
}

function renderMembersList() {
  const members = state.status?.members || [];
  const latest = latestMessageMap();
  const row = (m, compact) => memberRow(m, latest.get(m.instance_id), preview(m), compact);
  const q = $("member-search").value.trim().toLowerCase();
  const matches = members.filter((m) => {
    const roleTerms = m.role === "coordinator" ? t("role.searchAliases.coordinator") : t("role.searchAliases.worker");
    return `@${m.instance_id} ${m.model} ${m.role} ${roleTerms} ${states[m.state] || ""} ${formatState(m.state)}`.toLowerCase().includes(q);
  });
  const departed = matches.filter((m) => m.state === "killed");
  $("member-list").innerHTML = matches.length ? matches.filter((m) => m.state !== "killed").map((m) => row(m, false)).join("")
    : `<p class="empty">${escape(q ? t("members.noMatch") : t("members.empty"))}</p>`;
  $("departed").hidden = !departed.length;
  if (q) $("departed").open = true;
  $("departed-count").textContent = departed.length;
  $("departed-list").innerHTML = departed.map((m) => row(m, false)).join("");
}

function renderMembers() {
  markOrRender("overview", renderOverviewTeam);
  markOrRender("members", renderMembersList);
}

function renderDelta() {
  const delta = state.deltas.get(selectedId);
  $("turn-id").textContent = delta?.turnId || "";
  const output = $("delta");
  const follow = output.scrollHeight - output.scrollTop - output.clientHeight < 20;
  output.textContent = delta?.text || t("drawer.noDelta");
  if (follow) output.scrollTop = output.scrollHeight;
}

function renderDrawer() {
  const m = memberById(selectedId);
  if (!m) return drawer.close();
  $("member-title").textContent = `@${m.name}`;
  $("member-subtitle").textContent = `${m.role === "coordinator" ? t("role.coordinator") : t("role.worker")} · ${formatState(m.state)} · ${m.instance_id}`;
  const errorText = [m.last_error_code, m.last_error_message].filter(Boolean).join(" · ");
  const wakeText = m.wake_mode ? `${m.wake_mode} (since #${m.wait_since ?? 0})` : "";
  const elapsed = m.state === "working" && m.active_turn_started_at_ms ? formatElapsed(Date.now() - m.active_turn_started_at_ms) : "";
  const meta = [
    [t("drawer.meta.model"), [m.model, m.model_provider].filter(Boolean).join(" · ")],
    [t("drawer.meta.performance"), [m.effort, speedLabel(m)].filter(Boolean).join(" · ")],
    [t("drawer.meta.receipt"), m.settings ? t("drawer.settings." + m.settings.status) : ""],
    [t("drawer.meta.workspace"), `${m.workspace_mode} · ${m.workspace_path}`],
    [t("drawer.meta.branch"), m.git_branch],
    [t("drawer.meta.ownedPaths"), m.owned_paths?.join(", ") || t("drawer.meta.ownedPathsNone")],
    [t("drawer.meta.sandbox"), m.sandbox],
    [t("drawer.meta.channels"), m.channels.map((c) => `#${c}`).join(" · ")],
    [t("drawer.meta.skills"), m.skills?.length ? m.skills.join(", ") : ""],
    [t("drawer.meta.wakeMode"), wakeText],
    [t("drawer.meta.read"), `#${m.last_read_seq}`],
    [t("drawer.meta.delivered"), m.last_delivered_seq != null ? `#${m.last_delivered_seq}` : ""],
    [t("drawer.meta.lastPost"), m.last_post_seq ? `#${m.last_post_seq}` : t("drawer.meta.lastPostNone")],
    [t("drawer.meta.elapsed"), elapsed],
    [t("drawer.meta.compaction"), t("drawer.meta.compactionCount", { count: m.compaction_count })],
    [t("drawer.meta.thread"), m.thread_id],
    [t("drawer.meta.parent"), m.parent],
    [t("drawer.meta.error"), errorText]
  ];
  $("member-meta").innerHTML = meta.filter(([, value]) => value)
    .map(([key, value]) => `<dt>${escape(key)}</dt><dd>${escape(value)}</dd>`).join("");
  $("stop").hidden = state.readOnly || m.role === "coordinator" || m.state === "killed";
  renderDelta();
  const diff = state.diffs.get(selectedId);
  $("diff").innerHTML = !diff ? escape(t("drawer.noDiff")) : diff.split(/\r?\n/).map((line) => {
    const cls = line.startsWith("+") ? "diff-add" : line.startsWith("-") ? "diff-del" : line.startsWith("@@") ? "diff-hunk" : "";
    return `<span class="${cls}">${escape(line)}</span>`;
  }).join("\n");
}

function flushActiveTab() {
  state.dirty[state.tab] = false;
  if (state.tab === "overview") {
    renderPlan();
    renderOverviewTeam();
  } else if (state.tab === "board") {
    board.render();
    board.syncInput();
  } else if (state.tab === "members") {
    renderMembersList();
  } else if (state.tab === "graph") {
    graph.render();
  }
}

function renderAll() {
  renderHeader();
  board.controls();
  state.dirty.overview = state.dirty.board = state.dirty.members = state.dirty.graph = true;
  flushActiveTab();
  if (drawer.open) renderDrawer();
}

function connect() {
  stream?.close();
  if (!swarmId) return connection("disconnected", "conn.notConnected");
  connection("connecting", "conn.connecting");
  const events = panel ? panel.stream(swarmId) : new EventSource(pathFor("events"));
  stream = events;
  events.onopen = () => connection("connected", state.readOnly ? "conn.offline" : "conn.live");
  events.onerror = () => {
    const closed = events.readyState === EventSource.CLOSED;
    connection("disconnected", closed ? "conn.disconnected" : "conn.reconnecting");
    if (closed) setNotice("notice.disconnected");
  };
  function on(type, handler) {
    events.addEventListener(type, (event) => {
      if (stream !== events) return;
      try {
        handler(JSON.parse(event.data));
      } catch {
        // Ignore malformed SSE payloads
      }
    });
  }
  on("snapshot", (data) => {
    const firstLoad = !state.status;
    setNotice();
    state.status = data.status;
    state.plan = data.plan;
    state.swarmStatus = data.swarmStatus || null;
    state.cwd = data.cwd || "";
    state.readOnly = Boolean(data.readOnly);
    state.completedMembers = data.completedMembers || null;
    state.messages = (data.recentMessages || []).slice().sort((a, b) => a.seq - b.seq);
    state.hasMoreMessages = Boolean(data.hasMoreMessages ?? (state.messages[0]?.seq > 1));
    if (data.latestTurnDiffs && typeof data.latestTurnDiffs === "object") {
      for (const [id, diff] of Object.entries(data.latestTurnDiffs)) {
        if (diff) state.diffs.set(id, diff);
      }
    }
    if (state.readOnly) connection("connected", "conn.offline");
    renderAll();
    if (firstLoad) openGraphLink();
  });
  on("message_posted", ({ message }) => {
    if (!state.status || state.messages.some((m) => m.seq === message.seq)) return;
    const follow = state.tab === "board" && viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop < 60;
    state.messages.push(message);
    state.messages.sort((a, b) => a.seq - b.seq);
    state.status.head_seq = Math.max(state.status.head_seq, message.seq);
    renderHeader();
    markOrRender("overview", () => { renderPlan(); renderOverviewTeam(); });
    markOrRender("members", renderMembersList);
    markOrRender("board", () => board.render(message));
    markOrRender("graph", () => graph.render());
    if (follow) viewport.scrollTop = viewport.scrollHeight;
  });
  on("member_updated", ({ member }) => {
    if (!state.status) return;
    const current = memberById(member.instance_id);
    if (current) Object.assign(current, member);
    else state.status.members.push(member);
    renderHeader();
    markOrRender("overview", () => { renderPlan(); renderOverviewTeam(); });
    markOrRender("members", renderMembersList);
    board.controls();
    markOrRender("graph", () => graph.render());
    if (selectedId === member.instance_id) renderDrawer();
  });
  on("channels_updated", ({ channels }) => {
    if (!state.status || !Array.isArray(channels)) return;
    state.status.channels = channels;
    board.controls();
  });
  on("plan_updated", ({ plan, title }) => {
    state.plan = plan;
    if (state.status) state.status.title = title;
    renderHeader();
    markOrRender("overview", renderPlan);
    markOrRender("graph", () => graph.render());
  });
  on("agent_delta", ({ instanceId, turnId, delta }) => {
    const prev = state.deltas.get(instanceId);
    const text = ((prev?.turnId === turnId ? prev.text : "") + delta).slice(-16000);
    state.deltas.set(instanceId, { turnId, text });
    const m = memberById(instanceId);
    if (m?.state === "working") {
      for (const node of document.querySelectorAll(`.member-row[data-member="${CSS.escape(instanceId)}"] .snippet`)) {
        node.textContent = preview(m);
      }
    }
    if (selectedId === instanceId) renderDelta();
  });
  on("turn_diff", ({ instanceId, diff }) => {
    state.diffs.set(instanceId, diff);
    if (selectedId === instanceId) renderDrawer();
  });
}

function changeSwarm(id) {
  state.session++;
  const url = new URL(location.href);
  if (swarmId && swarmId !== id) url.hash = "";
  swarmId = id;
  if (id) url.searchParams.set("swarm", id);
  else url.searchParams.delete("swarm");
  if (!panel) history.replaceState(null, "", url);
  drawer.close();
  selectedId = null;
  state.messages = [];
  state.status = state.plan = null;
  state.swarmStatus = null;
  state.cwd = "";
  state.hasMoreMessages = false;
  state.completedMembers = null;
  state.deltas.clear();
  state.diffs.clear();
  $("departed").open = false;
  $("member-search").value = "";
  board.reset();
  graph.reset();
  setNotice(id ? "notice.loading" : "notice.noSwarm");
  renderAll();
  connect();
}

async function refresh() {
  $("refresh-btn").disabled = true;
  try {
    const { swarms } = await api("/api/swarms?all=true");
    knownSwarms = swarms;
    rebuildSwarmSelect();
    if (selector.value !== swarmId || !state.status) changeSwarm(selector.value);
    else connect();
  } catch (err) {
    setNotice("notice.loadFailed", { message: err.message });
    if (!stream) connection("disconnected", "conn.notConnected");
  } finally {
    $("refresh-btn").disabled = false;
  }
}

function openGraphLink() {
  const match = /^#graph\/(\d+)$/.exec(location.hash);
  if (!match || !state.status) return;
  selectTab("graph");
  graph.showMessage(Number(match[1]));
}
window.addEventListener("hashchange", openGraphLink);

function selectTab(name) {
  if (name === state.tab) return;
  graph.stop();
  state.tab = name;
  for (const tab of tabs) {
    const panel = $(tab.getAttribute("aria-controls"));
    const active = panel.id === name;
    tab.tabIndex = active ? 0 : -1;
    tab.setAttribute("aria-selected", String(active));
    panel.hidden = !active;
  }
  if (state.dirty[name] || name === "graph") flushActiveTab();
  else if (name === "board") board.syncInput();
  viewport.scrollTop = name === "board" ? viewport.scrollHeight : 0;
}

function openMemberDrawer(memberId) {
  if (!memberById(memberId)) return;
  graph.stop();
  selectedId = memberId;
  $("stop-feedback").textContent = "";
  $("stop").disabled = false;
  renderDrawer();
  drawer.showModal();
  drawer.scrollTop = 0;
}

tabs.forEach((tab, i) => {
  tab.onclick = () => selectTab(tab.getAttribute("aria-controls"));
  tab.onkeydown = (e) => {
    const next = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: tabs.length - 1 }[e.key];
    if (next == null) return;
    e.preventDefault();
    const target = tabs[(next + tabs.length) % tabs.length];
    target.focus();
    target.click();
  };
});
selector.onchange = () => changeSwarm(selector.value);
$("refresh-btn").onclick = refresh;
$("lang-btn").onclick = () => {
  toggleLocale();
  applyStaticTranslations();
  rebuildSwarmSelect();
  connection(connState.status, connState.key);
  if (noticeState.key) setNotice(noticeState.key, noticeState.params);
  renderAll();
};
$("member-search").oninput = renderMembersList;
document.querySelector("main").addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  const { member, mention, view, seq } = button.dataset;
  if (member && memberById(member)) {
    openMemberDrawer(member);
  } else if (mention) {
    const target = memberByName(mention);
    if (target) openMemberDrawer(target.instance_id);
  } else if (seq) {
    selectTab("board");
    board.reveal(seq);
  } else if (view) selectTab(view);
});
$("drawer-close").onclick = () => drawer.close();
drawer.onclose = () => { selectedId = null; };
drawer.onclick = (e) => { if (isDrawerBackdropClick(e, drawer)) drawer.close(); };
$("stop").onclick = async () => {
  const m = memberById(selectedId);
  if (state.readOnly || !m || m.role !== "worker" || m.state === "killed" || !await confirmStop(t("drawer.confirmStop", { name: m.name })) || memberById(selectedId) !== m) return;
  $("stop").disabled = true;
  const session = state.session;
  try {
    await api("actions", { action: "kill", ...(panel ? { instance: m.instance_id } : { name: m.name }), force: false });
    if (session === state.session && selectedId === m.instance_id) $("stop-feedback").textContent = t("drawer.stopped");
  } catch (err) {
    if (session !== state.session || selectedId !== m.instance_id) return;
    if ((err.code === "DIRTY_WORKTREE_GUARD" || err.status === 409) && await confirmStop(t("drawer.confirmForceStop", { name: m.name, message: err.message })) && session === state.session && selectedId === m.instance_id) {
      try {
        await api("actions", { action: "kill", ...(panel ? { instance: m.instance_id } : { name: m.name }), force: true });
        if (session === state.session && selectedId === m.instance_id) $("stop-feedback").textContent = t("drawer.forceStopped");
        return;
      } catch (forceErr) {
        if (session === state.session && selectedId === m.instance_id) {
          $("stop-feedback").textContent = t("drawer.forceStopFailed", { message: forceErr.message });
          $("stop").disabled = false;
        }
        return;
      }
    }
    $("stop-feedback").textContent = t("drawer.stopFailed", { message: err.message });
    $("stop").disabled = false;
  }
};
applyStaticTranslations();
void refresh();
