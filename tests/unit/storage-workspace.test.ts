import path from "node:path";
import { expect, it, vi } from "vitest";
import { verifyCache } from "../../src/engine/storage-workspace.js";

const git = vi.hoisted(() => ({ drained: false }));
vi.mock("../../src/engine/storage-cache.js", () => ({ assertCachePath: () => "node_modules" }));
vi.mock("node:child_process", () => ({
  execFile(_bin: string, args: string[], _options: unknown, done: (err: Error | null, out?: unknown) => void) {
    if (args.includes("ls-tree")) return done(Error("cannot read HEAD"));
    if (args.includes("ls-files")) {
      setImmediate(() => {
        git.drained = true;
        done(null, { stdout: "" });
      });
      return;
    }
    done(null, { stdout: args.includes("rev-parse") ? path.resolve(".") : "" });
  }
}));

it("waits for slower Git checks even if another cache preflight fails immediately", async () => {
  await expect(verifyCache(path.resolve("."), {
    kind: "node", dir: "node_modules", instance: "dev#1", identity: "test", bytes: 1, files: 1, changed: 0
  })).rejects.toThrow(/无法核验 Git/);
  expect(git.drained).toBe(true);
});
