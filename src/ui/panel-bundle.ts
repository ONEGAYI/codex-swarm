import fs from "node:fs";
import { fileURLToPath } from "node:url";

// Run at packaging time (or directly from source in tests). The installed
// plugin only reads the resulting self-contained MCP resource.
export async function bundlePanel() {
  const { build } = await import("esbuild");
  const dir = fileURLToPath(new URL("./static/", import.meta.url));
  const read = (file: string) => fs.readFileSync(dir + file, "utf8");
  const js = await build({
    absWorkingDir: dir,
    entryPoints: ["app.js"],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "es2022",
    charset: "utf8",
    minify: true
  });
  const icons = read("icons.svg")
    .replaceAll('<symbol id="', '<symbol id="swarm-icon-')
    .replace("<svg ", '<svg style="display:none" ');
  const bee = "data:image/png;base64," + fs.readFileSync(dir + "bee.png", "base64");
  return read("index.html")
    .replace('lang="en"', 'lang="zh-CN" data-panel')
    .replace(/<link rel="icon".*\n/, "")
    .replace(
      '<link rel="stylesheet" href="/static/styles.css" />',
      () => "<style>" + read("styles.css") + read("panel.css") + "</style>"
    )
    .replace('<script type="module" src="/static/app.js"></script>', "")
    .replace("<body>", () => "<body>" + icons + '<div id="current-team">')
    .replace(
      '<button id="lang-btn"',
      '<button id="storageTab" type="button">存储管理</button><button id="lang-btn"'
    )
    .replace(
      "</body>",
      () => `</div>${read("panel.html")}<dialog id="ask"><div>
      <p></p><button value="no">取消</button><button value="yes" class="danger">确认停止</button>
      </div></dialog><script>${js.outputFiles[0]!.text}</script></body>`
    )
    .replaceAll("/static/icons.svg#", "#swarm-icon-")
    .replaceAll("/static/bee.png", bee);
}
