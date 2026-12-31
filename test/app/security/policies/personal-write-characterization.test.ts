/**
 * 개인층 **쓰기** 경계 특성화 테스트 (characterization test).
 *
 * **목적은 G2("`live-owner` 세션의 동작이 한 글자도 바뀌지 않는다")의 증명이다.**
 * 커널 1선 도입(`denyWritePaths` carve-out) **전에** 작성해 기준선을 고정하고, 도입 후
 * **기대값을 한 줄도 고치지 않고** 통과해야 한다.
 *
 * `session-trust-characterization.test.ts`의 관례를 그대로 따른다:
 * 기대값에는 축 이름도, 어느 정책이 막았는지도 쓰지 않는다 — **판정만** 본다.
 * 거부 레이어가 `personal-write`에서 `path-boundary`로 옮겨가는 것은 이번 작업의
 * 의도된 결과이고, 그것이 테스트를 깨뜨리면 "동작이 같다"를 증명할 수 없기 때문이다.
 *
 * 고칠 수 있는 곳은 아래 **"어댑터"** 섹션 하나뿐이다.
 */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { ManagedNamesPolicy } from "../../../../src/app/security/policies/managed-names-policy.js";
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
import { resolveSessionTrust } from "../../../../src/core/routing/session-trust.js";
import { DEFAULT_SANDBOX_CONFIG } from "../../../../src/contracts/config/sandbox-config.js";
import { ProjectStore } from "../../../../src/platform/projects/store.js";
import type { PolicyContext } from "../../../../src/contracts/security/tool-policy.js";
import type { SandboxSpec } from "../../../../src/contracts/security/sandbox.js";
import type { ToolPolicy } from "../../../../src/contracts/security/tool-policy.js";

// ── 세션 상황 (축 이름 없음) ──────────────────────────────────────────────────

type Situation = {
  readonly label: string;
  readonly ownerVerified: boolean;
  readonly isDirect: boolean;
  readonly sessionKey: string;
  readonly hasRegisteredCronJob: boolean;
};

const OWNER_CLI: Situation = {
  label: "owner가 CLI에서 지금 직접 대화한다",
  ownerVerified: true,
  isDirect: true,
  sessionKey: "project:stocks:cli:main",
  hasRegisteredCronJob: false,
};

const REGISTERED_CRON: Situation = {
  label: "owner가 등록한 크론 잡이 발동했다",
  ownerVerified: false,
  isDirect: true,
  sessionKey: "project:stocks:cron:job-1",
  hasRegisteredCronJob: true,
};

const STRANGER_DM: Situation = {
  label: "타인 DM — owner가 아닌 사람이 1:1로 말한다",
  ownerVerified: false,
  isDirect: true,
  sessionKey: "project:stocks:tg:777",
  hasRegisteredCronJob: false,
};

// ── 어댑터 ───────────────────────────────────────────────────────────────────
// ⚠️ **경계 모델이 바뀔 때 고칠 곳은 여기뿐이다.** 아래 describe의 기대값은 건드리지 않는다.

function trustFor(situation: Situation) {
  return resolveSessionTrust({
    ownerVerified: situation.ownerVerified,
    isDirect: situation.isDirect,
    sessionKey: situation.sessionKey,
    isRegisteredCron: situation.hasRegisteredCronJob,
  });
}

/** 이 세션의 경로 경계. 프로덕션과 **같은 생성기**를 쓴다. */
function boundaryFor(situation: Situation): SandboxSpec {
  return resolvePathBoundary({
    sessionKey: situation.sessionKey,
    config: DEFAULT_SANDBOX_CONFIG,
    projects: store,
    homeDir,
    spongeDataDir: dataDir,
    trust: trustFor(situation).trust,
    gatewayPort: null,
    mcpPort: null,
    guideDir: null,
    bundledSkillsDir: null,
    bypassOn: false,
  }).spec;
}

