/**
 * 승인 요청 wire 의 kind union (T-171, run 20261113_approval-request-union §5 T171-P1~P9).
 * 종류는 상세와 함께만 온다 — 상세가 깨지면 파서가 kind 를 버리고 `droppedKind` 를 남긴다.
 * 상세 실패는 다른 필드(선택지·경로·폴더)에 번지지 않는다.
 */
import { describe, expect, it } from "vitest";
import {
  buildPermissionChallengeParams,
  parsePermissionChallengeParams,
} from "../../../src/contracts/gateway/payloads.js";
import type { ApprovalRequest } from "../../../src/contracts/security/approval.js";

const ONCE = ["once" as const];

const PATH: ApprovalRequest = {
  kind: "path",
  toolName: "write_file",
  mode: "write",
  accesses: [{ path: "/o/a.txt", mode: "write" }],
  scopes: ["once", "session", "session-folder"],
  folder: "/o",
};
const BASH: ApprovalRequest = {
  kind: "bash",
  toolName: "bash",
  mode: "write",
  accesses: [
    { path: "/o/a.txt", mode: "write", basis: "presumed" },
    { path: "/o/b.txt", mode: "read" },
  ],
  command: "sort a > b",
  scopes: ["once", "session-read"],
};
const PROFILE: ApprovalRequest = {
  kind: "profile",
  toolName: "user_profile_update",
  mode: "write",
  change: { remove: "- a", add: "- b" },
  scopes: ONCE,
};
const CRON: ApprovalRequest = {
  kind: "cron",
  toolName: "cron_update",
  mode: "write",
  cron: { project: "news", schedule: "0 9 * * *", watch: ["daily"], prompt: "요약", purpose: "skip-dry-run", action: "update" },
  scopes: ONCE,
};
const ROLLBACK: ApprovalRequest = {
  kind: "rollback",
  toolName: "rollback",
  mode: "write",
  rollback: { project: "p", file: "MEMORY.md", sources: ["web_fetch"], lines: ["x"], changedSince: true },
  scopes: ONCE,
};
const PROJECT: ApprovalRequest = {
  kind: "project",
  toolName: "project_delete",
  mode: "delete",
  project: { action: "delete", name: "old", archiveDir: "/archive" },
  scopes: ONCE,
};
const ALL = [PATH, BASH, PROFILE, CRON, ROLLBACK, PROJECT];
const PATHLESS = [PROFILE, CRON, ROLLBACK, PROJECT];

const wire = (req: ApprovalRequest): Record<string, unknown> =>
  JSON.parse(JSON.stringify(buildPermissionChallengeParams(req))) as Record<string, unknown>;

