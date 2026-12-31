import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { createAccessProbe } from "../../src/engine/windows-access.js";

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
  const check = createAccessProbe("D", 15_000);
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
  fresh.stdout.write("READY\n5 0\n");
  expect(await next).toBe("5 0");
  expect(launch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1500);
  expect(fresh.stdin.writableEnded).toBe(true);
});
