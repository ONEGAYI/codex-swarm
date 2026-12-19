import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(root, "dist");

if (process.argv.includes("--clean")) {
  fs.rmSync(distDir, { recursive: true, force: true });
  process.exit(0);
}

const from = path.join(root, "src", "ui", "static");
const to = path.join(distDir, "ui", "static");
fs.mkdirSync(to, { recursive: true });
for (const name of fs.readdirSync(from)) {
  fs.copyFileSync(path.join(from, name), path.join(to, name));
}

const { bundlePanel } = await import("../dist/ui/panel-bundle.js");
fs.writeFileSync(path.join(to, "swarm-app.html"), await bundlePanel());
