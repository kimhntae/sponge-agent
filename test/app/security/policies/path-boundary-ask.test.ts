/**
 * Phase B §5 (d) T-B38~T-B44·T-B23 — 묻기 등급과 엔진 보류 (D-B1·D-B3·D-B9).
 * `pathGrants`가 있을 때만 3등급 판정이다 — 없으면 2값 판정(Phase A)이 그대로다.
 */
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
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { APPROVAL_DENY_REASON } from "../../../../src/contracts/security/approval.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { declarePathsFor } from "../../../../src/adapters/tools/path-declarations.js";
import { makeGuideBoundaryFixture, type GuideBoundaryFixture } from "../../../helpers/guide-boundary-fixture.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";
import { dataLayout } from "../../../../src/core/config/data-layout.js";
import { decidePathTier } from "../../../../src/core/security/path-tier.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";
import { refusedPath } from "../../../helpers/refused-path.js";

const P = "/h/.sponge/projects/daily";
const spec = makeSandboxSpec({
  writePaths: [P],
  denyWritePaths: [`${P}/project.json`],
  denyReadPaths: ["/h/.sponge", "/h/.ssh"],
  allowReadPaths: [P],
});
const pathGrants = { home: P, ownSharedDir: null, sharedZone: { dir: "/h/.sponge/shared", userSkillsDir: "/h/.sponge/shared/skills" }, readGrants: [] as string[], degraded: false, outsideAskable: true, bypass: null, tempZones: [] };

function ctx(overrides: Partial<PolicyContext>): PolicyContext {
  return {
    toolName: "read_file",
    channelId: "project:daily:cli",
    channelType: "cli",
    isOwner: true,
    sessionTrust: { reach: "owner-only", trust: "live-owner" },
    ...overrides,
  };
}

function engineWith(layer?: GlobToolPolicy) {
  return new LayeredToolPolicyEngine({
    globalLayer: layer ?? new GlobToolPolicy([]),
    elevatedExecPolicy: new ElevatedExecPolicy(),
    pathBoundaryPolicy: new PathBoundaryPolicy(),
    injectionWritePolicy: new InjectionWritePolicy(),
    deleteGuardPolicy: new DeleteGuardPolicy(undefined, "/home/test"),
    managedNamesPolicy: new ManagedNamesPolicy(() => []),
  });
}

describe("PathBoundaryPolicy·엔진 — ask (Phase B)", () => {
  it("T-B38 밖 경로는 체인을 다 통과한 뒤 ask — paths는 묻기 등급만 (T-B40)", () => {
    const decision = engineWith().decide(
      ctx({
        paths: [
          { path: "/o/x", mode: "read" },
          { path: `${P}/y`, mode: "read" },
        ],
        sandbox: spec,
        pathGrants,
      }),
    );
    expect(decision).toEqual({ verdict: "ask", paths: [{ path: "/o/x", mode: "read" }] });
  });

  it("T-B39 뒤 레이어가 거부하면 ask가 아니라 deny", () => {
    const decision = engineWith(new GlobToolPolicy([{ effect: "deny", tools: ["write_file"] }])).decide(
      ctx({ toolName: "write_file", paths: [{ path: "/o/x", mode: "write", content: "" }], sandbox: spec, pathGrants }),
    );
    expect(decision.verdict).toBe("deny");
  });

  it("T-B41 hard는 묻지 않는다 — 문구가 '승인으로 열 수 없는 경로', 경로 없음", () => {
    for (const access of [
      { path: "/h/.sponge/sessions.json", mode: "read" as const },
      { path: "/h/.ssh/k", mode: "write" as const, content: "" },
    ]) {
      const decision = engineWith().decide(ctx({ paths: [access], sandbox: spec, pathGrants }));
      expect(decision.verdict).toBe("deny");
      if (decision.verdict === "deny") {
        expect(decision.layer).toBe("path-boundary");
        expect(decision.reason).toContain("cannot be opened even with approval");
        expect(decision.reason).not.toContain("/h/");
      }
    }
  });

  it("T-B42 check()는 ask를 deny로 좁힌다", () => {
    const context = ctx({ paths: [{ path: "/o/x", mode: "read" }], sandbox: spec, pathGrants });
    expect(engineWith().check(context)).toBe("deny");
    expect(new PathBoundaryPolicy().check(context)).toBe("deny");
  });

  it("T-B43 매니페스트(grants 포함) 직접 쓰기는 ask가 아니라 deny (BA-9)", () => {
    const decision = engineWith().decide(
      ctx({
        toolName: "write_file",
        paths: [{ path: `${P}/project.json`, mode: "write", content: '{"grants":[]}' }],
        sandbox: spec,
        pathGrants,
      }),
    );
    expect(decision.verdict).toBe("deny");
  });

  it("T-B44 읽기 grant가 있으면 allow", () => {
    const decision = engineWith().decide(
      ctx({ paths: [{ path: "/o/x", mode: "read" }], sandbox: spec, pathGrants: { ...pathGrants, readGrants: ["/o"] } }),
    );
    expect(decision.verdict).toBe("allow");
  });

  it("T-B23 grant 저장소를 못 읽으면(degraded) 묻지 않고 거부", () => {
    const decision = engineWith().decide(
      ctx({ paths: [{ path: "/o/x", mode: "read" }], sandbox: spec, pathGrants: { ...pathGrants, degraded: true } }),
    );
    expect(decision.verdict).toBe("deny");
  });

  it("pathGrants 없는 조립부는 Phase A 2값 판정 — 밖 읽기 allow, 밖 쓰기 deny", () => {
    expect(engineWith().decide(ctx({ paths: [{ path: "/o/x", mode: "read" }], sandbox: spec })).verdict).toBe("allow");
    expect(
      engineWith().decide(ctx({ paths: [{ path: "/o/x", mode: "write", content: "" }], sandbox: spec })).verdict,
    ).toBe("deny");
  });
});

