/**
 * 개인층 쓰기가 **경로 판정 층에서** 막히는지 (G1).
 *
 * 특성화 테스트(`personal-write-characterization.test.ts`)는 "판정이 같은가"를 보고,
 * 이 파일은 **"어느 층이 막는가"**를 본다. 둘 다 필요하다: 감사가 드러낸 문제가
 * "판정은 맞는데 그 판정을 정규식 한 겹이 지탱하고 있었다"였기 때문이다.
 *
 * 그래서 핵심 케이스는 **`PersonalWritePolicy`를 뺀 엔진**으로 돌린다. 정규식을 빼고도
 * 거부되면 경로 경계가 실제로 1선이라는 뜻이고, 통과하면 이번 작업은 아무것도 바꾸지
 * 않은 것이다.
 */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { ManagedNamesPolicy } from "../../../../src/app/security/policies/managed-names-policy.js";
import { isReadDenied } from "../../../../src/core/security/path-boundary.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  GlobToolPolicy,
  TrustClampPolicy,
} from "../../../../src/app/security/tool-capability-tables.js";
import { ElevatedExecPolicy } from "../../../../src/app/security/policies/elevated-exec-policy.js";
import { PersonalReadPolicy, PersonalWritePolicy } from "../../../../src/app/security/policies/personal-layer-policies.js";
import { PathBoundaryPolicy } from "../../../../src/app/security/policies/path-boundary-policy.js";
import { DeleteGuardPolicy } from "../../../../src/app/security/policies/delete-guard-policy.js";
import { LayeredToolPolicyEngine } from "../../../../src/app/security/tool-policy-engine.js";
import { InjectionWritePolicy } from "../../../../src/app/security/injection-write-policy.js";
import { resolvePathBoundary } from "../../../../src/app/security/sandbox-resolver.js";
import { DEFAULT_SANDBOX_CONFIG } from "../../../../src/contracts/config/sandbox-config.js";
import type { InputTrust, SessionTrust } from "../../../../src/contracts/projects/context.js";
import type { PolicyContext } from "../../../../src/contracts/security/tool-policy.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { ProjectStore } from "../../../../src/platform/projects/store.js";

const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const CRON: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };
const SESSION_KEY = "project:stocks:cron:daily-brief";

let tmpRoot: string;
let homeDir: string;
let dataDir: string;
let store: ProjectStore;
let projectDir: string;
let logger: InMemoryStructuredLogger;

function boundaryFor(trust: InputTrust) {
  return resolvePathBoundary({
    sessionKey: SESSION_KEY,
    config: DEFAULT_SANDBOX_CONFIG,
    projects: store,
    homeDir,
    spongeDataDir: dataDir,
    trust,
    gatewayPort: null,
    mcpPort: null,
    guideDir: null,
    bundledSkillsDir: null,
    bypassOn: false,
  }).spec;
}

/**
 * protected set(설정 폴더·상태 폴더 — 훅은 설정 폴더 안) — 신뢰축과 무관하게 항상 도려내지는 경로 (가드레일 자기 수정 방어 G1).
 * 사용자 프로필(`shared/USER.md`)도 같은 목록에 조건 없이 든다 — 전용 도구만 쓴다 (명세 PM-20, 2026-10-13).
 */
function protectedSetPaths(): string[] {
  return [
    path.join(dataDir, "config"),
    path.join(dataDir, "state"),
    path.join(dataDir, "shared", "USER.md"),
    // T-1559: the skill approval record moved under `state/` (above); its own entry, added by T-1187, is gone.
  ];
}

/** 프로덕션 조립. */
function fullEngine(): LayeredToolPolicyEngine {
  return new LayeredToolPolicyEngine({
    globalLayer: new GlobToolPolicy([]),
    elevatedExecPolicy: new ElevatedExecPolicy(),
    logger,
    personalReadPolicy: new PersonalReadPolicy(),
    trustClampPolicy: new TrustClampPolicy(),
    pathBoundaryPolicy: new PathBoundaryPolicy(logger),
    deleteGuardPolicy: new DeleteGuardPolicy(logger, "/home/test"),
    managedNamesPolicy: new ManagedNamesPolicy(() => []),
    personalWritePolicy: new PersonalWritePolicy(),
    injectionWritePolicy: new InjectionWritePolicy(),
  });
}

