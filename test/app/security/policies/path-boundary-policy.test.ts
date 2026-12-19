import fs from "node:fs";
import { ManagedNamesPolicy } from "../../../../src/app/security/policies/managed-names-policy.js";
import path from "node:path";
import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { GlobToolPolicy } from "../../../../src/app/security/tool-capability-tables.js";
import { ElevatedExecPolicy } from "../../../../src/app/security/policies/elevated-exec-policy.js";
import { PathBoundaryPolicy } from "../../../../src/app/security/policies/path-boundary-policy.js";
import { DeleteGuardPolicy } from "../../../../src/app/security/policies/delete-guard-policy.js";
import { LayeredToolPolicyEngine } from "../../../../src/app/security/tool-policy-engine.js";
import { InjectionWritePolicy } from "../../../../src/app/security/injection-write-policy.js";
import type { PolicyContext } from "../../../../src/contracts/security/tool-policy.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { declarePathsFor } from "../../../../src/adapters/tools/path-declarations.js";
import { decidePathTier } from "../../../../src/core/security/path-tier.js";
import { makeSharedZoneFixture, sharedZoneRows, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";
import { vi } from "vitest";
import { BashPermissionGate } from "../../../../src/adapters/tools/bash/permission-gate.js";
import { APPROVAL_DENY_REASON, type RequestPathApproval } from "../../../../src/contracts/security/approval.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";
import { refusedPath } from "../../../helpers/refused-path.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

const sandbox = makeSandboxSpec({
  denyReadPaths: ["/home/u/.ssh", "/home/u/.sponge/projects/other"],
});

function ctx(overrides: Partial<PolicyContext>): PolicyContext {
  return {
    toolName: "read_file",
    channelId: "project:p:cli",
    channelType: "cli",
    isOwner: true,
    sessionTrust: { reach: "owner-only", trust: "live-owner" },
    ...overrides,
  };
}

describe("PathBoundaryPolicy — 세 상태 구분", () => {
  const policy = new PathBoundaryPolicy();

  it("파일 도구가 아니면(paths 미설정) 통과한다", () => {
    expect(policy.check(ctx({ toolName: "bash", command: "ls", sandbox }))).toBe("allow");
  });

  /**
   * CRIT-01. 파일 도구인데 경로를 못 뽑았다 = 선언이 입력을 인식하지 못했다.
   * 이걸 allow로 두면 "조용한 무검사"가 되고, 그게 MCP 채널이 지금 처한 상태다.
   */
  it("파일 도구인데 경로 신고가 비면 거부한다 (fail-closed)", () => {
    expect(policy.check(ctx({ paths: [], sandbox }))).toBe("deny");
  });

  /**
   * 선언 누락(위)과 다른 상황이다 — 조립 경로가 경계를 모른다. 운영 조립은 항상 경계를 채우며(사용자가 끄던
   * `sandbox.enabled:false`는 폐지됐다), 이 분기에 닿으면 조립 결함이다. 예전에는 통과시키고 info 로그만
   * 남겼지만(T-030 이전) 경계가 없으면 봉인 구역까지 열리므로 거부하고 warn 으로 남긴다.
   */
  it("P1 경계가 조립되지 않았으면 거부하고 boundary-unassembled 로 남긴다", () => {
    const logger = new InMemoryStructuredLogger();
    const logged = new PathBoundaryPolicy(logger);
    const decision = logged.decide(ctx({ paths: [{ path: "/anywhere", mode: "read" }] }));
    expect(decision).toMatchObject({ verdict: "deny", layer: "path-boundary", reason: MODEL_COPY.deny.engine.pathBoundaryUnassembled });
    const entries = logger.snapshot().filter((e) => e.event === "path_boundary.denied");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ level: "warn", rule: "boundary-unassembled", tool: "read_file" });
    expect(logger.snapshot().some((e) => e.event === "path_boundary.unbounded")).toBe(false);
  });

  it("PM-06 경계가 조립되지 않아도 봉인 구역(~/.ssh/id_rsa) 읽기는 거부된다", () => {
    const decision = policy.decide(ctx({ paths: [{ path: "/home/u/.ssh/id_rsa", mode: "read" }] }));
    expect(decision.verdict).toBe("deny");
  });

  it("PM-06 경계가 조립되지 않아도 봉인 구역 쓰기는 승인 요청 없이 거부된다", () => {
    const decision = policy.decide(ctx({ toolName: "write_file", paths: [{ path: "/home/u/.ssh/id_rsa", mode: "write", content: "x" }] }));
    expect(decision.verdict).toBe("deny");
  });

  it("P2 경계 없음 사유 문장은 기존 경계 거부 사유와 글자가 같고 한글이 없다", () => {
    const { pathBoundaryUnassembled, pathBoundaryNoPaths, pathBoundaryOutside } = MODEL_COPY.deny.engine;
    expect(pathBoundaryUnassembled).toBe(pathBoundaryNoPaths);
    expect(pathBoundaryUnassembled).toBe(pathBoundaryOutside);
    expect(pathBoundaryUnassembled).not.toMatch(/[가-힣]/);
  });

  it("P3 경로 추출 실패(paths 빈 배열)는 경계가 없어도 경계 없음 로그가 아니라 앞 분기로 거부된다", () => {
    const logger = new InMemoryStructuredLogger();
    const decision = new PathBoundaryPolicy(logger).decide(ctx({ paths: [] }));
    expect(decision).toMatchObject({ verdict: "deny", reason: MODEL_COPY.deny.engine.pathBoundaryNoPaths });
    expect(logger.snapshot().some((e) => e.event === "path_boundary.denied")).toBe(false);
  });

  it("P4 파일 도구가 아니면 경계가 없어도 통과한다", () => {
    expect(policy.check(ctx({ toolName: "bash", command: "ls" }))).toBe("allow");
  });
});