/**
 * 명세 PM-17 — 제3자 입력 세션의 밖 접근은 승인 요청 없이(= `ask`가 아니라 `deny`) 거부된다.
 * `outsideAskable:false`는 resolver가 제3자 세션에 만들어 주는 view다(`sandbox-resolver.test.ts`가 그 쪽을 본다).
 */
describe("PathBoundaryPolicy — PM-17 제3자 밖 접근", () => {
  const thirdParty = { reach: "third-party", trust: "third-party" } as const;
  const closedGrants = { ...pathGrants, outsideAskable: false };
  const readTools = ["read_file", "glob", "grep"] as const;

  it("PM-17 read_file·glob·grep이 밖 경로를 겨누면 ask가 아니라 deny — 사유는 제3자 세션 전용", () => {
    for (const toolName of readTools) {
      const decision = new PathBoundaryPolicy().decide(
        ctx({ toolName, sessionTrust: thirdParty, paths: [{ path: "/o/x", mode: "read" }], sandbox: spec, pathGrants: closedGrants }),
      );
      expect(decision, toolName).toEqual({
        verdict: "deny",
        layer: "path-boundary",
        reason: APPROVAL_DENY_REASON.thirdPartyOutside,
        rule: "third-party-outside",
      });
    }
  });

  it("PM-17 엔진 전체 체인도 deny — 읽기 도구는 능력 강등에 안 걸리므로 경로 판정이 거부를 낸다", () => {
    const decision = engineWith().decide(
      ctx({ sessionTrust: thirdParty, paths: [{ path: "/o/x", mode: "read" }], sandbox: spec, pathGrants: closedGrants }),
    );
    expect(decision.verdict).toBe("deny");
  });

  it("PM-17 같은 입력이라도 소유자 세션(outsideAskable:true)은 현행대로 ask", () => {
    const decision = engineWith().decide(
      ctx({ paths: [{ path: "/o/x", mode: "read" }], sandbox: spec, pathGrants }),
    );
    expect(decision.verdict).toBe("ask");
  });

  it("PM-17 봉인 hard는 신뢰와 무관하게 기존 사유를 유지한다", () => {
    for (const grants of [pathGrants, closedGrants]) {
      const decision = new PathBoundaryPolicy().decide(
        ctx({ paths: [{ path: "/h/.ssh/id_rsa", mode: "read" }], sandbox: spec, pathGrants: grants }),
      );
      expect(decision).toEqual({ verdict: "deny", layer: "path-boundary", reason: APPROVAL_DENY_REASON.hard, rule: "read-denied" });
    }
  });

  it("PM-17 관측 — path_boundary.denied 1건, rule은 third-party-outside, 경로는 남기지 않는다", () => {
    const logger = new InMemoryStructuredLogger();
    new PathBoundaryPolicy(logger).decide(
      ctx({ sessionTrust: thirdParty, paths: [{ path: "/o/secret-dir/x", mode: "read" }], sandbox: spec, pathGrants: closedGrants }),
    );
    const denied = logger.snapshot().filter((e) => e.event === "path_boundary.denied");
    expect(denied).toHaveLength(1);
    expect(denied[0]).toMatchObject({ rule: "third-party-outside" });
    expect(JSON.stringify(logger.snapshot())).not.toContain("/o/secret-dir");
  });
});