describe("승인 wire union (T-171)", () => {
  it("T171-P1 다섯 변형 모두 build → JSON → parse 왕복 뒤에도 같다", () => {
    for (const req of ALL) {
      const built = buildPermissionChallengeParams(req);
      expect(parsePermissionChallengeParams(wire(req)), req.kind).toEqual(built);
      expect(built.kind).toBe(req.kind);
      expect(built.command.trim(), req.kind).not.toBe("");
    }
  });

  it("T171-P2 경로 없는 4종의 build 결과에는 paths 가 없고, path·bash 는 accesses 수만큼 있다", () => {
    for (const req of PATHLESS) expect("paths" in buildPermissionChallengeParams(req), req.kind).toBe(false);
    for (const req of [PATH, BASH]) {
      const built = buildPermissionChallengeParams(req);
      expect(built.kind === "path" || built.kind === "bash" ? built.paths.length : -1).toBe(
        req.kind === "path" || req.kind === "bash" ? req.accesses.length : -2,
      );
    }
  });

  it("T171-P3 cron 상세가 깨지면 kind 를 버리고 droppedKind 를 남기며 scopes 는 좁히지 않는다", () => {
    const parsed = parsePermissionChallengeParams({
      command: "Register?",
      kind: "cron",
      cron: { project: 1 },
      scopes: ["once", "session"],
    });
    expect(parsed.kind).toBeUndefined();
    expect(parsed.kind === undefined ? parsed.droppedKind : undefined).toBe("cron");
    expect(parsed.scopes).toEqual(["once", "session"]);
    expect(parsed.command).toBe("Register?");
  });

  it("T171-P4 profile·rollback·project 도 상세 불일치·누락 모두 같은 규칙이다", () => {
    const broken: Record<string, unknown> = { profile: { add: 3 }, rollback: { project: "p" }, project: { action: "move", name: "n" } };
    for (const kind of ["profile", "rollback", "project"] as const) {
      const detailKey = kind === "profile" ? "change" : kind;
      for (const detail of [{ [detailKey]: broken[kind] }, {}]) {
        const parsed = parsePermissionChallengeParams({ command: "c", kind, scopes: ["once", "session"], ...detail });
        expect(parsed.kind, `${kind} ${JSON.stringify(detail)}`).toBeUndefined();
        expect(parsed.kind === undefined ? parsed.droppedKind : undefined).toBe(kind);
        expect(parsed.scopes).toEqual(["once", "session"]);
      }
    }
  });

  it("T171-P5 경로 kind 에 paths 가 없거나 배열이 아니면 빈 목록으로 채우고 kind 는 남는다", () => {
    for (const extra of [{}, { paths: "x" }]) {
      const parsed = parsePermissionChallengeParams({ command: "c", kind: "path", ...extra });
      expect(parsed.kind).toBe("path");
      expect(parsed.kind === "path" ? parsed.paths : undefined).toEqual([]);
      expect("droppedKind" in parsed).toBe(false);
    }
  });

  it("T171-P6 상세 실패는 paths·folder 에 번지지 않는다", () => {
    const parsed = parsePermissionChallengeParams({
      command: "c",
      kind: "cron",
      cron: { purpose: "bogus" },
      paths: [{ path: "/o/w.txt", mode: "write" }],
      scopes: ["once", "session-folder"],
      folder: "/o",
    });
    expect(parsed.kind).toBeUndefined();
    if (parsed.kind !== undefined) return;
    expect(parsed.paths).toEqual([{ path: "/o/w.txt", mode: "write" }]);
    expect(parsed.folder).toBe("/o");
    expect(parsed.droppedKind).toBe("cron");
  });

  it("T171-P7 build 결과에는 어느 종류에도 droppedKind 가 없다", () => {
    for (const req of ALL) expect("droppedKind" in buildPermissionChallengeParams(req), req.kind).toBe(false);
  });

  it("T171-P8 PM-05 path·bash 요청은 같은 경로 변형으로 build 되고 paths·toolName 을 싣는다", () => {
    const accesses = [{ path: "/o/a.txt", mode: "write" as const }];
    const fromFile = buildPermissionChallengeParams({ kind: "path", toolName: "write_file", mode: "write", accesses, scopes: ONCE });
    const fromShell = buildPermissionChallengeParams({
      kind: "bash",
      toolName: "bash",
      mode: "write",
      accesses,
      command: "echo > /o/a.txt",
      scopes: ONCE,
    });
    expect(Object.keys(fromFile).sort()).toEqual(Object.keys(fromShell).sort());
    for (const built of [fromFile, fromShell]) {
      expect(built.kind === "path" || built.kind === "bash" ? built.paths : undefined).toEqual([{ path: "/o/a.txt", mode: "write" }]);
      expect(built.toolName).toBeDefined();
    }
  });

  it("T171-P9 옛 형태(command 만)와 모르는 kind 는 droppedKind 없는 일반 변형이고 던지지 않는다", () => {
    for (const raw of [{ command: "ls" }, { command: "ls", kind: "zzz" }]) {
      const parsed = parsePermissionChallengeParams(raw);
      expect(parsed.kind).toBeUndefined();
      expect("droppedKind" in parsed).toBe(false);
      expect(parsed.command).toBe("ls");
    }
  });
});
