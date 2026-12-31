import { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import * as directories from "../../src/engine/windows-directory-access.js";
import { prepareOwnedDirectories } from "../../src/engine/owned-directories.js";
import { assertRemovable } from "../../src/engine/removal-check.js";

it.runIf(process.platform === "win32")("shares one Windows probe across concurrent callers without caching access or mixing indices", async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "swarm-probe-")));
  const missing = path.join(root, "待创建 & spaces");
  const launches = vi.spyOn(ChildProcess.prototype as ChildProcess & {
    spawn(options: { file: string }): number;
  }, "spawn");
  try {
    const results = await Promise.all([
      directories.probeDirectoryAccess([root, missing]),
      directories.probeDirectoryAccess([root]),
      directories.probeDirectoryAccess([missing, root])
    ]);
    expect(results.map(list => list.map(i => [i.index, i.access]))).toEqual([
      [[1,"WRITE_DAC"],[1,"FILE_ADD_FILE"]], [], [[0,"WRITE_DAC"],[0,"FILE_ADD_FILE"]]
    ]);
    fs.mkdirSync(missing);
    expect(await directories.probeDirectoryAccess([missing])).toEqual([]);
    expect(launches.mock.calls.map(([o]) => path.basename(o.file))).toEqual(["swarm-access.exe"]);
  } finally {
    launches.mockRestore();
    fs.rmSync(root, {recursive:true, force:true});
  }
});

it.runIf(process.platform === "win32")("keeps probe startup timeouts distinct from an ACL denial", async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "swarm-timeout-")));
  const probe = vi.spyOn(directories, "probeDirectoryAccess").mockRejectedValue(
    Object.assign(Error("probe timeout"), {code:"ETIMEDOUT", phase:"startup", backend:"managed"})
  );
  try {
    await expect(prepareOwnedDirectories("workspace-write", root, ["out/**"])).rejects.toMatchObject({
      code: "PERMISSION_DENIED", details: {
        stage: "owned_paths_preflight", probe: {code:"ETIMEDOUT", phase:"startup", backend:"managed"}
      }
    });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(root, "out"))).toBe(true);
  } finally {
    probe.mockRestore();
    fs.rmSync(root, {recursive:true, force:true});
  }
});

it.runIf(process.platform === "win32")("walks long Windows paths without deleting or rejecting valid Unicode files", async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "swarm-long-")));
  const deep = path.join(root, ...Array(10).fill("子目录-boundary-123456789012345"));
  const file = path.join(deep, "样片 & sample.pyz");
  try {
    fs.mkdirSync(deep, {recursive:true});
    fs.writeFileSync(file, "preserve");
    expect(file.length).toBeGreaterThan(260);
    await expect(assertRemovable(root)).resolves.toBeUndefined();
    expect(fs.readFileSync(file, "utf8")).toBe("preserve");
  } finally {
    fs.rmSync(root, {recursive:true, force:true});
  }
});