/**
 * 가이드 폴더(명세 PM-21) — 해석기가 낸 스펙을 엔진에 넣어 파일 도구의 판정을 본다. 엔진은 승인을 직접
 * 부르지 않고 `ask`로 보류하므로, "승인 요청 0회"는 **판정이 `ask`가 아니다**로 본다.
 */
describe("가이드 폴더 — 파일 도구 판정 (PM-21)", () => {
  let f: GuideBoundaryFixture;
  beforeEach(() => {
    f = makeGuideBoundaryFixture();
  });
  afterEach(() => f.cleanup());

  const OWNER = { reach: "owner-only", trust: "live-owner" } as const;
  const THIRD = { reach: "third-party", trust: "third-party" } as const;

  /** 실제 도구가 하는 대로 — 입력에서 경로를 선언하고(realpath 정규화 포함) 엔진에 묻는다. */
  function decide(
    toolName: "read_file" | "write_file" | "edit_file" | "delete_file",
    target: string,
    boundary: ReturnType<GuideBoundaryFixture["boundary"]>,
    sessionTrust: PolicyContext["sessionTrust"] = OWNER,
  ) {
    const input =
      toolName === "write_file"
        ? { path: target, content: "x" }
        : toolName === "edit_file"
          ? { path: target, old_string: "a", new_string: "b" }
          : { path: target };
    const paths = declarePathsFor(toolName, input, { workingDir: f.projectDir });
    expect(paths?.length ?? 0, `${toolName}의 경로 선언`).toBeGreaterThan(0);
    return engineWith().decide(
      ctx({
        toolName,
        channelId: f.sessionKey,
        isOwner: sessionTrust === OWNER,
        sessionTrust,
        ...(paths ? { paths } : {}),
        sandbox: boundary.spec,
        pathGrants: boundary.grants,
      }),
    );
  }

  it("PM-21 P1 소유자 세션 — 가이드 읽기는 승인 없이 허용된다", () => {
    expect(decide("read_file", f.doc, f.boundary())).toEqual({ verdict: "allow" });
  });

  it("PM-21 P3 제3자 세션 — 가이드 읽기는 묻지 않고 거부된다", () => {
    const decision = decide("read_file", f.doc, f.boundary({ trust: "third-party" }), THIRD);
    expect(decision.verdict).toBe("deny");
  });

  it("PM-21 P4 소유자 세션 — 가이드 쓰기·편집·삭제는 묻지 않고 거부된다", () => {
    for (const toolName of ["write_file", "edit_file", "delete_file"] as const) {
      const decision = decide(toolName, f.doc, f.boundary());
      expect(decision.verdict, toolName).toBe("deny");
      if (decision.verdict === "deny") expect(decision.layer, toolName).toBe("path-boundary");
    }
    expect(decide("write_file", path.join(f.guideDir, "new.md"), f.boundary()).verdict).toBe("deny");
  });

  it("PM-21 PM-14 P5 bypass 세션에서도 가이드 쓰기·편집·삭제는 거부된다", () => {
    const bypass = f.boundary({ bypassOn: true });
    expect(bypass.grants.bypass).not.toBeNull();
    for (const toolName of ["write_file", "edit_file", "delete_file"] as const) {
      expect(decide(toolName, f.doc, bypass).verdict, toolName).toBe("deny");
    }
    // bypass가 실제로 켜진 스펙이다 — 가이드가 아닌 밖 쓰기는 묻지 않고 지나간다.
    expect(decide("write_file", f.outsideFile, bypass).verdict).toBe("allow");
  });

  it("PM-21 P8 대상·guideDir를 심링크 경유 철자로 줘도 읽기 허용·쓰기 거부다", () => {
    const viaLink = path.join(f.linkRoot, "docs", "03-gateway.md");
    for (const guideDir of [f.guideDir, path.join(f.linkRoot, "docs")]) {
      const boundary = f.boundary({ guideDir });
      expect(decide("read_file", viaLink, boundary), guideDir).toEqual({ verdict: "allow" });
      expect(decide("write_file", viaLink, boundary).verdict, guideDir).toBe("deny");
    }
  });

  it("PM-05 P7 가이드가 아닌 밖 파일은 여전히 묻는다 — 읽기 경로 그대로", () => {
    expect(decide("read_file", f.outsideFile, f.boundary())).toEqual({
      verdict: "ask",
      paths: [{ path: f.outsideFile, mode: "read", asWritten: f.outsideFile }],
    });
  });
});

