/**
 * 승인 요청의 RPC 페이로드(`confirm`) — 프로필 변경 종류가 더해져도 기존 모양이 그대로인지
 * (명세 PM-05·PM-20, run 20261013_agent-harness-6-user-profile §5 UP-62~65).
 *
 * `command` 는 `kind` 를 모르는 옛 CLI 가 보여 주는 유일한 줄이다 — 어떤 종류에서도 비지 않는다.
 */
import { describe, expect, expectTypeOf, it } from "vitest";
import { readFileSync } from "node:fs";
import type { Static } from "@sinclair/typebox";
import {
  CronDetailSchema,
  ProfileChangeDetailSchema,
  RollbackDetailSchema,
  buildPermissionChallengeParams,
  parsePermissionChallengeParams,
  parseProjectListArchiveDir,
  parseProjectListEntries,
  type PermissionChallengeParams,
} from "../../../src/contracts/gateway/payloads.js";

describe("parseProjectListArchiveDir (T-349 §5 C7)", () => {
  it("비지 않은 문자열만 받고, 나머지는 throw 없이 undefined", () => {
    expect(parseProjectListArchiveDir({ archiveDir: "/a" })).toBe("/a");
    for (const raw of [{}, { archiveDir: "" }, { archiveDir: 1 }, { archiveDir: null }, null, undefined, "x"]) {
      expect(parseProjectListArchiveDir(raw), JSON.stringify(raw)).toBeUndefined();
    }
  });
});
import { DEFAULT_PROTOCOL_VERSION } from "../../../src/contracts/gateway/frames.js";
import type {
  ApprovalRequest,
  CronApprovalRequest,
  PathApprovalRequest,
  ProfileApprovalRequest,
  RollbackApprovalRequest,
} from "../../../src/contracts/security/approval.js";

const changeOf = (p: PermissionChallengeParams) => (p.kind === "profile" ? p.change : undefined);
const cronOf = (p: PermissionChallengeParams) => (p.kind === "cron" ? p.cron : undefined);
const rollbackOf = (p: PermissionChallengeParams) => (p.kind === "rollback" ? p.rollback : undefined);
const pathsOf = (p: PermissionChallengeParams) => ("paths" in p ? p.paths : undefined);
const folderOf = (p: PermissionChallengeParams) => ("folder" in p ? p.folder : undefined);
const droppedOf = (p: PermissionChallengeParams) => (p.kind === undefined ? p.droppedKind : undefined);

const PROFILE: ProfileApprovalRequest = {
  kind: "profile",
  toolName: "user_profile_update",
  mode: "write",
  change: { remove: "- OK without asking: 없음", add: "- OK without asking: 커밋" },
  scopes: ["once"],
};

describe("buildPermissionChallengeParams", () => {
  it("UP-62 프로필 변경은 비지 않은 한 줄 요약을 command 에 싣고 change 를 그대로 싣는다", () => {
    const params = buildPermissionChallengeParams(PROFILE);
    expect(params.kind).toBe("profile");
    expect(params.command.trim()).not.toBe("");
    expect(params.command).not.toContain("\n");
    expect(params.command).toContain("- OK without asking: 없음");
    expect(params.command).toContain("- OK without asking: 커밋");
    expect(changeOf(params)).toEqual(PROFILE.change);
    expect(params.scopes).toEqual(["once"]);
    expect(params).not.toHaveProperty("paths");
  });

  it("UP-62 뺄 줄만·넣을 줄만·둘 다 없는 변경에서도 command 가 비지 않는다", () => {
    for (const change of [{ remove: "- a" }, { add: "- b" }, {}]) {
      const params = buildPermissionChallengeParams({ ...PROFILE, change });
      expect(params.command.trim(), JSON.stringify(change)).not.toBe("");
      expect(changeOf(params)).toEqual(change);
    }
    // A profile request without its change cannot be built.
    // @ts-expect-error — a profile request must carry its change
    const bare: ApprovalRequest = { kind: "profile", toolName: "user_profile_update", mode: "write", scopes: ["once"] };
    void bare;
  });

  it("UP-63 path·bash 요청의 페이로드는 변경 전 모양 그대로이고 change 가 생기지 않는다", () => {
    const pathRequest: ApprovalRequest = {
      kind: "path",
      toolName: "write_file",
      mode: "write",
      accesses: [{ path: "/outside/a.txt", mode: "write" }],
      scopes: ["once", "session", "persistent"],
    };
    expect(buildPermissionChallengeParams(pathRequest)).toEqual({
      command: "write_file (write) /outside/a.txt",
      toolName: "write_file",
      kind: "path",
      mode: "write",
      paths: [{ path: "/outside/a.txt", mode: "write" }],
      scopes: ["once", "session", "persistent"],
    });
    const bashRequest: ApprovalRequest = {
      kind: "bash",
      toolName: "bash",
      mode: "write",
      accesses: [],
      command: "rm -rf build",
      scopes: ["once"],
    };
    expect(buildPermissionChallengeParams(bashRequest)).toEqual({
      command: "rm -rf build",
      toolName: "bash",
      kind: "bash",
      mode: "write",
      paths: [],
      scopes: ["once"],
    });
    // path 요청에 change 가 딸려 와도 싣지 않는다.
    // @ts-expect-error — a path request has no change
    expect("change" in buildPermissionChallengeParams({ ...pathRequest, change: { add: "x" } })).toBe(false);
  });
});

