import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CHANNEL_NAME_REGEX,
  DEFAULT_SANDBOX_READONLY_NAME_REGEX,
  LOGICAL_NAME_REGEX,
  RESERVED_CHANNEL_NAMES,
  RESERVED_MEMBER_NAMES,
  inferDefaultSandboxMode,
  resolveSwarmHome,
  validateChannelName,
  validateLogicalMemberName
} from "../../src/shared/constants.js";
import { ALL_SWARM_ERROR_CODES, SwarmError, isSwarmError } from "../../src/shared/errors.js";
import {
  canonicalizePath,
  deriveOwnedWritableRoots,
  findOverlappingOwnedPaths,
  isFileMatchedByOwnedPaths,
  isPathWithinRoots,
  normalizeRepoRelativePath
} from "../../src/shared/paths.js";

describe("shared/constants", () => {
  it("validates logical member names and rejects reserved or malformed names", () => {
    expect(LOGICAL_NAME_REGEX.test("parser")).toBe(true);
    expect(LOGICAL_NAME_REGEX.test("worker-1")).toBe(true);
    expect(LOGICAL_NAME_REGEX.test("a_b-9")).toBe(true);
    expect(RESERVED_MEMBER_NAMES.has("all")).toBe(true);
    expect(RESERVED_MEMBER_NAMES.has("coordinator")).toBe(true);

    expect(() => validateLogicalMemberName("parser")).not.toThrow();
    expect(() => validateLogicalMemberName("all")).toThrow(/INVALID_NAME|reserved/i);
    expect(() => validateLogicalMemberName("coordinator")).toThrow();
    expect(() => validateLogicalMemberName("coordinator-1")).toThrow();
    expect(() => validateLogicalMemberName("UpperCase")).toThrow();
    expect(() => validateLogicalMemberName("-leading-dash")).toThrow();
    expect(() => validateLogicalMemberName("a".repeat(25))).toThrow();
  });

  it("validates channel names and rejects reserved names", () => {
    expect(CHANNEL_NAME_REGEX.test("parser")).toBe(true);
    expect(CHANNEL_NAME_REGEX.test("ui-v2")).toBe(true);
    expect(RESERVED_CHANNEL_NAMES.has("all")).toBe(true);
    expect(RESERVED_CHANNEL_NAMES.has("here")).toBe(true);

    expect(() => validateChannelName("parser")).not.toThrow();
    expect(() => validateChannelName("all")).toThrow();
    expect(() => validateChannelName("here")).toThrow();
    expect(() => validateChannelName("9starts-with-digit")).toThrow();
  });

  it("infers read-only sandbox for verifier/reviewer/auditor/scout/inspector roles", () => {
    expect(DEFAULT_SANDBOX_READONLY_NAME_REGEX.test("verifier")).toBe(true);
    expect(inferDefaultSandboxMode("verifier")).toBe("read-only");
    expect(inferDefaultSandboxMode("verifier-2")).toBe("read-only");
    expect(inferDefaultSandboxMode("scout_api")).toBe("read-only");
    expect(inferDefaultSandboxMode("reviewer")).toBe("read-only");
    expect(inferDefaultSandboxMode("attacker-api")).toBe("read-only");
    expect(inferDefaultSandboxMode("parser")).toBe("workspace-write");
    expect(inferDefaultSandboxMode("verifier", "workspace-write")).toBe("workspace-write");
  });

  it("resolves CODEX_SWARM_HOME override when provided", () => {
    const custom = path.join(os.tmpdir(), "custom-swarm-home");
    expect(resolveSwarmHome({ CODEX_SWARM_HOME: custom })).toBe(path.resolve(custom));
  });
});

describe("shared/errors", () => {
  it("exposes all 18 error codes and formats MCP error payloads", () => {
    expect(ALL_SWARM_ERROR_CODES).toHaveLength(18);
    const err = new SwarmError("DIRTY_WORKTREE_GUARD", "Uncommitted changes present", {
      dirtyFiles: ["src/a.ts"]
    });
    expect(isSwarmError(err)).toBe(true);
    expect(err.code).toBe("DIRTY_WORKTREE_GUARD");
    const json = err.toPayload();
    expect(json).toEqual({
      error_code: "DIRTY_WORKTREE_GUARD",
      message: "Uncommitted changes present",
      details: { dirtyFiles: ["src/a.ts"] }
    });
  });
});

describe("shared/paths", () => {
  it("plans not-yet-created lease directories under the physical root even when TEMP has an alias", () => {
    const raw = fs.mkdtempSync(path.join(os.tmpdir(), "lease-root-"));
    try {
      const root = fs.realpathSync.native(raw);
      expect(deriveOwnedWritableRoots(raw, ["notes/[draft]/chapter.md"])).toEqual([path.join(root, "notes", "[draft]")]);
      expect(fs.existsSync(path.join(raw, "notes"))).toBe(false);
    } finally {
      fs.rmdirSync(raw);
    }
  });

  it("canonicalizes Windows/POSIX paths and enforces allowed root boundaries", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-paths-"));
    try {
      const subDir = path.join(tmpRoot, "sub");
      const insideFile = path.join(subDir, "shot.png");
      const outsideFile = path.join(os.tmpdir(), "outside-secret.json");
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(insideFile, "ok");
      fs.writeFileSync(outsideFile, "no");

      const canonRoot = canonicalizePath(tmpRoot);
      expect(isPathWithinRoots(insideFile, [canonRoot])).toBe(true);
      expect(isPathWithinRoots(path.join(subDir, "..", "..", path.basename(outsideFile)), [canonRoot])).toBe(
        false
      );
      fs.rmSync(outsideFile, { force: true });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("normalizes repo-relative paths and detects owned_paths lease overlaps and boundary breaches", () => {
    expect(normalizeRepoRelativePath(".\\src\\parser\\lexer.ts")).toBe("src/parser/lexer.ts");

    const conflicts = findOverlappingOwnedPaths(
      ["src/parser/**"],
      [
        { instanceId: "lexer#1", patterns: ["src/lexer/**"] },
        { instanceId: "ast#1", patterns: ["src/parser/ast.ts"] }
      ]
    );
    expect(conflicts).toEqual([
      {
        instanceId: "ast#1",
        existingPattern: "src/parser/ast.ts",
        requestedPattern: "src/parser/**"
      }
    ]);

    expect(isFileMatchedByOwnedPaths("src/parser/ast.ts", ["src/parser/**"])).toBe(true);
    expect(isFileMatchedByOwnedPaths("src/cli.ts", ["src/parser/**"])).toBe(false);
  });
});