describe("PathBoundaryPolicy — 경계 판정", () => {
  const policy = new PathBoundaryPolicy();

  it("거부 목록 하위 읽기를 거부한다", () => {
    expect(policy.check(ctx({ paths: [{ path: "/home/u/.ssh/id_rsa", mode: "read" }], sandbox })))
      .toBe("deny");
  });

  it("경계 안 읽기를 허용한다", () => {
    expect(policy.check(ctx({ paths: [{ path: "/work/project/a.ts", mode: "read" }], sandbox })))
      .toBe("allow");
  });

  it("허용 목록 밖 쓰기를 거부한다", () => {
    expect(policy.check(ctx({ paths: [{ path: "/tmp/x", mode: "write", content: ""  }], sandbox }))).toBe("deny");
  });
});

/** The three dependency-carrying pre-checks every engine must be given; this file exercises path-boundary. */
function requiredPreChecks() {
  return {
    injectionWritePolicy: new InjectionWritePolicy(),
    pathBoundaryPolicy: new PathBoundaryPolicy(),
    deleteGuardPolicy: new DeleteGuardPolicy(undefined, "/home/u"),
    managedNamesPolicy: new ManagedNamesPolicy(() => []),
  };
}

describe("LayeredToolPolicyEngine — path-boundary 통합", () => {
  function engine() {
    return new LayeredToolPolicyEngine({
      globalLayer: new GlobToolPolicy([]),
      elevatedExecPolicy: new ElevatedExecPolicy(),
      ...requiredPreChecks(),
    });
  }

  it("경계 밖 경로를 path-boundary 레이어로 거부한다", () => {
    const decision = engine().decide(
      ctx({ paths: [{ path: "/home/u/.ssh/id_rsa", mode: "read" }], sandbox }),
    );
    expect(decision.verdict).toBe("deny");
    if (decision.verdict === "deny") expect(decision.layer).toBe("path-boundary");
  });

  /**
   * PolicyDenyDetail.reason은 tool result로 모델에 주입돼 대화에 남는다.
   * 경로가 새면 그 자체가 유출이다 (contracts/security/tool-policy.ts:30-36).
   */
  it("거부 사유에 경로가 들어가지 않는다", () => {
    const decision = engine().decide(
      ctx({ paths: [{ path: "/home/u/.ssh/id_rsa", mode: "read" }], sandbox }),
    );
    if (decision.verdict === "deny") {
      expect(decision.reason).not.toContain("/home/u");
      expect(decision.reason).not.toContain("id_rsa");
    }
  });

  it("경계 안 경로는 통과한다", () => {
    const decision = engine().decide(
      ctx({ paths: [{ path: "/work/project/a.ts", mode: "read" }], sandbox }),
    );
    expect(decision.verdict).toBe("allow");
  });

});

