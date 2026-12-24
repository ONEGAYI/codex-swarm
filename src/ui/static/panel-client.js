import { storageView } from "./storage.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Inline frames grow to their document height. Bound the two scrollports,
// not the iframe viewport (which can initially be tiny or arbitrarily tall).
function panelSize(send) {
  const html = document.documentElement;
  const context = {};
  let lastHeight;
  function report() {
    if (!html.hasAttribute("data-inline")) return;
    const height = Math.ceil(document.body.getBoundingClientRect().height);
    if (height > 0 && height !== lastHeight) {
      lastHeight = height;
      send({ method: "ui/notifications/size-changed", params: { height } });
    }
  }
  const observer = new ResizeObserver(report);
  observer.observe(document.body);
  return {
    update(patch) {
      Object.assign(context, patch);
      const { displayMode, containerDimensions: bounds } = context;
      const inline = displayMode ? displayMode === "inline" : !bounds?.height;
      html.toggleAttribute("data-inline", inline);
      if (!inline) {
        lastHeight = undefined;
        html.style.setProperty("--panel-height", "100dvh");
        return;
      }
      const limit = bounds?.maxHeight ?? bounds?.height;
      const height = Number.isFinite(limit) && limit > 0 ? Math.min(480, limit) : 480;
      html.style.setProperty("--panel-height", height + "px");
      report();
    },
    close: () => observer.disconnect()
  };
}

// Only the parent host can resolve requests. A tool-result notification may be
// from the initial launcher or another operation and is never an RPC response.
function hostBridge() {
  let serial = 0,
    ready,
    closed = false;
  const pending = new Map();
  const send = (msg) => parent.postMessage({ jsonrpc: "2.0", ...msg }, "*");
  const size = panelSize(send);
  function rpc(method, params, timeout = 12000) {
    if (closed) throw Error("侧栏连接已关闭，请重新打开。");
    return new Promise((resolve, reject) => {
      const id = ++serial;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Error("请求超时，请刷新核对。"));
      }, timeout);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        pending.delete(id);
        if (msg.error) reject(Error(msg.error.message));
        else resolve(msg.result);
      });
      send({ id, method, params });
    });
  }
  window.addEventListener("message", (e) => {
    const m = e.data;
    if (e.source !== parent || m?.jsonrpc !== "2.0") return;
    if (m.method === "ui/resource-teardown") {
      closed = true;
      size.close();
      for (const resolve of pending.values()) resolve({ error: { message: "侧栏已关闭" } });
      send({ id: m.id, result: {} });
    } else if (!closed && m.method === "ui/notifications/host-context-changed") {
      size.update(m.params);
    } else if (!m.method) pending.get(m.id)?.(m);
  });
  return async (name, args, timeout) => {
    ready ??= rpc("ui/initialize", {
      appInfo: { name: "Swarm", version: "1.0.0" },
      appCapabilities: {},
      protocolVersion: "2026-01-26"
    })
      .then((result) => {
        send({ method: "ui/notifications/initialized", params: {} });
        size.update(result?.hostContext);
      })
      .catch((err) => {
        ready = null;
        throw err;
      });
    await ready;
    const result = await rpc("tools/call", { name, arguments: args }, timeout);
    if (result?.isError || !result?.structuredContent) {
      const error = Error(result?.content?.[0]?.text || "没有收到看板数据，请刷新。");
      error.code = result?.structuredContent?.code;
      throw error;
    }
    return result.structuredContent;
  };
}

