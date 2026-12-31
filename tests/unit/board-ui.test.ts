import { describe, expect, it } from "vitest";
import { toBoardMessageView, toWebMessageView } from "../../src/store/swarm-store.js";
import type { BoardMessageRecord } from "../../src/shared/contracts.js";

const loadView = (name: string) => import(`../../src/ui/static/${name}.js`);
const {
  addressedMessage,
  escape: escapeHtml,
  formatElapsed,
  isDrawerBackdropClick,
  memberRow,
  planHtml,
  planView,
  reports,
  richText
} = await loadView("board");
const { renderArtifact } = await loadView("discussion");
const { hivePositions, hiveCells, rosterAt, mentionEdges } = await loadView("graph");
const { getLocale, setLocale, t } = await loadView("i18n");
const { transmissionPath } = await loadView("transmission");

describe("Web board views", () => {
  it("shows cleanup receipts in preview order, keeping run-time skips with their original team", async () => {
    const { cleanupReceiptRows } = await loadView("storage");
    const excluded = { id: "excluded", status: "skipped" };
    const late = { id: "late", status: "skipped" };
    const complete = { id: "done", status: "ok" };
    const results = [excluded, late, complete];
    expect(cleanupReceiptRows(results, 1)).toEqual([late, complete, excluded]);
    expect(cleanupReceiptRows(results)).toEqual([excluded, late, complete]);
  });

  it("replays the exact instances before and after each roster change, independently of completion reports", () => {
    const lead = { instance_id: "coordinator#1", role: "coordinator" };
    const first = { name: "parser", instance_id: "parser#1", generation: 1, state: "killed", joined_after_seq: 1, left_after_seq: 7 };
    const next = { name: "parser", instance_id: "parser#2", generation: 2, state: "waiting", joined_after_seq: 8 };
    const members = [lead, first, next];
    expect(rosterAt(members, { seq: 1 })).toEqual([lead]);
    expect(rosterAt(members, { seq: 7 })).toEqual([lead, first]);
    expect(rosterAt(members, { seq: 8 })).toEqual([lead]);
    expect(rosterAt(members, { seq: 9 })).toEqual([lead, next]);
    expect(rosterAt(members, null)).toEqual([lead, next]);
    const plan = { threads: [{ tasks: ["parser"] }, { tasks: ["parser", "parser#1"] }] };
    const cells = hiveCells([lead, first], plan, [{ instance_id: "parser#1", kind: "done", seq: 7 }], members);
    expect(cells.map((cell: { members: unknown[] }) => cell.members)).toEqual([[lead], [first]]);
    expect(cells[1].count).toBe("1/1");
  });

  it("uses the timestamps of legacy records for historical frames only", () => {
    const members = [{ state: "killed", created_at_ms: 1000, last_updated_at_ms: 3000 }];
    const frame = (ms: number) => ({ time: new Date(ms).toISOString(), seq: 5 });
    expect(rosterAt(members, frame(500))).toHaveLength(0);
    expect(rosterAt(members, frame(2000))).toHaveLength(1);
    expect(rosterAt(members, frame(4000))).toHaveLength(0);
    expect(rosterAt(members, null)).toHaveLength(0);
  });

  it("anchors a same-cell arrow to the two facing avatar edges in either direction", () => {
    const a = { x: 60, y: 90, r: 20, cell: "search" };
    const b = { ...a, x: 150 };
    expect(transmissionPath(a, b, [], {})).toBe("M84 90 L126 90");
    expect(transmissionPath(b, a, [], {})).toBe("M126 90 L84 90");
  });

  it("keeps the current utterance separate from the actual addressees and compact brief header", () => {
    const message = {
      kind: "brief", target_ids: ["parser#2"],
      text: "[brief -> @parser | 40 chars | call read_board{seqs:[6]} for full brief] @parser Check `@name` and #2"
    };
    expect(addressedMessage(message)).toEqual({ recipients: ["@parser"], text: "Check `@name` and #2" });
    expect(addressedMessage(message, "@parser Complete description").text).toBe("Complete description");
    expect(addressedMessage({ kind: "message", text: "@team review", target_ids: [] })).toEqual({
      recipients: [], text: "@team review"
    });
    expect(addressedMessage({ kind: "message", text: "@x @y ping", target_ids: ["x#1", "y#2"] })).toEqual({
      recipients: ["@x", "@y"], text: "ping"
    });
  });

  it("uses resolved recipients for directed edges without changing MCP reads", () => {
    const record: BoardMessageRecord = {
      swarmId: "s", seq: 2, channel: "main", senderInstanceId: "coordinator#1",
      senderName: "coordinator", kind: "message", bodyText: "@#review `@other`", artifacts: [],
      fullBriefText: null, briefCharCount: null, deliveryMode: "queue", createdAtMs: 100,
      mentions: [{ targetInstanceId: "reader#1", mentionToken: "@#review" }]
    };
    expect(toBoardMessageView(record)).not.toHaveProperty("target_ids");
    const message = toWebMessageView(record);
    const later = { ...message, seq: 5, target_ids: ["reader#2"] };
    expect(mentionEdges([message, { ...message, seq: 3 }, later])).toEqual([
      { from: "coordinator#1", to: "reader#1", count: 2, seq: 3 },
      { from: "coordinator#1", to: "reader#2", count: 1, seq: 5 }
    ]);
  });

  it("does not infer assignment by position, double count tasks or carry progress across generations", () => {
    const plan = { tasks: { reader: "Read", audit: "Audit" }, threads: [
      { title: "Core", tasks: ["reader", "reader", "test"] }
    ] };
    const members = [1, 2].map((generation) => ({ name: "reader", generation, instance_id: `reader#${generation}` }));
    const messages = [{ kind: "done", seq: 3, instance_id: "reader#1" }];
    const { groups, tasks } = planView(plan, members, messages);
    expect(tasks).toHaveLength(3);
    expect(groups[0].tasks).toHaveLength(2);
    expect(groups[1].tasks[0].title).toBe("Audit");
    expect(tasks[0].member).toEqual(members[1]);
    expect(tasks[0].seq).toBeUndefined();
    expect(tasks[1].member).toBeUndefined();
    expect(planView(plan, members.slice(0, 1), messages).tasks[0].seq).toBe(3);
    expect(reports([...messages, { kind: "brief", target_ids: ["reader#1"] }]).size).toBe(0);
  });

  it("keeps markup inert and does not format mentions inside code", () => {
    const result = richText("**ready** `@reader` <img src=x onerror=alert(1)> #12");
    expect(result).toContain("<strong>ready</strong> <code>@reader</code>");
    expect(result).not.toContain("<img");
    expect(result).toContain('&lt;img src=x onerror=alert(1)&gt; <span class="reference">#12</span>');
  });

  it("lays out every hive cell once across rings and narrow screens", () => {
    for (const count of [0, 1, 2, 3, 4, 6, 7, 8, 19, 24, 65]) {
      for (const narrow of [true, false]) {
        const points: number[][] = hivePositions(count, narrow);
        expect(points).toHaveLength(count);
        expect(new Set(points.map((p) => p.join(","))).size).toBe(count);
        for (const [x, y] of points) expect((x + y) % 2 === 0).toBe(true);
      }
    }
  });

  it("escapes single quotes, guards keyboard drawer clicks, and formats elapsed durations", () => {
    expect(escapeHtml(`a'b"c<d>&`)).toBe("a&#39;b&quot;c&lt;d&gt;&amp;");

    const drawer = { getBoundingClientRect: () => ({ left: 500 }) };
    // Keyboard click on a button inside dialog (detail === 0, clientX === 0) must NOT close drawer
    expect(isDrawerBackdropClick({ target: drawer, detail: 0, clientX: 0 }, drawer)).toBe(false);
    expect(isDrawerBackdropClick({ target: {}, detail: 1, clientX: 100 }, drawer)).toBe(false);
    // Mouse click inside drawer must NOT close drawer
    expect(isDrawerBackdropClick({ target: drawer, detail: 1, clientX: 520 }, drawer)).toBe(false);
    // Real mouse click on backdrop left of drawer closes drawer
    expect(isDrawerBackdropClick({ target: drawer, detail: 1, clientX: 120 }, drawer)).toBe(true);

    const prevLocale = getLocale();
    try {
      setLocale("zh-CN", { persist: false });
      expect(formatElapsed(45_000)).toBe("45 秒");
      expect(formatElapsed(125_000)).toBe("2 分 5 秒");
      expect(formatElapsed(3_720_000)).toBe("1 小时 2 分");
    } finally {
      setLocale(prevLocale, { persist: false });
    }
  });

  it("preserves plan completion from completedMembers beyond the 100-msg window without leaking across generations", () => {
    const plan = {
      goal: { title: "Ship v0.5.2", line: "Full observability" },
      tasks: { parser: "Build parser", ui: "Build UI" },
      threads: [{ id: "t-core", title: "Core", tasks: ["parser", "ui"] }]
    };
    const members = [
      { name: "parser", generation: 1, instance_id: "parser#1", state: "waiting", joined_after_seq: 1 },
      { name: "ui", generation: 1, instance_id: "ui#1", state: "killed", joined_after_seq: 1, left_after_seq: 12 },
      { name: "ui", generation: 2, instance_id: "ui#2", state: "working", joined_after_seq: 120 }
    ];
    // Window only contains recent messages (#101..#130); parser#1's done was at #15, ui#1's done was at #10
    const completedMembers = { parser: 15, ui: 10 };
    const view = planView(plan, members, [], completedMembers);
    expect(view.tasks[0].seq).toBe(15);
    // ui#2 joined at #120 > #10, so prior-generation done at #10 MUST NOT leak to ui#2
    expect(view.tasks[1].member.instance_id).toBe("ui#2");
    expect(view.tasks[1].seq).toBeUndefined();

    // A newer blocker at #125 overrides earlier completedMembers entry at #15
    const afterBlocker = planView(
      plan,
      members,
      [{ seq: 125, kind: "blocker", instance_id: "parser#1" }],
      completedMembers
    );
    expect(afterBlocker.tasks[0].seq).toBeUndefined();

    // planHtml emits data-details-key attributes and guards missing goal
    const html = planHtml(plan, members, [], completedMembers);
    expect(html).toContain('data-details-key="summary"');
    expect(html).toContain('data-details-key="thread:t-core"');
    expect(html).toContain("#15");
    expect(planHtml({}, members, [])).toBe("");
  });

  it("renders interactive #seq/@member links only when requested, rich artifact chips, and memberRow fallbacks", () => {
    const interactive = richText("See #12 and @parser and @all and `#99`", true);
    expect(interactive).toContain('data-seq="12"');
    expect(interactive).toContain('data-mention="parser"');
    expect(interactive).toContain('<span class="reference">@all</span>');
    expect(interactive).toContain("<code>#99</code>");

    const plain = richText("See #12 and @parser", false);
    expect(plain).not.toContain("<button");

    const diffChip = renderArtifact(
      { kind: "diff", path: "src/cli.ts", additions: 12, deletions: 4, summary: "Fix clean store lock" },
      () => "/frame"
    );
    expect(diffChip).toContain("artifact-chip");
    expect(diffChip).toContain("+12");
    expect(diffChip).toContain("-4");
    expect(diffChip).toContain("Fix clean store lock");

    const imgArtifact = renderArtifact(
      { kind: "screenshot", path: "shots/view.png" },
      (_res: string, q: { path: string }) => `/api/swarms/s/frame?path=${encodeURIComponent(q.path)}`
    );
    expect(imgArtifact).toContain("<img");
    expect(imgArtifact).toContain("shots%2Fview.png");

    const row = memberRow(
      {
        instance_id: "w#1",
        name: "w",
        role: "worker",
        state: "custom_state",
        model: "gpt-5.4",
        effort: "persistent",
        speed: "fast",
        speed_multiplier: 1.5,
        last_error_code: "ERR_X",
        last_error_message: "Writable roots fallback failed"
      },
      null,
      "",
      false
    );
    expect(row).toContain("custom_state");
    expect(row).toContain("persistent · fast (1.5×)");
    expect(row).toContain("Writable roots fallback failed");
  });

  it("adds external sender cells in Hive mode and routes cross-cell transmission curves around obstacles", () => {
    const lead = { instance_id: "coordinator#1", name: "coordinator", role: "coordinator" };
    const worker = { instance_id: "author#1", name: "author", role: "worker" };
    const cells = hiveCells(
      [lead, worker],
      null,
      [{ seq: 4, agent: "user", instance_id: "user", kind: "message", target_ids: ["author#1"] }]
    );
    expect(cells.some((c: { external?: boolean; members: Array<{ instance_id: string }> }) => c.external && c.members[0]?.instance_id === "user")).toBe(true);

    // Cross-cell Bezier routing around a central obstacle
    const from = { x: 60, y: 120, r: 20, cell: "c1" };
    const to = { x: 340, y: 120, r: 20, cell: "c2" };
    const obstacles = [{ left: 160, right: 240, top: 80, bottom: 160 }];
    const pathD = transmissionPath(from, to, obstacles, { width: 400, height: 240 });
    expect(pathD.startsWith("M")).toBe(true);
    expect(pathD).toContain("C");

    // Overlapping same-cell avatars never produce an inverted arrow
    expect(transmissionPath({ x: 60, y: 90, r: 20, cell: "same" }, { x: 80, y: 90, r: 20, cell: "same" }, [], {})).toBe("M60 90 L80 90");
  });

  it("supports live English / Simplified Chinese switching cleanly in Web board views", () => {
    const prev = getLocale();
    const plan = {
      goal: { title: "Ship release", line: "Verify bilingual UI" },
      tasks: { parser: "Build parser" },
      threads: [{ id: "t1", title: "Core", tasks: ["parser"] }]
    };
    const members = [
      { instance_id: "coordinator#1", name: "coordinator", generation: 1, role: "coordinator", state: "waiting", model: "gpt-5.4" },
      { instance_id: "parser#1", name: "parser", generation: 1, role: "worker", state: "working", model: "gpt-5.4" }
    ];
    try {
      setLocale("en", { persist: false });
      expect(getLocale()).toBe("en");
      expect(formatElapsed(45_000)).toBe("45s");
      expect(formatElapsed(125_000)).toBe("2m 5s");
      expect(formatElapsed(3_720_000)).toBe("1h 2m");
      expect(t("nav.board")).toBe("Board");
      const enHtml = planHtml(plan, members, []);
      expect(enHtml).toContain("<span>Goal</span>");
      expect(enHtml).toContain("<h2>Workstreams</h2>");
      expect(enHtml).toContain("tasks with completion reports");
      const enRow = memberRow(members[0], null, "", true);
      expect(enRow).toContain("Coordinator");
      expect(enRow).toContain("Waiting");

      setLocale("zh-CN", { persist: false });
      expect(getLocale()).toBe("zh-CN");
      expect(formatElapsed(45_000)).toBe("45 秒");
      const zhHtml = planHtml(plan, members, []);
      expect(zhHtml).toContain("<span>目标</span>");
      expect(zhHtml).toContain("<h2>工作线</h2>");
      const zhRow = memberRow(members[0], null, "", true);
      expect(zhRow).toContain("协调者");
      expect(zhRow).toContain("等待中");
    } finally {
      setLocale(prev, { persist: false });
    }
  });
});