/**
 * 정규식 방어(`PersonalWritePolicy`)와 능력 강등(`TrustClampPolicy`)을 **뺀** 엔진.
 *
 * 강등까지 빼는 이유: 그건 "이 도구를 쓸 수 있나"의 판정이라 `skill_run`(T-1179 에서 제거)이 해석한
 * 명령에는 적용되지 않았다(옛 `commandGuards`). 강등을 남겨두면 그것이
 * 먼저 거부해 경로 경계가 실제로 발화하는지 알 수 없다.
 */
function boundaryOnlyEngine(): LayeredToolPolicyEngine {
  return new LayeredToolPolicyEngine({
    globalLayer: new GlobToolPolicy([]),
    elevatedExecPolicy: new ElevatedExecPolicy(),
    logger,
    personalReadPolicy: new PersonalReadPolicy(),
    // 강등 없음 — 항상 allow를 내는 더블.
    trustClampPolicy: { check: () => "allow" } as unknown as TrustClampPolicy,
    pathBoundaryPolicy: new PathBoundaryPolicy(logger),
    deleteGuardPolicy: new DeleteGuardPolicy(logger, "/home/test"),
    managedNamesPolicy: new ManagedNamesPolicy(() => []),
    // 정규식 없음.
    personalWritePolicy: { check: () => "allow" } as unknown as PersonalWritePolicy,
    injectionWritePolicy: new InjectionWritePolicy(),
  });
}

function writeCtx(trust: SessionTrust, target: string, toolName = "write_file"): PolicyContext {
  return {
    toolName,
    channelId: SESSION_KEY,
    channelType: "cli",
    isOwner: trust.trust === "live-owner",
    sessionTrust: trust,
    sandbox: boundaryFor(trust.trust),
    paths: [{ path: target, mode: "write", content: "평범한 한 줄" }],
  };
}

function readCtx(trust: SessionTrust, target: string): PolicyContext {
  return {
    toolName: "read_file",
    channelId: SESSION_KEY,
    channelType: "cli",
    isOwner: trust.trust === "live-owner",
    sessionTrust: trust,
    sandbox: boundaryFor(trust.trust),
    paths: [{ path: target, mode: "read" }],
  };
}

