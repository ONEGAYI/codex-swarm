export function storageView(root, call, back) {
  const el = (id) => root.getElementById(id);
  const set = (id, value) => (el(id).textContent = value);
  const time = (ms) =>
    new Date(ms).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  function node(tag, text, cls = "") {
    const n = document.createElement(tag);
    n.className = cls;
    n.textContent = text;
    return n;
  }
  const storage = el("storage");
  let inventory,
    preview,
    stage = "",
    project = "",
    library = "",
    filter = "0",
    request = null;
  const scopes = { workspace: "工作空间", history: "子会话", all: "完整清理" };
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

  async function storageRequest(action, args = {}) {
    if (request) return;
    stage = action;
    const current = { library: args.library };
    request = current;
    const destructive = action === "confirm";
    storage.replaceChildren(
      node(
        "p",
        action === "protect"
          ? "正在更新保留期限…"
          : action === "scan"
            ? "正在核对团队和文件大小…"
            : destructive
              ? "正在重新核对并清理…"
              : "正在核对目录和会话归属…",
        "hint"
      )
    );

    const tool = destructive ? "swarm_cleanup" : action === "protect" ? "swarm_protect" : "swarm_storage";
    try {
      const result = await call(tool, args, 120000);
      if (request !== current) return;
      request = null;
      handleStorage(result, current.library);
    } catch (error) {
      if (request !== current) return;
      request = null;
      problem(
        destructive && error.message.includes("超时") ? "清理结果尚未确认，请刷新核对。" : error.message
      );
    }
  }
  function problem(message) {
    storage.replaceChildren(
      node("h2", stage === "confirm" ? "清理未全部完成" : "暂时无法操作"),
      node("p", message, "warning"),
      node(
        "p",
        stage === "confirm" ? "已处理的项目不会自动还原。重新扫描后再预览剩余项。" : "未执行删除。",
        "hint"
      ),
      button("重新扫描", () => storageRequest("scan"))
    );
  }
  let receipt = "";
  const sourceName = (key) => (key === "legacy" ? "旧版" : "新版");
  function drawStorage() {
    const teams = inventory.teams.filter((t) => !library || t.library === library);
    const orphans = inventory.orphans.filter((p) => !library || p.startsWith(sourceName(library) + " · "));
    const boardBytes = library ? inventory.sizes[library] : inventory.boardBytes;
    const projects = [...new Set(teams.map((t) => t.projectPath))].sort();
    const leaf = (p) => p.split(/[\\/]/).filter(Boolean).at(-1) || p;
    const work = teams.reduce((n, t) => n + t.bytes, 0),
      history = teams.reduce((n, t) => n + t.historyBytes, 0),
      unknown = teams.reduce((n, t) => n + t.unknown, 0);
    const total = work + history + boardBytes;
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
      filter = "0";
      drawStorage();
    };
    storage.append(row(node("h2", "存储占用"), librarySelect));
    if (inventory.warning) storage.append(node("p", inventory.warning, "warning"));
    if (receipt) storage.append(node("div", receipt, "result"));
    storage.append(
      row(
        node("div", format(total), "total"),
        node("small", projects.length + " 个项目 · " + teams.length + " 个团队")
      )
    );
    const bar = node("div", "", "bar");
    storage.append(bar);
    for (const [label, value, color] of [
      ["独立工作空间", work, "var(--accent)"],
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
      storage.append(line);
    }
    storage.append(
      node(
        "p",
        "按文件大小统计，不含主聊天和共享历史索引。" +
          (unknown ? "另有 " + unknown + " 条记录大小未知。" : ""),
        "hint"
      )
    );
    const projectSelect = node("select", "");
    projectSelect.setAttribute("aria-label", "按项目筛选");
    if (!projects.includes(project)) project = "";
    for (const p of ["", ...projects]) {
      const title = !p
        ? "全部项目"
        : projects.some((other) => other !== p && leaf(other) === leaf(p))
          ? p
          : leaf(p);
      const option = node("option", title);
      option.title = p;
      option.value = p;
      projectSelect.append(option);
    }
    projectSelect.value = project;
    projectSelect.title = project || "全部项目";
    projectSelect.onchange = () => {
      project = projectSelect.value;
      drawStorage();
    };
    const select = node("select", "");
    select.setAttribute("aria-label", "按团队状态筛选");
    for (const [value, label] of [
      ["0", "全部团队"],
      ["lost", "疑似失联"],
      ["archived", "已归档"],
      ["missing", "来源缺失"],
      ["7", "已结束 ≥ 7 天"],
      ["30", "已结束 ≥ 30 天"]
    ]) {
      const option = node("option", label);
      option.value = value;
      select.append(option);
    }
    select.value = filter;
    select.onchange = () => {
      filter = select.value;
      drawStorage();
    };
    const visible = teams.filter((t) => {
      if (project && t.projectPath !== project) return false;
      if (filter === "lost") return t.suspected;
      if (filter === "archived") return t.status === "ARCHIVED" || t.originState === "archived";
      if (filter === "missing") return t.projectMissing || t.originState === "missing" || !t.originId;
      return filter === "0" || (!t.locked && Date.now() - t.updated >= Number(filter) * 86400000);
    });
    const toolbar = row(node("h2", "跨会话清理"), node("small", visible.length + " 个团队"));
    toolbar.classList.add("toolbar");
    const filters = node("div", "", "filters");
    filters.append(projectSelect, select);
    storage.append(toolbar, filters, node("p", "可清理其他项目的已结束团队，无需恢复原聊天。", "hint"));
    if (!visible.length)
      storage.append(node("p", teams.length ? "没有符合条件的团队。" : "当前插件还没有团队。", "hint"));
    for (const t of visible) {
      const article = node("article", "");
      const active = t.status === "ACTIVE";
      article.append(
        row(
          node("b", t.title),
          node(
            "span",
            t.suspected
              ? "疑似失联"
              : active
                ? "运行中 · 已锁定"
                : t.locked
                  ? "受保护"
                  : t.status === "ARCHIVED"
                    ? "已归档"
                    : "已结束",
            t.suspected ? "flag lost" : active ? "flag active" : "flag"
          )
        )
      );
      const source = node("details", "", "origin");
      const state =
        t.originState === "archived"
          ? "原会话已归档"
          : t.originState === "missing"
            ? "原会话未找到"
            : !t.originId
              ? "原会话未登记"
              : t.originState === "unknown"
                ? "会话状态未知"
                : "会话 " + t.originId.slice(0, 8);
      source.append(
        node("summary", sourceName(t.library) + " · " + leaf(t.projectPath) + " · " + state),
        node("code", t.projectPath),
        node("small", "原会话：" + (t.originId || "未登记"))
      );
      article.append(source);
      if (t.projectMissing)
        article.append(node("p", "原项目目录不可用。只处理已登记的独立副本。", "warning"));
      article.append(
        node(
          "p",
          new Date(t.updated).toLocaleDateString("zh-CN") +
            " · " +
            t.id.slice(0, 8) +
            " · " +
            t.messages +
            " 条消息",
          "hint"
        )
      );
      article.append(
        row(
          node("small", t.count + " 个工作区 · " + format(t.bytes)),
          node("small", t.threads + " 条会话 · " + format(t.historyBytes) + (t.unknown ? "+" : ""))
        )
      );
      if (t.suspected) {
        article.append(
          node("p", "原服务可能已退出。先核验并结束团队，不会删除数据。", "hint"),
          button("核验失联", () =>
            storageRequest("preview", { library: t.library, id: t.id, scope: "recover" })
          )
        );
      } else if (t.locked) article.append(node("p", t.locked, "hint"));
      else {
        if (t.pathProblem) article.append(node("p", "工作区归属不明，仍可单独清理子会话。", "hint"));
        const choices = node("div", "", "choices");
        for (const [scope, label] of Object.entries(scopes)) {
          const b = button(label, () => {
            receipt = "";
            storageRequest("preview", { library: t.library, id: t.id, scope });
          });
          b.disabled =
            scope === "workspace"
              ? !t.count || t.pathProblem
              : scope === "history"
                ? !t.threads
                : t.pathProblem;
          choices.append(b);
        }
        article.append(choices);
      }
      if (!active && (!t.locked || t.protectedUntil === -1 || t.protectedUntil > Date.now())) {
        const policy = node("select", "");
        policy.setAttribute("aria-label", "保留期限 · " + t.title);
        const option = node("option", t.locked ? "修改保护期" : "设置保护期");
        option.value = "";
        option.disabled = true;
        option.selected = true;
        policy.append(option);
        for (const [days, label] of [
          [7, "保留 7 天"],
          [30, "保留 30 天"],
          [-1, "永久保留"],
          [0, "解除保护"]
        ]) {
          if (!t.locked && !days) continue;
          const o = node("option", label);
          o.value = days;
          policy.append(o);
        }
        policy.onchange = () =>
          storageRequest("protect", { library: t.library, id: t.id, days: Number(policy.value) });
        const line = row(node("small", t.locked ? "保护已开启" : "可手动清理"), policy);
        line.style.marginTop = "10px";
        article.append(line);
      }
      storage.append(article);
    }
    const scan = node("details", "", "orphan");
    scan.append(
      node("summary", "疑似残留 · " + orphans.length),
      node("p", "仅列出插件目录内未登记的工作区和可关联的附属线程，不自动删除。", "hint")
    );
    for (const entry of orphans) scan.append(node("code", entry));
    storage.append(scan);
    window.scrollTo(0, 0);
  }
  function drawPreview(plan) {
    preview = plan;
    const all = plan.scope === "all";
    const recover = plan.scope === "recover";
    const back = button(
      "‹ 返回存储管理",
      () => {
        preview = null;
        drawStorage();
      },
      "back"
    );
    storage.replaceChildren(
      back,
      node("h2", plan.title),
      node(
        "p",
        sourceName(plan.library) + " · " + (recover ? "失联核验" : "清理预览") + " · " + plan.id.slice(0, 8),
        "hint"
      ),
      node("code", plan.projectPath),
      node("p", "原会话：" + (plan.originId || "未登记"), "hint"),
      node("div", recover ? "" : format(plan.bytes), "total")
    );
    if (recover) {
      storage.append(
        node("p", "看板已断开，最近 5 分钟没有活动。已核验 " + plan.count + " 名成员，无活动回合。"),
        node(
          "p",
          plan.knownPid ? "服务进程已退出或已释放看板。" : "旧记录未保存进程号，已检查本机端口和成员线程。",
          "hint"
        ),
        node("p", "仅结束团队，保留工作空间、子会话和全部消息。", "blocked"),
        row(
          button("取消", back.onclick),
          button(
            "确认结束团队",
            () => storageRequest("confirm", { library: plan.library, token: plan.token }),
            "action"
          )
        )
      );
      window.scrollTo(0, 0);
      return;
    }
    storage.append(node("p", "预计移除的文件大小，不代表磁盘可用空间的增量。", "hint"));
    const list = node("div", "", "preview");
    for (const w of plan.workspaces)
      list.append(
        node("b", w.instance + " · " + w.files + " 个文件 · " + format(w.bytes)),
        node("code", w.dir + "\n" + w.branch)
      );
    for (const t of plan.threads)
      list.append(
        node("b", (t.parent ? "Worker" : "模板线程") + " · " + format(t.bytes)),
        node("code", t.file)
      );
    if (all) list.append(node("b", "团队看板 · " + plan.messages + " 条消息"));
    storage.append(list);
    const note = all
      ? "同时删除团队记录、计划与消息。"
      : plan.scope === "history"
        ? "保留工作空间、看板与消息。"
        : "保留全部会话、看板与消息。";
    storage.append(node("p", note + "不会删除主聊天或共享项目目录。", "blocked"));
    if (plan.workspaces.length)
      storage.append(
        node(
          "p",
          "直接删除列出的独立目录，包括未提交文件、未合并提交和克隆内的 stash。不检查 Git 状态，无法撤销。",
          "warning"
        )
      );
    const confirm = button(
      all ? "完整清理" : "删除" + scopes[plan.scope],
      () => {
        if (preview === plan) storageRequest("confirm", { library: plan.library, token: plan.token });
      },
      "action danger"
    );
    storage.append(
      row(button("取消", back.onclick), confirm),
      node("p", "两分钟内有效。确认后立即执行。", "hint")
    );
    window.scrollTo(0, 0);
  }
  function handleStorage(result, selected) {
    set("stamp", time(Date.now()) + " 更新");
    if (stage === "scan") {
      inventory = result;
      drawStorage();
      receipt = "";
    } else if (stage === "preview") drawPreview({ ...result, library: selected });
    else if (stage === "protect") {
      receipt = result.protectedUntil ? "已开启清理保护。" : "已解除保护，未删除任何内容。";
      storageRequest("scan");
    } else {
      if (result.ended && filter === "lost") filter = "0";
      receipt = result.ended
        ? "已结束失联团队，未删除任何数据。请另选清理范围。"
        : "已移除 " +
          result.workspaces +
          " 个工作区、" +
          result.threads +
          " 条子会话" +
          (result.boardRemoved ? "和团队看板" : "") +
          "。已核实移除的文件合计 " +
          format(result.removedBytes) +
          "。";
      preview = null;
      storageRequest("scan");
    }
  }

  el("refresh").onclick = () => storageRequest("scan");
  el("back").onclick = () => {
    if (request && (stage === "protect" || stage === "confirm")) return;
    request = null;
    preview = null;
    back();
  };
  return (hasBoard) => {
    el("back").hidden = !hasBoard;
    storageRequest("scan");
  };
}
