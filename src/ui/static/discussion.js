import { $, addressedMessage, avatar, escape, icon, kinds, richText, timestamp } from "./board.js";
import { formatKind, t } from "./i18n.js";

function toggle(button, open = button.getAttribute("aria-expanded") !== "true") {
  $(button.getAttribute("aria-controls")).hidden = !open;
  button.setAttribute("aria-expanded", String(open));
}

export function renderArtifact(item, pathFor) {
  const label = escape(item.path || item.commit || item.summary || item.kind);
  if (/\.(png|jpe?g|webp|gif|svg)$/i.test(item.path || "")) {
    const url = pathFor("frame", { path: item.path });
    if (url == null) return `<button type="button"><img data-frame="${label}" alt="${label}"></button>`;
    const src = escape(url);
    return `<a href="${src}" target="_blank" rel="noopener"><img src="${src}" alt="${label}" loading="lazy"></a>`;
  }
  const kindTag = item.kind ? `<span class="artifact-kind">${escape(item.kind)}</span>` : "";
  const stats =
    item.additions != null || item.deletions != null
      ? `<span class="artifact-diff">${item.additions != null ? `<span class="diff-add">+${Number(item.additions)}</span>` : ""}${item.additions != null && item.deletions != null ? " " : ""}${item.deletions != null ? `<span class="diff-del">-${Number(item.deletions)}</span>` : ""}</span>`
      : "";
  const summary =
    item.summary && item.summary !== (item.path || item.commit)
      ? `<span class="artifact-summary">${escape(item.summary)}</span>`
      : "";
  return `<span class="artifact-chip">${kindTag}<code>${label}</code>${stats}${summary}</span>`;
}

function artifacts(message, pathFor) {
  if (!message.artifacts?.length) return "";
  return `<div class="artifacts">${message.artifacts.map((item) => renderArtifact(item, pathFor)).join("")}</div>`;
}