describe("parsePermissionChallengeParams", () => {
  it("UP-63 change 없는 path·bash 페이로드(변경 전 고정 표본)는 변경 전과 같은 결과다", () => {
    expect(
      parsePermissionChallengeParams({
        command: "write_file (write) /outside/a.txt",
        toolName: "write_file",
        kind: "path",
        mode: "write",
        paths: [{ path: "/outside/a.txt", mode: "write" }],
        scopes: ["once", "session", "persistent"],
      }),
    ).toEqual({
      command: "write_file (write) /outside/a.txt",
      toolName: "write_file",
      kind: "path",
      mode: "write",
      paths: [{ path: "/outside/a.txt", mode: "write" }],
      scopes: ["once", "session", "persistent"],
    });
    // 옛 Gateway 의 요청 — command 만 있다.
    expect(parsePermissionChallengeParams({ command: "ls" })).toEqual({ command: "ls" });
    expect(parsePermissionChallengeParams(undefined)).toEqual({ command: "" });
    // path·bash 요청에 딸려 온 change 는 읽지 않는다.
    expect("change" in parsePermissionChallengeParams({ command: "ls", kind: "bash", change: { add: "x" } })).toBe(false);
  });

  it("UP-62 프로필 페이로드는 만든 그대로 다시 읽힌다", () => {
    expect(parsePermissionChallengeParams(buildPermissionChallengeParams(PROFILE))).toEqual(
      buildPermissionChallengeParams(PROFILE),
    );
  });

  it("UP-64 타입이 틀린 change 는 내부로 들어가지 않는다", () => {
    const base = { command: "USER.md: change", kind: "profile" };
    for (const change of ["- a", 3, null, ["- a"], true]) {
      expect("change" in parsePermissionChallengeParams({ ...base, change }), JSON.stringify(change)).toBe(false);
    }
    expect("change" in parsePermissionChallengeParams({ ...base, change: { remove: 1, add: 2 } })).toBe(false);
    expect("change" in parsePermissionChallengeParams({ ...base, change: {} })).toBe(false);
    expect("change" in parsePermissionChallengeParams(base)).toBe(false);
    // T-555 D1: 한 필드라도 문자열이 아니면 상세 전체가 빠진다(일반 command 창).
    expect("change" in parsePermissionChallengeParams({ ...base, change: { remove: 1, add: "- b" } })).toBe(false);
    expect(changeOf(parsePermissionChallengeParams({ ...base, change: { remove: "- a", extra: "x" } }))).toEqual({
      remove: "- a",
    });
  });

  it("UP-65 모르는 kind 는 변경 전처럼 버려진다", () => {
    for (const kind of ["network", "", "PROFILE", 3]) {
      const parsed = parsePermissionChallengeParams({ command: "x", kind, change: { add: "- b" } });
      expect("kind" in parsed, String(kind)).toBe(false);
      expect("change" in parsed, String(kind)).toBe(false);
      expect(parsed.command).toBe("x");
    }
  });
});

