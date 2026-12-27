const STORAGE_KEY = "codex-swarm-lang";

const MESSAGES = {
  en: {
    "lang.toggle": "中文",
    "lang.switchTitle": "Switch to Simplified Chinese",
    "head.switchSwarm": "Switch Swarm",
    "head.refresh": "Refresh board",
    "nav.aria": "Swarm views",
    "nav.overview": "Overview",
    "nav.board": "Board",
    "nav.members": "Members",
    "nav.graph": "Graph",
    "notice.loading": "Loading board…",
    "notice.noSwarm": "No swarms available.",
    "notice.loadFailed": "Failed to load board: {message}",
    "notice.disconnected": "Connection closed. Please refresh the board.",
    "conn.connecting": "Connecting",
    "conn.live": "Live",
    "conn.offline": "Offline",
    "conn.disconnected": "Disconnected",
    "conn.reconnecting": "Reconnecting",
    "conn.notConnected": "Not connected",
    "badge.readonly": "Offline Read-Only",
    "badge.readonlyCompleted": "Offline Read-Only · Completed",
    "badge.completed": "Completed",
    "badge.archived": "Archived",
    "swarm.status.ACTIVE": "Active",
    "swarm.status.COMPLETED": "Completed",
    "swarm.status.ARCHIVED": "Archived",
    "state.working": "Working",
    "state.waiting": "Waiting",
    "state.stopped": "Stopped",
    "state.killed": "Exited",
    "kind.message": "Message",
    "kind.brief": "Brief",
    "kind.contract": "Contract",
    "kind.decision": "Decision",
    "kind.discovery": "Discovery",
    "kind.question": "Question",
    "kind.review": "Review",
    "kind.done": "Done",
    "kind.blocker": "Blocker",
    "kind.control": "Control",
    "plan.goalLabel": "Goal",
    "plan.workstreams": "Workstreams",
    "plan.other": "Other",
    "plan.taskCount": "{total} tasks",
    "plan.doneSummary": "<b>{done} / {total}</b> tasks with completion reports",
    "plan.viewDoneTitle": "View completion report",
    "plan.sourceFull": "Counted from completion reports posted by matching members in full history.",
    "plan.sourceLoaded": "Counted from completion reports posted by matching members in loaded messages.",
    "plan.worklineDone": "Completed",
    "plan.worklineWorking": "In progress",
    "team.heading": "Team",
    "team.workingCount": "{count} working",
    "team.allMembers": "All members",
    "team.empty": "No active members",
    "overview.recentActivity": "Recent Activity",
    "overview.allMessages": "All messages",
    "role.coordinator": "Coordinator",
    "role.worker": "Worker",
    "role.searchAliases.coordinator": "coordinator lead",
    "role.searchAliases.worker": "worker member",
    "members.searchPlaceholder": "Search members",
    "members.searchAria": "Search members",
    "members.empty": "No members yet",
    "members.noMatch": "No matching members",
    "members.departed": "Exited",
    "members.noMessages": "No messages yet",
    "board.searchPlaceholder": "Search messages, @member, or #seq",
    "board.searchAria": "Search board",
    "board.filterTitle": "Filter messages",
    "board.channelAria": "Channel",
    "board.kindAria": "Message kind",
    "board.resetFilters": "Reset",
    "board.allTypes": "All kinds",
    "board.allChannels": "All channels",
    "board.channelArchived": "archived",
    "board.loadOlder": "Load older messages",
    "board.loadingOlder": "Loading older messages…",
    "board.feedAria": "Discussion messages",
    "board.empty": "No messages yet",
    "board.noMatch": "No matching messages",
    "board.loadedRecent": "Loaded latest {count}",
    "board.matchedCount": "{count} matched",
    "board.loading": "Loading…",
    "board.collapse": "Collapse",
    "board.expandBrief": "Expand brief",
    "board.expandBriefChars": "Expand brief · {count} chars",
    "board.expandFull": "Show full message",
    "board.seqNotLoaded": "#{seq} is not loaded yet. Click \"Load older messages\" to view.",
    "board.loadOlderFailed": "Load failed: {message}",
    "board.loadBriefFailed": "Failed to load brief: {message}",
    "composer.placeholder": "Send a message…",
    "composer.readonlyOffline": "Offline read-only mode; messaging disabled",
    "composer.readonlyEnded": "Swarm ended; messaging disabled",
    "composer.aria": "Message content",
    "composer.mentionTitle": "Mention member",
    "composer.channelAria": "Target channel",
    "composer.deliveryAria": "Delivery mode",
    "composer.delivery.queue": "Queue",
    "composer.delivery.steer": "Steer",
    "composer.delivery.interrupt": "Interrupt & redirect",
    "composer.sendTitle": "Send message",
    "composer.sending": "Sending…",
    "composer.sent": "Sent #{seq} · woken {woken} · steered {steered} · interrupted {interrupted}",
    "composer.sendFailed": "Send failed: {message}",
    "graph.first": "Jump to start",
    "graph.prev": "Previous",
    "graph.play": "Play",
    "graph.pause": "Pause",
    "graph.next": "Next",
    "graph.timelineAria": "Message timeline",
    "graph.latest": "Latest",
    "graph.latestTitle": "Jump to latest message",
    "graph.modeGroupAria": "Graph mode",
    "graph.hiveMode": "Hive",
    "graph.mentionsMode": "Mentions",
    "graph.speedAria": "Playback speed",
    "graph.conversationTitle": "Swarm Conversation",
    "graph.viewInBoardTitle": "View this message in Board",
    "graph.earlierTurns": "Earlier Turns",
    "graph.jumpToSeqTitle": "Jump to #{seq}",
    "graph.etAl": "{preview} +{rest} more",
    "graph.sender": "Sender",
    "graph.recipient": "Recipient",
    "graph.reportedDone": "Completed",
    "graph.mentionCountTitle": "{from} -> {to} · {count}x",
    "graph.mentionGraphAria": "Mentions and hierarchy graph",
    "graph.legendMentions": "Mentions",
    "graph.legendHierarchy": "Hierarchy",
    "graph.now": "Active",
    "graph.then": "At frame",
    "graph.memberCount": "{label} {count} members",
    "graph.recentPrefix": "Latest ",
    "graph.eventCount": "{prefix}{count} events",
    "graph.durationHours": "{hours}h {minutes}m",
    "graph.durationMinutes": "{minutes}m",
    "graph.empty": "No members yet",
    "drawer.close": "Close",
    "drawer.liveOutput": "Live Output",
    "drawer.noDelta": "No output in current turn",
    "drawer.recentDiff": "Recent Changes",
    "drawer.noDiff": "No changes yet",
    "drawer.stop": "Stop Member",
    "drawer.meta.model": "Model",
    "drawer.meta.performance": "Effort · Speed",
    "drawer.meta.receipt": "Host settings",
    "drawer.settings.verified": "Thread settings verified",
    "drawer.settings.applied": "Update accepted for this turn",
    "drawer.settings.unverified": "Requested, not verified",
    "drawer.meta.workspace": "Workspace",
    "drawer.meta.branch": "Branch",
    "drawer.meta.ownedPaths": "Owned Paths",
    "drawer.meta.ownedPathsNone": "Unspecified",
    "drawer.meta.sandbox": "Sandbox",
    "drawer.meta.channels": "Channels",
    "drawer.meta.skills": "Skills",
    "drawer.meta.wakeMode": "Wake Mode",
    "drawer.meta.read": "Last Read",
    "drawer.meta.delivered": "Delivered",
    "drawer.meta.lastPost": "Last Post",
    "drawer.meta.lastPostNone": "None",
    "drawer.meta.elapsed": "Turn Elapsed",
    "drawer.meta.compaction": "Compactions",
    "drawer.meta.compactionCount": "{count}",
    "drawer.meta.thread": "Thread",
    "drawer.meta.parent": "Parent",
    "drawer.meta.error": "Error",
    "drawer.confirmStop": "Stop @{name} and its descendant members?",
    "drawer.confirmForceStop": "@{name} has uncommitted changes ({message}). Force stop and archive changes?",
    "drawer.stopped": "Stopped",
    "drawer.forceStopped": "Force stopped",
    "drawer.stopFailed": "Stop failed: {message}",
    "drawer.forceStopFailed": "Force stop failed: {message}"
  },
  "zh-CN": {
    "lang.toggle": "EN",
    "lang.switchTitle": "切换到英文界面",
    "head.switchSwarm": "切换 Swarm",
    "head.refresh": "刷新看板",
    "nav.aria": "Swarm 视图",
    "nav.overview": "概览",
    "nav.board": "讨论板",
    "nav.members": "成员",
    "nav.graph": "关系图",
    "notice.loading": "正在加载看板…",
    "notice.noSwarm": "暂无 Swarm",
    "notice.loadFailed": "看板加载失败：{message}",
    "notice.disconnected": "连接已断开，请刷新看板。",
    "conn.connecting": "连接中",
    "conn.live": "实时",
    "conn.offline": "离线",
    "conn.disconnected": "已断开",
    "conn.reconnecting": "重连中",
    "conn.notConnected": "未连接",
    "badge.readonly": "离线只读",
    "badge.readonlyCompleted": "离线只读 · 已完成",
    "badge.completed": "已完成",
    "badge.archived": "已归档",
    "swarm.status.ACTIVE": "活跃",
    "swarm.status.COMPLETED": "已完成",
    "swarm.status.ARCHIVED": "已归档",
    "state.working": "工作中",
    "state.waiting": "等待中",
    "state.stopped": "已停止",
    "state.killed": "已退出",
    "kind.message": "消息",
    "kind.brief": "任务说明",
    "kind.contract": "约定",
    "kind.decision": "决策",
    "kind.discovery": "发现",
    "kind.question": "问题",
    "kind.review": "评审",
    "kind.done": "完成",
    "kind.blocker": "阻塞",
    "kind.control": "控制",
    "plan.goalLabel": "目标",
    "plan.workstreams": "工作线",
    "plan.other": "其他",
    "plan.taskCount": "{total} 项任务",
    "plan.doneSummary": "<b>{done} / {total}</b> 项任务有完成报告",
    "plan.viewDoneTitle": "查看完成报告",
    "plan.sourceFull": "按全量历史中与任务同名的成员提交的完成报告统计。",
    "plan.sourceLoaded": "按已加载消息中与任务同名的成员提交的完成报告统计。",
    "plan.worklineDone": "已报告完成",
    "plan.worklineWorking": "进行中",
    "team.heading": "团队",
    "team.workingCount": "{count} 人工作中",
    "team.allMembers": "全部成员",
    "team.empty": "暂无活跃成员",
    "overview.recentActivity": "最近动态",
    "overview.allMessages": "全部消息",
    "role.coordinator": "协调者",
    "role.worker": "工作成员",
    "role.searchAliases.coordinator": "协调者 coordinator",
    "role.searchAliases.worker": "成员 worker",
    "members.searchPlaceholder": "搜索成员",
    "members.searchAria": "搜索成员",
    "members.empty": "暂无成员",
    "members.noMatch": "没有匹配的成员",
    "members.departed": "已退出",
    "members.noMessages": "暂无消息",
    "board.searchPlaceholder": "搜索消息、@成员或 #序号",
    "board.searchAria": "搜索讨论板",
    "board.filterTitle": "筛选消息",
    "board.channelAria": "频道",
    "board.kindAria": "消息类型",
    "board.resetFilters": "重置",
    "board.allTypes": "所有类型",
    "board.allChannels": "所有频道",
    "board.channelArchived": "已归档",
    "board.loadOlder": "加载更早消息",
    "board.loadingOlder": "正在加载更早消息…",
    "board.feedAria": "讨论消息",
    "board.empty": "暂无消息",
    "board.noMatch": "没有匹配的消息",
    "board.loadedRecent": "已加载最近 {count} 条",
    "board.matchedCount": "匹配 {count} 条",
    "board.loading": "加载中…",
    "board.collapse": "收起",
    "board.expandBrief": "展开任务说明",
    "board.expandBriefChars": "展开任务说明 · {count} 字符",
    "board.expandFull": "展开全文",
    "board.seqNotLoaded": "#{seq} 尚未加载，点击“加载更早消息”以查看。",
    "board.loadOlderFailed": "加载失败：{message}",
    "board.loadBriefFailed": "加载任务说明失败：{message}",
    "composer.placeholder": "发送消息…",
    "composer.readonlyOffline": "离线只读模式，不可发送消息",
    "composer.readonlyEnded": "当前 Swarm 已结束，不可发送消息",
    "composer.aria": "消息内容",
    "composer.mentionTitle": "提及成员",
    "composer.channelAria": "发送频道",
    "composer.deliveryAria": "投递方式",
    "composer.delivery.queue": "排队",
    "composer.delivery.steer": "实时引导",
    "composer.delivery.interrupt": "中断并重定向",
    "composer.sendTitle": "发送消息",
    "composer.sending": "发送中…",
    "composer.sent": "已发送 #{seq} · 唤醒 {woken} · 引导 {steered} · 中断 {interrupted}",
    "composer.sendFailed": "发送失败：{message}",
    "graph.first": "回到开头",
    "graph.prev": "上一条",
    "graph.play": "播放",
    "graph.pause": "暂停",
    "graph.next": "下一条",
    "graph.timelineAria": "消息时间线",
    "graph.latest": "最新",
    "graph.latestTitle": "回到最新消息",
    "graph.modeGroupAria": "关系图类型",
    "graph.hiveMode": "蜂巢图",
    "graph.mentionsMode": "提及图",
    "graph.speedAria": "回放速度",
    "graph.conversationTitle": "蜂群对话",
    "graph.viewInBoardTitle": "在讨论板中查看这条消息",
    "graph.earlierTurns": "之前的对话",
    "graph.jumpToSeqTitle": "回到第 {seq} 条消息",
    "graph.etAl": "{preview} 等 {rest} 人",
    "graph.sender": "发送者",
    "graph.recipient": "接收者",
    "graph.reportedDone": "已报告完成",
    "graph.mentionCountTitle": "{from} → {to} · {count} 次",
    "graph.mentionGraphAria": "提及和上下级关系",
    "graph.legendMentions": "提及次数",
    "graph.legendHierarchy": "上下级关系",
    "graph.now": "当前",
    "graph.then": "当时",
    "graph.memberCount": "{label} {count} 人",
    "graph.recentPrefix": "最近 ",
    "graph.eventCount": "{prefix}{count} 条动态",
    "graph.durationHours": "{hours} 小时 {minutes} 分钟",
    "graph.durationMinutes": "{minutes} 分钟",
    "graph.empty": "暂无成员",
    "drawer.close": "关闭",
    "drawer.liveOutput": "实时输出",
    "drawer.noDelta": "暂无本轮输出",
    "drawer.recentDiff": "最近更改",
    "drawer.noDiff": "暂无更改",
    "drawer.stop": "停止成员",
    "drawer.meta.model": "模型",
    "drawer.meta.performance": "思考 · 速度",
    "drawer.meta.receipt": "宿主回执",
    "drawer.settings.verified": "线程设置已核对",
    "drawer.settings.applied": "当前回合已接受调整",
    "drawer.settings.unverified": "已请求，未核实",
    "drawer.meta.workspace": "工作区",
    "drawer.meta.branch": "分支",
    "drawer.meta.ownedPaths": "负责路径",
    "drawer.meta.ownedPathsNone": "未指定",
    "drawer.meta.sandbox": "沙箱",
    "drawer.meta.channels": "频道",
    "drawer.meta.skills": "技能",
    "drawer.meta.wakeMode": "唤醒模式",
    "drawer.meta.read": "已读",
    "drawer.meta.delivered": "已投递",
    "drawer.meta.lastPost": "最后发送",
    "drawer.meta.lastPostNone": "暂无",
    "drawer.meta.elapsed": "本轮耗时",
    "drawer.meta.compaction": "上下文压缩",
    "drawer.meta.compactionCount": "{count} 次",
    "drawer.meta.thread": "线程",
    "drawer.meta.parent": "上级",
    "drawer.meta.error": "错误",
    "drawer.confirmStop": "停止 @{name} 及其下级成员？",
    "drawer.confirmForceStop": "@{name} 工作区有未提交更改（{message}）。是否强制停止并归档未提交更改？",
    "drawer.stopped": "已停止",
    "drawer.forceStopped": "已强制停止",
    "drawer.stopFailed": "停止失败：{message}",
    "drawer.forceStopFailed": "强制停止失败：{message}"
  }
};