/**
 * 생성 계약 — 의존(로거·홈·스캔 설정)을 가진 사전검사 3개는 주입이 빠지면 **컴파일되지 않는다.**
 * 2026-10-19 까지는 옵셔널이라 빠뜨린 조립이 검사를 흔적 없이 건너뛰었고, 이 자리의 테스트가
 * 그 생략을 옛 동작 그대로라며 고정하고 있었다. 아래 함수들은 호출되지 않는다 — 판정은 `pnpm typecheck` 가
 * `@ts-expect-error` 의 소비 여부로 내린다(지시자 아래 줄에 오류가 없으면 typecheck 가 실패한다).
 */
describe("LayeredToolPolicyEngine — 생성 계약 (typecheck 가 판정)", () => {
  const base = () => ({
    globalLayer: new GlobToolPolicy([]),
    elevatedExecPolicy: new ElevatedExecPolicy(),
  });

  it("PM-06 경로 경계 미주입 조립은 컴파일되지 않는다", () => {
    void (() => {
      const { pathBoundaryPolicy: _omitted, ...rest } = requiredPreChecks();
      // @ts-expect-error — pathBoundaryPolicy is required
      new LayeredToolPolicyEngine({ ...base(), ...rest });
    });
  });

  it("PM-14 삭제 보호 미주입 조립은 컴파일되지 않는다", () => {
    void (() => {
      const { deleteGuardPolicy: _omitted, ...rest } = requiredPreChecks();
      // @ts-expect-error — deleteGuardPolicy is required
      new LayeredToolPolicyEngine({ ...base(), ...rest });
    });
  });

  it("injection-write 미주입 조립은 컴파일되지 않는다", () => {
    void (() => {
      const { injectionWritePolicy: _omitted, ...rest } = requiredPreChecks();
      // @ts-expect-error — injectionWritePolicy is required
      new LayeredToolPolicyEngine({ ...base(), ...rest });
    });
  });

  it("위치 인자 생성은 컴파일되지 않는다", () => {
    void (() => {
      // @ts-expect-error — the constructor takes one options object, not positional policies
      new LayeredToolPolicyEngine(new GlobToolPolicy([]), undefined, undefined, new ElevatedExecPolicy());
    });
  });

  it("필수 6개만 준 옵션 객체는 컴파일되고 판정한다", () => {
    const engine = new LayeredToolPolicyEngine({ ...base(), ...requiredPreChecks() });
    expect(engine.decide(ctx({ toolName: "web_search" })).verdict).toBe("allow");
  });
});

describe("PersonalReadPolicy — 경로 인자 확장", () => {
  function engine() {
    return new LayeredToolPolicyEngine({
      globalLayer: new GlobToolPolicy([]),
      elevatedExecPolicy: new ElevatedExecPolicy(),
      ...requiredPreChecks(),
    });
  }

  const privatePath = "/home/u/.sponge/projects/acme/memory.md";

  it("shared 세션에서 read_file이 개인층 파일에 도달하지 못한다", () => {
    const decision = engine().decide(
      ctx({
        sessionTrust: { reach: "third-party", trust: "third-party" },
        paths: [{ path: privatePath, mode: "read" }],
        sandbox: makeSandboxSpec({ writePaths: ["/work"] }),
      }),
    );
    expect(decision.verdict).toBe("deny");
    if (decision.verdict === "deny") expect(decision.layer).toBe("personal-read");
  });

  it("main 세션에서는 개인층 파일을 읽을 수 있다", () => {
    const decision = engine().decide(
      ctx({
        sessionTrust: { reach: "owner-only", trust: "live-owner" },
        paths: [{ path: privatePath, mode: "read" }],
        sandbox: makeSandboxSpec({ writePaths: ["/work"] }),
      }),
    );
    expect(decision.verdict).toBe("allow");
  });

  it("audience 미설정은 shared로 취급해 거부한다 (fail-closed)", () => {
    const decision = engine().decide({
      toolName: "read_file",
      channelId: "c",
      channelType: "cli",
      isOwner: false,
      paths: [{ path: privatePath, mode: "read" }],
      sandbox: makeSandboxSpec({ writePaths: ["/work"] }),
    });
    expect(decision.verdict).toBe("deny");
  });
});

