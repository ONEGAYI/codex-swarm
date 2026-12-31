import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AppServerClient, resolveAppServerUrl } from "../../src/protocol/app-server-client.js";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-server-retry-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function serverScript(body: string): string {
  return `
    const readline = require("node:readline");
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    function send(value) { process.stdout.write(JSON.stringify(value) + "\\n"); }
    rl.on("line", (line) => {
      const msg = JSON.parse(line);
      ${body}
    });
  `;
}

describe("AppServerClient initial startup retry", () => {
  it("uses one transport decision for stdio and remote App Servers", () => {
    const env = {CODEX_APP_SERVER_URL: "wss://example.invalid"};
    expect(resolveAppServerUrl("stdio://", env)).toBeUndefined();
    expect(resolveAppServerUrl(undefined, {CODEX_APP_SERVER_URL:" stdio:// "})).toBeUndefined();
    expect(resolveAppServerUrl(undefined, env)).toBe(env.CODEX_APP_SERVER_URL);
    expect(resolveAppServerUrl("", env)).toBeUndefined();
    expect(() => new AppServerClient({serverUrl:"http://example.invalid"})).toThrow(/CODEX_APP_SERVER_URL/);
  });

  it("reports an MXC startup rejection before thread/read instead of retrying a legacy backend", async () => {
    const client = new AppServerClient({
      codexBin: process.execPath,
      args: ["-e", 'console.error("unsupported value mxc for windows.sandbox");process.exitCode=2', "windows.sandbox=mxc"],
      maxReconnectAttempts: 0
    });
    try {
      await expect(client.start()).rejects.toMatchObject({
        code:"PERMISSION_DENIED", details:{stage:"windows_sandbox_preflight", requested:"mxc"}
      });
    } finally {
      await client.close();
    }
  });

  it("recovers when early child processes exit before handshake", async () => {
    const dir = tempDir();
    const countPath = path.join(dir, "starts.json");
    const script = `
      const fs = require("node:fs");
      const file = process.env.START_COUNT_FILE;
      let n = fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) : 0;
      n += 1; fs.writeFileSync(file, String(n));
      if (n < 3) process.exit(9);
    ` + serverScript(`
      if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: {} });
    `);
    const client = new AppServerClient({
      codexBin: process.execPath,
      args: ["-e", script],
      env: { ...process.env, START_COUNT_FILE: countPath },
      maxReconnectAttempts: 3,
      reconnectDelayMs: 5
    });
    try {
      await client.start();
      expect(client.isConnected()).toBe(true);
      expect(fs.readFileSync(countPath, "utf8")).toBe("3");
    } finally {
      await client.close();
    }
  });

  it("retries a failed initialize handshake", async () => {
    const dir = tempDir();
    const countPath = path.join(dir, "handshakes.json");
    const script = `
      const fs = require("node:fs");
      const file = process.env.HANDSHAKE_COUNT_FILE;
      const attempt = (fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) : 0) + 1;
      fs.writeFileSync(file, String(attempt));
    ` + serverScript(`
      if (msg.method === "initialize") {
        if (attempt < 2) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "temporary" } });
        else send({ jsonrpc: "2.0", id: msg.id, result: {} });
      }
    `);
    const client = new AppServerClient({
      codexBin: process.execPath,
      args: ["-e", script],
      env: { ...process.env, HANDSHAKE_COUNT_FILE: countPath },
      maxReconnectAttempts: 2,
      reconnectDelayMs: 5
    });
    try {
      await client.start();
      expect(client.isConnected()).toBe(true);
      expect(fs.readFileSync(countPath, "utf8")).toBe("2");
    } finally {
      await client.close();
    }
  });

  it("does not retry a permanent initialize protocol error", async () => {
    const dir = tempDir();
    const countPath = path.join(dir, "starts.json");
    const script = `
      const fs = require("node:fs");
      const file = process.env.START_COUNT_FILE;
      const attempt = (fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) : 0) + 1;
      fs.writeFileSync(file, String(attempt));
    ` + serverScript(`
      if (msg.method === "initialize") send({
        jsonrpc: "2.0", id: msg.id,
        error: { code: -32601, message: "Method not found" }
      });
    `);
    const client = new AppServerClient({
      codexBin: process.execPath,
      args: ["-e", script],
      env: { ...process.env, START_COUNT_FILE: countPath },
      maxReconnectAttempts: 4,
      reconnectDelayMs: 1
    });
    await expect(client.start()).rejects.toMatchObject({
      code: "APP_SERVER_RPC_ERROR",
      details: { rpcCode: -32601 }
    });
    expect(fs.readFileSync(countPath, "utf8")).toBe("1");
    await client.close();
  });

  it("stops after the configured retry count", async () => {
    const dir = tempDir();
    const countPath = path.join(dir, "starts.json");
    const script = `
      const fs = require("node:fs");
      const file = process.env.START_COUNT_FILE;
      const n = (fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) : 0) + 1;
      fs.writeFileSync(file, String(n)); process.exit(9);
    `;
    const client = new AppServerClient({
      codexBin: process.execPath,
      args: ["-e", script],
      env: { ...process.env, START_COUNT_FILE: countPath },
      maxReconnectAttempts: 2,
      reconnectDelayMs: 1
    });
    await expect(client.start()).rejects.toBeDefined();
    expect(fs.readFileSync(countPath, "utf8")).toBe("3");
    await client.close();
  });

  it("cancels startup retries during close", async () => {
    const client = new AppServerClient({
      codexBin: process.execPath,
      args: ["-e", "process.exit(9)"],
      maxReconnectAttempts: 5,
      reconnectDelayMs: 500
    });
    const starting = client.start();
    const startupOutcome = starting.then(
      () => ({ fulfilled: true as const }),
      (error: unknown) => ({ fulfilled: false as const, error })
    );
    await new Promise((resolve) => setTimeout(resolve, 80));
    await client.close();
    await expect(startupOutcome).resolves.toMatchObject({ fulfilled: false });
    expect(client.isConnected()).toBe(false);
  });

  it("does not replay an RPC after an established connection drops", async () => {
    const dir = tempDir();
    const callsPath = path.join(dir, "calls.json");
    const script = `
      const fs = require("node:fs");
      const file = process.env.CALLS_FILE;
      const calls = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
    ` + serverScript(`
      if (msg.method === "initialize") { send({ jsonrpc: "2.0", id: msg.id, result: {} }); return; }
      if (msg.method === "test/nonIdempotent") {
        calls.push(msg.method); fs.writeFileSync(file, JSON.stringify(calls)); process.exit(12);
      }
    `);
    const client = new AppServerClient({
      codexBin: process.execPath,
      args: ["-e", script],
      env: { ...process.env, CALLS_FILE: callsPath },
      autoReconnect: true,
      reconnectDelayMs: 5,
      maxReconnectAttempts: 1
    });
    try {
      await client.start();
      await expect(client.request("test/nonIdempotent", { charge: true })).rejects.toMatchObject({
        code: "APP_SERVER_RPC_ERROR"
      });
      const deadline = Date.now() + 2_000;
      while (!client.isConnected() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(client.isConnected()).toBe(true);
      expect(JSON.parse(fs.readFileSync(callsPath, "utf8"))).toEqual(["test/nonIdempotent"]);
    } finally {
      await client.close();
    }
  });
});
