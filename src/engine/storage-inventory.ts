import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parentPort, Worker, workerData } from "node:worker_threads";
import { inspectWorkspace, type CacheEntry } from "./storage-cache.js";

type Job = { dir: string; instance: string };
type Reading = { bytes: number; caches: CacheEntry[] };
type Task = { job: Job; resolve: (value: Reading | null) => void };

// Only aggregate directory metadata crosses this boundary. No SQLite handles,
// host methods, plan tokens or mutation callbacks are available to a scanner.
async function read(job: Job, dedicated = false): Promise<Reading | null> {
  try {
    const { bytes, caches } = await inspectWorkspace(job.dir, job.instance, dedicated);
    return { bytes, caches };
  } catch {
    return null;
  }
}

if (parentPort && workerData === "swarm-inventory") {
  parentPort.on("message", async (job: Job) => parentPort!.postMessage(await read(job, true)));
}

// Small lists are faster in-process. Large lists distribute synchronous file
// stats across a bounded group of short-lived readers, not the MCP event loop.
async function measure(jobs: Task[], stopped: () => boolean) {
  const count = Math.min(14, os.availableParallelism() - 2, jobs.length);
  let cursor = 0;
  const threaded = jobs.length >= 12 && count > 1 && import.meta.url.endsWith(".js");
  async function drain() {
    let worker: Worker | undefined;
    try {
      while (cursor < jobs.length) {
        const task = jobs[cursor++]!;
        if (stopped()) {
          task.resolve(null);
          continue;
        }
        const { job } = task;
        if (threaded) {
          try {
            worker ??= new Worker(new URL(import.meta.url), {
              workerData: "swarm-inventory", execArgv: [], env: {}, resourceLimits: { maxOldGenerationSizeMb: 96 }
            });
            const result = await new Promise<Reading | null>((resolve, reject) => {
              const onExit = () => reject(Error("Inventory reader stopped"));
              worker!.once("exit", onExit);
              worker!.once("error", reject);
              worker!.once("message", (data: Reading | null) => {
                worker!.off("exit", onExit);
                worker!.off("error", reject);
                resolve(data);
              });
              worker!.postMessage(job);
            });
            task.resolve(result);
            continue;
          } catch {
            await worker?.terminate();
            worker = undefined;
          }
        }
        task.resolve(stopped() ? null : await read(job));
      }
    } finally {
      await worker?.terminate();
    }
  }
  await Promise.all(Array.from({ length: threaded ? count : Math.min(2, jobs.length) }, drain));
}

// Display-only snapshots. A watcher must be live before measuring; a changed
// tree, a listener error or timeout invalidates all readings for that team.
// Preview and execution always measure the filesystem directly.
export class WorkspaceInventory {
  constructor(private readonly watchChanges = true) {}
  private readonly active = new Map<string, Promise<Reading | null>>();
  private readonly queue: Task[] = [];
  private draining?: Promise<void>;
  private closed = false;
  private readonly groups = new Map<string, {
    watcher: fs.FSWatcher;
    timer: NodeJS.Timeout;
    entries: Map<string, Reading>;
  }>();

  invalidate(dir: string) {
    const key = path.dirname(dir);
    for (const pathName of this.active.keys()) if (path.dirname(pathName) === key) this.active.delete(pathName);
    const group = this.groups.get(key);
    if (group) {
      this.groups.delete(key);
      group.watcher.close();
      clearTimeout(group.timer);
    }
  }

  private watch(dir: string) {
    if (this.closed || !this.watchChanges) return;
    if (process.platform !== "win32" && process.platform !== "darwin") return;
    const key = path.dirname(dir);
    const current = this.groups.get(key);
    if (current) return current;
    if (this.groups.size >= 128) return;
    try {
      const expire = () => {
        if (this.groups.get(key)?.watcher === watcher) this.invalidate(dir);
      };
      const watcher = fs.watch(key, { persistent: false, recursive: true }, expire);
      watcher.on("error", expire);
      const group = { watcher, timer: setTimeout(expire, 60_000).unref(), entries: new Map<string, Reading>() };
      this.groups.set(key, group);
      return group;
    } catch {
      return;
    }
  }

  // Both libraries enqueue synchronously and share the same concurrency cap.
  private async drain() {
    try {
      while (this.queue.length) await measure(this.queue.splice(0), () => this.closed);
    } finally {
      this.draining = undefined;
    }
  }

  scan(jobs: Job[], reuse: boolean) {
    return Promise.all(jobs.map(job => {
      if (this.closed) return null;
      const { dir } = job;
      const entries = this.watch(dir)?.entries;
      const prior = reuse && entries?.get(dir);
      if (prior && prior.caches.every(c => c.instance === job.instance)) return prior;
      const active = this.active.get(dir);
      if (active) return active;
      entries?.delete(dir);
      const pending: Promise<Reading | null> = new Promise<Reading | null>(resolve => {
        this.queue.push({ job, resolve });
      }).then(result => {
        if (this.active.get(dir) === pending) {
          this.active.delete(dir);
          if (result) entries?.set(dir, result);
        }
        return result;
      });
      this.active.set(dir, pending);
      this.draining ??= Promise.resolve().then(() => this.drain());
      return pending;
    }));
  }

  async close() {
    this.closed = true;
    for (const task of this.queue.splice(0)) task.resolve(null);
    this.active.clear();
    for (const group of this.groups.values()) {
      group.watcher.close();
      clearTimeout(group.timer);
    }
    this.groups.clear();
    await this.draining;
  }
}