// ── 쓰기 도구 (2026-08-09, WS-3) ─────────────────────────────────────────────

describe("쓰기 경계 — allowlist", () => {
  function engine() {
    return new LayeredToolPolicyEngine({
      globalLayer: new GlobToolPolicy([]),
      elevatedExecPolicy: new ElevatedExecPolicy(),
      ...requiredPreChecks(),
    });
  }

  it("writePaths 안 쓰기는 허용한다", () => {
    const decision = engine().decide(
      ctx({
        toolName: "write_file",
        paths: [{ path: "/work/project/out.txt", mode: "write", content: "x" }],
        sandbox,
      }),
    );
    expect(decision.verdict).toBe("allow");
  });

  it("writePaths 밖 쓰기는 path-boundary로 거부한다", () => {
    const decision = engine().decide(
      ctx({
        toolName: "write_file",
        paths: [{ path: "/etc/passwd", mode: "write", content: "x" }],
        sandbox,
      }),
    );
    expect(decision.verdict).toBe("deny");
    if (decision.verdict === "deny") expect(decision.layer).toBe("path-boundary");
  });

  it("거부 사유에 경로와 쓸 내용이 들어가지 않는다", () => {
    const decision = engine().decide(
      ctx({
        toolName: "edit_file",
        paths: [{ path: "/etc/passwd", mode: "write", content: "SECRET-BODY" }],
        sandbox,
      }),
    );
    if (decision.verdict === "deny") {
      expect(decision.reason).not.toContain("/etc/passwd");
      expect(decision.reason).not.toContain("SECRET-BODY");
    }
  });
});

/**
 * THIRD_PARTY_CHANGE_DENY_RULES 갱신(D6)이 실제로 발화하는지 — 이 목록이 실존 이름을 담지
 * 않으면 shared 세션에서 쓰기 도구가 그대로 통과한다.
 */
describe("shared 세션 — 쓰기 도구 능력 강등", () => {
  function engine() {
    return new LayeredToolPolicyEngine({
      globalLayer: new GlobToolPolicy([]),
      elevatedExecPolicy: new ElevatedExecPolicy(),
      ...requiredPreChecks(),
    });
  }

  for (const tool of ["write_file", "edit_file"]) {
    it(`shared 세션에서 ${tool}은 audience-clamp로 거부된다`, () => {
      const decision = engine().decide(
        ctx({
          toolName: tool,
          sessionTrust: { reach: "third-party", trust: "third-party" },
          paths: [{ path: "/work/project/x.txt", mode: "write", content: "x" }],
          sandbox,
        }),
      );
      expect(decision.verdict).toBe("deny");
      if (decision.verdict === "deny") expect(decision.layer).toBe("trust-clamp");
    });
  }

  it("shared 세션에서도 읽기 도구는 허용된다", () => {
    const decision = engine().decide(
      ctx({
        toolName: "read_file",
        sessionTrust: { reach: "third-party", trust: "third-party" },
        paths: [{ path: "/work/project/x.txt", mode: "read" }],
        sandbox,
      }),
    );
    expect(decision.verdict).toBe("allow");
  });
});

/**
 * 공용 구역(명세 PM-18·PM-19) — 해석기가 낸 경계로 파일 도구 관문의 판정을 본다.
 * 같은 표(`sharedZoneRows`)를 셸 관문도 본다(`permission-gate-tier.test.ts`) — 두 관문이 행마다 같아야 한다(C-30).
 */