export function normalizeLocale(raw) {
  return /^zh\b/i.test(String(raw ?? "").trim()) ? "zh-CN" : "en";
}

function detectLocale() {
  const search = globalThis.location?.search;
  if (typeof search === "string" && search) {
    const param = new URLSearchParams(search).get("lang");
    if (param) return normalizeLocale(param);
  }
  try {
    const saved = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (saved === "en" || saved === "zh-CN") return saved;
  } catch {
    // Ignore storage access restrictions
  }
  const navLang = globalThis.navigator?.language;
  if (typeof navLang === "string" && navLang) {
    return normalizeLocale(navLang);
  }
  // Default to zh-CN in headless Node unit tests where navigator is absent
  return "zh-CN";
}

let currentLocale = detectLocale();
const dateFormatters = new Map();

export function getLocale() {
  return currentLocale;
}

export function setLocale(next, { persist = true } = {}) {
  currentLocale = normalizeLocale(next);
  if (persist) {
    try {
      globalThis.localStorage?.setItem(STORAGE_KEY, currentLocale);
    } catch {
      // Ignore storage errors
    }
  }
  if (globalThis.document?.documentElement) {
    globalThis.document.documentElement.lang = currentLocale;
  }
  return currentLocale;
}

export function toggleLocale() {
  return setLocale(currentLocale === "zh-CN" ? "en" : "zh-CN");
}