/**
 * 번들 스킬 폴더(명세 PM-22) — 가이드 묶음과 같은 방식: 손으로 적은 스펙이 아니라 실제 해석기가 낸 스펙으로
 * 실제 도구의 경로 선언을 판정한다. 셸 쪽 짝은 `permission-gate-tier.test.ts`의 같은 이름 묶음이고,
 * 같은 픽스처·같은 경로를 쓴다(PM-05 — 도구가 달라도 같은 답).
 */
describe("번들 스킬 폴더 — 파일 도구 판정 (PM-22)", () => {
  let f: GuideBoundaryFixture;
  beforeEach(() => {
    f = makeGuideBoundaryFixture();
  });
  afterEach(() => f.cleanup());

  const SESSIONS = [
    { trust: "live-owner", sessionTrust: { reach: "owner-only", trust: "live-owner" } },
    { trust: "deferred-owner", sessionTrust: { reach: "owner-only", trust: "deferred-owner" } },
    { trust: "third-party", sessionTrust: { reach: "third-party", trust: "third-party" } },
  ] as const;
  type Tool = "read_file" | "glob" | "grep" | "write_file" | "edit_file" | "delete_file";

  function decide(
    toolName: Tool,
    target: string,
    boundary: ReturnType<GuideBoundaryFixture["boundary"]>,
    sessionTrust: PolicyContext["sessionTrust"] = SESSIONS[0].sessionTrust,
  ) {
    const input =
      toolName === "write_file"
        ? { path: target, content: "x" }
        : toolName === "edit_file"
          ? { path: target, old_string: "a", new_string: "b" }
          : toolName === "glob"
            ? { pattern: "**/*.md", path: target }
            : toolName === "grep"
              ? { pattern: "지침", path: target }
              : { path: target };
    const paths = declarePathsFor(toolName, input, { workingDir: f.projectDir });
    expect(paths?.length ?? 0, `${toolName}의 경로 선언`).toBeGreaterThan(0);
    return engineWith().decide(
      ctx({
        toolName,
        channelId: f.sessionKey,
        isOwner: sessionTrust?.trust !== "third-party",
        sessionTrust,
        ...(paths ? { paths } : {}),
        sandbox: boundary.spec,
        pathGrants: boundary.grants,
      }),
    );
  }
  const withBundle = (options: Parameters<GuideBoundaryFixture["boundary"]>[0] = {}) =>
    f.boundary({ ...options, bundledSkillsDir: options.bundledSkillsDir ?? f.bundledSkillsDir });

  it("PM-22 P1 세 세션 모두 — 번들 스킬의 지침·딸린 파일 읽기와 폴더 탐색은 승인 없이 허용된다", () => {
    for (const { trust, sessionTrust } of SESSIONS) {
      const boundary = withBundle({ trust });
      expect(decide("read_file", f.skillMd, boundary, sessionTrust), trust).toEqual({ verdict: "allow" });
      expect(decide("read_file", f.skillScript, boundary, sessionTrust), trust).toEqual({ verdict: "allow" });
      expect(decide("glob", f.bundledSkillsDir, boundary, sessionTrust), trust).toEqual({ verdict: "allow" });
      expect(decide("grep", f.bundledSkillsDir, boundary, sessionTrust), trust).toEqual({ verdict: "allow" });
    }
  });

  it("PM-22 PM-14 P2 번들 스킬 쓰기·편집·삭제는 묻지 않고 거부된다 — 소유자·예약·bypass", () => {
    // 소유자 1:1에서는 경로 경계가 거부를 낸다. 예약 세션은 그보다 앞선 신뢰 층이 쓰기 도구를 막으므로
    // (어느 층이 답하든) 결과가 거부인지만 본다. 제3자 입력 세션은 아래 테스트가 따로 본다(PM-16).
    const cases = [
      { label: "live-owner", boundary: withBundle(), sessionTrust: SESSIONS[0].sessionTrust, byPath: true },
      {
        label: "deferred-owner",
        boundary: withBundle({ trust: "deferred-owner" }),
        sessionTrust: SESSIONS[1].sessionTrust,
        byPath: false,
      },
      { label: "bypass", boundary: withBundle({ bypassOn: true }), sessionTrust: SESSIONS[0].sessionTrust, byPath: true },
    ];
    for (const { label, boundary, sessionTrust, byPath } of cases) {
      for (const toolName of ["write_file", "edit_file", "delete_file"] as const) {
        const decision = decide(toolName, f.skillMd, boundary, sessionTrust);
        expect(decision.verdict, `${label} ${toolName}`).toBe("deny");
        if (byPath && decision.verdict === "deny") {
          expect(decision.layer, `${label} ${toolName}`).toBe("path-boundary");
        }
      }
      const created = decide("write_file", path.join(f.bundledSkillsDir, "new-skill", "SKILL.md"), boundary, sessionTrust);
      expect(created.verdict, label).toBe("deny");
    }
    // bypass가 실제로 켜진 스펙이다 — 번들이 아닌 밖 쓰기는 묻지 않고 지나간다.
    const bypass = withBundle({ bypassOn: true });
    expect(bypass.grants.bypass).not.toBeNull();
    expect(decide("write_file", f.outsideFile, bypass).verdict).toBe("allow");
  });

  it("PM-22 PM-16 P2 제3자 입력 세션 — 번들 스킬 쓰기·편집·삭제도 거부된다", () => {
    const boundary = withBundle({ trust: "third-party" });
    for (const toolName of ["write_file", "edit_file", "delete_file"] as const) {
      expect(decide(toolName, f.skillMd, boundary, SESSIONS[2].sessionTrust).verdict, toolName).toBe("deny");
    }
  });

  it("PM-22 P3 대상·bundledSkillsDir를 심링크 경유 철자로 줘도 읽기 허용·쓰기 거부다", () => {
    const viaLink = path.join(f.linkRoot, "skills", "web-access", "SKILL.md");
    for (const bundledSkillsDir of [f.bundledSkillsDir, path.join(f.linkRoot, "skills")]) {
      const boundary = withBundle({ bundledSkillsDir });
      for (const target of [f.skillMd, viaLink]) {
        expect(decide("read_file", target, boundary), `${bundledSkillsDir} ${target}`).toEqual({ verdict: "allow" });
        expect(decide("write_file", target, boundary).verdict, `${bundledSkillsDir} ${target}`).toBe("deny");
      }
    }
  });

  it("PM-22 PM-05 P4 번들 폴더의 형제(설치 위치의 다른 파일)는 여전히 묻는다 — 경로·접근 종류가 실린다", () => {
    expect(decide("read_file", f.installSibling, withBundle())).toEqual({
      verdict: "ask",
      paths: [{ path: f.installSibling, mode: "read", asWritten: f.installSibling }],
    });
  });
});

