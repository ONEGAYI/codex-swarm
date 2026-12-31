import fs from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(root, "dist");

if (process.argv.includes("--clean")) {
  fs.rmSync(distDir, { recursive: true, force: true });
  process.exit(0);
}

const from = path.join(root, "src", "ui", "static");
const source = path.join(root, "src", "engine", "windows-access.cs");
const engine = path.join(distDir, "engine");
fs.copyFileSync(source, path.join(engine, "windows-access.cs"));
if (process.platform === "win32") {
  // The inbox .NET Framework compiler produces an AnyCPU helper with the
  // caller's token. No native Node addon or per-worker compilation is needed.
  const compiler = path.join(process.env.SystemRoot, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe");
  execFileSync(compiler, ["/nologo", "/noconfig", "/reference:System.dll", "/target:exe",
    "/platform:anycpu", "/optimize+", "/out:" + path.join(engine, "swarm-access.exe"), source],
    { windowsHide: true, stdio: "inherit" });
}
const to = path.join(distDir, "ui", "static");
fs.mkdirSync(to, { recursive: true });
for (const name of fs.readdirSync(from)) {
  fs.copyFileSync(path.join(from, name), path.join(to, name));
}

const { bundlePanel } = await import("../dist/ui/panel-bundle.js");
fs.writeFileSync(path.join(to, "swarm-app.html"), await bundlePanel());