/** "폴더 전체" 선택지의 와이어 (명세 PM-09, run 20261016_approval-folder-scope §5 F-40~F-44). */
describe("승인 요청 와이어 — 폴더 전체 (PM-09)", () => {
  const FOLDER_REQUEST: PathApprovalRequest = {
    kind: "path",
    toolName: "write_file",
    mode: "write",
    accesses: [{ path: "/o/w1.txt", mode: "write" }],
    scopes: ["once", "session", "persistent", "session-folder", "persistent-folder"],
    folder: "/o",
  };
  const FRAME = { command: "x", kind: "path", mode: "write", paths: [{ path: "/o/w1.txt", mode: "write" }] };

  it("F-40 왕복해도 folder 와 scopes 순서가 그대로다", () => {
    const params = buildPermissionChallengeParams(FOLDER_REQUEST);
    expect(folderOf(params)).toBe("/o");
    const parsed = parsePermissionChallengeParams(JSON.parse(JSON.stringify(params)));
    expect(folderOf(parsed)).toBe("/o");
    expect(parsed.scopes).toEqual(FOLDER_REQUEST.scopes);
  });

  it("F-41 folder 가 문자열이 아니면 폴더 선택지가 경로 없이 남지 않는다", () => {
    for (const folder of [42, {}, "", null]) {
      const parsed = parsePermissionChallengeParams({ ...FRAME, scopes: ["once", "session-folder"], folder });
      expect(folderOf(parsed), JSON.stringify(folder)).toBeUndefined();
      expect(parsed.scopes).toEqual(["once"]);
    }
  });

  it("F-42 구 게이트웨이의 프레임(folder 없음, 옛 scope 셋)은 그대로 파싱된다", () => {
    const parsed = parsePermissionChallengeParams({ ...FRAME, scopes: ["once", "session", "persistent"] });
    expect(parsed.scopes).toEqual(["once", "session", "persistent"]);
    expect("folder" in parsed).toBe(false);
  });

  it("F-43 목록 밖 scope 는 버려지고 나머지로 파싱된다", () => {
    const parsed = parsePermissionChallengeParams({ ...FRAME, scopes: ["once", "future-x", "session"], folder: "/o" });
    expect(parsed.scopes).toEqual(["once", "session"]);
    expect("folder" in parsed).toBe(false);
  });

  it("F-44 폴더 선택지가 있는데 folder 가 없으면 폴더 선택지를 버린다", () => {
    const parsed = parsePermissionChallengeParams({ ...FRAME, scopes: ["once", "session", "session-folder", "persistent-folder"] });
    expect(parsed.scopes).toEqual(["once", "session"]);
  });

  it("폴더 선택지가 없는 요청에는 folder 가 실리지 않는다", () => {
    const { folder: _folder, ...plain } = FOLDER_REQUEST;
    expect("folder" in buildPermissionChallengeParams({ ...plain, scopes: ["once", "session"] })).toBe(false);
  });
});