describe("PathBoundaryPolicy — 공용 구역 (PM-18·PM-19)", () => {
  let f: SharedZoneFixture;
  beforeEach(() => {
    f = makeSharedZoneFixture();
  });
  afterEach(() => f.cleanup());

  /** 실제 도구가 하는 대로 경로를 선언하고(realpath 정규화 포함) 관문에 묻는다. 거부면 로그의 규칙을 함께 돌려준다. */
  function decide(mode: "read" | "write", target: string, boundary: ReturnType<SharedZoneFixture["boundary"]>) {
    const toolName = mode === "read" ? "read_file" : "write_file";
    const paths = declarePathsFor(toolName, mode === "read" ? { path: target } : { path: target, content: "x" }, {
      workingDir: f.projectDir,
    });
    expect(paths?.length ?? 0, "경로 선언").toBeGreaterThan(0);
    const logger = new InMemoryStructuredLogger();
    const decision = new PathBoundaryPolicy(logger).decide(
      ctx({ toolName, channelId: f.sessionKey, ...(paths ? { paths } : {}), sandbox: boundary.spec, pathGrants: boundary.grants }),
    );
    const denied = logger.snapshot().filter((entry) => entry.event === "path_boundary.denied");
    return { decision, rule: denied[0]?.["rule"], logged: JSON.stringify(logger.snapshot()) };
  }

  it("PM-18 PM-19 C-30 판정 표의 모든 행 — 순수 판정과 등급·규칙이 같고, free는 묻지 않고 허용, hard는 묻지 않고 거부 (R-10)", () => {
    const rows = sharedZoneRows(f);
    expect(rows.length).toBeGreaterThan(20);
    for (const row of rows) {
      const boundary = f.boundary({ trust: row.trust });
      const label = `${row.label} ${row.trust} ${row.mode} ${path.relative(f.dataDir, row.path)}`;
      expect(decidePathTier({ path: row.path, mode: row.mode }, boundary.spec, boundary.grants), label).toEqual(row.expected);
      const { decision, rule, logged } = decide(row.mode, row.path, boundary);
      if (row.expected.tier === "free") {
        expect(decision, label).toEqual({ verdict: "allow" });
      } else {
        // ask가 아니다 — 승인 창이 뜨지 않는다.
        expect(decision.verdict, label).toBe("deny");
        expect(rule, label).toBe(row.expected.rule);
        expect(logged, label).not.toContain(f.tmp);
      }
    }
  });

  it("PM-19 PM-14 C-11 bypass 세션에서도 공용 구역의 다른 곳 쓰기는 거부되고, 자기 공유 폴더 쓰기는 그대로 허용된다", () => {
    const bypass = f.boundary({ bypassOn: true });
    expect(bypass.grants.bypass).not.toBeNull();
    for (const row of sharedZoneRows(f).filter((r) => r.trust === "live-owner" && r.mode === "write")) {
      const { decision } = decide("write", row.path, bypass);
      expect(decision.verdict, `${row.label} ${row.path}`).toBe(row.expected.tier === "free" ? "allow" : "deny");
    }
  });

  it("PM-06 PM-14 C-81 bypass 세션에서도 데이터 폴더 자신의 읽기는 거부된다 (R-25)", () => {
    const { decision, rule } = decide("read", f.dataDir, f.boundary({ bypassOn: true }));
    expect(decision.verdict).toBe("deny");
    expect(rule).toBe("read-denied");
  });

  it("PM-19 C-16 자기 공유 폴더 안의 심링크로 다른 공유 폴더·다른 집에 쓰지 못한다 (T-2)", () => {
    fs.mkdirSync(f.ownShared, { recursive: true });
    fs.symlinkSync(f.otherShared, path.join(f.ownShared, "link"));
    fs.symlinkSync(f.otherHome, path.join(f.ownShared, "home-link"));
    const boundary = f.boundary();
    // 링크가 가리키는 곳의 규칙으로 막힌다 — 다른 공유 폴더는 공용 구역 사유, 다른 집은 봉인.
    for (const [target, expected] of [
      [path.join(f.ownShared, "link", "x"), "write-shared-other"],
      [path.join(f.ownShared, "home-link", "x"), "write-sealed"],
    ] as const) {
      const { decision, rule } = decide("write", target, boundary);
      expect(decision.verdict, target).toBe("deny");
      expect(rule, target).toBe(expected);
    }
    // 읽기는 가리키는 곳의 판정을 따른다 — 다른 공유 폴더는 읽히고, 다른 집은 읽히지 않는다.
    expect(decide("read", path.join(f.ownShared, "link", "summary", "a.md"), boundary).decision).toEqual({ verdict: "allow" });
    expect(decide("read", path.join(f.ownShared, "home-link", "memory.md"), boundary).decision.verdict).toBe("deny");
    // 심링크가 아닌 자기 폴더 쓰기는 그대로다.
    expect(decide("write", path.join(f.ownShared, "ok.md"), boundary).decision).toEqual({ verdict: "allow" });
  });

  it("PM-19 PM-06 O-01 E-07 공용 구역 쓰기 거부는 path_boundary.denied 에 새 규칙 이름을 남기고 갈래별 사유를 낸다 (T-096)", () => {
    const boundary = f.boundary();
    for (const [target, rule, reason] of [
      [path.join(f.otherShared, "x.md"), "write-shared-other", APPROVAL_DENY_REASON.sharedOtherWrite],
      [path.join(f.sharedDir, "top.md"), "write-shared-other", APPROVAL_DENY_REASON.sharedOtherWrite],
      [path.join(f.userSkillsDir, "foo", "x.md"), "write-user-skills", APPROVAL_DENY_REASON.userSkillsWrite],
    ] as const) {
      const { decision, rule: logged, logged: text } = decide("write", target, boundary);
      // Owner session: the rule's sentence plus the path as written (T-074); the log stays path-free.
      expect(decision, target).toEqual({ verdict: "deny", layer: "path-boundary", reason: reason + refusedPath(target), rule });
      expect(logged, target).toBe(rule);
      expect(text, target).not.toContain(f.tmp);
    }
  });

  it("PM-16 E-06 제3자 입력 세션의 경계로 경로 관문을 돌리면 공유 폴더 쓰기는 제3자 사유다 — 셸(E-05)과 같은 문구 (T-096, T-111)", () => {
    const boundary = f.boundary({ trust: "third-party" });
    const { decision, rule } = decide("write", path.join(f.otherShared, "x.md"), boundary);
    expect(decision).toEqual({ verdict: "deny", layer: "path-boundary", reason: APPROVAL_DENY_REASON.thirdPartyOutside, rule: "third-party-shared" });
    expect(rule).toBe("third-party-shared");
  });
});

