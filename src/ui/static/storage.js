// The API prepends preview exclusions. Keep executed teams (even late skips)
// in plan order and show exclusions last, just like the confirmation panel.
export function cleanupReceiptRows(results, excludedTeams = 0) {
  return results.slice(excludedTeams).concat(results.slice(0, excludedTeams));
}

export function storageView(root, call, back) {
  const el = (id) => root.getElementById(id);
  const set = (id, value) => (el(id).textContent = value);
  const time = (ms) =>
    new Date(ms).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  const deadline = (ms) =>
    "有效至 " + new Date(ms).toLocaleString("zh-CN", {
      month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
    });
  function node(tag, text, cls = "") {
    const n = document.createElement(tag);
    n.className = cls;
    n.textContent = text;
    return n;
  }
  const storage = el("storage");
  // One in-flight read per visible panel. A reply for a previous screen must
  // never redraw the list or change the manifest under a confirmation button.
  let pendingView, polling = false;
  async function syncPending() {
    const view = pendingView;
    if (!view || polling || busy || document.hidden || root.host.hidden || !view.slot.isConnected) return;
    polling = true;
    try {
      const { pending, unchanged } = await call("swarm_storage", {
        pendingOnly: true, batchToken: view.token
      });
      if (view !== pendingView || !view.slot.isConnected || unchanged || pending === undefined) return;
      if (pending?.batchToken === view.token) return;
      view.token = pending?.batchToken;
      view.update(pending);
    } catch {
      // Keep the last view through a transient read failure. Execution still
      // checks the exact token, expiry and current targets on the server.
    } finally {
      polling = false;
    }
  }
  setInterval(syncPending, 2000);
  document.addEventListener("visibilitychange", syncPending);
  let inventory,
    project = "",
    library = "",
    filter = "all",
    age = "",
    search = "",
    busy = false,
    receipt;
  const target = ({ library, id }) => ({ library, id });
  const label = (t) => sourceName(t.library) + " · " + t.id;
  const sourceName = (key) => (key === "legacy" ? "旧版" : "新版");
  const day = 86400000;
  const scopes = { workspace: "独立工作空间", history: "子会话", all: "完整清理" };
  const cacheNames = { rust: "Rust 编译产物", node: "Node 依赖" };
  function cacheTotals(teams) {
    const sizes = { rust: 0, node: 0 };
    for (const team of teams) for (const cache of team.caches) sizes[cache.kind] += cache.bytes;
    return sizes;
  }
  const format = (n) =>
    n >= 1073741824
      ? (n / 1073741824).toFixed(2) + " GiB"
      : n >= 1048576
        ? (n / 1048576).toFixed(1) + " MiB"
        : n >= 1024
          ? (n / 1024).toFixed(1) + " KiB"
          : n + " B";
  function button(title, fn, cls = "action") {
    const b = node("button", title, cls);
    b.onclick = fn;
    return b;
  }
  function row(...items) {
    const div = node("div", "", "row");
    div.append(...items);
    return div;
  }

  function select(title, entries, value, change) {
    const input = node("select", "");
    input.setAttribute("aria-label", title);
    for (const [key, text] of entries) input.add(new Option(text, key));
    input.value = value;
    input.onchange = () => change(input.value);
    return input;
  }

  function checkbox(title) {
    const box = node("input", "");
    box.type = "checkbox";
    box.setAttribute("aria-label", title);
    return box;
  }

  function drawProgress(p) {
    const scope = p.scope === "cache" ? "清理构建缓存" : "清理 · " + scopes[p.scope];
    const phase = { verifying: "复核清单", checking: "核对目标", deleting: "正在删除" };
    const kinds = { cache: "缓存目录", workspace: "工作区", history: "子会话", board: "团队看板" };
    const panel = node("section", "", "cleanup");
    const meter = node("progress", "");
    meter.setAttribute("aria-label", "已处理的清理项");
    meter.max = p.total;
    meter.value = p.total - p.remaining;
    const detail = node("div", "", "currentTarget");
    const active = p.active ?? [p];
    if (!active.length) {
      detail.append(node("small", p.remaining ? "正在准备清理…" : "正在汇总清理结果…"));
    } else if (active.length > 1) {
      detail.classList.add("parallel");
      detail.append(row(node("strong", "并行处理 " + active.length + " 个团队"),
        node("span", "共 " + p.teamCount + " 个团队", "meta")));
      for (const { team, teamIndex, stage, current } of active) {
        const title = node("h3", teamIndex + " · " + (team.title || team.id));
        title.title = sourceName(team.library) + " · " + (team.title || team.id);
        detail.append(row(title, node("b", phase[stage])));
        if (current) {
          const text = [current.instance, kinds[current.kind], current.bytes ? format(current.bytes) : "",
            current.kind !== "board" ? current.name : ""].filter(Boolean).join(" · ");
          const target = node("small", text);
          target.title = text;
          detail.append(target);
        }
      }
    } else {
      const { team, teamIndex, stage, current: item } = active[0];
      detail.append(
        row(node("small", sourceName(team.library) + " · 团队 " + teamIndex + " / " + p.teamCount),
          node("b", phase[stage])),
        node("h3", team.title || team.id)
      );
      if (item) {
        const parts = [item.instance, kinds[item.kind], item.bytes ? format(item.bytes) : ""].filter(Boolean);
        detail.append(node("span", parts.join(" · ")));
        if (item.kind !== "board") detail.append(node("code", item.name));
      }
    }
    panel.append(
      row(node("h2", scope), node("small", "共 " + p.total + " 项")),
      row(node("div", "剩余 " + p.remaining + " 项", "total"),
        node("span", "约 " + format(p.remainingBytes), "remainingSize")),
      meter,
      node("p", "已清理 " + p.completed + " 项 · " + format(p.removedBytes) +
        "　跳过 " + p.skipped + "　失败 " + p.failed, "counts"),
      detail,
      node("p", "剩余量包含处理中项目，按清单大小统计。" +
        (p.excludedTeams ? "预览时已排除 " + p.excludedTeams + " 个团队。" : ""), "hint")
    );
    storage.replaceChildren(panel);
  }

  // The destructive request is sent once. All subsequent calls, including a
  // reopened panel's first request, are owner-scoped status reads.
  async function followCleanup(progress) {
    let last;
    while (progress.stage !== "finished") {
      const key = JSON.stringify(progress);
      if (key !== last) {
        drawProgress(progress);
        last = key;
      }
      await new Promise((resolve) => setTimeout(resolve, 450));
      const next = await call("swarm_storage", { progress: progress.id });
      if (next.progress?.id !== progress.id) throw Error("清理进度已失效，请重新扫描。");
      progress = next.progress;
      set("stamp", time(Date.now()) + " 更新");
    }
    return progress;
  }

  async function request(name = "swarm_storage", args = {}) {
    if (busy) return;
    pendingView = null;
    busy = true;
    el("refresh").disabled = el("back").disabled = true;
    const deleting = name === "swarm_cleanup" && args.batchToken;
    let tracking = args.progress;
    let completed = false;
    storage.replaceChildren(node("p", deleting ? "正在提交清理清单…" : "正在核对团队和会话…", "hint"));
    root.host.scrollTop = 0;
    try {
      let data = await call(name, args, 120000);
      if (data.progress) {
        tracking = data.progress.id;
        data = await followCleanup(data.progress);
        completed = true;
      } else if (args.progress) {
        tracking = null;
        data = await call("swarm_storage", { reuseMeasurements: true }, 120000);
      }
      set("stamp", time(Date.now()) + " 更新");
      if (args.action === "verify_repair") return repairReview(data);
      if (args.scope === "recover") return recovery(data, args.library);
      if (args.scope) return drawPreview(data);
      if (data.teams) inventory = data;
      else {
        if (data.results) receipt = report(data.results, completed ? data : null);
        else if (data.repaired) {
          receipt = node(
            "div",
            "已修复协调者状态 · " + label(data) + "。团队仍为已结束，未删除任何内容。",
            "result"
          );
          if (filter === "blocked" || filter === "repair") filter = "COMPLETED";
        } else if (data.ended) {
          receipt = node("div", "已结束失联团队，所有数据已保留。", "result");
          filter = "all";
        } else if (data.policy) receipt = node("div", "已更新自动归档策略。", "result");
        if (completed) {
          storage.replaceChildren(receipt, node("p", "清理已结束，正在重新统计存储占用…", "hint"));
          root.host.scrollTop = 0;
        }
        inventory = await call("swarm_storage", { reuseMeasurements: true }, 120000);
      }
      drawStorage();
      receipt = null;
    } catch (error) {
      if (completed) {
        storage.replaceChildren(receipt, node("p", "重新统计失败：" + error.message, "warning"));
      } else if (tracking || deleting) {
        storage.replaceChildren(
          node("h2", "暂时无法读取清理进度"),
          node("p", error.message, "warning"),
          node("p", "后台可能仍在处理。重新查看只读取进度，不会再次删除。", "hint"),
          button("重新查看进度", () => request("swarm_storage", { progress: tracking || "latest" }))
        );
      } else {
        storage.replaceChildren(
          node("h2", "操作未完成"),
          node("p", error.message, "warning"),
          node("p", "请刷新核对当前状态，已完成的操作不会自动撤销。", "hint")
        );
      }
      storage.append(button("重新扫描", () => request()));
    } finally {
      busy = false;
      el("refresh").disabled = el("back").disabled = false;
    }
  }

  function report(results, progress) {
    const box = node("div", "", "result");
    const count = (status) => results.filter((r) => r.status === status).length;
    const teamCounts = "成功 " + count("ok") + (count("partial") ? " · 部分完成 " + count("partial") : "") +
      " · 跳过 " + count("skipped") + " · 失败 " + count("failed");
    if (progress) {
      box.append(
        node("small", time(progress.finishedAt) + " 清理结束 · 团队：" + teamCounts),
        node("p", "已清理 " + progress.completed + " 项 · 跳过 " + progress.skipped +
          " 项 · 失败 " + progress.failed + " 项", "summary")
      );
    } else box.append(node("b", teamCounts));
    const bytes = results.reduce((sum, r) => sum + (r.removedBytes || 0), 0);
    const cleared = results.reduce((n, r) => n + (r.caches || 0), 0);
    if (cleared) box.append(node("p", "已清理 " + cleared + " 个缓存目录 · " + format(bytes)));
    else if (bytes) box.append(node("p", "已移除文件 " + format(bytes)));
    const details = node("details", "");
    details.append(node("summary", "操作明细"));
    details.open = count("ok") !== results.length;
    for (const r of cleanupReceiptRows(results, progress?.excludedTeams))
      details.append(
        node("p", label(r) + " · " + (r.reason || r.blockers?.map(describe).join("；") || "已完成"))
      );
    if (count("failed")) box.append(node("p", "失败项可能只删除了一部分，请核对后重试。", "warning"));
    box.append(details);
    return box;
  }

  function describe(b) {
    return b.member + " · " + (b.threadId || "会话未登记") + "：" + b.reason + "。" + b.suggestion;
  }

  function settings() {
    const box = node("details", "", "settings");
    const summary = inventory.policy.current ? "新版空闲 " + inventory.policy.current + " 天" : "新版已关闭";
    box.append(
      node("summary", "自动归档 · " + summary),
      node("p", "服务启动时和每小时检查。只归档已结束或经核验失联的团队，不删除任何会话或文件。", "hint")
    );
    for (const key of ["current", "legacy"]) {
      const input = select(
        sourceName(key) + "自动归档",
        [0, 7, 14, 30, 90].map((d) => [d, d ? "空闲 " + d + " 天" : "关闭"]),
        inventory.policy[key],
        (days) => request("swarm_manage", { action: "policy", library: key, days: Number(days) })
      );
      box.append(row(node("span", sourceName(key) + "存储库"), input));
    }
    box.append(node("p", "启用旧版策略后会写入旧库。保护期内跳过归档。", "hint"));
    return box;
  }
  function pendingEntry(initial) {
    const slot = row();
    slot.classList.add("pending");
    const update = (pending) => {
      inventory.pending = pending;
      slot.replaceChildren();
      if (pending) slot.append(
        button("查看待确认清单 · " + pending.plans.length + " 个团队",
          () => drawPreview(pending), "action primary"),
        node("small", deadline(pending.expires))
      );
    };
    pendingView = { slot, token: initial?.batchToken, update };
    update(initial);
    return slot;
  }
  function drawStorage() {
    // Existing chat leases can still be served by a 0.7/0.8.0 process after a
    // local upgrade. Keep its permissions and pending confirmation unchanged.
    const teams = inventory.teams
      .filter((t) => !library || t.library === library)
      .map((t) => t.canCleanCache === undefined
        ? { ...t, previousService: true, autoBlockers: [], canCleanCache: !t.locked }
        : t);
    const orphans = inventory.orphans.filter((p) => !library || p.startsWith(sourceName(library) + " · "));
    const boardBytes = library ? inventory.sizes[library] : inventory.boardBytes;
    const projects = [...new Set(teams.map((t) => t.projectPath))].sort();
    const leaf = (p) => p.split(/[\\/]/).filter(Boolean).at(-1) || p;
    const work = teams.reduce((n, t) => n + t.bytes, 0),
      history = teams.reduce((n, t) => n + t.historyBytes, 0),
      unknown = teams.reduce((n, t) => n + t.unknown, 0);
    const total = work + history + boardBytes;
    const cache = cacheTotals(teams);
    const cacheSize = cache.rust + cache.node;
    storage.replaceChildren();
    const librarySelect = node("select", "", "library");
    librarySelect.setAttribute("aria-label", "按存储库筛选");
    for (const [key, title] of [
      ["", "全部存储库"],
      ["current", "新版 Swarm"],
      ["legacy", "旧版 Swarm"]
    ]) {
      const option = node("option", title);
      option.value = key;
      librarySelect.append(option);
    }
    librarySelect.value = library;
    librarySelect.onchange = () => {
      library = librarySelect.value;
      project = "";
      filter = "all";
      drawStorage();
    };
    storage.append(row(node("h2", "存储占用"), librarySelect));
    if (teams.some(t => t.previousService))
      storage.append(node("p", "当前聊天仍连接旧版服务。重启 Codex 后，历史状态就不再限制手动归档。", "hint"));
    if (inventory.warning) storage.append(node("p", inventory.warning, "warning"));
    if (receipt) storage.append(receipt);
    storage.append(pendingEntry(inventory.pending));
    storage.append(
      row(
        node("div", format(total), "total"),
        node("small", projects.length + " 个项目 · " + teams.length + " 个团队")
      )
    );
    const bar = node("div", "", "bar");
    const breakdown = node("details", "", "breakdown");
    breakdown.append(node("summary", "占用明细" + (unknown ? " · " + unknown + " 条记录大小未知" : "")));
    storage.append(bar, breakdown);
    for (const [label, value, color] of [
      ["工作空间（不含缓存）", work - cacheSize, "var(--accent)"],
      ...(cacheSize ? [["构建缓存", cacheSize, "#46b598"]] : []),
      ["子会话记录", history, "#7c8cdb"],
      ["共享看板数据库", boardBytes, "#c69645"]
    ]) {
      const icon = node("i", "");
      icon.style.background = color;
      if (value) {
        const segment = icon.cloneNode();
        segment.style.flexGrow = value / total;
        bar.append(segment);
      }
      const line = node("div", "", "metric");
      line.append(icon, label, node("span", format(value)));
      breakdown.append(line);
    }
    breakdown.append(node("p", "按文件大小统计，不含主聊天和共享历史索引。", "hint"));

    if (cacheSize) {
      const summary = node("div", "", "cacheSummary");
      const jump = button(
        "查看团队 ›",
        () => {
          filter = "cache";
          project = "";
          age = "";
          search = "";
          drawStorage();
          storage.querySelector(".toolbar").scrollIntoView();
        },
        "cacheJump"
      );
      summary.append(
        row(node("b", "构建缓存 · " + format(cacheSize)), jump),
        node(
          "small",
          ["rust", "node"]
            .filter((k) => cache[k])
            .map((k) => cacheNames[k] + " " + format(cache[k]))
            .join(" · ")
        )
      );
      storage.append(summary);
    }
    storage.append(settings());
    const tabs = node("div", "", "tabs");
    const list = node("div", "");
    const blocked = (t) => t.blockers.length > 0;
    const byState = {
      all: () => true,
      ACTIVE: (t) => t.status === "ACTIVE",
      COMPLETED: (t) => t.status === "COMPLETED",
      ARCHIVED: (t) => t.status === "ARCHIVED",
      blocked,
      repair: (t) => t.repairCandidate,
      cache: (t) => t.cacheBytes > 0,
      lost: (t) => t.suspected,
      origin: (t) => t.originState === "archived",
      missing: (t) => t.projectMissing || t.originState === "missing" || !t.originId,
      reminder: (t) => t.reminder
    };
    const filters = node("div", "", "filters");
    if (!projects.includes(project)) project = "";
    const searchBox = node("input", "");
    searchBox.type = "search";
    searchBox.placeholder = "搜索团队、项目、会话 ID 或成员";
    searchBox.setAttribute("aria-label", searchBox.placeholder);
    searchBox.value = search;
    searchBox.oninput = () => {
      search = searchBox.value;
      render();
    };
    const stateOptions = [
      ["all", "全部"],
      ["ACTIVE", "未结束"],
      ["COMPLETED", "已结束"],
      ["ARCHIVED", "已归档"],
      ["blocked", "需要处理"]
    ];
    const state = select(
      "按团队状态筛选",
      [
        ...stateOptions,
        ["repair", "历史状态异常"],
        ["cache", "含构建缓存"],
        ["lost", "服务已断开"],
        ["origin", "原会话已归档"],
        ["missing", "来源缺失"],
        ["reminder", "归档满 30 天"]
      ],
      filter,
      (v) => {
        filter = v;
        render();
      }
    );
    filters.append(
      searchBox,
      select(
        "按项目筛选",
        [
          ["", "全部项目"],
          ...projects.map((p) => [p, projects.filter((q) => leaf(q) === leaf(p)).length > 1 ? p : leaf(p)])
        ],
        project,
        (v) => {
          project = v;
          render();
        }
      ),
      select(
        "按空闲时间筛选",
        [
          ["", "全部时间"],
          ["7", "空闲 ≥ 7 天"],
          ["30", "空闲 ≥ 30 天"],
          ["90", "空闲 ≥ 90 天"]
        ],
        age,
        (v) => {
          age = v;
          render();
        }
      ),
      state
    );
    const heading = row(node("h2", "团队与归档"), node("small", "跨会话清理"));
    heading.classList.add("toolbar");
    storage.append(heading, tabs, filters, list);
    function render() {
      const term = search.trim().toLowerCase();
      const base = teams.filter(
        (t) =>
          (!project || t.projectPath === project) &&
          (!age || Date.now() - t.updated >= Number(age) * day) &&
          [
            t.title,
            t.projectPath,
            t.originId,
            t.id,
            ...t.workers.flatMap((w) => [w.member, w.threadId]),
            ...t.blockers.map(describe),
            ...t.autoBlockers.map(describe)
          ].some((x) => x?.toLowerCase().includes(term))
      );
      tabs.replaceChildren();
      for (const [key, title] of [stateOptions[0], stateOptions[3], stateOptions[4]]) {
        const tab = button(
          title + " " + base.filter(byState[key]).length,
          () => {
            filter = state.value = key;
            render();
          },
          "tab"
        );
        tab.setAttribute("aria-pressed", String(filter === key));
        tabs.append(tab);
      }
      const visible = base.filter(byState[filter]);
      if (filter === "cache") visible.sort((a, b) => b.cacheBytes - a.cacheBytes);
      drawList(list, visible);
    }
    render();
    const scan = node("details", "", "orphan");
    scan.append(
      node("summary", "疑似残留 · " + orphans.length),
      node("p", "仅列出插件目录内未登记的工作区和可关联的附属线程，不自动删除。", "hint")
    );
    for (const entry of orphans) scan.append(node("code", entry));
    storage.append(scan);
    root.host.scrollTop = 0;
  }
  function drawList(list, teams, start = 0) {
    list.replaceChildren();
    if (!teams.length) {
      list.append(node("p", "没有符合条件的团队。", "hint"));
      return;
    }
    const visible = teams.slice(start, start + 100);
    const selected = new Set();
    const controls = node("div", "", "batch");
    const selectLabel = teams.length > 100 ? "全选本页" : "全选当前结果";
    const checkAll = checkbox(selectLabel);
    const text = node("label", selectLabel);
    text.prepend(checkAll);
    const info = node("small", "");
    const picks = row(text, info);
    const actions = node("div", "", "choices");
    controls.append(picks, actions);
    list.append(controls);
    const boxes = [];
    checkAll.onchange = () => {
      selected.clear();
      if (checkAll.checked) for (const t of visible) selected.add(t);
      for (const box of boxes) box.checked = checkAll.checked;
      sync();
    };
    function sync() {
      checkAll.checked = selected.size === visible.length;
      checkAll.indeterminate = selected.size > 0 && !checkAll.checked;
      const estimate = [...selected].reduce((n, t) => n + t.bytes + t.historyBytes, 0);
      info.textContent =
        "已选 " +
        selected.size +
        " / " +
        visible.length +
        (selected.size ? " · 占用 " + format(estimate) : "");
      actions.replaceChildren();
      if (!selected.size) return;
      const rows = [...selected];
      const targets = rows.map(target);
      const apply = (action, extra = {}) => request("swarm_manage", { action, targets, ...extra });
      const archive = button("批量归档", () => reviewArchive(rows), "action primary");
      archive.disabled = !rows.some((t) => t.canArchive);
      const restore = button("恢复到已结束", () => apply("restore"));
      restore.disabled = !rows.some((t) => t.status === "ARCHIVED");
      const keep = select(
        "批量设置保护期",
        [
          ["", "保护期…"],
          [7, "保留 7 天"],
          [30, "保留 30 天"],
          [-1, "永久保留"],
          [0, "解除保护"]
        ],
        "",
        (v) => {
          if (v) apply("protect", { days: Number(v) });
        }
      );
      keep.disabled = rows.every((t) => t.status === "ACTIVE");
      const remove = deleteMenu(targets, "批量删除");
      remove.disabled = rows.every((t) => t.locked);
      actions.append(archive, restore, keep);
      if (rows.some((t) => t.cacheBytes && t.canCleanCache)) actions.append(cacheMenu(rows, "批量清理缓存"));
      actions.append(remove);
    }
    for (const t of visible) {
      const article = node("article", "");
      const box = checkbox("选择 " + t.title + " " + label(t));
      boxes.push(box);
      box.onchange = () => {
        if (box.checked) selected.add(t);
        else selected.delete(t);
        sync();
      };
      const state = t.suspected
        ? "服务已断开"
        : t.status === "ACTIVE"
          ? "未结束"
          : t.status === "ARCHIVED"
            ? "已归档"
            : "已结束";
      const flag = node(
        "span",
        state,
        t.suspected ? "flag lost" : t.status === "ACTIVE" ? "flag active" : "flag"
      );
      const title = row(box, node("b", t.title), flag);
      article.append(title);
      const source = node("details", "", "origin");
      const origin =
        t.originState === "archived"
          ? " · 原会话已归档"
          : t.originState === "missing"
            ? " · 原会话未找到"
            : !t.originId
              ? " · 原会话未登记"
              : "";
      const leaf = t.projectPath.split(/[\\/]/).filter(Boolean).at(-1) || t.projectPath;
      source.append(
        node("summary", sourceName(t.library) + " · " + leaf + " · " + t.id.slice(0, 8) + origin),
        node("code", t.projectPath + "\n团队：" + t.id + "\n原会话：" + (t.originId || "未登记")),
        node(
          "small",
          "最近活动 " + new Date(t.updated).toLocaleString("zh-CN") + " · " + t.messages + " 条消息"
        )
      );
      for (const worker of t.workers)
        source.append(node("code", worker.member + " · " + (worker.threadId || "会话未登记")));
      article.append(source);
      const policy = inventory.policy[t.library];
      if (!t.archivedAt && policy) {
        const due = t.eligibleSince + policy * day;
        source.append(
          node(
            "p",
            t.autoBlockers.length
              ? "自动归档缺少会话信息。" + (t.canArchive ? "可手动归档。" : "")
              : due <= Date.now()
              ? "已达到空闲期限，仍需通过安全核验。"
              : "最早自动归档 " + new Date(due).toLocaleString("zh-CN"),
            "hint"
          )
        );
        for (const b of t.autoBlockers) source.append(node("code", describe(b)));
      }
      const days = Math.floor((Date.now() - t.updated) / day);
      const when = t.archivedAt
        ? "归档于 " + new Date(t.archivedAt).toLocaleDateString("zh-CN")
        : days > 0
          ? days + " 天前更新"
          : "今天更新";
      article.append(
        node(
          "small",
          when +
            " · " +
            t.count +
            " 个工作区 " +
            format(t.bytes) +
            " · " +
            t.threads +
            " 条子会话 " +
            format(t.historyBytes) +
            (t.unknown ? "+" : "")
        )
      );
      if (t.cacheBytes) {
        const details = node("details", "", "cacheDetails");
        details.open = filter === "cache";
        details.append(node("summary", "其中构建缓存 " + format(t.cacheBytes)));
        for (const c of t.caches) {
          details.append(
            row(node("span", c.instance + " · " + cacheNames[c.kind]), node("b", format(c.bytes))),
            node("code", c.dir)
          );
          if (c.blocked) details.append(node("p", c.blocked, "warning"));
        }
        details.append(node("small", "按文件大小统计，预览时核验 Git。"));
        article.append(details);
      }
      if (t.reminder) article.append(node("p", "已归档满 30 天，可按需手动清理。", "hint"));
      if (t.projectMissing)
        article.append(node("p", "原项目目录不可用。只处理已登记的独立副本。", "warning"));
      if (t.pathProblem)
        article.append(node("p", "工作区归属不明，请检查目录。归档不会移除工作区。", "warning"));
      if (t.blockers.length) {
        const details = node("details", "", "issues");
        details.open = filter === "blocked";
        details.append(
          node(
            "summary",
            t.previousService
              ? "旧版归档限制 · 查看记录"
              : "暂不能归档 · " +
                t.blockers[0].reason +
                (t.blockers.length > 1 ? " 等 " + t.blockers.length + " 项" : "")
          )
        );
        for (const b of t.blockers) {
          details.append(
            node("code", b.member + " · " + (b.threadId || "会话未登记")),
            node("b", b.reason),
            node("p", b.suggestion)
          );
        }
        article.append(details);
      } else if (t.locked && !t.canArchive) article.append(node("p", t.locked, "hint"));
      const actions = node("div", "", "choices");
      if (t.repairCandidate && filter === "repair")
        actions.append(
          button(
            "核验历史状态",
            () => request("swarm_manage", { action: "verify_repair", ...target(t) }),
            "action primary"
          )
        );
      if (t.canArchive) actions.append(button("归档", () => reviewArchive([t])));
      if (t.status === "ARCHIVED")
        actions.append(
          button("恢复", () => request("swarm_manage", { action: "restore", targets: [target(t)] }))
        );
      if (t.suspected && (t.canArchive || t.previousService))
        actions.append(
          button("核验失联", () => request("swarm_storage", { ...target(t), scope: "recover" }))
        );
      if (t.status !== "ACTIVE" && (!t.locked || t.protectedUntil === -1 || t.protectedUntil > Date.now())) {
        const choices = [
          ["", "保护期…"],
          [7, "保留 7 天"],
          [30, "保留 30 天"],
          [-1, "永久保留"]
        ];
        if (t.locked) choices.push([0, "解除保护"]);
        actions.append(
          select("设置保护期 " + t.title, choices, "", (v) => {
            if (v) request("swarm_manage", { action: "protect", targets: [target(t)], days: Number(v) });
          })
        );
      }
      if (t.canCleanCache && t.cacheBytes) actions.append(cacheMenu([t], "清理缓存"));
      if (!t.locked) actions.append(deleteMenu([target(t)], "删除", t));
      if (actions.childElementCount) article.append(actions);
      list.append(article);
    }
    sync();
    if (teams.length > 100) {
      const prev = button("上一页", () => drawList(list, teams, start - 100));
      const next = button("下一页", () => drawList(list, teams, start + 100));
      prev.disabled = start === 0;
      next.disabled = start + 100 >= teams.length;
      list.append(
        row(prev, node("small", Math.floor(start / 100) + 1 + " / " + Math.ceil(teams.length / 100)), next)
      );
      controls.scrollIntoView();
    }
  }

  function cacheMenu(rows, title) {
    const sizes = cacheTotals(rows.filter((t) => t.canCleanCache));
    const choices = [["", title + "…"]];
    for (const kind of ["rust", "node"])
      if (sizes[kind]) choices.push([kind, cacheNames[kind] + " · " + format(sizes[kind])]);
    if (sizes.rust && sizes.node) choices.push(["both", "两类缓存 · " + format(sizes.rust + sizes.node)]);
    const menu = select(title, choices, "", (kind) => {
      if (kind)
        request("swarm_storage", {
          targets: rows.map(target),
          scope: "cache",
          ...(kind === "both" ? {} : { cacheKind: kind })
        });
    });
    menu.className = "cacheMenu";
    return menu;
  }

  function deleteMenu(targets, title, team) {
    const menu = select(title, [["", title + "…"], ...Object.entries(scopes)], "", (scope) => {
      if (scope) request("swarm_storage", { targets, scope });
    });
    menu.className = "deleteMenu";
    if (team) {
      menu.options[1].disabled = team.pathProblem || !team.count;
      menu.options[2].disabled = !team.threads;
      menu.options[3].disabled = team.pathProblem;
    }
    return menu;
  }

  function reviewArchive(rows) {
    const targets = rows.map(target);
    storage.replaceChildren(
      node("h2", "归档团队"),
      node("p", "仅改变团队状态，保留工作空间、会话和看板。可恢复到已结束。")
    );
    if (rows.some((t) => t.status === "ACTIVE"))
      storage.append(node("p", "归档会结束已断开服务的团队登记，不会停止会话。仍有服务接管或活动回合的团队将跳过。", "blocked"));
    for (const t of rows)
      storage.append(
        node("b", t.title),
        node("code", label(t) + "\n" + t.projectPath + "\n原会话：" + (t.originId || "未登记")),
        node(
          "p",
          t.canArchive
            ? t.autoBlockers.length ? "可手动归档 · 部分会话未登记或未加载" : "可归档"
            : t.blockers.map(describe).join("；") || "已经归档",
          "hint"
        )
      );
    storage.append(
      row(
        button("取消", drawStorage),
        button("确认归档", () => request("swarm_manage", { action: "archive", targets }), "action primary")
      )
    );
    root.host.scrollTop = 0;
  }

  function repairReview(plan) {
    storage.replaceChildren(
      node("h2", "历史状态核验 · " + plan.title),
      node("code", label(plan) + "\n原会话：" + (plan.originId || "未登记")),
      node(
        "p",
        "团队状态：" +
          (plan.status === "COMPLETED" ? "已结束" : plan.status) +
          " · 末条消息 #" +
          plan.headSeq +
          " · 等待游标 " +
          (plan.waitSince ?? "未知"),
        "hint"
      )
    );
    if (plan.repairable) {
      storage.append(
        node("div", "核验通过 · 协调者已发送结束消息，成员没有活动回合，最近 5 分钟无活动。", "result")
      );
    }
    const statuses = { completed: "已完成", interrupted: "已中断", failed: "已失败" };
    for (const session of plan.sessions) {
      const item = node("article", "");
      item.append(
        row(node("b", session.member), node("span", statuses[session.status], "flag")),
        node("small", "最后回合结束于 " + new Date(session.completedAt).toLocaleString("zh-CN")),
        node("code", session.threadId)
      );
      storage.append(item);
    }
    if (!plan.repairable) {
      storage.append(node("h2", "无法安全修复"));
      for (const b of plan.blockers) storage.append(node("p", describe(b), "blocked"));
      storage.append(button("返回存储管理", () => request()));
      return;
    }
    storage.append(
      node(
        "p",
        "只将 coordinator#1 从 " +
          plan.from +
          " 修正为 stopped。保留已结束状态、消息、会话、工作空间和缓存。",
        "blocked"
      ),
      node(
        "p",
        "确认前会再次核验。有效至 " + new Date(plan.expires).toLocaleTimeString("zh-CN") + "。",
        "hint"
      ),
      row(
        button("取消", drawStorage),
        button(
          "确认修复",
          () => request("swarm_manage", { action: "repair", ...target(plan), reviewId: plan.reviewId }),
          "action primary"
        )
      )
    );
  }

  function recovery(plan, library) {
    storage.replaceChildren(
      node("h2", "结束失联团队 · " + plan.title),
      node(
        "code",
        sourceName(library) +
          " · " +
          plan.id +
          "\n" +
          plan.projectPath +
          "\n原会话：" +
          (plan.originId || "未登记")
      ),
      node("p", "服务已断开，最近 5 分钟没有活动。已检查 " + plan.count + " 名成员。"),
      ...(plan.unloaded.length
        ? [
            node("p", "检查宿主未加载下列会话，无法确认空闲。请先在原聊天核实任务已结束。", "warning"),
            node("code", plan.unloaded.join("\n"))
          ]
        : []),
      node("p", "仅结束团队，不归档、不删除任何内容。", "blocked"),
      row(
        button("取消", drawStorage),
        button("确认结束团队", () => request("swarm_cleanup", { library, token: plan.token }))
      )
    );
  }

  function drawPreview(batch) {
    const cancel = () => batch.batchToken
      ? request("swarm_storage", { cancelBatch: true, batchToken: batch.batchToken })
      : request();
    const cacheOnly = batch.scope === "cache";
    const total = batch.plans.reduce((sum, p) => sum + p.bytes, 0);
    const excluded = batch.skipped.reduce((n, item) => n + (item.observed?.bytes ?? 0), 0);
    const workspaces = batch.plans.some((p) => p.workspaces.length);
    storage.replaceChildren(
      button("‹ 取消并返回", cancel, "back"),
      node("h2", cacheOnly ? "构建缓存清理预览" : "删除预览 · " + scopes[batch.scope]),
      node("div", format(total) + (excluded ? " 可清理" : ""), "total"),
      ...(excluded
        ? [
            node(
              "p",
              "已识别 " + format(total + excluded) + " · 锁定 " + format(excluded) + "，不在清理范围内。",
              "hint"
            )
          ]
        : []),
      node(
        "p",
        "涉及 " +
          batch.plans.length +
          " 个团队，跳过 " +
          batch.skipped.length +
          " 个。预计移除的文件大小不等于磁盘增量。",
        "hint"
      )
    );
    const validity = node("p", "清单" + deadline(batch.expires), "hint");
    storage.append(batch.batchToken ? validity : pendingEntry(null));
    const note =
      batch.scope === "all"
        ? "同时删除团队看板、计划与消息。"
        : batch.scope === "workspace"
          ? "保留全部会话和看板。"
          : "保留工作空间和看板。";
    if (cacheOnly) {
      storage.append(node("p", "仅移除下列缓存目录。保留工作空间、Git 分支、看板和全部会话。", "blocked"));
      const hasNode = batch.plans.some((p) => p.caches.some((c) => c.kind === "node"));
      storage.append(
        node(
          "p",
          "请确认已停止构建，目录内没有手工保存的成果。" +
            (hasNode ? "下次使用需重装依赖。" : "下次构建将重新编译。"),
          "warning"
        )
      );
    } else storage.append(node("p", note + "不删除主聊天或共享项目目录。", "blocked"));
    for (const plan of batch.plans) {
      const list = node("div", "", "preview");
      list.append(
        node("h2", plan.title),
        node("code", label(plan) + "\n" + plan.projectPath + "\n原会话：" + (plan.originId || "未登记"))
      );
      for (const entry of plan.caches)
        list.append(
          node("b", entry.instance + " · " + cacheNames[entry.kind] + " · " + format(entry.bytes)),
          node("code", entry.dir)
        );
      for (const msg of plan.cacheSkips) list.append(node("p", "跳过 " + msg, "hint"));
      for (const skip of plan.workspaceSkips ?? []) {
        const block = node("section", "", "blocked");
        block.append(node("b", "已跳过 " + skip.instance + " · 保留整个工作区", "warning"));
        if (skip.threadId) block.append(node("small", "会话：" + skip.threadId));
        for (const issue of skip.issues) block.append(
          node("b", issue.reason), node("code", issue.path), node("p", issue.suggestion, "hint")
        );
        list.append(block);
      }
      for (const w of plan.workspaces) {
        list.append(
          node("b", w.instance + " · " + w.files + " 个文件 · " + format(w.bytes)),
          node("code", w.dir + "\n" + w.branch)
        );
        const risks = plan.risks.find((r) => r.member === w.instance).warnings;
        if (risks.length) list.append(node("p", risks.join("；") + "。请先核对或备份。", "warning"));
      }
      for (const t of plan.threads)
        list.append(
          node("b", (t.parent ? "Worker" : "模板线程") + " · " + format(t.bytes)),
          node("code", t.id + "\n" + t.file)
        );
      if (batch.scope === "all") list.append(node("b", "团队看板 · " + plan.messages + " 条消息"));
      storage.append(list);
    }
    for (const skip of batch.skipped) {
      const info = skip.observed;
      if (!info) {
        storage.append(node("p", "跳过 " + label(skip) + "：" + skip.reason, "hint"));
        continue;
      }
      const locked = node("section", "", "blocked");
      locked.append(
        node("h2", "已跳过 · " + info.title + " · " + format(info.bytes)),
        node("p", skip.reason + "。请核对原会话，状态确认前不清理。", "warning"),
        node("small", "原会话：" + (info.originId || "未登记"))
      );
      for (const entry of info.caches)
        locked.append(
          node("p", entry.instance + " · " + cacheNames[entry.kind] + " · " + format(entry.bytes)),
          node("code", entry.dir)
        );
      storage.append(locked);
    }
    root.host.scrollTop = 0;
    if (!batch.batchToken) return;
    const discard = checkbox("确认丢弃独立目录");
    const confirm = button(
      cacheOnly ? "确认清理缓存" : "确认删除",
      () => request("swarm_cleanup", {
        batchToken: batch.batchToken, discardWorkspaces: discard.checked, track: true
      }),
      "action danger"
    );
    if (workspaces) {
      const ack = node(
        "label",
        "我确认丢弃所列独立目录和临时分支，包括未提交文件、未合并提交、忽略文件和克隆内的 stash。",
        "warning"
      );
      ack.prepend(discard);
      storage.append(ack);
      confirm.disabled = true;
      discard.onchange = () => {
        confirm.disabled = !discard.checked;
      };
    }
    const noteAtAction = node("p", "删除无法撤销。", "hint");
    storage.append(noteAtAction, row(button("取消", cancel), confirm));
    pendingView = {
      slot: validity,
      token: batch.batchToken,
      update(pending) {
        confirm.disabled = discard.disabled = true;
        discard.checked = false;
        discard.onchange = null;
        validity.textContent = pending ? "清单已更新，请重新核对。" : "清单已失效，请重新预览。";
        validity.className = "warning";
        noteAtAction.textContent = validity.textContent;
        if (pending) validity.append(button("查看新清单", () => drawPreview(pending), "action primary"));
      }
    };
  }

  el("refresh").onclick = () => request();
  el("back").onclick = () => {
    if (!busy) back();
  };
  return (hasBoard) => {
    el("back").hidden = !hasBoard;
    request("swarm_storage", { progress: "latest" });
  };
}