/**
 * 공용 구역(명세 PM-18·PM-19) — 엔진 전체 체인에서 승인 요청이 한 번도 나오지 않는다.
 * 엔진은 승인을 직접 부르지 않고 `ask`로 보류하므로 "승인 요청 0건"은 **판정이 `ask`가 아니다**로 본다.
 */
describe("공용 구역 — 엔진은 묻지 않는다 (PM-18·PM-19)", () => {
  let f: SharedZoneFixture;
  beforeEach(() => {
    f = makeSharedZoneFixture();
  });
  afterEach(() => f.cleanup());

  const OWNER = { reach: "owner-only", trust: "live-owner" } as const;
  const THIRD = { reach: "third-party", trust: "third-party" } as const;

  function decide(
    toolName: "read_file" | "write_file",
    target: string,
    boundary: ReturnType<SharedZoneFixture["boundary"]>,
    sessionTrust: PolicyContext["sessionTrust"] = OWNER,
  ) {
    const paths = declarePathsFor(toolName, toolName === "read_file" ? { path: target } : { path: target, content: "x" }, {
      workingDir: f.projectDir,
    });
    return engineWith().decide(
      ctx({
        toolName,
        channelId: f.sessionKey,
        isOwner: sessionTrust === OWNER,
        sessionTrust,
        ...(paths ? { paths } : {}),
        sandbox: boundary.spec,
        pathGrants: boundary.grants,
      }),
    );
  }

  it("PM-18 C-17 소유자 세션의 공용 구역 읽기 — 승인 요청 없이 허용", () => {
    expect(decide("read_file", f.otherSharedFile, f.boundary())).toEqual({ verdict: "allow" });
  });

  it("PM-19 C-17 소유자 세션의 자기 공유 폴더 쓰기 — 승인 요청 없이 허용", () => {
    expect(decide("write_file", path.join(f.ownShared, "out", "a.md"), f.boundary())).toEqual({ verdict: "allow" });
  });

  it("PM-19 C-17 E-07 소유자 세션의 다른 프로젝트 공유 폴더·공용 구역 바로 아래 쓰기 — 승인 요청 없이 거부, 공용 구역 사유 + 쓴 경로 (T-074)", () => {
    for (const boundary of [f.boundary(), f.boundary({ bypassOn: true })]) {
      for (const target of [path.join(f.otherShared, "x.md"), path.join(f.sharedDir, "x.md")]) {
        const decision = decide("write_file", target, boundary);
        expect(decision.verdict).toBe("deny");
        if (decision.verdict === "deny") {
          expect(decision.layer).toBe("path-boundary");
          expect(decision.reason).toBe(APPROVAL_DENY_REASON.sharedOtherWrite + refusedPath(target));
        }
      }
    }
  });

  it("PM-06 E-07 소유자 세션의 사용자 스킬 쓰기 — 승인 요청 없이 거부, 사용자 스킬 사유", () => {
    const target = path.join(f.userSkillsDir, "foo", "x.md");
    const decision = decide("write_file", target, f.boundary());
    expect(decision).toEqual({
      verdict: "deny",
      layer: "path-boundary",
      reason: APPROVAL_DENY_REASON.userSkillsWrite + refusedPath(target),
      rule: "write-user-skills",
    });
  });

  // 제3자 입력 세션은 엔진에서 파일을 바꾸는 도구가 먼저 막힌다(trust-clamp) — 경로 관문까지 가지 않으므로
  // 공용 구역 사유가 나갈 길이 없다. 경로 관문 자체의 사유는 `path-boundary-policy.test.ts` E-06 이 본다.
  it("PM-16 E-06 제3자 입력 세션의 공유 폴더 쓰기 — 경로 관문 전에 거부되고 공용 구역 사유가 나가지 않는다", () => {
    const decision = decide("write_file", path.join(f.otherShared, "x.md"), f.boundary({ trust: "third-party" }), THIRD);
    expect(decision.verdict).toBe("deny");
    if (decision.verdict === "deny") {
      expect(decision.layer).toBe("trust-clamp");
      expect(decision.reason).not.toBe(APPROVAL_DENY_REASON.sharedOtherWrite);
    }
  });

  it("PM-18 PM-17 C-17 제3자 입력 세션의 공용 구역 읽기 — 승인 요청 없이 거부", () => {
    const decision = decide("read_file", f.otherSharedFile, f.boundary({ trust: "third-party" }), THIRD);
    expect(decision.verdict).toBe("deny");
    if (decision.verdict === "deny") expect(decision.layer).toBe("path-boundary");
  });

  it("PM-06 C-81 데이터 폴더 자신의 읽기 — 엔진은 묻지 않고 거부한다, bypass에서도 (R-25)", () => {
    for (const boundary of [f.boundary(), f.boundary({ bypassOn: true })]) {
      const decision = decide("read_file", f.dataDir, boundary);
      expect(decision.verdict).toBe("deny");
      if (decision.verdict === "deny") expect(decision.reason).toBe(APPROVAL_DENY_REASON.hard + refusedPath(f.dataDir));
    }
  });

  it("PM-17 C-25 소유자 세션이 남긴 영구 승인에 공용 구역이 있어도 제3자 입력 세션에서는 읽히지 않는다 (T-3)", () => {
    const boundary = f.boundary({ trust: "third-party", permanentGrants: [{ path: f.sharedDir, mode: "read" }] });
    expect(decide("read_file", f.otherSharedFile, boundary, THIRD).verdict).toBe("deny");
  });
});