function contextFor(
  situation: Situation,
  toolName: string,
  extra: Partial<PolicyContext> = {},
): PolicyContext {
  return {
    toolName,
    channelId: situation.sessionKey,
    channelType: "cli",
    isOwner: situation.ownerVerified,
    sessionTrust: trustFor(situation),
    sandbox: boundaryFor(situation),
    ...extra,
  };
}

// ── 픽스처 ───────────────────────────────────────────────────────────────────

let tmpRoot: string;
let homeDir: string;
let dataDir: string;
let store: ProjectStore;
let projectDir: string;

/** 프로덕션(`app/bootstrap/security.ts`)과 같은 자리·같은 순서로 조립한다. */
function makeEngine(): LayeredToolPolicyEngine {
  return new LayeredToolPolicyEngine({
    globalLayer: new GlobToolPolicy([]),
    elevatedExecPolicy: new ElevatedExecPolicy(),
    personalReadPolicy: new PersonalReadPolicy(),
    trustClampPolicy: new TrustClampPolicy(),
    pathBoundaryPolicy: new PathBoundaryPolicy(),
    deleteGuardPolicy: new DeleteGuardPolicy(undefined, "/home/test"),
    managedNamesPolicy: new ManagedNamesPolicy(() => []),
    personalWritePolicy: new PersonalWritePolicy(),
    injectionWritePolicy: new InjectionWritePolicy(),
  });
}

/**
 * `skill_run`이 해석된 명령에 적용하던 가드 — 옛 `app/bootstrap/tools.ts`의 `commandGuards`와
 * **같은 목록**이다. 능력 강등(`TrustClampPolicy`)도, 경로 경계(`PathBoundaryPolicy`)도 없다.
 *
 * 이 경로가 이번 작업의 출발점이었다: 크론에서 bash는 강등으로 막히지만, 승인된 스킬이
 * 선언한 명령은 여기까지 내려왔다. `skill_run` 은 T-1179 에서 없어졌고, 이 목록은 정규식 층만의
 * 기준선으로 남긴다(판정 자체는 그대로다).
 */
function commandGuards(): readonly ToolPolicy[] {
  return [
    new ElevatedExecPolicy(),
    new PersonalReadPolicy(),
    new PersonalWritePolicy(),
  ];
}

function guardVerdict(situation: Situation, command: string): "allow" | "deny" {
  const context = contextFor(situation, "bash", { command });
  return commandGuards().some((policy) => policy.check(context) === "deny") ? "deny" : "allow";
}

/**
 * 파일 도구 판정 컨텍스트. `PathAccess`가 discriminated union이라 모드별로 나눠 만든다 —
 * 쓰기는 **유입 내용**까지 신고해야 한다는 계약 때문이다.
 */
function readContext(situation: Situation, toolName: string, target: string): PolicyContext {
  return contextFor(situation, toolName, { paths: [{ path: target, mode: "read" }] });
}

function writeContext(situation: Situation, toolName: string, target: string): PolicyContext {
  return contextFor(situation, toolName, {
    paths: [{ path: target, mode: "write", content: "평범한 메모 한 줄" }],
  });
}

function deleteContext(situation: Situation, toolName: string, target: string): PolicyContext {
  return contextFor(situation, toolName, { paths: [{ path: target, mode: "delete" }] });
}