export function createPanel(refresh, pause) {
  const call = hostBridge();
  const watch = (args) => call("swarm_board", args);
  const board = document.getElementById("current-team");
  const management = document.getElementById("management");
  const root = management.attachShadow({ mode: "open" });
  root.append(document.getElementById("storage-template").content.cloneNode(true));
  const showStorage = storageView(root, call, () => {
    management.hidden = true;
    board.hidden = false;
    board.scrollTop = scroll;
    if (!current) void refresh();
  });
  let first,
    current,
    scroll = 0;
  function manage() {
    scroll = board.scrollTop;
    pause();
    board.hidden = true;
    management.hidden = false;
    management.scrollTop = 0;
    showStorage(Boolean(current));
  }
  document.getElementById("storageTab").onclick = manage;
  // No team: storage is the home screen. Offer a way back when a team starts
  // without replacing a preview or interrupting a pending confirmation.
  setInterval(async () => {
    if (document.hidden || management.hidden || current) return;
    try {
      const data = await call("swarm_dashboard", {});
      root.getElementById("back").hidden = data.status === "EMPTY";
    } catch {}
  }, 5000);

  async function catalog() {
    first = await watch({ action: "watch" });
    current = first.id;
    if (first.empty) {
      manage();
      return { swarms: [] };
    }
    return {
      swarms: [{ swarmId: first.id, title: first.snapshot.status.title, status: first.snapshot.swarmStatus }]
    };
  }
  function stream(id) {
    const events = new EventTarget();
    let closed = false;
    events.close = () => {
      closed = true;
    };
    async function loop() {
      let batch = first,
        cursor,
        lastSnapshot;
      first = null;
      while (!closed) {
        if (document.hidden || !management.hidden) {
          await sleep(400);
          continue;
        }
        try {
          batch ??= await watch({ action: "watch", id, cursor });
          if (closed) return;
          if (batch.reset || batch.empty || batch.id !== id) {
            await refresh();
            if (!closed) await sleep(2000);
            batch = null;
            continue;
          }
          events.onopen?.();
          // Repeated offline snapshots must not reset pagination and playback.
          const signature = batch.snapshot?.readOnly ? JSON.stringify(batch.snapshot) : null;
          const updates =
            signature && signature === lastSnapshot
              ? []
              : batch.snapshot
                ? [{ ...batch.snapshot, type: "snapshot" }]
                : batch.events;
          lastSnapshot = signature;
          for (const data of updates)
            events.dispatchEvent(new MessageEvent(data.type, { data: JSON.stringify(data) }));
          cursor = batch.cursor;
          const readOnly = batch.snapshot?.readOnly;
          batch = null;
          await sleep(readOnly ? 5000 : 60);
        } catch {
          if (!closed) events.onerror?.();
          await sleep(1500);
        }
      }
    }
    queueMicrotask(loop);
    return events;
  }
  async function api(id, resource, body) {
    if (resource === "/api/swarms?all=true") return catalog();
    if (resource === "messages") return call("swarm_board_action", { action: "post", id, ...body }, 120000);
    if (resource === "actions")
      return call(
        "swarm_board_action",
        { action: "stop", id, instance: body.instance, force: body.force },
        120000
      );
    if (resource.startsWith("briefs/"))
      return watch({ action: "brief", id, seq: Number(resource.split("/")[1]) });
    if (resource.startsWith("messages?"))
      return watch({
        action: "history",
        id,
        before: Number(new URLSearchParams(resource.split("?")[1]).get("before"))
      });
    throw Error("未知看板请求");
  }
  function confirmStop(text) {
    const dialog = document.getElementById("ask");
    dialog.querySelector("p").textContent = text;
    dialog.returnValue = "no";
    for (const button of dialog.querySelectorAll("button")) button.onclick = () => dialog.close(button.value);
    return new Promise((resolve) => {
      dialog.onclose = () => resolve(dialog.returnValue === "yes");
      dialog.showModal();
    });
  }
  const viewer = document.createElement("dialog");
  viewer.id = "artifact";
  viewer.onclick = () => viewer.close();
  document.body.append(viewer);
  const loader = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting) continue;
      loader.unobserve(target);
      const id = current;
      watch({ action: "frame", id, path: target.dataset.frame })
        .then(({ src }) => {
          if (id !== current || !target.isConnected) return;
          target.src = src;
          target.closest("button").onclick = () => {
            viewer.replaceChildren(target.cloneNode());
            viewer.showModal();
          };
        })
        .catch((err) => {
          target.alt = err.message + " · " + target.dataset.frame;
        });
    }
  });
  const feed = document.getElementById("message-feed");
  new MutationObserver(() => {
    loader.disconnect();
    for (const img of feed.querySelectorAll("img[data-frame]:not([src])")) loader.observe(img);
  }).observe(feed, { childList: true, subtree: true });
  return { api, stream, confirmStop };
}