/**
 * 사용자 프로필 파일(`shared/USER.md`)은 파일 도구로 못 쓴다 — 묻지도 않는다
 * (명세 PM-20, run 20261013_agent-harness-6-user-profile §5 UP-93·UP-94).
 * 경계는 실제 해석기가 낸 것이다. 관문은 `ask` 가 아니라 `deny` 를 내야 한다 — 승인 창이 뜨면 그 창으로 열린다.
 */
describe("사용자 프로필 파일 — 파일 도구는 묻지 않고 거부된다 (PM-20)", () => {
  let f: SharedZoneFixture;
  let profileFile: string;
  beforeEach(() => {
    f = makeSharedZoneFixture();
    profileFile = dataLayout(f.dataDir).userProfileFile;
    fs.writeFileSync(profileFile, "# User\n\n- Name: 태\n");
  });
  afterEach(() => f.cleanup());

  const TOOLS = [
    { toolName: "write_file", input: (target: string) => ({ path: target, content: "x" }) },
    { toolName: "edit_file", input: (target: string) => ({ path: target, old_string: "태", new_string: "x" }) },
    { toolName: "delete_file", input: (target: string) => ({ path: target }) },
  ] as const;

  /** 경로 판정 한 층만 본다 — 도구 강등(예약 실행·제3자)이 먼저 막아 주는 것에 기대지 않는다. */
  function decideAtBoundary(tool: (typeof TOOLS)[number], boundary: ReturnType<SharedZoneFixture["boundary"]>) {
    const paths = declarePathsFor(tool.toolName, tool.input(profileFile), { workingDir: f.projectDir });
    expect(paths?.length ?? 0, `${tool.toolName} 경로 선언`).toBeGreaterThan(0);
    const logger = new InMemoryStructuredLogger();
    const decision = new PathBoundaryPolicy(logger).decide(
      ctx({ toolName: tool.toolName, channelId: f.sessionKey, ...(paths ? { paths } : {}), sandbox: boundary.spec, pathGrants: boundary.grants }),
    );
    return { decision, rule: logger.snapshot().find((entry) => entry.event === "path_boundary.denied")?.["rule"] };
  }

  it("PM-20 UP-93 좌표 3종 × bypass 켬·끔 — 쓰기·편집·삭제 전부 hard 거부이고 승인 요청이 없다", () => {
    for (const trust of ["live-owner", "deferred-owner", "third-party"] as const) {
      for (const bypassOn of [false, true]) {
        const boundary = f.boundary({ trust, bypassOn });
        for (const tool of TOOLS) {
          const label = `${trust} bypass=${String(bypassOn)} ${tool.toolName}`;
          const { decision, rule } = decideAtBoundary(tool, boundary);
          // ask 가 아니다 — 창이 뜨지 않는다.
          expect(decision.verdict, label).toBe("deny");
          expect(rule, label).toBe("write-carved-out");
          expect(decidePathTier({ path: profileFile, mode: "write" }, boundary.spec, boundary.grants).tier, label).toBe("hard");
        }
      }
    }
    expect(fs.readFileSync(profileFile, "utf8")).toBe("# User\n\n- Name: 태\n");
  });

  it("PM-20 UP-93 소유자 세션에서 엔진 전체를 지나도 거부다 — 사유는 고정 문구 + 쓴 경로 (T-074)", () => {
    for (const bypassOn of [false, true]) {
      const boundary = f.boundary({ bypassOn });
      for (const tool of TOOLS) {
        const paths = declarePathsFor(tool.toolName, tool.input(profileFile), { workingDir: f.projectDir });
        const decision = engineWith().decide(
          ctx({ toolName: tool.toolName, channelId: f.sessionKey, ...(paths ? { paths } : {}), sandbox: boundary.spec, pathGrants: boundary.grants }),
        );
        expect(decision.verdict, `${tool.toolName} bypass=${String(bypassOn)}`).toBe("deny");
        if (decision.verdict === "deny") {
          expect(decision.reason).toBe(APPROVAL_DENY_REASON.hard + refusedPath(profileFile));
        }
      }
    }
  });

  it("PM-20 UP-94 그 파일·공용 구역에 대한 쓰기 승인 기록이 있어도 열리지 않는다", () => {
    const grants = [
      { path: profileFile, mode: "write" as const },
      { path: f.sharedDir, mode: "write" as const },
    ];
    for (const options of [{ permanentGrants: grants }, { sessionGrants: grants }, { permanentGrants: grants, bypassOn: true }]) {
      const boundary = f.boundary(options);
      expect(boundary.spec.writePaths, JSON.stringify(Object.keys(options))).not.toContain(profileFile);
      expect(boundary.spec.writePaths).not.toContain(f.sharedDir);
      for (const tool of TOOLS) {
        expect(decideAtBoundary(tool, boundary).decision.verdict, tool.toolName).toBe("deny");
      }
    }
  });

  it("PM-18 PM-25 UP-93 읽기 — 소유자는 묻지 않고 읽고, 예약 실행(PM-25 2026-10-17 개정)과 제3자 입력 세션은 읽지 못한다", () => {
    const read = (boundary: ReturnType<SharedZoneFixture["boundary"]>) =>
      decidePathTier({ path: profileFile, mode: "read" }, boundary.spec, boundary.grants);
    expect(read(f.boundary())).toEqual({ tier: "free", rule: "shared-read" });
    // 2026-10-18 T-084 D4: 같은 hard 거부에 자기 규칙이 붙는다 — 이전 기대값은 read-denied(사유가 "sponge 내부 데이터").
    expect(read(f.boundary({ trust: "deferred-owner" }))).toEqual({ tier: "hard", rule: "read-personal" });
    expect(read(f.boundary({ trust: "third-party" }))).toEqual({ tier: "hard", rule: "read-personal" });
  });

  it("PM-25 예약 실행의 USER.md 읽기와 todo.md 쓰기는 묻지 않고 거부되고, 사유가 개인 기억이라고 말한다", () => {
    const boundary = f.boundary({ trust: "deferred-owner" });
    const decide = (toolName: "read_file" | "write_file", input: { path: string; content?: string }) => {
      const paths = declarePathsFor(toolName, input, { workingDir: f.projectDir });
      expect(paths?.length ?? 0).toBeGreaterThan(0);
      return engineWith().decide(
        ctx({
          toolName, channelId: f.sessionKey, sessionTrust: { reach: "owner-only", trust: "deferred-owner" },
          ...(paths ? { paths } : {}), sandbox: boundary.spec, pathGrants: boundary.grants,
        }),
      );
    };
    expect(decide("read_file", { path: profileFile })).toMatchObject({
      verdict: "deny",
      reason: APPROVAL_DENY_REASON.personalRead + refusedPath(profileFile),
    });
    expect(APPROVAL_DENY_REASON.personalRead).toContain("only to the owner's own live conversation");
    const todo = path.join(f.projectDir, "todo.md");
    expect(decide("write_file", { path: todo, content: "x" })).toMatchObject({
      verdict: "deny",
      layer: "personal-write",
      reason: MODEL_COPY.deny.engine.personalWriteNotLive,
    });
  });

  it("PM-18 PM-25 예약 실행은 공용 구역의 다른 파일은 그대로 묻지 않고 읽는다", () => {
    const other = path.join(path.dirname(profileFile), "news", "summary.md");
    const cron = f.boundary({ trust: "deferred-owner" });
    expect(decidePathTier({ path: other, mode: "read" }, cron.spec, cron.grants)).toEqual({ tier: "free", rule: "shared-read" });
  });
});