/** `project.list` 의 선택 필드 `entries` — 경계에서 검사하고, 없거나 모양이 틀리면 CLI 가 `text` 로 폴백 (T-334 §5 C1~C4). */
describe("parseProjectListEntries", () => {
  const ENTRY = {
    name: "alpha",
    current: true,
    description: "웹 크롤링",
    lastActiveAt: "2026-11-01T00:00:00.000Z",
    scheduledJobs: 2,
    deletable: false,
  };

  it("C1 entries 가 있는 정상 응답은 통과하고 타입 객체(복사본)를 돌려준다", () => {
    const raw = [ENTRY, { name: "beta", current: false, scheduledJobs: 0, deletable: true }];
    const parsed = parseProjectListEntries(raw);
    expect(parsed).toEqual(raw);
    expect(parsed![0]).not.toBe(raw[0]);
  });

  it("C2 entries 가 없는 옛 응답은 undefined — 호출자는 text 로 폴백", () => {
    const oldResponse: Record<string, unknown> = { projects: ["alpha"], current: "alpha", text: "TEXT" };
    expect(parseProjectListEntries(oldResponse["entries"])).toBeUndefined();
  });

  it("C3 scheduledJobs 가 문자열이면 경계에서 거부", () => {
    expect(parseProjectListEntries([{ ...ENTRY, scheduledJobs: "2" }])).toBeUndefined();
    expect(parseProjectListEntries([{ ...ENTRY, deletable: "yes" }])).toBeUndefined();
    expect(parseProjectListEntries([{ ...ENTRY, name: "" }])).toBeUndefined();
    expect(parseProjectListEntries({ entries: [] })).toBeUndefined();
  });

  it("T-429 W1 deleteRefusal 칸이 없는 옛 Gateway 행도 읽히고 칸은 undefined", () => {
    const parsed = parseProjectListEntries([ENTRY]);
    expect(parsed).toEqual([ENTRY]);
    expect(parsed![0]!.deleteRefusal).toBeUndefined();
  });

  it("T-429 W2 deleteRefusal 의 두 값은 그대로 읽힌다", () => {
    for (const deleteRefusal of ["in-use", "open-elsewhere"] as const) {
      expect(parseProjectListEntries([{ ...ENTRY, deleteRefusal }])).toEqual([{ ...ENTRY, deleteRefusal }]);
    }
  });

  it("T-429 W3·W4 enum 밖 값(bogus·unknown)은 경계에서 거부", () => {
    expect(parseProjectListEntries([{ ...ENTRY, deleteRefusal: "bogus" }])).toBeUndefined();
    expect(parseProjectListEntries([{ ...ENTRY, deleteRefusal: "unknown" }])).toBeUndefined();
  });

  it("C4 프로토콜 번호는 지문 fixture 의 번호와 같다", () => {
    const fixture = JSON.parse(readFileSync(new URL("../../fixtures/gateway-wire-fingerprint.json", import.meta.url), "utf8")) as {
      protocol: number;
    };
    expect(fixture.protocol).toBe(DEFAULT_PROTOCOL_VERSION);
  });
});