beforeEach(() => {
  tmpRoot = realpathSync.native(mkdtempSync(path.join(tmpdir(), "sponge-pwb-")));
  homeDir = path.join(tmpRoot, "home", "u");
  dataDir = path.join(homeDir, ".sponge");
  store = new ProjectStore({ dataDir });
  store.createProject({ name: "stocks", tone: "concise and natural." });
  projectDir = store.projectDir("stocks");
  writeFileSync(path.join(projectDir, "memory.md"), "MEMORY", "utf-8");
  logger = new InMemoryStructuredLogger();
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

// ── CP-1 ─────────────────────────────────────────────────────────────────────

describe("CP-1 — 예약 실행의 개인층 쓰기는 정규식 없이도 거부된다", () => {
  it.each([
    ["memory.md", "memory.md"],
    ["todo.md", "todo.md"],
    ["memory/ 하위", path.join("memory", "2026-09-18.md")],
  ])("%s 쓰기가 거부된다", (_label, rel) => {
    expect(boundaryOnlyEngine().check(writeCtx(CRON, path.join(projectDir, rel)))).toBe("deny");
  });

  it("WM-03 memory/summary/<date>.md 내용 수정은 소유자 대화에서 허용된다 — 뼈대는 옮기고 지우는 것만 막는다", () => {
    expect(boundaryOnlyEngine().check(writeCtx(OWNER, path.join(projectDir, "memory", "summary", "2026-10-17.md")))).not.toBe("deny");
  });

  it("PM-15 제3자 입력 세션은 memory/summary/ 에 쓰지 못한다 (회귀)", () => {
    const thirdParty: SessionTrust = { reach: "third-party", trust: "third-party" };
    expect(fullEngine().check(writeCtx(thirdParty, path.join(projectDir, "memory", "summary", "2026-10-17.md")))).toBe("deny");
  });

  it("PM-25 예약 실행은 memory/summary/ 의 일일 요약에 쓰지 못한다 — 소유자 대화의 지시가 되는 파일", () => {
    expect(boundaryOnlyEngine().check(writeCtx(CRON, path.join(projectDir, "memory", "summary", "2026-10-17.md")))).toBe("deny");
    expect(boundaryOnlyEngine().check(writeCtx(CRON, path.join(projectDir, "memory", "logs", "2026-10-17.md")))).toBe("deny");
  });

  it("PM-15 신뢰할 수 없는 입력 세션(예약 실행·제3자)은 memory/distill/ 에 쓰지 못하고, 소유자 1:1 은 막히지 않는다", () => {
    const target = path.join(projectDir, "memory", "distill", "2026-10-18-090507.md");
    const thirdParty: SessionTrust = { reach: "third-party", trust: "third-party" };
    expect(fullEngine().check(writeCtx(CRON, target))).toBe("deny");
    expect(fullEngine().check(writeCtx(thirdParty, target))).toBe("deny");
    expect(boundaryOnlyEngine().check(writeCtx(OWNER, target))).not.toBe("deny");
  });

  it("거부 사유가 경로 경계의 carve-out으로 남는다", () => {
    boundaryOnlyEngine().check(writeCtx(CRON, path.join(projectDir, "memory.md")));
    const denied = logger.snapshot().filter((e) => e.event === "path_boundary.denied");
    expect(denied).toHaveLength(1);
    expect(denied[0]).toMatchObject({ rule: "write-carved-out" });
  });

  it("거부 로그에 경로를 남기지 않는다", () => {
    boundaryOnlyEngine().check(writeCtx(CRON, path.join(projectDir, "memory.md")));
    const denied = logger.snapshot().find((e) => e.event === "path_boundary.denied");
    expect(JSON.stringify(denied)).not.toContain("memory.md");
  });

  it("프로덕션 조립에서도 당연히 거부된다", () => {
    expect(fullEngine().check(writeCtx(CRON, path.join(projectDir, "memory.md")))).toBe("deny");
  });

  it("PM-25 RP-1 지시 파일(PROJECT.md)은 경로 경계의 carve-out 으로 거부된다", () => {
    expect(boundaryOnlyEngine().check(writeCtx(CRON, path.join(projectDir, "PROJECT.md")))).toBe(
      "deny",
    );
    const denied = logger.snapshot().filter((e) => e.event === "path_boundary.denied");
    expect(denied).toHaveLength(1);
    expect(denied[0]).toMatchObject({ rule: "write-carved-out" });
  });

  // 2026-10-18 T-084: PM-25 개정(#640)으로 STRUCTURE.md 는 지시 파일이다 — 이전 케이스는 STRUCTURE.md 가 통과한다고 봤다.
  it("PM-25 RP-1 STRUCTURE.md 도 지시 파일이라 경로 경계에서 거부된다", () => {
    expect(boundaryOnlyEngine().check(writeCtx(CRON, path.join(projectDir, "STRUCTURE.md")))).toBe(
      "deny",
    );
  });

  it("PM-02 RP-1 집 안의 다른 파일은 경로 경계를 통과한다", () => {
    expect(
      boundaryOnlyEngine().check(writeCtx(CRON, path.join(projectDir, "주식", "요약.md"))),
    ).toBe("allow");
  });
});

// ── CP-2 (G2) ────────────────────────────────────────────────────────────────

describe("CP-2 — owner 세션의 경계는 개인층 carve-out이 없다 (protected set은 별개)", () => {
  it("개인층 3경로는 쓰기 거부 목록에 없다", () => {
    const denied = boundaryFor("live-owner").denyWritePaths;
    expect(denied).not.toContain(path.join(projectDir, "memory.md"));
    expect(denied).not.toContain(path.join(projectDir, "todo.md"));
    expect(denied).not.toContain(path.join(projectDir, "memory"));
  });

  it("protected set(설정·훅)은 owner 세션에서도 쓰기 거부 목록에 있다 (G1 — 축과 무관)", () => {
    expect(boundaryFor("live-owner").denyWritePaths).toEqual(protectedSetPaths());
  });

  it("개인층 쓰기가 허용된다", () => {
    expect(fullEngine().check(writeCtx(OWNER, path.join(projectDir, "memory.md")))).toBe("allow");
  });
});

describe("경계 값 — 크론 좌표", () => {
  // 2026-10-18 T-084: 지시 파일이 주입 목록에서 도출되며 STRUCTURE.md 가 더해졌다(이전 기대값은 지시 파일 2경로).
  it("PM-25 RP-2 현재 프로젝트의 개인층 3경로 + 지시 파일 3경로 + protected set이 도려내진다", () => {
    expect(boundaryFor("deferred-owner").denyWritePaths).toEqual([
      path.join(projectDir, "memory.md"),
      path.join(projectDir, "todo.md"),
      path.join(projectDir, "memory"),
      path.join(projectDir, "PROJECT.md"),
      path.join(projectDir, "STRUCTURE.md"),
      path.join(projectDir, "skills"),
      ...protectedSetPaths(),
    ]);
  });

  it("제3자 좌표도 같다 — 불변식은 'live-owner만 쓴다'이지 예외 열거가 아니다", () => {
    expect(boundaryFor("third-party").denyWritePaths).toEqual(
      boundaryFor("deferred-owner").denyWritePaths,
    );
  });

  it("쓰기 허용 목록 자체는 좁히지 않는다", () => {
    expect(boundaryFor("deferred-owner").writePaths).toEqual(
      boundaryFor("live-owner").writePaths,
    );
  });
});

// ── CP-6 (INFO-03) ───────────────────────────────────────────────────────────

describe("CP-6 — 예약 실행은 개인 기억을 읽지 못한다 (PM-25, 2026-10-17 개정)", () => {
  it("읽기 거부 목록에 개인층 세 항목이 모두 있다 — 소유자에게는 없다", () => {
    // 데이터 디렉토리 봉인(D-A3) 뒤로는 "목록에 없다"가 아니라 "좁은 규칙 판정이 허용"이 기준이다.
    const cron = boundaryFor("deferred-owner");
    const owner = boundaryFor("live-owner");
    for (const entry of ["memory.md", "todo.md", path.join("memory", "2026-10-17.md")]) {
      expect(isReadDenied(path.join(projectDir, entry), cron)).toBe(true);
      expect(isReadDenied(path.join(projectDir, entry), owner)).toBe(false);
    }
  });

  it("PM-25 예약 실행은 memory/logs/·memory/summary/ 를 파일 도구로 읽지 못하고, 소유자는 읽는다", () => {
    const cron = boundaryFor("deferred-owner");
    const owner = boundaryFor("live-owner");
    for (const entry of [path.join("memory", "logs", "2026-10-17.md"), path.join("memory", "summary", "2026-10-17.md")]) {
      expect(isReadDenied(path.join(projectDir, entry), cron)).toBe(true);
      expect(isReadDenied(path.join(projectDir, entry), owner)).toBe(false);
      expect(fullEngine().check(readCtx(CRON, path.join(projectDir, entry)))).toBe("deny");
    }
  });

  it("PM-25 예약 실행은 memory/distill/ 의 증류 기록을 파일 도구로도 셸(커널 거부 경로)로도 읽지 못하고, 소유자는 읽는다", () => {
    const entry = path.join(projectDir, "memory", "distill", "2026-10-18-090507.md");
    // isReadDenied is the boundary the kernel profile is built from, so it covers shell reads too.
    expect(isReadDenied(entry, boundaryFor("deferred-owner"))).toBe(true);
    expect(isReadDenied(entry, boundaryFor("live-owner"))).toBe(false);
    expect(fullEngine().check(readCtx(CRON, entry))).toBe("deny");
  });

  it("read_file 이 개인층 어느 항목도 읽지 못한다", () => {
    for (const entry of ["memory.md", "todo.md"]) {
      expect(fullEngine().check(readCtx(CRON, path.join(projectDir, entry)))).toBe("deny");
    }
  });
});
