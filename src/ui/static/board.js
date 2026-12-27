import { formatDateTime, formatElapsedLocalized, formatState, t } from "./i18n.js";

export const $ = (id) => document.getElementById(id);
export const escape = (value) => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
export const icon = (name) => `<svg aria-hidden="true"><use href="/static/icons.svg#${name}"/></svg>`;
export const states = { working: "工作中", waiting: "等待中", stopped: "已停止", killed: "已退出" };
export const kinds = {
  message: "消息", brief: "任务说明", contract: "约定", decision: "决策", discovery: "发现",
  question: "问题", review: "评审", done: "完成", blocker: "阻塞", control: "控制"
};

export function isDrawerBackdropClick(event, drawerEl) {
  if (!event || !drawerEl || event.target !== drawerEl || event.detail === 0) return false;
  return event.clientX < drawerEl.getBoundingClientRect().left;
}

export function formatElapsed(ms) {
  return formatElapsedLocalized(ms);
}

export function avatar(name) {
  const hash = Array.from(name).reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 0);
  const tone = name === "coordinator" ? "lead" : name === "user" ? "user" : hash % 6;
  return `<span class="avatar" data-tone="${tone}" aria-hidden="true"><img src="/static/bee.png" alt=""></span>`;
}

export function messageText(message) {
  return message.kind === "brief" ? message.text.replace(/^\[brief -> @[^\n]*? for full brief\]\s*/, "") : message.text;
}

export function addressedMessage(message, body = messageText(message)) {
  const recipients = (message.target_ids || []).map((id) => `@${id.split("#")[0]}`);
  const prefix = body.match(/^(?:@[\w-]+\s+)+/)?.[0];
  const text = prefix && prefix.trim().split(/\s+/).every((name) => recipients.includes(name))
    ? body.slice(prefix.length) : body;
  return { recipients, text };
}

// Tokenize first so formatting can never change attributes or markup produced by an earlier pass.
export function richText(text, interactive = false) {
  const input = String(text ?? "");
  const tokens = /```([\s\S]*?)```|`([^`\n]+)`|\*\*([^*\n]+)\*\*|(?<![\w./-])(@#?[\w-]+|#[1-9]\d*\b)/g;
  let result = "", offset = 0;
  for (const m of input.matchAll(tokens)) {
    result += escape(input.slice(offset, m.index));
    if (m[1] != null) result += `<pre>${escape(m[1].trim())}</pre>`;
    else if (m[2]) result += `<code>${escape(m[2])}</code>`;
    else if (m[3]) result += `<strong>${escape(m[3])}</strong>`;
    else {
      const token = m[4];
      if (interactive && /^#[1-9]\d*$/.test(token)) {
        const seq = token.slice(1);
        result += `<button type="button" class="reference ref-link" data-seq="${seq}">${escape(token)}</button>`;
      } else if (interactive && /^@[\w-]+$/.test(token) && token !== "@all") {
        const name = token.slice(1);
        result += `<button type="button" class="reference ref-link" data-mention="${escape(name)}">${escape(token)}</button>`;
      } else {
        result += `<span class="reference">${escape(token)}</span>`;
      }
    }
    offset = m.index + m[0].length;
  }
  return result + escape(input.slice(offset));
}

export function timestamp(message) {
  const ms = Date.parse(message.time);
  return `#${message.seq}${Number.isFinite(ms) ? ` · ${formatDateTime(ms)}` : ""}`;
}

export function reports(messages, completedMembers = null, members = []) {
  const done = new Map();
  const resetAfter = new Map();
  for (const msg of messages) {
    if (msg.kind === "done") done.set(msg.instance_id, msg.seq);
    if (msg.kind === "blocker") {
      done.delete(msg.instance_id);
      resetAfter.set(msg.instance_id, Math.max(resetAfter.get(msg.instance_id) ?? 0, msg.seq ?? 0));
    }
    if (msg.kind === "brief") {
      for (const id of msg.target_ids || []) {
        done.delete(id);
        resetAfter.set(id, Math.max(resetAfter.get(id) ?? 0, msg.seq ?? 0));
      }
    }
  }
  if (completedMembers && typeof completedMembers === "object") {
    for (const member of members) {
      if (done.has(member.instance_id)) continue;
      const byInst = Object.hasOwn(completedMembers, member.instance_id) ? completedMembers[member.instance_id] : undefined;
      const byName = Object.hasOwn(completedMembers, member.name) ? completedMembers[member.name] : undefined;
      const seq = byInst ?? byName;
      if (typeof seq !== "number" || !Number.isFinite(seq)) continue;
      if (member.joined_after_seq != null && seq <= member.joined_after_seq) continue;
      if (member.left_after_seq != null && seq > member.left_after_seq) continue;
      if ((resetAfter.get(member.instance_id) ?? 0) >= seq) continue;
      done.set(member.instance_id, seq);
    }
  }
  return done;
}