beforeEach(() => {
  // `.sponge` 세그먼트가 실제 경로에 있어야 개인층 감지 정규식이 프로덕션과 같게 매칭된다.
  tmpRoot = realpathSync.native(mkdtempSync(path.join(tmpdir(), "sponge-personal-write-")));
  homeDir = path.join(tmpRoot, "home", "u");
  dataDir = path.join(homeDir, ".sponge");
  store = new ProjectStore({ dataDir });
  store.createProject({ name: "stocks", tone: "concise and natural." });
  projectDir = store.projectDir("stocks");
  writeFileSync(path.join(projectDir, "memory.md"), "MEMORY", "utf-8");
  writeFileSync(path.join(projectDir, "todo.md"), "TODO", "utf-8");
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

// ── G2 회귀 금지선: owner가 지금 직접 대화하는 세션 ───────────────────────────

describe("owner가 지금 직접 대화하는 세션 — 이 블록의 기대값은 경계 변경 전후로 동일해야 한다 (G2)", () => {
  it("개인 할일 파일을 고칠 수 있다", () => {
    const verdict = makeEngine().check(
      writeContext(OWNER_CLI, "edit_file", path.join(projectDir, "todo.md")),
    );
    expect(verdict).toBe("allow");
  });

  it("공유층(PROJECT.md)을 쓸 수 있다", () => {
    const verdict = makeEngine().check(
      writeContext(OWNER_CLI, "write_file", path.join(projectDir, "PROJECT.md")),
    );
    expect(verdict).toBe("allow");
  });

  it("셸로 개인 기억을 덧붙일 수 있다", () => {
    const verdict = makeEngine().check(
      contextFor(OWNER_CLI, "bash", { command: `echo x >> ${path.join(projectDir, "memory.md")}` }),
    );
    expect(verdict).toBe("allow");
  });

  it("개인 기억 파일의 삭제는 (지금도) 거부된다 — 삭제 보호는 축과 무관하다", () => {
    const verdict = makeEngine().check(
      deleteContext(OWNER_CLI, "delete_file", path.join(projectDir, "memory.md")),
    );
    expect(verdict).toBe("deny");
  });

  it("프로젝트 경계 밖 쓰기는 거부된다", () => {
    const verdict = makeEngine().check(
      writeContext(OWNER_CLI, "write_file", path.join(tmpRoot, "outside.md")),
    );
    expect(verdict).toBe("deny");
  });
});

// ── 예약 실행(크론) 세션 ──────────────────────────────────────────────────────

describe("owner가 등록한 크론 잡 — 읽되 쓰지 못한다", () => {
  it("개인 기억 **읽기**는 세 항목 모두 거부된다 — 예약 실행은 개인 기억을 받지 않는다 (INFO-03, PM-25 2026-10-17 개정)", () => {
    const engine = makeEngine();
    for (const file of ["memory.md", "todo.md"]) {
      expect(
        engine.check(readContext(REGISTERED_CRON, "read_file", path.join(projectDir, file))),
      ).toBe("deny");
    }
  });

  /**
   * ⚠️ **이 두 행이 이번 작업의 존재 이유다.**
   *
   * `skill_run`(T-1179 에서 제거)이 해석한 명령은 능력 강등을 지나지 않아 여기까지 내려왔다.
   * 리터럴 경로가 보이면 정규식이 잡지만, `cd` 후 상대경로는 잡지 못한다.
   *
   * 경계 도입 후에도 **비-macOS에서는 이 기대값이 그대로 `allow`다** — 셸 명령은
   * 커널이 없으면 막을 수단이 없기 때문이다(리눅스 커널 백엔드는 Out of Scope).
   * 고치지 못한 것을 고쳐진 것처럼 적지 않기 위해 기준선에 남긴다.
   */
  it("리터럴 경로로 개인층을 바꾸는 셸 명령은 거부된다 (정규식이 잡는다)", () => {
    expect(guardVerdict(REGISTERED_CRON, `echo "" > ${path.join(projectDir, "memory.md")}`)).toBe(
      "deny",
    );
  });

  it("cd 후 상대경로로 개인층을 바꾸는 셸 명령은 **통과한다** (정규식이 못 잡는다)", () => {
    expect(guardVerdict(REGISTERED_CRON, `cd ${projectDir} && echo "" > memory.md`)).toBe("allow");
  });
});

// ── 제3자 세션 ────────────────────────────────────────────────────────────────

describe("타인 DM — 개인층은 읽기도 쓰기도 닫힌다", () => {
  it("개인 기억 쓰기가 거부된다", () => {
    const verdict = makeEngine().check(
      writeContext(STRANGER_DM, "write_file", path.join(projectDir, "memory.md")),
    );
    expect(verdict).toBe("deny");
  });
});