export function discussion(state, api, pathFor, onOlderLoaded) {
  const viewport = $("current-team") ?? document.documentElement;
  const feed = $("message-feed"), search = $("search-filter"), channel = $("channel-filter"), kind = $("kind-filter");
  const composer = $("composer-form"), input = $("composer-text"), feedback = $("composer-feedback");
  const olderBar = $("older-bar"), loadOlderBtn = $("load-older"), olderStatus = $("older-status");
  const expanded = new Map();
  const loading = new Set();
  const errors = new Map();
  let sending = false;
  let loadingOlder = false;
  let searchTimer = null;

  function refreshKindOptions() {
    const selected = kind.value || "*";
    kind.replaceChildren(new Option(t("board.allTypes"), "*"));
    for (const value of Object.keys(kinds)) {
      const label = formatKind(value);
      kind.add(new Option(label.toLowerCase() === value ? label : `${label} · ${value}`, value, false, selected === value));
    }
  }
  refreshKindOptions();

  function controls() {
    refreshKindOptions();
    const sendTo = $("composer-channel");
    const oldFilter = channel.value, oldTarget = sendTo.value;
    channel.replaceChildren(new Option(t("board.allChannels"), "*"));
    sendTo.replaceChildren();
    for (const ch of state.status?.channels || []) {
      const option = new Option(`#${ch.name} · ${ch.archived ? t("board.channelArchived") : ch.subscriber_count}`, ch.name);
      option.title = ch.topic;
      option.selected = oldFilter === ch.name;
      channel.add(option);
      if (!ch.archived) sendTo.add(new Option(`#${ch.name}`, ch.name, false, ch.name === (oldTarget || "main")));
    }
    if (!sendTo.length) sendTo.add(new Option("#main", "main"));
    const names = (state.status?.members || []).filter((m) => m.state !== "killed").map((m) => m.name);
    $("mention-chips").innerHTML = [...names, "all"].map((n) => `<button type="button">@${escape(n)}</button>`).join("");
    syncInput();
  }

  function article(m) {
    const full = expanded.has(m.seq);
    const { recipients, text } = addressedMessage(m, expanded.get(m.seq));
    const author = state.status?.members.find((member) => member.instance_id === m.instance_id);
    const target = recipients.length ? `<span class="targets">${icon("arrow-right")} ${escape(recipients.join(" "))}</span>` : "";
    const meta = [m.channel !== "main" && `#${m.channel}`, m.kind !== "message" && formatKind(m.kind),
      m.delivery !== "queue" && m.delivery].filter(Boolean).join(" · ");
    const brief = m.kind === "brief";
    const long = !brief && (text.length > 650 || text.split("\n").length > 7);
    const label = loading.has(m.seq)
      ? t("board.loading")
      : full
        ? t("board.collapse")
        : brief
          ? (m.brief_char_count ? t("board.expandBriefChars", { count: m.brief_char_count }) : t("board.expandBrief"))
          : t("board.expandFull");
    const errText = errors.get(m.seq);
    return `<article id="msg-${m.seq}" data-kind="${escape(m.kind)}" tabindex="-1">
      ${avatar(m.agent)}<div class="row-content"><div class="row-head">
        ${author ? `<button data-member="${escape(author.instance_id)}"><b>@${escape(m.agent)}</b></button>` : `<b>@${escape(m.agent)}</b>`}
        ${target}${meta ? `<small>${escape(meta)}</small>` : ""}<time class="meta">${timestamp(m)}</time></div>
        <div class="message-body${long && !full ? " clipped" : ""}">${richText(text, true)}</div>
        ${long || brief ? `<button class="expand" data-expand="${m.seq}" aria-expanded="${full}">${escape(label)}</button>` : ""}
        ${errText ? `<p class="inline-error" role="status">${escape(errText)}</p>` : ""}
        ${artifacts(m, pathFor)}</div></article>`;
  }

  function syncOlderBar() {
    const hasMore = Boolean(state.status && (state.hasMoreMessages || state.messages[0]?.seq > 1));
    olderBar.hidden = !hasMore;
    loadOlderBtn.disabled = loadingOlder || !hasMore;
    loadOlderBtn.textContent = loadingOlder ? t("board.loadingOlder") : t("board.loadOlder");
  }

  function render(incoming) {
    const q = search.value.trim().toLowerCase();
    const filtered = channel.value !== "*" || kind.value !== "*";
    $("filter-btn").classList.toggle("active", filtered);
    const matches = (m) => {
      if (channel.value !== "*" && m.channel !== channel.value) return false;
      if (kind.value !== "*" && m.kind !== kind.value) return false;
      if (!q) return true;
      const targets = (m.target_ids || []).map((id) => `@${id}`).join(" ");
      return `#${m.seq} @${m.agent} #${m.channel} ${m.kind} ${kinds[m.kind] || ""} ${formatKind(m.kind)} ${targets} ${expanded.get(m.seq) ?? m.text}`.toLowerCase().includes(q);
    };
    if (incoming && incoming === state.messages.at(-1)) {
      if (matches(incoming)) {
        feed.querySelector(".empty")?.remove();
        feed.insertAdjacentHTML("beforeend", article(incoming));
      }
    } else {
      const visible = state.messages.filter(matches);
      feed.innerHTML = visible.length ? visible.map(article).join("") : `<p class="empty">${escape(q || filtered ? t("board.noMatch") : t("board.empty"))}</p>`;
    }
    const partial = state.hasMoreMessages || state.messages[0]?.seq > 1;
    $("feed-note").textContent = [partial && t("board.loadedRecent", { count: state.messages.length }), (filtered || q) && t("board.matchedCount", { count: feed.getElementsByTagName("article").length })].filter(Boolean).join(" · ");
    syncOlderBar();
  }

  function clearFilters() {
    clearTimeout(searchTimer);
    searchTimer = null;
    channel.value = kind.value = "*";
    search.value = "";
  }

  function reveal(seq) {
    clearFilters();
    render();
    const message = $(`msg-${seq}`);
    if (message) {
      message.focus({ preventScroll: true });
      message.scrollIntoView({ block: "center" });
    } else if (state.hasMoreMessages || state.messages[0]?.seq > 1) {
      olderStatus.textContent = t("board.seqNotLoaded", { seq });
    }
  }

  $("filter-btn").onclick = (e) => toggle(e.currentTarget);
  $("clear-filter").onclick = () => { clearFilters(); render(); };
  channel.onchange = kind.onchange = () => render();
  search.oninput = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTimer = null;
      render();
    }, 120);
  };
  loadOlderBtn.onclick = async () => {
    const firstSeq = state.messages[0]?.seq;
    if (loadingOlder || !firstSeq || firstSeq <= 1 || !state.status) return;
    const session = state.session;
    loadingOlder = true;
    olderStatus.textContent = "";
    syncOlderBar();
    const prevHeight = viewport.scrollHeight;
    const prevY = viewport.scrollTop;
    try {
      const result = await api(`messages?before=${firstSeq}&limit=100`);
      if (session !== state.session) return;
      const incoming = Array.isArray(result.messages) ? result.messages : [];
      const seen = new Set(state.messages.map((m) => m.seq));
      const added = incoming.filter((m) => !seen.has(m.seq));
      if (added.length) {
        state.messages = [...added, ...state.messages].sort((a, b) => a.seq - b.seq);
      }
      state.hasMoreMessages = Boolean(result.hasMore) && (state.messages[0]?.seq ?? 1) > 1;
      render();
      const delta = viewport.scrollHeight - prevHeight;
      if (delta > 0 && state.tab === "board") viewport.scrollTop = prevY + delta;
      onOlderLoaded?.();
    } catch (err) {
      if (session === state.session) olderStatus.textContent = t("board.loadOlderFailed", { message: err.message });
    } finally {
      if (session === state.session) {
        loadingOlder = false;
        syncOlderBar();
      }
    }
  };
  feed.onclick = async (event) => {
    const button = event.target.closest("[data-expand]");
    if (!button) return;
    const seq = Number(button.dataset.expand);
    const message = state.messages.find((m) => m.seq === seq);
    if (!message) return;
    const session = state.session;
    if (loading.has(seq)) return;
    errors.delete(seq);
    if (expanded.has(seq)) expanded.delete(seq);
    else if (message.kind !== "brief") expanded.set(seq, message.text);
    else {
      loading.add(seq);
      button.textContent = t("board.loading");
      try {
        const { fullText } = await api(`briefs/${seq}`);
        if (session !== state.session) return;
        expanded.set(seq, fullText);
      } catch (err) {
        if (session === state.session) errors.set(seq, t("board.loadBriefFailed", { message: err.message }));
      } finally {
        if (session === state.session) loading.delete(seq);
      }
    }
    if (session !== state.session) return;
    const old = $(`msg-${seq}`);
    if (old) {
      old.outerHTML = article(message);
      $(`msg-${seq}`)?.querySelector("[data-expand]")?.focus({ preventScroll: true });
    }
  };

  function isReadOnly() {
    return Boolean(state.readOnly || (state.swarmStatus && state.swarmStatus !== "ACTIVE"));
  }

  function syncInput() {
    const readOnly = isReadOnly();
    composer.classList.toggle("readonly", readOnly);
    input.disabled = readOnly;
    $("mention-btn").disabled = readOnly || !state.status;
    $("composer-channel").disabled = readOnly || !state.status;
    $("composer-delivery").disabled = readOnly || !state.status;
    input.placeholder = readOnly
      ? state.readOnly ? t("composer.readonlyOffline") : t("composer.readonlyEnded")
      : t("composer.placeholder");
    $("composer-submit").disabled = readOnly || !state.status || sending || !input.value.trim();
    input.style.height = "auto";
    if (input.scrollHeight) input.style.height = `${input.scrollHeight}px`;
  }
  input.oninput = () => { feedback.textContent = ""; syncInput(); };
  input.onkeydown = (e) => {
    if (!e.isComposing && (e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      $("composer-submit").click();
    }
  };
  $("mention-btn").onclick = (e) => toggle(e.currentTarget);
  $("mention-chips").onclick = (ev) => {
    const button = ev.target.closest("button");
    if (!button) return;
    const space = /\S$/.test(input.value.slice(0, input.selectionStart)) ? " " : "";
    input.setRangeText(`${space}${button.textContent} `, input.selectionStart, input.selectionEnd, "end");
    toggle($("mention-btn"), false);
    syncInput();
    input.focus();
  };
  // The MCP App sandbox may not grant allow-forms.
  const submit = $("composer-submit");
  const send = async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text || !state.status || sending || isReadOnly()) return;
    const session = state.session;
    sending = true;
    syncInput();
    feedback.textContent = t("composer.sending");
    try {
      const result = await api("messages", { text, channel: $("composer-channel").value, delivery: $("composer-delivery").value });
      if (session !== state.session) return;
      if (input.value.trim() === text) input.value = "";
      feedback.textContent = t("composer.sent", {
        seq: result.seq,
        woken: result.woken_targets?.length || 0,
        steered: result.steered_targets?.length || 0,
        interrupted: result.interrupted_targets?.length || 0
      });
      if (state.tab === "board") viewport.scrollTop = viewport.scrollHeight;
    } catch (err) {
      if (session === state.session) feedback.textContent = t("composer.sendFailed", { message: err.message });
    } finally {
      if (session === state.session) { sending = false; syncInput(); }
    }
  };

  composer.onsubmit = send;
  if (document.documentElement.hasAttribute("data-panel")) {
    submit.type = "button";
    submit.onclick = send;
  }

  function reset() {
    expanded.clear();
    loading.clear();
    errors.clear();
    clearFilters();
    composer.reset();
    $("composer-channel").replaceChildren();
    toggle($("mention-btn"), false);
    toggle($("filter-btn"), false);
    feedback.textContent = "";
    olderStatus.textContent = "";
    olderBar.hidden = true;
    loadingOlder = false;
    sending = false;
  }
  return { render, controls, reveal, reset, syncInput };
}