export function t(key, params = {}) {
  const table = MESSAGES[currentLocale] || MESSAGES.en;
  let template = table[key] ?? MESSAGES.en[key] ?? key;
  for (const [name, value] of Object.entries(params)) {
    template = template.replaceAll(`{${name}}`, String(value ?? ""));
  }
  return template;
}

export function formatState(state) {
  const key = `state.${state}`;
  const table = MESSAGES[currentLocale] || MESSAGES.en;
  return Object.hasOwn(table, key) ? table[key] : state;
}

export function formatKind(kind) {
  const key = `kind.${kind}`;
  const table = MESSAGES[currentLocale] || MESSAGES.en;
  return Object.hasOwn(table, key) ? table[key] : kind;
}

export function formatSwarmStatus(status) {
  const key = `swarm.status.${status}`;
  const table = MESSAGES[currentLocale] || MESSAGES.en;
  return Object.hasOwn(table, key) ? table[key] : status;
}

export function formatDateTime(ms) {
  const localeTag = currentLocale === "zh-CN" ? "zh-CN" : "en-US";
  let formatter = dateFormatters.get(localeTag);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(localeTag, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false
    });
    dateFormatters.set(localeTag, formatter);
  }
  return formatter.format(ms);
}

export function formatElapsedLocalized(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) {
    return currentLocale === "zh-CN" ? `${totalSec} 秒` : `${totalSec}s`;
  }
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min < 60) {
    return currentLocale === "zh-CN" ? `${min} 分 ${sec} 秒` : `${min}m ${sec}s`;
  }
  const hr = Math.floor(min / 60);
  return currentLocale === "zh-CN" ? `${hr} 小时 ${min % 60} 分` : `${hr}h ${min % 60}m`;
}

export function applyStaticTranslations(root = globalThis.document) {
  if (!root) return;
  if (root.documentElement) {
    root.documentElement.lang = currentLocale;
  }
  for (const el of root.querySelectorAll("[data-i18n]")) {
    el.textContent = t(el.dataset.i18n);
  }
  for (const el of root.querySelectorAll("[data-i18n-title]")) {
    el.title = t(el.dataset.i18nTitle);
  }
  for (const el of root.querySelectorAll("[data-i18n-aria]")) {
    el.setAttribute("aria-label", t(el.dataset.i18nAria));
  }
  for (const el of root.querySelectorAll("[data-i18n-placeholder]")) {
    el.placeholder = t(el.dataset.i18nPlaceholder);
  }
}
