import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { createAccessProbe } from "../../src/engine/windows-access.js";
import { probeDirectoryAccess } from "../../src/engine/windows-directory-access.js";
import { assertRemovable } from "../../src/engine/removal-check.js";

const launch = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({spawn: launch}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  launch.mockReset();
});

function helper() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn()
  });
}

it("fails a stalled cold start once per batch and recovers without reusing a late reply", async () => {
  vi.stubEnv("SystemRoot", process.cwd());
  vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
  const slow = helper();
  launch.mockReturnValue(slow);
  const check = createAccessProbe("D", 15_000, value => value);
  const batch = Promise.allSettled([check(["a"]), check(["b"]), check(["c"])]);
  await vi.advanceTimersByTimeAsync(45_000);
  expect(launch).toHaveBeenCalledTimes(1);
  expect(slow.kill).toHaveBeenCalledOnce();
  for (const item of await batch) {
    expect(item).toMatchObject({status:"rejected", reason:{code:"ETIMEDOUT",phase:"startup"}});
  }
  const fresh = helper();
  launch.mockReturnValue(fresh);
  const next = check(["d"]);
  slow.stdout.end("READY\n0 0\n");
  fresh.stdout.write("READY\n1:5 0\n");
  expect(await next).toBe("5 0");
  expect(launch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1500);
  expect(fresh.stdin.writableEnded).toBe(true);
});

it("rejects a malformed batch before another directory can consume the delayed success", async () => {
  vi.stubEnv("SystemRoot", process.cwd());
  const broken = helper();
  launch.mockReturnValue(broken);
  const calls = Promise.allSettled([probeDirectoryAccess(["a"]), probeDirectoryAccess(["b"])]);
  broken.stdout.write("READY\n1:unexpected\n1:0 0\n");
  for (const result of await calls) expect(result).toMatchObject({status:"rejected", reason:{code:"EPROTO"}});
  expect(broken.stdin.writableEnded).toBe(true);
  expect(launch).toHaveBeenCalledOnce();
  const fresh = helper();
  launch.mockReturnValue(fresh);
  const retry = probeDirectoryAccess(["b"]);
  fresh.stdout.write("READY\n1:0 5\n");
  expect(await retry).toEqual([{index:0, access:"FILE_ADD_FILE", error:5}]);
  fresh.stdout.end();
});

it.runIf(process.platform === "win32")("does not accept a duplicate OK for the next removal", async () => {
  const duplicate = helper();
  launch.mockReturnValue(duplicate);
  const first = assertRemovable("first");
  duplicate.stdout.write("READY\n1:OK\n1:OK\n");
  await expect(first).resolves.toBeUndefined();
  await expect(assertRemovable("second")).rejects.toMatchObject({code:"PERMISSION_DENIED", issues:[{code:"probe"}]});
});