/**
 * T-074 — 파일 도구 hard 거부 사유의 경로 (design 20261021_deny-reason-path §5 C10–C13).
 * 소유자 세션은 모델이 쓴 경로(lexical)가 붙고, 링크 대상 실경로는 문구에 없다. 로그는 판정 경로 그대로.
 */
describe("PathBoundaryPolicy — 거부 사유의 경로 (T-074)", () => {
  let f: SharedZoneFixture;
  beforeEach(() => {
    f = makeSharedZoneFixture();
    fs.mkdirSync(path.join(f.projectDir, "w"), { recursive: true });
    fs.mkdirSync(f.otherHome, { recursive: true });
    fs.symlinkSync(f.otherHome, path.join(f.projectDir, "w", "l"));
  });
  afterEach(() => f.cleanup());

  function engineFor(logger: InMemoryStructuredLogger) {
    return new LayeredToolPolicyEngine({
      globalLayer: new GlobToolPolicy([]),
      elevatedExecPolicy: new ElevatedExecPolicy(),
      injectionWritePolicy: new InjectionWritePolicy(),
      pathBoundaryPolicy: new PathBoundaryPolicy(logger, f.homeDir),
      deleteGuardPolicy: new DeleteGuardPolicy(undefined, f.homeDir),
      managedNamesPolicy: new ManagedNamesPolicy(() => []),
      logger,
    });
  }

  function decide(toolName: "read_file" | "write_file", target: string, trust: "live-owner" | "third-party") {
    const boundary = f.boundary({ trust });
    const paths = declarePathsFor(toolName, toolName === "read_file" ? { path: target } : { path: target, content: "x" }, {
      workingDir: f.projectDir,
    });
    const logger = new InMemoryStructuredLogger();
    const sessionTrust =
      trust === "third-party"
        ? ({ reach: "third-party", trust: "third-party" } as const)
        : ({ reach: "owner-only", trust: "live-owner" } as const);
    const decision = engineFor(logger).decide(
      ctx({
        toolName,
        channelId: f.sessionKey,
        isOwner: trust !== "third-party",
        sessionTrust,
        ...(paths ? { paths } : {}),
        sandbox: boundary.spec,
        pathGrants: boundary.grants,
      }),
    );
    return { decision, logger };
  }

  it("PM-06 C10 소유자 세션의 봉인 읽기는 묻지 않고 거부되고, 문구에는 쓴 경로만 붙는다 — 링크 대상은 없다", () => {
    const { decision } = decide("read_file", "w/l/memory.md", "live-owner");
    expect(decision.verdict).toBe("deny");
    if (decision.verdict !== "deny") return;
    expect(decision.layer).toBe("path-boundary");
    expect(decision.reason).toBe(APPROVAL_DENY_REASON.hard + refusedPath(path.join(f.projectDir, "w", "l", "memory.md")));
    expect(decision.reason).not.toContain(f.otherHome);
    expect(decision.reason).not.toContain(fs.realpathSync(f.otherHome));
  });

  it("PM-02 C10b 집 안 hard 거부(예약 실행의 memory.md 쓰기)는 묻지 않고 이유와 쓴 경로와 함께 거부된다", () => {
    // A scheduled run is owner input (deferred) — not third-party — so it is told the path (D2).
    const boundary = f.boundary({ trust: "deferred-owner" });
    const paths = declarePathsFor("write_file", { path: "memory.md", content: "x" }, { workingDir: f.projectDir });
    const logger = new InMemoryStructuredLogger();
    const decision = new PathBoundaryPolicy(logger).decide(
      ctx({ toolName: "write_file", ...(paths ? { paths } : {}), sandbox: boundary.spec, pathGrants: boundary.grants }),
    );
    expect(decision.verdict).toBe("deny");
    if (decision.verdict !== "deny") return;
    expect(logger.snapshot().find((e) => e.event === "path_boundary.denied")?.["rule"]).toBe("write-personal");
    // T-197 D3: the personal-layer write has its own sentence (shared with the bash gate via `hardDenyReason`).
    expect(decision.reason).toBe(APPROVAL_DENY_REASON.personalWrite + refusedPath(path.join(f.projectDir, "memory.md")));
  });

  it("PM-17 C11 제3자 세션의 밖 읽기 거부 문구는 지금 문장 그대로 — 경로가 없다", () => {
    const { decision } = decide("read_file", "/etc/hosts", "third-party");
    expect(decision).toEqual({ verdict: "deny", layer: "path-boundary", reason: APPROVAL_DENY_REASON.thirdPartyOutside, rule: "third-party-outside" });
  });

  it("C12 로그는 바뀌지 않는다 — path_boundary.denied 의 targets 는 판정(실경로) 경로, tool_policy.denied 에는 경로가 없다", () => {
    const { logger } = decide("read_file", "w/l/memory.md", "live-owner");
    const denied = logger.snapshot().find((e) => e.event === "path_boundary.denied");
    const judged = path.join(fs.realpathSync(f.otherHome), "memory.md");
    expect(denied?.["targets"]).toEqual([`~${judged.slice(fs.realpathSync(f.homeDir).length)}`]);
    const engineLog = logger.snapshot().find((e) => e.event === "tool_policy.denied");
    expect(engineLog?.["declaredPaths"]).toBe(1);
    expect(JSON.stringify(engineLog)).not.toContain("memory.md");
  });

  it("C13 asWritten 이 없는 선언은 소유자 세션이라도 지금 문장 그대로", () => {
    const boundary = f.boundary();
    const decision = new PathBoundaryPolicy().decide(
      ctx({ paths: [{ path: path.join(f.otherHome, "memory.md"), mode: "read" }], sandbox: boundary.spec, pathGrants: boundary.grants }),
    );
    expect(decision).toEqual({ verdict: "deny", layer: "path-boundary", reason: APPROVAL_DENY_REASON.hard, rule: "read-denied" });
  });

  it("T-1763 CS-3 봉인을 품은 폴더 쓰기는 묻지 않고 거부되고, 사유는 폴더 자체가 아니라 안의 보호 항목을 말한다", () => {
    const boundary = f.boundary();
    // The user's home holds the sealed data folder but is not sealed itself.
    const holder = f.homeDir;
    const decision = new PathBoundaryPolicy().decide(
      ctx({ toolName: "write_file", paths: [{ path: holder, mode: "write", asWritten: holder, content: "x" }], sandbox: boundary.spec, pathGrants: boundary.grants }),
    );
    expect(decision).toEqual({
      verdict: "deny",
      layer: "path-boundary",
      reason: APPROVAL_DENY_REASON.coversSealedWrite + refusedPath(holder),
      rule: "write-covers-sealed",
    });
    if (decision.verdict === "deny") expect(decision.reason).not.toContain(APPROVAL_DENY_REASON.hard);
  });

  it("PM-14 PM-21 PM-22 C15 쓰기 금지 폴더를 품은 폴더 삭제·이동은 승인·bypass 여도 묻지 않고 거부되고, 로그에 규칙이 남는다 (T-2065)", () => {
    const work = path.join(f.homeDir, "work");
    const app = path.join(work, "app");
    for (const opts of [{}, { bypassOn: true }, { sessionGrants: [{ path: work, mode: "write" as const }] }]) {
      const boundary = f.boundary({ ...opts, guideDir: path.join(app, "docs"), bundledSkillsDir: path.join(app, "skills") });
      const logger = new InMemoryStructuredLogger();
      const decide = (target: string) =>
        new PathBoundaryPolicy(logger, f.homeDir).decide(
          ctx({ toolName: "delete_file", paths: [{ path: target, mode: "delete", asWritten: target }], sandbox: boundary.spec, pathGrants: boundary.grants }),
        );
      expect(decide(app)).toEqual({
        verdict: "deny",
        layer: "path-boundary",
        reason: APPROVAL_DENY_REASON.coversCarvedOutWrite + refusedPath(app),
        rule: "write-covers-carved-out",
      });
      expect(logger.snapshot().find((e) => e.event === "path_boundary.denied")?.["rule"]).toBe("write-covers-carved-out");
      expect(decide(path.join(app, "other")).verdict).not.toBe("deny");
    }
  });
});

