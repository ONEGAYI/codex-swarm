import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SwarmStore } from "../../src/store/swarm-store.js";

describe("store/SwarmStore WAL projection", () => {
  let tmpDir: string;
  let store: SwarmStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-store-"));
    store = new SwarmStore(path.join(tmpDir, "state.sqlite"));
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("persists a swarm with its main channel and coordinator in relational WAL tables", () => {
    const { swarm, coordinator } = store.createSwarm({
      swarmId: "swarm-1",
      cwd: "D:\\repo",
      repoRoot: "D:\\repo",
      title: "Parser Rewrite",
      coordinatorModel: "gpt-6.2-sol",
      nowMs: 1_000
    });

    expect(swarm.swarmId).toBe("swarm-1");
    expect(swarm.title).toBe("Parser Rewrite");
    expect(coordinator.instanceId).toBe("coordinator#1");
    expect(coordinator.channels).toEqual(["main"]);

    const channels = store.listChannels("swarm-1");
    expect(channels).toHaveLength(1);
    expect(channels[0].channelName).toBe("main");
    expect(channels[0].subscriberCount).toBe(1);

    expect(fs.existsSync(path.join(tmpDir, "swarms"))).toBe(false);
    const db = new DatabaseSync(path.join(tmpDir, "state.sqlite"), { readOnly: true });
    try {
      expect(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = ? ORDER BY name")
          .all("table")
          .map((row) => row.name)
      ).toEqual([
        "channel_events", "channels", "members", "message_mentions", "messages", "monitor_alerts",
        "storage_policy", "storage_protection", "swarms"
      ]);
      expect(store.archiveDays("current")).toBe(7);
      expect(store.archiveDays("legacy")).toBe(0);
      expect(store.archiveTime("swarm-1")).toBeNull();
      expect(db.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
    } finally {
      db.close();
    }
    const reloaded = new SwarmStore(path.join(tmpDir, "state.sqlite"), { readOnly: true });
    expect(reloaded.getSwarm("swarm-1")).toEqual(swarm);
    expect(reloaded.listMembers("swarm-1")).toEqual([coordinator]);
    reloaded.close();
  });

  it("migrates pre-speed members on write, preserving effort and tier across reopen", () => {
    const sqlite = path.join(tmpDir, "state.sqlite");
    store.createSwarm({ swarmId: "settings", cwd: tmpDir, repoRoot: null, coordinatorModel: "model", coordinatorEffort: "max" });
    store.close();
    const old = new DatabaseSync(sqlite);
    old.exec("ALTER TABLE members DROP COLUMN service_tier");
    if (old.prepare("PRAGMA table_info(members)").all().some(c => c.name === "speed_multiplier"))
      old.exec("ALTER TABLE members DROP COLUMN speed_multiplier");
    old.close();
    const legacy = new SwarmStore(sqlite, { readOnly: true });
    expect(legacy.listMembers("settings")[0]).toMatchObject({effort:"max", serviceTier:null});
    legacy.close();
    store = new SwarmStore(sqlite);
    store.updateMemberRuntime("settings", "coordinator#1", {
      effort: "persistent", serviceTier: "priority", speedMultiplier: 1.5
    });
    store.close();
    store = new SwarmStore(sqlite);
    expect(store.listMembers("settings")[0]).toMatchObject({effort:"persistent", serviceTier:"priority", speedMultiplier:1.5});
  });

  it("supports high-volume direct relational writes and concurrent read-only WAL queries without replay", () => {
    const sqlite = path.join(tmpDir, "state.sqlite");
    store.createSwarm({ swarmId: "replay", cwd: tmpDir, repoRoot: null, coordinatorModel: "model" });
    for (let n = 1; n <= 258; n++) {
      store.appendMessage({
        swarmId: "replay",
        senderInstanceId: "coordinator#1",
        senderName: "coordinator",
        kind: "discovery",
        text: String(n)
      });
    }
    const reader = new SwarmStore(sqlite, { readOnly: true });
    expect(reader.getSwarm("replay")?.headSeq).toBe(258);
    expect(reader.queryMessages({ swarmId: "replay", since: 255 }).map((m) => m.bodyText)).toEqual(["256", "257", "258"]);
    expect(reader.getMemberByInstanceId("replay", "coordinator#1")?.lastPostSeq).toBe(258);
    reader.close();
  });

  it("enforces unique active logical_name and increments generation after kill", () => {
    store.createSwarm({
      swarmId: "s1",
      cwd: "D:\\repo",
      repoRoot: "D:\\repo",
      coordinatorModel: "gpt-6.2-sol"
    });

    const v1 = store.addMember({
      swarmId: "s1",
      logicalName: "verifier",
      parentInstanceId: "coordinator#1",
      model: "gpt-6.2-sol",
      sandboxMode: "read-only",
      workspaceMode: "inherit",
      workspacePath: "D:\\repo"
    });
    expect(v1.instanceId).toBe("verifier#1");
    expect(v1.generation).toBe(1);

    expect(() =>
      store.addMember({
        swarmId: "s1",
        logicalName: "verifier",
        parentInstanceId: "coordinator#1",
        model: "gpt-6.2-sol",
        sandboxMode: "read-only",
        workspaceMode: "inherit",
        workspacePath: "D:\\repo"
      })
    ).toThrow(/NAME_ALREADY_ACTIVE|already active/i);

    const killed = store.markMemberKilled({
      swarmId: "s1",
      instanceId: "verifier#1",
      archiveRef: "refs/swarm-archive/s1/verifier-1"
    });
    expect(killed.phase).toBe("KILLED");
    expect(killed.runState).toBe("killed");
    expect(killed.isCurrentAlias).toBe(false);

    const v2 = store.addMember({
      swarmId: "s1",
      logicalName: "verifier",
      parentInstanceId: "coordinator#1",
      model: "gpt-6.2-sol",
      sandboxMode: "read-only",
      workspaceMode: "inherit",
      workspacePath: "D:\\repo"
    });
    expect(v2.instanceId).toBe("verifier#2");
    expect(v2.generation).toBe(2);
    expect(store.getActiveMemberByName("s1", "verifier")?.instanceId).toBe("verifier#2");
  });

  it("keeps join and exit boundaries independent of wall time, cursors and subsequent updates", () => {
    const swarmId = "replay-clock";
    store.createSwarm({ swarmId, cwd: tmpDir, repoRoot: null, coordinatorModel: "model", nowMs: 10 });
    const post = () => store.appendMessage({ swarmId, senderInstanceId: "coordinator#1", senderName: "coordinator", kind: "message", text: "ping", nowMs: 10 });
    post();
    const worker = store.addMember({ swarmId, logicalName: "worker", parentInstanceId: "coordinator#1", model: "model",
      sandboxMode: "read-only", workspaceMode: "inherit", workspacePath: tmpDir, initialCursorSeq: 0, nowMs: 10 });
    post();
    store.markMemberKilled({ swarmId, instanceId: worker.instanceId, nowMs: 10 });
    post();
    store.updateMemberRuntime(swarmId, worker.instanceId, { waitSince: 3 });
    store.markMemberKilled({ swarmId, instanceId: worker.instanceId });
    expect(store.getMemberByInstanceId(swarmId, worker.instanceId)).toMatchObject({ joinedAfterSeq: 1, leftAfterSeq: 2 });
  });

  it("tracks parent_member ownership trees and recursive descendants", () => {
    store.createSwarm({
      swarmId: "s1",
      cwd: "D:\\repo",
      repoRoot: "D:\\repo",
      coordinatorModel: "gpt-6.2-sol"
    });
    const parser = store.addMember({
      swarmId: "s1",
      logicalName: "parser",
      parentInstanceId: "coordinator#1",
      model: "gpt-6.2-sol",
      sandboxMode: "workspace-write",
      workspaceMode: "share",
      workspacePath: "D:\\wt\\parser-1",
      ownedPaths: ["src/parser/**"]
    });
    const helper = store.addMember({
      swarmId: "s1",
      logicalName: "lexer-helper",
      parentInstanceId: parser.instanceId,
      model: "gpt-6.2-sol",
      sandboxMode: "workspace-write",
      workspaceMode: "share",
      workspacePath: "D:\\wt\\lexer-helper-1"
    });
    const subHelper = store.addMember({
      swarmId: "s1",
      logicalName: "token-check",
      parentInstanceId: helper.instanceId,
      model: "gpt-6.2-sol",
      sandboxMode: "read-only",
      workspaceMode: "inherit",
      workspacePath: "D:\\wt\\lexer-helper-1"
    });

    const desc = store.listDescendants("s1", parser.instanceId, { onlyAlive: true });
    expect(desc.map((m) => m.instanceId)).toEqual([
      helper.instanceId,
      subHelper.instanceId
    ]);
    expect(store.isAncestorOf("s1", parser.instanceId, subHelper.instanceId)).toBe(true);
    expect(store.isAncestorOf("s1", subHelper.instanceId, parser.instanceId)).toBe(false);
    expect(store.listActiveOwnedPathLeases("s1")).toEqual([
      { instanceId: "parser#1", patterns: ["src/parser/**"] }
    ]);
  });

  it("stores full brief text separately in briefs table while returning compact headers on range reads", () => {
    store.createSwarm({
      swarmId: "s1",
      cwd: "D:\\repo",
      repoRoot: "D:\\repo",
      coordinatorModel: "gpt-6.2-sol"
    });
    const parser = store.addMember({
      swarmId: "s1",
      logicalName: "parser",
      parentInstanceId: "coordinator#1",
      model: "gpt-6.2-sol",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: "D:\\repo"
    });

    const longBrief = "@parser " + "Implement AST node validation. ".repeat(30);
    const briefMsg = store.appendMessage({
      swarmId: "s1",
      channelName: "main",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "brief",
      text: longBrief,

      briefTargetName: "parser",
      mentions: [{ targetInstanceId: parser.instanceId, mentionToken: "@parser" }]
    });

    expect(briefMsg.seq).toBe(1);
    expect(briefMsg.bodyText).toContain("call read_board{seqs:[1]} for full brief");
    expect(briefMsg.bodyText.length).toBeLessThan(longBrief.length);

    // Default range read returns compact summary
    const compactRows = store.queryMessages({
      swarmId: "s1",
      since: 0,
      includeBriefBodies: false
    });
    expect(compactRows[0].bodyText).toContain("call read_board{seqs:[1]}");

    // Explicit seqs lookup always hydrates full brief text
    const exactRows = store.getMessagesBySeqs("s1", [1]);
    expect(exactRows[0].fullBriefText).toBe(longBrief);

    // includeBriefBodies: true also hydrates full brief text
    const expandedRows = store.queryMessages({
      swarmId: "s1",
      since: 0,
      includeBriefBodies: true
    });
    expect(expandedRows[0].fullBriefText).toBe(longBrief);
  });

  it("manages channel lifecycle, blocks main immutability violations, and filters pending wakes", () => {
    store.createSwarm({
      swarmId: "s1",
      cwd: "D:\\repo",
      repoRoot: "D:\\repo",
      coordinatorModel: "gpt-6.2-sol"
    });
    const parser = store.addMember({
      swarmId: "s1",
      logicalName: "parser",
      parentInstanceId: "coordinator#1",
      model: "gpt-6.2-sol",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: "D:\\repo"
    });
    const ui = store.addMember({
      swarmId: "s1",
      logicalName: "ui",
      parentInstanceId: "coordinator#1",
      model: "gpt-6.2-sol",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: "D:\\repo"
    });

    store.createChannel({
      swarmId: "s1",
      channelName: "parser-area",
      topic: "Parser work",
      actorInstanceId: "coordinator#1",
      actorName: "coordinator"
    });
    store.subscribeChannel({
      swarmId: "s1",
      channelName: "parser-area",
      actorInstanceId: "coordinator#1",
      actorName: "coordinator",
      targetInstanceId: parser.instanceId
    });

    expect(() =>
      store.unsubscribeChannel({
        swarmId: "s1",
        channelName: "main",
        actorInstanceId: "coordinator#1",
        actorName: "coordinator",
        targetInstanceId: parser.instanceId
      })
    ).toThrow(/CHANNEL_IMMUTABLE/i);

    expect(() =>
      store.archiveChannel({
        swarmId: "s1",
        channelName: "main",
        actorInstanceId: "coordinator#1",
        actorName: "coordinator"
      })
    ).toThrow(/CHANNEL_IMMUTABLE/i);

    // Unmentioned post in parser-area: wakes parser only if mentionsOnly=false, never wakes ui
    store.appendMessage({
      swarmId: "s1",
      channelName: "parser-area",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "message",
      text: "AST freeze notice"
    });

    expect(
      store.getPendingWakeMessages({
        swarmId: "s1",
        instanceId: parser.instanceId,
        role: "worker",
        since: 0,
        mentionsOnly: true
      })
    ).toHaveLength(0);

    expect(
      store.getPendingWakeMessages({
        swarmId: "s1",
        instanceId: parser.instanceId,
        role: "worker",
        since: 0,
        mentionsOnly: false
      })
    ).toHaveLength(1);

    expect(
      store.getPendingWakeMessages({
        swarmId: "s1",
        instanceId: ui.instanceId,
        role: "worker",
        since: 0,
        mentionsOnly: false
      })
    ).toHaveLength(0);

    // Direct cross-channel @ui mention in parser-area DOES wake ui even with mentionsOnly=true!
    store.appendMessage({
      swarmId: "s1",
      channelName: "parser-area",
      senderInstanceId: parser.instanceId,
      senderName: "parser",
      kind: "question",
      text: "@ui do you need source spans?",
      mentions: [{ targetInstanceId: ui.instanceId, mentionToken: "@ui" }]
    });

    const uiWakes = store.getPendingWakeMessages({
      swarmId: "s1",
      instanceId: ui.instanceId,
      role: "worker",
      since: 0,
      mentionsOnly: true
    });
    expect(uiWakes).toHaveLength(1);
    expect(uiWakes[0].bodyText).toBe("@ui do you need source spans?");
  });

  it("tracks monitor_alerts strike counts, compactions, and plan.json mirroring", () => {
    store.createSwarm({
      swarmId: "s1",
      cwd: "D:\\repo",
      repoRoot: "D:\\repo",
      coordinatorModel: "gpt-6.2-sol"
    });
    const worker = store.addMember({
      swarmId: "s1",
      logicalName: "builder",
      parentInstanceId: "coordinator#1",
      model: "gpt-6.2-sol",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: "D:\\repo"
    });

    expect(store.incrementMemberCompaction("s1", worker.instanceId)).toBe(1);
    expect(store.incrementMemberCompaction("s1", worker.instanceId)).toBe(2);

    const a1 = store.upsertMonitorAlert({
      swarmId: "s1",
      fingerprint: "unanswered:builder#1:3",
      alertKind: "unanswered_mention",
      headSeq: 3,
      nowMs: 10_000
    });
    expect(a1.strikeCount).toBe(1);

    const a2 = store.upsertMonitorAlert({
      swarmId: "s1",
      fingerprint: "unanswered:builder#1:3",
      alertKind: "unanswered_mention",
      headSeq: 3,
      nowMs: 200_000
    });
    expect(a2.strikeCount).toBe(2);
    expect(a2.firstSeenMs).toBe(10_000);
    expect(a2.lastAlertedMs).toBe(200_000);

    const updatedSwarm = store.updateSwarmTitleAndPlan({
      swarmId: "s1",
      title: "Build Pipeline",
      plan: {
        goal: { title: "Ship build pipeline" },
        tasks: { builder: "Compile & test" }
      }
    });
    expect(updatedSwarm.title).toBe("Build Pipeline");
    expect(store.getSwarm("s1")?.plan?.goal.title).toBe("Ship build pipeline");

    store.clearMonitorAlertsForSwarm("s1");
    expect(store.getMonitorAlert("s1", "unanswered:builder#1:3")).toBeNull();
  });
});