/** T-555 D1 — 상세마다 스키마로 검사한다. 모양이 틀린 상세는 통째로 빠지고 나머지는 그대로다. */
describe("T-555 상세 스키마", () => {
  const CRON: CronApprovalRequest = {
    kind: "cron",
    toolName: "cron_add",
    mode: "write",
    scopes: ["once"],
    cron: { project: "news", schedule: "0 9 * * *", watch: ["shared/a"], prompt: "p", purpose: "skip-dry-run", action: "update" },
  };
  const ROLLBACK: RollbackApprovalRequest = {
    kind: "rollback",
    toolName: "rollback",
    mode: "write",
    scopes: ["once"],
    rollback: { project: "p", file: "MEMORY.md", sources: ["web_fetch"], lines: ["+ x"], changedSince: false },
  };
  const wire = (req: ApprovalRequest): Record<string, unknown> =>
    JSON.parse(JSON.stringify(buildPermissionChallengeParams(req))) as Record<string, unknown>;
  const detailOf = (req: ApprovalRequest, key: string): Record<string, unknown> =>
    wire(req)[key] as Record<string, unknown>;

  it("T555-D1-01 정상 상세는 왕복 뒤에도 깊게 같다", () => {
    expect(changeOf(parsePermissionChallengeParams(wire(PROFILE)))).toEqual(PROFILE.change);
    expect(cronOf(parsePermissionChallengeParams(wire(CRON)))).toEqual(CRON.cron);
    expect(rollbackOf(parsePermissionChallengeParams(wire(ROLLBACK)))).toEqual(ROLLBACK.rollback);
  });

  it("T555-D1-02 change 의 한 필드가 숫자면 change 만 빠지고 나머지는 그대로다", () => {
    const raw: Record<string, unknown> = { ...wire(PROFILE), change: { remove: "- a", add: 3 } };
    const parsed = parsePermissionChallengeParams(raw);
    expect(changeOf(parsed)).toBeUndefined();
    expect(parsed.kind).toBeUndefined();
    expect(droppedOf(parsed)).toBe("profile");
    expect(parsed.scopes).toEqual(["once"]);
    expect(parsed.command).toBe(raw["command"]);
  });

  it("T555-D1-03 cron.watch 에 숫자가 섞이면 cron 상세 전체가 빠진다", () => {
    const parsed = parsePermissionChallengeParams({ ...wire(CRON), cron: { ...detailOf(CRON, "cron"), watch: ["a", 3] } });
    expect(cronOf(parsed)).toBeUndefined();
    expect(parsed.kind).toBeUndefined();
    expect(droppedOf(parsed)).toBe("cron");
  });

  it("T555-D1-04 cron.action 이 모르는 값이면 cron 상세 전체가 빠진다", () => {
    const parsed = parsePermissionChallengeParams({ ...wire(CRON), cron: { ...detailOf(CRON, "cron"), action: "bogus" } });
    expect(cronOf(parsed)).toBeUndefined();
  });

  it("T555-D1-05 rollback 상세가 문자열/배열이면 그 상세만 빠진다", () => {
    for (const bad of ["x", ["x"]]) {
      const r = parsePermissionChallengeParams({ ...wire(ROLLBACK), rollback: bad });
      expect(r).toBeDefined();
      expect(rollbackOf(r)).toBeUndefined();
      expect(r.kind).toBeUndefined();
      expect(droppedOf(r)).toBe("rollback");
    }
  });

  it("SC-65 옛 게이트웨이가 보낸 kind: skill(T-1179 에 없어진 재승인 창)은 kind 없음으로 읽고 skill 상세도 버린다 — command 창으로 뜬다", () => {
    const raw = {
      command: "Approve skill stocks/daily-report again?",
      kind: "skill",
      toolName: "skill_run",
      scopes: ["once"],
      skill: { project: "p", skill: "s", files: ["SKILL.md"], diff: ["- a", "+ b"], truncated: false },
    };
    const parsed = parsePermissionChallengeParams(raw);
    expect(parsed.kind).toBeUndefined();
    expect(parsed).not.toHaveProperty("skill");
    expect(parsed.command).toBe(raw.command);
    expect(parsed.scopes).toEqual(["once"]);
  });

  it("T555-D1-06 경로 목록은 항목 단위로 거른다", () => {
    const parsed = parsePermissionChallengeParams({
      command: "c",
      kind: "path",
      paths: [{ path: "/a", mode: "read" }, { path: 1, mode: "write" }, { path: "/b", mode: "write" }],
    });
    expect(pathsOf(parsed)).toEqual([{ path: "/a", mode: "read" }, { path: "/b", mode: "write" }]);
  });

  it("T555-D1-07 상세 실패가 PM-09 폴더 판정에 번지지 않는다", () => {
    const parsed = parsePermissionChallengeParams({
      command: "c",
      kind: "cron",
      cron: { project: 1 },
      paths: [{ path: "/o/w.txt", mode: "write" }],
      scopes: ["once", "session-folder"],
      folder: "/o",
    });
    expect(cronOf(parsed)).toBeUndefined();
    expect(folderOf(parsed)).toBe("/o");
    expect(parsed.scopes).toEqual(["once", "session-folder"]);
  });

  it("T555-D1-08 raw 가 null·숫자·배열이어도 던지지 않고 빈 객체와 같은 결과", () => {
    const empty = parsePermissionChallengeParams({});
    for (const raw of [null, 42, ["x"]]) {
      expect(parsePermissionChallengeParams(raw), JSON.stringify(raw)).toEqual(empty);
    }
  });

  it("T555-D1-09 상세 타입은 스키마의 Static 이다", () => {
    type P = ReturnType<typeof parsePermissionChallengeParams>;
    expectTypeOf<Extract<P, { kind: "profile" }>["change"]>().toEqualTypeOf<Static<typeof ProfileChangeDetailSchema>>();
    expectTypeOf<Extract<P, { kind: "cron" }>["cron"]>().toEqualTypeOf<Static<typeof CronDetailSchema>>();
    expectTypeOf<Extract<P, { kind: "rollback" }>["rollback"]>().toEqualTypeOf<Static<typeof RollbackDetailSchema>>();
  });
});