// Plans have no assignment or completion field. Only match exact task keys; never assign by position.
export function planView(plan, members, messages, completedMembers = null) {
  const byKey = new Map();
  for (const member of members) {
    byKey.set(member.instance_id, member);
    if ((byKey.get(member.name)?.generation ?? -1) < member.generation) byKey.set(member.name, member);
  }
  const done = reports(messages, completedMembers, members);
  const tasks = new Map();
  function task(key) {
    if (!tasks.has(key)) {
      const member = byKey.get(key.replace(/^@/, ""));
      const title = Object.hasOwn(plan.tasks || {}, key) ? plan.tasks[key] : key;
      tasks.set(key, { key, title, member, seq: done.get(member?.instance_id) });
    }
    return tasks.get(key);
  }
  const groups = (plan.threads || []).map((thread) => ({
    id: thread.id, title: thread.title, goal: thread.goal, tasks: [...new Set(thread.tasks)].map(task)
  }));
  const other = Object.keys(plan.tasks || {}).filter((key) => !tasks.has(key)).map(task);
  if (other.length && groups.length) groups.push({ id: "__other__", title: t("plan.other"), tasks: other });
  return { groups, tasks: [...tasks.values()] };
}

function taskList(tasks) {
  return `<ul>${tasks.map(({ title, key, member, seq }) => `<li>
    ${icon(seq ? "circle-check" : member ? "circle" : "circle-dashed")}
    <span>${escape(title)}${key !== title && !member ? ` <small>${escape(key)}</small>` : ""}</span>
    ${member ? `<button data-member="${escape(member.instance_id)}">@${escape(member.name)}</button>` : ""}
    ${seq ? `<button data-seq="${seq}" title="${escape(t("plan.viewDoneTitle"))}">#${seq}</button>` : ""}
  </li>`).join("")}</ul>`;
}

function taskSummary(tasks, compact) {
  const total = tasks.length;
  const done = tasks.filter((t) => t.seq).length;
  if (!total) return "";
  if (!tasks.some((t) => t.member)) return `<span>${escape(t("plan.taskCount", { total }))}</span>`;
  if (compact) return `<progress max="${total}" value="${done}"></progress>${done}/${total}`;
  return `<span class="completion" data-complete="${done === total}">${icon(done === total ? "check" : "circle-dashed")}</span>
    <span>${t("plan.doneSummary", { done, total })}</span>`;
}

export function planHtml(plan, members, messages, completedMembers = null) {
  if (!plan?.goal) return "";
  const { tasks, groups } = planView(plan, members, messages, completedMembers);
  const sourceNote = completedMembers ? t("plan.sourceFull") : t("plan.sourceLoaded");
  return `<section class="goal"><span>${escape(t("plan.goalLabel"))}</span><h2>${escape(plan.goal.title)}</h2>
    ${plan.goal.line ? `<p>${escape(plan.goal.line)}</p>` : ""}</section>
    ${tasks.length ? `<details class="task-summary" data-details-key="summary"><summary>${taskSummary(tasks, false)}${icon("chevron-down")}</summary>
      ${tasks.some((t) => t.member) ? `<p class="source">${escape(sourceNote)}</p>` : ""}
      ${taskList(tasks)}</details>` : ""}
    ${groups.length ? `<h2>${escape(t("plan.workstreams"))}</h2>` : ""}
    ${groups.map((group) => {
      const complete = group.tasks.length && group.tasks.every((t) => t.seq);
      const active = group.tasks.some((t) => t.member?.state === "working");
      const detailsKey = `thread:${group.id || group.title}`;
      const body = `<span class="line-dot" data-state="${complete ? "done" : active ? "working" : "idle"}"></span>
        <span class="line-info"><b>${escape(group.title)}</b>${complete ? `<small>${escape(t("plan.worklineDone"))}</small>` : active ? `<small>${escape(t("plan.worklineWorking"))}</small>` : ""}
          ${group.goal ? `<span>${escape(group.goal)}</span>` : ""}</span>`;
      return group.tasks.length ? `<details class="workline" data-details-key="${escape(detailsKey)}"><summary>${body}
        <span class="progress">${taskSummary(group.tasks, true)}</span>${icon("chevron-right")}</summary>${taskList(group.tasks)}</details>`
        : `<div class="workline">${body}</div>`;
    }).join("")}`;
}

export function speedLabel(m) {
  if (!m.speed) return "";
  return m.speed_multiplier > 1 ? m.speed + " (" + m.speed_multiplier + "×)" : m.speed;
}

export function memberRow(m, latest, preview, compact = false) {
  const coord = m.role === "coordinator";
  const name = compact && coord ? escape(t("role.coordinator")) : `@${escape(m.name)}`;
  const status = `<span class="status" data-state="${escape(m.state)}">${escape(formatState(m.state))}</span>`;
  const seq = latest?.seq ?? m.last_post_seq;
  return `<button class="member-row" data-member="${escape(m.instance_id)}">
    ${avatar(m.name)}<span class="row-content"><span class="row-head"><b>${name}</b>
      ${!compact && coord ? `<small>${escape(t("role.coordinator"))}</small>` : ""}${status}
      ${compact ? "" : `<small class="meta">${[m.model, m.effort, speedLabel(m)].filter(Boolean).map(escape).join(" · ")}${seq ? ` · #${seq}` : ""}</small>`}
    </span><span class="snippet">${escape(preview || (latest && messageText(latest)) || m.last_error_message || m.last_error_code || m.model || t("members.noMessages"))}</span></span>
    ${compact ? icon("chevron-right") : ""}</button>`;
}