/** 예약 실행의 셸 관문 — 명령에 적힌 지시 파일 경로는 관문이 hard 로 막는다 (명세 PM-25, run 20261017_cron-home-write D2). */
describe("셸 관문 — 예약 실행의 지시 파일 쓰기 (PM-25)", () => {
  let f: SharedZoneFixture;
  beforeEach(() => {
    f = makeSharedZoneFixture();
  });
  afterEach(() => f.cleanup());

  it("PM-25 BG-1 절대경로로 PROJECT.md·skills/ 에 쓰는 bash 는 묻지 않고 거부된다", async () => {
    const boundary = f.boundary({ trust: "deferred-owner" });
    const approval = vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "once" }));
    const gate = new BashPermissionGate({ homeDir: f.homeDir });
    const commands = [
      `echo x > ${path.join(f.projectDir, "PROJECT.md")}`,
      `cp a ${path.join(f.projectDir, "skills", "s", "SKILL.md")}`,
    ];
    for (const command of commands) {
      const verdict = await gate.checkTool(defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY), { command }, {
        channelId: f.sessionKey,
        channelType: "cli",
        sessionKey: f.sessionKey,
        isOwner: false,
        workspaceRoot: f.projectDir,
        sandbox: boundary.spec,
        pathGrants: boundary.grants,
        requestPathApproval: approval,
      });
      expect(verdict.verdict, command).toBe("deny");
    }
    expect(approval).not.toHaveBeenCalled();
    // 같은 관문에서 집 안 다른 파일 쓰기는 통과한다 — 거부가 지시 파일 때문임을 확인한다.
    const ok = await gate.checkTool(defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY), { command: `echo x > ${path.join(f.projectDir, "notes", "a.md")}` }, {
      channelId: f.sessionKey,
      channelType: "cli",
      sessionKey: f.sessionKey,
      isOwner: false,
      workspaceRoot: f.projectDir,
      sandbox: boundary.spec,
      pathGrants: boundary.grants,
      requestPathApproval: approval,
    });
    expect(ok.verdict).toBe("allow");
  });
});
