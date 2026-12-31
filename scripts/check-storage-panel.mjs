// Optional offline browser smoke. Build first and make @playwright/test resolvable via NODE_PATH.
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { SwarmStore } from "../dist/store/swarm-store.js";
import { StorageLibraries } from "../dist/engine/storage-libraries.js";
import { storageCall } from "../dist/mcp/storage.js";
const { chromium } = createRequire(import.meta.url)("@playwright/test");
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "swarm-panel-test-")));
const store = new SwarmStore(path.join(home, "state-v3.sqlite"));
const historyTime = Date.now() - 3600000;
let pauseRead;
const storage = new StorageLibraries(
  store,
  {
    request: async (method, { threadId }) => {
      const when = Math.floor(historyTime / 1000) + 60;
      if (method === "thread/turns/list")
        return { data: [{ id: "finished-" + threadId, status: "completed", completedAt: when }] };
      assert.equal(method, "thread/read");
      await pauseRead?.(threadId);
      return {
        thread: {
          id: threadId,
          status: { type: "notLoaded" },
          updatedAt: when,
          attachedToThreadId: threadId === "thread-beta" ? "beta-template" : null
        }
      };
    }
  },
  home,
  home,
  new Set()
);
const owner = "test";
let browser;
try {
  for (const [id, title] of [
    ["alpha", "编辑器 · 粘贴预览"],
    ["beta", "编辑器 · 渲染性能"],
    ["active", "工作区权限核查"]
  ]) {
    const cwd = path.join(home, "editor");
    fs.mkdirSync(cwd, { recursive: true });
    const dir = path.join(home, "clones", id, "dev-1");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "result"), "keep");
    if (id !== "active") {
      const git = (...args) => execFileSync("git", ["-C", dir, ...args], { windowsHide: true });
      git("init", "-q");
      fs.writeFileSync(path.join(dir, ".gitignore"), "/target/\n/node_modules/\n");
      fs.writeFileSync(path.join(dir, "Cargo.toml"), "[workspace]");
      fs.writeFileSync(path.join(dir, "package.json"), "{}");
      git("add", ".");
      git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
      fs.mkdirSync(path.join(dir, "target", "debug"), { recursive: true });
      fs.writeFileSync(path.join(dir, "target", "debug", ".cargo-lock"), "");
      fs.writeFileSync(path.join(dir, "target", "debug", "output"), Buffer.alloc(600000));
      fs.mkdirSync(path.join(dir, "node_modules", "local"), { recursive: true });
      fs.writeFileSync(path.join(dir, "node_modules", "local", "package.json"), "{}");
      fs.writeFileSync(path.join(dir, "node_modules", "local", "index.js"), Buffer.alloc(250000));
    }
    store.createSwarm({
      swarmId: id,
      coordinatorModel: "offline",
      coordinatorThreadId: "chat-" + id,
      title,
      cwd,
      repoRoot: cwd
    });
    store.addMember({
      swarmId: id,
      logicalName: "dev",
      threadId: "thread-" + id,
      parentInstanceId: "coordinator#1",
      runState: id === "active" ? "working" : "stopped",
      model: "offline",
      sandboxMode: "workspace-write",
      workspaceMode: "branch",
      gitBranch: "swarm/" + id + "/dev-1",
      workspacePath: dir
    });
    if (id === "beta") {
      store.setWorkerTemplateThread(id, "beta-template");
      store.appendMessage({
        swarmId: id,
        senderName: "coordinator",
        senderInstanceId: "coordinator#1",
        text: "done",
        kind: "done",
        nowMs: historyTime
      });
      store.updateMemberRuntime(id, "dev#1", { runState: "stopped" }, historyTime);
      store.updateMemberRuntime(
        id,
        "coordinator#1",
        { runState: "working", waitSince: 1, lastReadSeq: 1 },
        historyTime + 1000
      );
      store.setSwarmStatus(id, "COMPLETED", historyTime + 1000);
    } else if (id !== "active") {
      store.updateMemberRuntime(id, "coordinator#1", { runState: "stopped" });
      store.setSwarmStatus(id, "COMPLETED");
    }
  }
  browser = await chromium.launch({ executablePath: process.env.SWARM_TEST_BROWSER, headless: true });
  const page = await browser.newPage({ viewport: { width: 380, height: 900 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  let showBoard = false;
  let previousService = false;
  let submissions = 0;
  let scans = 0;
  let loseNextRead = false;
  let parallelPreview;
  page.on("pageerror", (e) => errors.push(e.message));
  await page.exposeFunction("rpc", async ({ name, arguments: args }) => {
    if (name === "swarm_board" && showBoard) return { structuredContent: {
      id: "demo",
      snapshot: {
        status: { title: "长讨论", members: [{
          instance_id: "dev#1", name: "dev", role: "worker", state: "stopped", model: "gpt-6.3-astra",
          effort: "ultra", speed: "fast", speed_multiplier: 2, settings: { status: "verified" }, sandbox: "read-only",
          workspace_mode: "inherit", workspace_path: "example", channels: ["main"],
          last_read_seq: 30, compaction_count: 0
        }], head_seq: 30 }, swarmStatus: "COMPLETED", readOnly: true,
        recentMessages: Array.from({ length: 30 }, (_, i) => ({
          agent: "dev", seq: i + 1, text: "讨论消息 " + (i + 1), kind: "message", channel: "main"
        }))
      }
    }};
    if (name === "swarm_board") return { structuredContent: { empty: true } };
    if (name === "swarm_dashboard") return { structuredContent: { status: "EMPTY" } };
    if (name === "swarm_cleanup" && args.batchToken) submissions++;
    if (name === "swarm_storage" && (!Object.keys(args).length || args.reuseMeasurements)) scans++;
    if (name === "swarm_storage" && args.progress && loseNextRead) {
      loseNextRead = false;
      return { isError: true, content: [{ type: "text", text: "临时连接中断" }] };
    }
    if (name === "swarm_storage" && args.progress && parallelPreview)
      return { structuredContent: { progress: parallelPreview } };
    const result = await storageCall(storage, owner, name, args);
    if (previousService && name === "swarm_storage" && result.structuredContent?.teams) {
      for (const item of result.structuredContent.teams) {
        delete item.autoBlockers;
        delete item.canCleanCache;
      }
    }
    return result;
  });
  await page.setContent(
    "<style>body{margin:0}iframe{border:0;width:100vw;height:100vh}</style><iframe></iframe>"
  );
  await page.evaluate(
    (html) => {
      window.heights = [];
      window.addEventListener("message", async (e) => {
        const { id, method, params } = e.data;
        if (method === "ui/notifications/size-changed") {
          window.heights.push(params.height);
          document.querySelector("iframe").style.height = params.height + "px";
        }
        if (!id) return;
        const result = method === "tools/call" ? await window.rpc(params) : { hostContext: { displayMode: "inline" } };
        e.source.postMessage({ jsonrpc: "2.0", id, result }, "*");
      });
      document.querySelector("iframe").srcdoc = html;
    },
    fs.readFileSync(new URL("../dist/ui/static/swarm-app.html", import.meta.url), "utf8")
  );
  const app = page.frameLocator("iframe");
  const snap = async (name) => {
    if (process.env.SWARM_TEST_SHOTS)
      await page.locator("iframe").screenshot({ path: path.join(process.env.SWARM_TEST_SHOTS, name + ".jpg"), quality: 76 });
  };
  const click = (title) => app.getByRole("button", { name: title, exact: true }).click();
  const show = (title) => app.getByText(title, { exact: false }).first().waitFor();
  const all = () => app.getByRole("checkbox", { name: "全选当前结果" }).check();
  await show("编辑器 · 渲染性能");
  // Simulate a package replacement after the MCP server starts but before its first resources/read.
  const entry = path.join(home, "mcp", "panel.mjs");
  const asset = path.join(home, "ui", "static", "swarm-app.html");
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.mkdirSync(path.dirname(asset), { recursive: true });
  fs.copyFileSync(new URL("../dist/mcp/panel.js", import.meta.url), entry);
  fs.writeFileSync(asset, "original panel");
  const running = await import(pathToFileURL(entry).href);
  fs.unlinkSync(asset);
  const loaded = await running.readPanel().catch(e => e.code);
  const context = async (params) => {
    await page.evaluate((params) => {
      const frame = document.querySelector("iframe");
      if (params.containerDimensions?.height) frame.style.height = params.containerDimensions.height + "px";
      frame.contentWindow.postMessage({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params }, "*");
    }, params);
  };
  const view = app.locator("#management");
  const height = () => view.evaluate(el => el.clientHeight);
  const inline = await height();
  console.log({ inline, loaded });
  assert.equal(inline, 480);
  assert.equal(loaded, "original panel");
  assert.equal(await view.evaluate(el => el.scrollHeight > el.clientHeight), true);
  await page.waitForFunction(() => window.heights.at(-1) === 480);
  assert.ok(await page.evaluate(() => window.heights.every(h => h <= 480 && h > 0)));
  await view.evaluate(el => el.scrollTop = 260);
  assert.equal(await app.locator("#management header").evaluate(el => el.getBoundingClientRect().top), 0);
  await context({ containerDimensions: { maxHeight: 340 } });
  await page.waitForFunction(() => window.heights.at(-1) === 340);
  assert.equal(await height(), 340);
  await context({ displayMode: "fullscreen", containerDimensions: { height: 900 } });
  await page.waitForFunction(() => document.querySelector("iframe").contentDocument.getElementById("management").clientHeight === 900);
  assert.equal(await height(), 900);
  await context({ displayMode: "inline", containerDimensions: { maxHeight: 1200 } });
  await page.waitForFunction(() => window.heights.at(-1) === 480);
  assert.equal(await height(), 480);
  await view.evaluate(el => el.scrollTop = 0);
  await snap("inline");
  const stale = app.locator("article").filter({ hasText: "编辑器 · 渲染性能" });
  assert.equal(await stale.locator(".issues").count(), 0);
  assert.ok(await stale.getByRole("button", { name: "归档", exact: true }).isVisible());
  assert.ok(await stale.getByLabel("清理缓存", { exact: true }).isVisible());
  await app.getByLabel("按团队状态筛选").selectOption("repair");
  await click("核验历史状态");
  await show("确认修复");
  assert.equal(await view.evaluate(el => el.scrollTop), 0);
  await snap("repair-review");
  await click("取消");
  assert.equal(store.getMemberByInstanceId("beta", "coordinator#1").runState, "working");
  await click("核验历史状态");
  await click("确认修复");
  await show("已修复协调者状态");
  assert.equal(store.getMemberByInstanceId("beta", "coordinator#1").runState, "stopped");
  assert.equal(store.getSwarm("beta").status, "COMPLETED");
  assert.ok(fs.existsSync(path.join(home, "clones", "beta", "dev-1", "target", "debug", "output")));
  await context({ displayMode: "panel", containerDimensions: { height: 900 } });
  await snap("inventory");
  assert.equal(await height(), 900);
  await click("查看团队 ›");
  assert.equal(await app.getByLabel("按团队状态筛选").inputValue(), "cache");
  assert.equal(await app.locator("article").count(), 2);
  await app.getByLabel("清理缓存", { exact: true }).first().selectOption("node");
  await show("构建缓存清理预览");
  await show("node_modules");
  assert.equal(await app.getByText("Rust 编译产物", { exact: false }).count(), 0);
  await click("取消");
  await show("编辑器 · 渲染性能");
  await click("需要处理 1");
  await show("最近 5 分钟");
  assert.equal(await app.getByText("成员正在工作", { exact: false }).count(), 0);
  await page.setViewportSize({ width: 320, height: 880 });
  await snap("blocked");
  assert.equal(await app.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth), true);
  await page.setViewportSize({ width: 380, height: 900 });
  await click("全部 3");
  await app.getByRole("searchbox").fill("编辑器");
  await all();
  await click("批量归档");
  await click("确认归档");
  await show("成功 2");
  await click("已归档 2");
  await app.getByRole("searchbox").fill("thread-alpha");
  assert.equal(await app.locator("article").count(), 1);
  await app.getByRole("searchbox").fill("编辑器");
  await all();
  await click("恢复到已结束");
  await show("已归档 0");
  assert.equal(store.getSwarm("alpha").status, "COMPLETED");
  await click("全部 2");
  // Simulate a second operator protecting a selected team. It must remain
  // visible in the preview, but outside the ticket's actionable targets.
  store.protectStorage("beta", -1);
  await all();
  await app.getByLabel("批量清理缓存").selectOption("rust");
  await show("已跳过 · 编辑器 · 渲染性能");
  assert.deepEqual(
    storage.batch.pending(owner).plans.map((p) => p.id),
    ["alpha"]
  );
  await click("取消");
  await show("编辑器 · 粘贴预览");
  // A preview with no eligible targets has no execution token, but should
  // still receive the next agent handoff without losing the skipped rows.
  await app.getByRole("searchbox").fill("thread-alpha");
  await all();
  store.protectStorage("alpha", -1);
  await app.getByLabel("批量清理缓存").selectOption("rust");
  await show("已跳过 · 编辑器 · 粘贴预览");
  assert.equal(await app.getByText("确认清理缓存", { exact: true }).count(), 0);
  store.protectStorage("alpha", 0);
  const skippedScans = scans;
  const retry = await storageCall(storage, owner, "swarm_manage", {
    action: "preview_delete", scope: "cache", targets: [{ library: "current", id: "alpha" }]
  });
  assert.ok(!retry.isError);
  await show("查看待确认清单");
  await show("已跳过 · 编辑器 · 粘贴预览");
  assert.equal(scans, skippedScans);
  await click("查看待确认清单 · 1 个团队");
  await show("确认清理缓存");
  await click("取消");
  await show("编辑器 · 粘贴预览");
  await app.getByRole("searchbox").fill("编辑器");
  store.protectStorage("beta", 0);
  await click("刷新存储");
  await show("编辑器 · 粘贴预览");
  await all();
  await context({ displayMode: "inline", containerDimensions: { maxHeight: 480 } });
  await app.getByLabel("批量清理缓存").selectOption("rust");
  await show("构建缓存清理预览");
  assert.equal(await height(), 480);
  assert.equal(await view.evaluate(el => el.scrollTop), 0);
  await snap("cache-preview");
  assert.equal(await app.getByText("确认删除", { exact: true }).count(), 0);
  assert.equal(await app.getByText(/node_modules/).count(), 0);
  const second = storage.batch.pending(owner).plans[1];
  const gate = Promise.withResolvers();
  let checks = 0;
  pauseRead = async (id) => {
    if (id === "thread-" + second.id && ++checks === 2) await gate.promise;
  };
  try {
    await click("确认清理缓存");
    await show("剩余 1 项");
    await show("已清理 1 项");
    await show("dev#1");
    await show(second.title);
    await show("585.9 KiB");
    const bar = app.getByRole("progressbar");
    assert.equal(await bar.getAttribute("value"), "1");
    assert.equal(await bar.getAttribute("max"), "2");
    assert.ok(fs.existsSync(second.caches[0].dir));
    assert.equal(await app.getByRole("button", { name: "确认清理缓存" }).count(), 0);
    await snap("cleanup-progress");
    loseNextRead = true;
    await show("临时连接中断");
    await click("重新查看进度");
    await show("剩余 1 项");
    assert.equal(submissions, 1);
    // Remount the iframe during a real pending operation. It may only observe it.
    await page.evaluate(() => {
      const frame = document.querySelector("iframe");
      frame.srcdoc = frame.srcdoc;
    });
    await show("剩余 1 项");
    await show(second.title);
    assert.equal(submissions, 1);
  } finally {
    pauseRead = undefined;
    gate.resolve();
  }
  await show("已清理 2 个缓存目录");
  await show("已清理 2 项 · 跳过 0 项 · 失败 0 项");
  assert.equal(submissions, 1);
  await show("全部 3");
  await app.getByRole("searchbox").fill("编辑器");
  for (const id of ["alpha", "beta"]) {
    const dir = path.join(home, "clones", id, "dev-1");
    assert.ok(!fs.existsSync(path.join(dir, "target", "debug")));
    assert.ok(fs.existsSync(path.join(dir, "node_modules", "local", "index.js")));
    assert.equal(fs.readFileSync(path.join(dir, "result"), "utf8"), "keep");
  }
  // A separate locked worktree shares the same team as the removable clone.
  const repo = path.join(home, "editor");
  const locked = path.join(home, "worktrees", "beta", "locked-1");
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { windowsHide: true });
  git("init", "-q");
  git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "fixture");
  git("worktree", "add", "-q", "-b", "swarm/beta/locked-1", locked);
  git("worktree", "lock", locked);
  store.setSwarmStatus("beta", "ACTIVE");
  store.addMember({
    swarmId: "beta", logicalName: "locked", threadId: "thread-locked", parentInstanceId: "coordinator#1",
    runState: "stopped", model: "offline", sandboxMode: "workspace-write", workspaceMode: "share",
    gitBranch: "swarm/beta/locked-1", workspacePath: locked
  });
  store.setSwarmStatus("beta", "COMPLETED");
  await all();
  await app.getByLabel("批量删除").selectOption("workspace");
  await show("删除预览");
  const confirm = app.getByRole("button", { name: "确认删除" });
  assert.ok(await confirm.isDisabled());
  await snap("delete");
  await click("取消");
  await show("编辑器 · 粘贴预览");
  // The agent prepares the manifest after the user opens the list. The entry
  // must appear without a manual refresh, a scan, or rebuilding list controls.
  await app.getByRole("searchbox").fill("编辑器");
  await all();
  const before = scans;
  const stage = (id) => storageCall(storage, owner, "swarm_manage", {
    action: "preview_delete",
    targets: [{ id, library: "current" }],
    scope: "workspace"
  });
  const staged = await stage("beta");
  assert.ok(!staged.isError);
  const deadline = new Date(staged.structuredContent.expires);
  const deadlineText = "有效至 " + (deadline.getMonth() + 1) + "月" + deadline.getDate() + "日";
  await show("查看待确认清单");
  assert.equal(scans, before);
  assert.equal(await app.getByRole("searchbox").inputValue(), "编辑器");
  assert.ok(await app.getByRole("checkbox", { name: "全选当前结果" }).isChecked());
  assert.ok(await view.evaluate(el => el.scrollTop > 0));
  assert.equal(await app.getByText(deadlineText).count(), 1);
  await view.evaluate(el => el.scrollTop = 0);
  await snap("pending-entry");
  await click("查看待确认清单 · 1 个团队");
  await show("删除预览");
  assert.equal(await app.getByText(deadlineText).count(), 1);
  await snap("pending-deadline");
  await show("已跳过 locked#1");
  await show("会话：thread-locked");
  await show("Git 工作树已锁定");
  await app.getByText("已跳过 locked#1", { exact: false }).scrollIntoViewIfNeeded();
  await snap("locked-worktree");
  const discard = app.getByRole("checkbox", { name: "确认丢弃独立目录" });
  await discard.check();
  const replacement = await stage("alpha");
  assert.ok(!replacement.isError);
  await show("查看新清单");
  await show("编辑器 · 渲染性能");
  assert.ok(await confirm.isDisabled());
  assert.equal(scans, before);
  await click("查看新清单");
  await show("编辑器 · 粘贴预览");
  assert.ok(!await discard.isChecked());
  assert.ok(await confirm.isDisabled());
  await app.getByRole("checkbox", { name: "确认丢弃独立目录" }).check();
  await confirm.click();
  await show("成功 1");
  assert.ok(!fs.existsSync(path.join(home, "clones", "alpha", "dev-1")));
  assert.ok(fs.existsSync(path.join(locked, ".git")));
  assert.equal(fs.readFileSync(path.join(home, "clones", "beta", "dev-1", "result"), "utf8"), "keep");
  assert.equal(store.getSwarm("active").status, "ACTIVE");
  // A long list should not resize the outer chat or conceal the first row.
  for (let i = 0; i < 23; i++) {
    const swarmId = "history-" + i;
    store.createSwarm({ swarmId, title: "历史团队 " + i, coordinatorModel: "offline", cwd: home, repoRoot: home, nowMs: historyTime });
    store.setSwarmBoardEndpoint(swarmId, null, null);
    if (i) store.setSwarmStatus(swarmId, "COMPLETED", historyTime);
  }
  await page.setViewportSize({ width: 740, height: 900 });
  await click("刷新存储");
  await app.getByRole("searchbox").fill("");
  await show("全部 26");
  const detached = app.locator("article").filter({ hasText: "历史团队 0" });
  assert.equal(await detached.locator(".issues").count(), 0);
  assert.equal(await detached.getByRole("button", { name: "归档", exact: true }).count(), 1);
  assert.equal(await height(), 480);
  assert.equal(await view.evaluate(el => el.ownerDocument.body.scrollHeight), 480);
  await view.evaluate(el => {
    const toolbar = el.shadowRoot.querySelector(".toolbar");
    el.scrollTop = toolbar.offsetTop - 54;
  });
  assert.ok(await view.evaluate(el => {
    const first = el.shadowRoot.querySelector("article");
    return first.getBoundingClientRect().top >= el.shadowRoot.querySelector(".batch").getBoundingClientRect().bottom;
  }));
  await snap("inline-list");
  await view.evaluate(el => el.scrollTop = el.scrollHeight);
  assert.ok(await view.evaluate(el => el.scrollTop > 2000));
  assert.equal(await height(), 480);
  showBoard = true;
  await page.evaluate(() => {
    const frame = document.querySelector("iframe");
    frame.srcdoc = frame.srcdoc;
  });
  await app.locator("#tab-members").click();
  await app.locator("#member-list").getByText("gpt-6.3-astra · ultra · fast").click();
  await app.locator("#member-meta").getByText("ultra · fast (2×)", {exact:true}).waitFor();
  await app.locator("#member-meta").getByText(/线程设置已核对|Thread settings verified/).waitFor();
  await snap("worker-settings");
  await app.locator("#drawer-close").click();
  await app.locator("#tab-board").click();
  await app.locator("#msg-30").waitFor();
  const board = app.locator("#current-team");
  assert.equal(await board.evaluate(el => el.clientHeight), 480);
  assert.ok(await board.evaluate(el => el.scrollTop > 0 && el.scrollHeight - el.clientHeight - el.scrollTop < 2));
  await snap("inline-board");
  const position = await board.evaluate(el => el.scrollTop);
  // Use the visible sticky button, without locator auto-scroll moving the feed.
  const tab = await app.getByRole("button", { name: "存储管理", exact: true }).boundingBox();
  await page.mouse.click(tab.x + tab.width / 2, tab.y + tab.height / 2);
  await show("全部 26");
  await click("‹ 看板");
  assert.equal(await board.evaluate(el => el.scrollTop), position);
  previousService = true;
  await click("存储管理");
  await show("仍连接旧版服务");
  await show("全部 26");
  assert.ok(await app.getByLabel("清理缓存", { exact: true }).first().isVisible());
  showBoard = false;
  const active = ["工作流优化 · 恢复与集成验收", "编辑器 · 渲染性能", "工作区权限核查"].map((title, i) => ({
    team: { title, id: "test" + i, library: "current" }, teamIndex: 10 + i,
    stage: i === 1 ? "checking" : "deleting",
    current: { kind: "history", name: "11111111-2222-4444-8888-00000000000" + i, bytes: 215961 }
  }));
  parallelPreview = {
    ...active[0], active, id: "11111111-2222-4444-8888-000000000000", scope: "all", teamCount: 29,
    remaining: 186, remainingBytes: 1620000000, total: 240, completed: 54, removedBytes: 136839168,
    skipped: 0, failed: 0, excludedTeams: 4
  };
  await page.setViewportSize({ width: 380, height: 900 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.evaluate(() => {
    const frame = document.querySelector("iframe");
    frame.srcdoc = frame.srcdoc;
  });
  await show("剩余 186 项");
  await show("并行处理 3 个团队");
  for (const entry of active) await show(entry.team.title);
  assert.equal(await app.getByRole("progressbar").getAttribute("value"), "54");
  assert.ok(await view.evaluate(el => el.scrollWidth <= el.clientWidth));
  await snap("parallel-cleanup");
  parallelPreview = {
    ...parallelPreview, stage: "finished", active: [], finishedAt: Date.now(),
    remaining: 0, completed: 240, excludedTeams: 1,
    results: [
      { library: "current", id: "excluded", status: "skipped", reason: "预览时排除" },
      { library: "current", id: "planned", status: "ok" }
    ]
  };
  await show("预览时排除");
  const details = await app.locator(".result details p").allTextContents();
  assert.match(details[0], /planned/);
  assert.match(details[1], /excluded/);
  await snap("cleanup-receipt");
  assert.deepEqual(errors, []);
  console.log(
    "PASS: packaged panel · storage, archive/restore, tracked Rust cleanup, lost read, remount without resubmitting, agent handoff and explicit delete"
  );
} finally {
  await browser?.close();
  await storage.stop();
  storage.close();
  store.close();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 4 });
}
