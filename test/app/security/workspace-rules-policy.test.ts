import { describe, expect, it } from "vitest";
import { ManagedNamesPolicy } from "../../../src/app/security/policies/managed-names-policy.js";
import { GlobToolPolicy } from "../../../src/app/security/tool-capability-tables.js";
import { ElevatedExecPolicy } from "../../../src/app/security/policies/elevated-exec-policy.js";
import { PathBoundaryPolicy } from "../../../src/app/security/policies/path-boundary-policy.js";
import { DeleteGuardPolicy } from "../../../src/app/security/policies/delete-guard-policy.js";
import { LayeredToolPolicyEngine } from "../../../src/app/security/tool-policy-engine.js";
import { InjectionWritePolicy } from "../../../src/app/security/injection-write-policy.js";
import { WORKSPACE_RULE_DENY_REASON, WorkspaceRulesPolicy } from "../../../src/app/security/workspace-rules-policy.js";
import type { SessionTrust } from "../../../src/contracts/projects/context.js";
import type { PathGrantView } from "../../../src/contracts/security/path-tier.js";
import type { PathAccess } from "../../../src/contracts/security/path-access.js";
import type { PolicyContext, PolicyDecision } from "../../../src/contracts/security/tool-policy.js";
import { decideDeleteTarget } from "../../../src/core/security/delete-guard.js";
import { MANAGED_FILE_NAMES } from "../../../src/core/projects/file-contracts.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";
import { structureMdWith } from "../../helpers/structure-table.js";

const home = "/home/u/.sponge/projects/daily";
const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const CRON: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };
const THIRD: SessionTrust = { reach: "third-party", trust: "third-party" };

/** 기본 인스턴스로 조립한 엔진 — 뼈대 정책을 따로 주입하지 않아도 걸려 있어야 한다. */
const engine = new LayeredToolPolicyEngine({
  globalLayer: new GlobToolPolicy([]),
  elevatedExecPolicy: new ElevatedExecPolicy(),
  injectionWritePolicy: new InjectionWritePolicy(),
  pathBoundaryPolicy: new PathBoundaryPolicy(),
  deleteGuardPolicy: new DeleteGuardPolicy(undefined, "/home/test"),
  managedNamesPolicy: new ManagedNamesPolicy(() => []),
});

function decide(partial: Partial<PolicyContext> & { toolName: string }, trust: SessionTrust = OWNER): PolicyDecision {
  return engine.decide({
    channelId: "cli",
    channelType: "cli",
    isOwner: true,
    sessionTrust: trust,
    sandbox: makeSandboxSpec({ writePaths: [home] }),
    pathGrants: { home, readGrants: [], degraded: false, outsideAskable: true },
    ...partial,
  } as PolicyContext);
}
const write = (p: string, content = "x"): PathAccess => ({ path: p, mode: "write", content });
const fileWrite = (tool: string, p: string, content?: string, trust?: SessionTrust): PolicyDecision =>
  decide({ toolName: tool, paths: [write(p, content)] }, trust);
const bash = (command: string, trust?: SessionTrust): PolicyDecision => decide({ toolName: "bash", command }, trust);
const rows = (n: number): string => structureMdWith(Array.from({ length: 15 }, (_, i) => `f${i}`)).replace(
  "\n## Shared folders",
  `${Array.from({ length: n - 15 }, (_, i) => `| extra${i}/ | | |\n`).join("")}\n## Shared folders`,
);

describe("WM-03 집의 뼈대는 에이전트가 허물지 않는다 — 엔진 판정", () => {
  it.each([["write_file"], ["edit_file"]])(
    "WM-03 소유자 대화에서도 집 바로 아래에 새 파일을 두려는 %s 는 승인 요청 없이 거부된다",
    (tool) => {
      const decision = fileWrite(tool, `${home}/notes.md`);
      expect(decision).toMatchObject({ verdict: "deny", layer: "workspace-rules" });
      expect(decision.verdict === "deny" && decision.reason).toContain("STRUCTURE.md");
    },
  );

  it("WM-03 같은 파일을 폴더 안에 만드는 것은 허용된다 — 표에 없는 새 폴더여도", () => {
    expect(fileWrite("write_file", `${home}/주식/notes.md`).verdict).toBe("allow");
    expect(fileWrite("write_file", `${home}/새폴더/notes.md`).verdict).toBe("allow");
  });

  it.each([["PROJECT.md"], ["STRUCTURE.md"], ["todo.md"], ["memory.md"]])(
    "WM-03 sponge가 만든 파일 %s 의 내용을 고치는 것은 허용된다",
    (name) => {
      expect(fileWrite("edit_file", `${home}/${name}`).verdict).toBe("allow");
    },
  );

  it("WM-03 집 바로 아래의 project.json은 이제 평범한 파일이라 같은 규칙으로 거부된다", () => {
    expect(fileWrite("write_file", `${home}/project.json`, "{}")).toMatchObject({ layer: "workspace-rules" });
  });

  it("WM-03 스킬 초안·점 파일·일일 로그의 [note] 쓰기는 이 규칙에 걸리지 않는다", () => {
    expect(fileWrite("skill_create", `${home}/skills/.pending/x/SKILL.md`).verdict).toBe("allow");
    expect(fileWrite("write_file", `${home}/.gitignore`).verdict).toBe("allow");
    expect(fileWrite("edit_file", `${home}/memory/2026-10-11.md`).verdict).toBe("allow");
  });

  it.each([
    ["mv memory/2026-10-01.md memory/archive/", "sponge keeps them"],
    ["rm memory/2026-10-01.md", "sponge keeps them"],
    ["mv memory/logs/2026-10-17.md docs/", "sponge keeps them"],
    ["rm memory/distill/2026-10-18-090507.md", "sponge keeps them"],
    ["mv todo.md 할일.md", "cannot be moved, renamed or"],
    ["rm STRUCTURE.md", "cannot be moved, renamed or"],
  ])("WM-03 소유자 대화의 셸에서 뼈대를 옮기거나 지우는 `%s` 는 거부된다", (command, hint) => {
    const decision = bash(command);
    expect(decision).toMatchObject({ verdict: "deny", layer: "workspace-rules" });
    expect(decision.verdict === "deny" && decision.reason).toContain(hint);
    // C20 — the reason must not claim that distillation archives logs (it never did).
    expect(decision.verdict === "deny" && decision.reason).not.toContain("archiving");
  });

  it.each([
    ["P1", "rm {x,memory}/2026-10-01.md", "rm memory/2026-10-01.md"],
    ["P2", "mv {todo,x}.md y", "mv todo.md 할일.md"],
  ])("WM-03 T-1738 %s 셸 중괄호 갈래 안의 뼈대 `%s` 는 같은 사유로 거부된다", (_id, command, sameReason) => {
    const decision = bash(command);
    expect(decision).toMatchObject({ verdict: "deny", layer: "workspace-rules" });
    const reference = bash(sameReason);
    expect(decision.verdict === "deny" && decision.reason).toBe(reference.verdict === "deny" && reference.reason);
  });

  it("WM-03 T-1738 P3 갈래가 뼈대 밖만 가리키는 셸 명령은 허용된다", () => {
    expect(bash("rm 주식/{a,b}.txt").verdict).toBe("allow");
  });

  it("WM-03 T-1738 P4 앞선 층이 먼저 거부하는 `rm -rf {x,memory}` 도 허용으로 새지 않는다", () => {
    expect(bash("rm -rf {x,memory}").verdict).toBe("deny");
  });

  it("WM-03 셸로 뼈대의 내용을 고치거나 작업 폴더의 파일을 지우는 것은 허용된다", () => {
    for (const command of ["echo '- 09:00 [note] x' >> memory/2026-10-11.md", "rm 주식/tmp.txt", "cat todo.md", "touch stray.md"]) {
      expect(bash(command).verdict, command).toBe("allow");
    }
  });

  it("WM-03 delete_file로 STRUCTURE.md·일일 로그·스킬을 지울 수 없다 (삭제 보호가 같은 이름 목록에서 파생된다)", () => {
    for (const target of [`${home}/STRUCTURE.md`, `${home}/memory/2026-10-01.md`, `${home}/skills/x/SKILL.md`]) {
      expect(decideDeleteTarget(target, [home], "/home/u").ok, target).toBe(false);
    }
    expect(decideDeleteTarget(`${home}/주식/a.md`, [home], "/home/u").ok).toBe(true);
  });

  it("T-K4-15 WM-03 거부는 승인 요청을 만들지 않는다", () => {
    for (const decision of [
      fileWrite("write_file", `${home}/notes.md`),
      fileWrite("write_file", `${home}/structure.md`),
      bash("rm todo.md"),
    ]) {
      expect(decision.verdict).toBe("deny");
    }
  });
});

describe("WM-03 대소문자만 다른 관리 파일 이름 — 정식 이름을 알리는 거부", () => {
  const FOLDER_HINT = "Put them inside a folder";

  it.each([
    ["P1", "write_file", "structure.md", "STRUCTURE.md"],
    ["P2", "write_file", "project.md", "PROJECT.md"],
    ["P3", "write_file", "TODO.md", "todo.md"],
    ["P4", "edit_file", "Memory.md", "memory.md"],
  ])("%s WM-03 소유자의 %s %s 쓰기는 거부되고 사유가 정식 이름 %s 를 알린다", (_id, tool, name, canonical) => {
    const decision = fileWrite(tool, `${home}/${name}`);
    expect(decision).toMatchObject({ verdict: "deny", layer: "workspace-rules" });
    const reason = decision.verdict === "deny" ? decision.reason : "";
    expect(reason).toContain(canonical);
    expect(reason).toContain("letter case");
    expect(reason).not.toContain(FOLDER_HINT);
  });

  it.each([
    ["P5", "foo.txt"],
    ["P6", "notes.md"],
  ])("%s WM-03 일반 파일 %s 의 바로 아래 거부 사유는 그대로다", (_id, name) => {
    const decision = fileWrite("write_file", `${home}/${name}`);
    expect(decision).toMatchObject({ verdict: "deny", layer: "workspace-rules" });
    expect(decision.verdict === "deny" && decision.reason).toBe(WORKSPACE_RULE_DENY_REASON["top-level-file"]);
    expect(decision.verdict === "deny" && decision.reason).not.toContain("letter case");
  });

  it("P8 새 사유의 정식 이름은 MANAGED_FILE_NAMES 전부다", () => {
    for (const name of MANAGED_FILE_NAMES) {
      expect(WORKSPACE_RULE_DENY_REASON["top-level-file-case"]).toContain(name);
    }
  });

  it("관측: 로그 rule 라벨의 원본인 classify 가 변형은 top-level-file-case, 일반 파일은 top-level-file 을 돌려준다", () => {
    const policy = new WorkspaceRulesPolicy();
    const ctx = (p: string): PolicyContext => {
      const partial: Partial<PolicyContext> = {
        channelId: "cli",
        channelType: "cli",
        isOwner: true,
        sessionTrust: OWNER,
        toolName: "write_file",
        pathGrants: { home, ownSharedDir: null, sharedZone: { dir: "/home/u/.sponge/shared", userSkillsDir: "/home/u/.sponge/shared/skills" }, readGrants: [], degraded: false, outsideAskable: true, bypass: null, tempZones: [] },
        paths: [write(p)],
      };
      return partial as PolicyContext;
    };
    expect(policy.classify(ctx(`${home}/structure.md`))).toBe("top-level-file-case");
    expect(policy.classify(ctx(`${home}/foo.txt`))).toBe("top-level-file");
  });

  it("PM-16 P9 제3자 입력 세션이 structure.md를 바로 아래에 쓰면 읽기 전용 사유로 거부된다", () => {
    const decision = fileWrite("write_file", `${home}/structure.md`, "x", THIRD);
    expect(decision).toMatchObject({ verdict: "deny", layer: "trust-clamp" });
    const reason = decision.verdict === "deny" ? decision.reason : "";
    expect(reason).not.toContain("letter case");
    expect(reason).not.toContain("STRUCTURE.md");
  });

  it("PM-15 P10 예약 실행이 Memory.md를 쓰려 하면 거부된다 — 사유 층위는 단언하지 않는다", () => {
    expect(fileWrite("write_file", `${home}/Memory.md`, "x", CRON).verdict).toBe("deny");
  });

  it("P11 폴더 안의 structure.md 는 이 규칙으로 거부되지 않는다", () => {
    expect(fileWrite("write_file", `${home}/docs/structure.md`).verdict).toBe("allow");
  });

  it("P12 집 경로를 모르는 조립에서는 변형 판정을 하지 않는다 — 바로 아래 판정이 집 경로가 있을 때만 걸리는 것과 같다", () => {
    const decision = decide({ toolName: "write_file", paths: [write(`${home}/structure.md`)], pathGrants: undefined });
    expect(decision.verdict === "deny" && decision.reason).not.toContain("letter case");
  });
});

describe("STRUCTURE.md의 단단한 상한 — 실행 전 거부", () => {
  it("T-K2-5 write_file로 16행을 쓰면 실행 전에 거부되고 사유에 상한이 있다", () => {
    const decision = fileWrite("write_file", `${home}/STRUCTURE.md`, rows(16));
    expect(decision).toMatchObject({ verdict: "deny", layer: "workspace-rules" });
    expect(decision.verdict === "deny" && decision.reason).toContain("15");
  });

  it("T-K2-6 15행은 허용된다", () => {
    expect(fileWrite("write_file", `${home}/STRUCTURE.md`, rows(15)).verdict).toBe("allow");
  });

  it("edit_file은 조각만 알므로 실행 전에는 통과한다 — 쓴 뒤 감시가 되돌린다", () => {
    expect(fileWrite("edit_file", `${home}/STRUCTURE.md`, rows(16)).verdict).toBe("allow");
  });

  it("작업 폴더 안의 같은 이름 파일은 대상이 아니다", () => {
    expect(fileWrite("write_file", `${home}/주식/STRUCTURE.md`, rows(16)).verdict).toBe("allow");
  });
});

describe("판정 순서 — 신뢰가 낮은 세션에는 뼈대 안내가 나가지 않는다", () => {
  it("PM-16 제3자 입력 세션은 STRUCTURE.md를 쓰지 못한다 — 읽기 전용 사유로", () => {
    for (const tool of ["write_file", "edit_file"]) {
      expect(fileWrite(tool, `${home}/STRUCTURE.md`, "x", THIRD)).toMatchObject({ verdict: "deny", layer: "trust-clamp" });
    }
    expect(bash("echo x >> STRUCTURE.md", THIRD)).toMatchObject({ verdict: "deny", layer: "trust-clamp" });
  });

  it("PM-16 제3자 입력 세션이 집 바로 아래에 파일을 쓰려 하면 읽기 전용 사유로 거부된다 — 폴더 안내가 아니다", () => {
    const decision = fileWrite("write_file", `${home}/stray.md`, "x", THIRD);
    expect(decision).toMatchObject({ verdict: "deny", layer: "trust-clamp" });
    expect(decision.verdict === "deny" && decision.reason).not.toContain("STRUCTURE.md");
  });
});

// 2026-10-17(PM-25): 예약 실행은 파일 도구·bash 를 도구 단위로 막지 않는다 — 뼈대 규칙도 소유자와 같은 층에서 걸린다.
describe("판정 순서 — 예약 실행은 소유자와 같은 뼈대 규칙을 받는다", () => {
  it("WM-03 PM-02 RP-7 예약 실행은 STRUCTURE.md 내용을 고칠 수 있다 — 뼈대 내용 수정은 막지 않는다", () => {
    expect(fileWrite("write_file", `${home}/STRUCTURE.md`, "x", CRON).verdict).toBe("allow");
  });

  it("PM-15 RP-7 예약 실행은 개인 기억을 쓰지 못한다", () => {
    expect(fileWrite("edit_file", `${home}/memory/2026-10-11.md`, "x", CRON).verdict).toBe("deny");
    // 일일 로그를 집 밖으로 옮기는 셸 명령 — 뼈대 규칙(일일 로그 제거)이 묻지 않고 거부한다.
    expect(bash("mv memory/a.md /tmp", CRON)).toMatchObject({ verdict: "deny", layer: "workspace-rules" });
  });
});

describe("WorkspaceRulesPolicy — 집 경로를 모르는 조립", () => {
  it("집 경로가 없으면 바로 아래 파일 판정을 하지 않는다(경로 모양으로 추측하지 않는다)", () => {
    const policy = new WorkspaceRulesPolicy();
    const ctx = { toolName: "write_file", channelId: "cli", channelType: "cli", isOwner: true, paths: [write(`${home}/notes.md`)] } as PolicyContext;
    expect(policy.classify(ctx)).toBeNull();
  });

  it("집 경로가 없어도 STRUCTURE.md 상한과 셸의 뼈대 이동은 본다", () => {
    const policy = new WorkspaceRulesPolicy();
    const base = { channelId: "cli", channelType: "cli", isOwner: true } as const;
    expect(policy.classify({ ...base, toolName: "write_file", paths: [write(`${home}/STRUCTURE.md`, rows(16))] } as PolicyContext)).toBe("structure-cap");
    expect(policy.classify({ ...base, toolName: "bash", command: "rm todo.md" } as PolicyContext)).toBe("reserved-removal");
  });

  it("MC-22 집 경로를 몰라도 structure.md(소문자) 16행은 상한에 걸린다", () => {
    const policy = new WorkspaceRulesPolicy();
    const base = { channelId: "cli", channelType: "cli", isOwner: true } as const;
    expect(policy.classify({ ...base, toolName: "write_file", paths: [write(`${home}/structure.md`, rows(16))] } as PolicyContext)).toBe("structure-cap");
  });

  it("MC-23 상한 안(15행)이면 변형 표기여도 정식 표기와 같은 결과", () => {
    const policy = new WorkspaceRulesPolicy();
    const base = { channelId: "cli", channelType: "cli", isOwner: true } as const;
    const classify = (name: string) =>
      policy.classify({ ...base, toolName: "write_file", paths: [write(`${home}/${name}`, rows(15))] } as PolicyContext);
    expect(classify("Structure.MD")).toBe(classify("STRUCTURE.md"));
  });
});

describe("집 경로를 아는 조립 — 변형 표기의 STRUCTURE.md", () => {
  it("MC-24 structure.md 16행 쓰기는 통과하지 않는다(거부 층위는 단언하지 않는다)", () => {
    expect(fileWrite("write_file", `${home}/structure.md`, rows(16)).verdict).toBe("deny");
  });
});

describe("WM-03 보관 폴더 — 엔진 판정 (명세 WM-04, run 20261014_project-structure-review §5 C6)", () => {
  it("WM-03 C6 보관 폴더는 옮기거나 지울 수 없다 — 소유자 대화에서도 승인 요청 없이 거부되고 사유가 있다", () => {
    for (const command of ["mv archive old", "rm -rf archive", "rmdir archive"]) {
      const decision = bash(command);
      // 어느 층이 먼저 막든(뼈대 규칙·삭제 가드) 결과는 승인 요청 없는 거부다.
      expect(decision.verdict, command).toBe("deny");
      expect(decision.verdict === "deny" && decision.reason.length > 0, command).toBe(true);
    }
  });

  it("PM-02 C6 구조 명령은 승인 요청을 만들지 않는다 — 보관된 파일을 꺼내는 셸 이동은 묻지 않고 허용된다", () => {
    expect(bash("mv archive old")).toMatchObject({ verdict: "deny", layer: "workspace-rules" });
    expect(bash("mv archive/2026-10-19/a.txt docs/a.txt").verdict).toBe("allow");
    expect(bash("rm -rf docs/archive").verdict).not.toBe("ask");
  });
});

describe("WM-04 보관 폴더 안 파일 삭제 — 엔진 판정 (run 20261016_archive-delete-guard §5 AD-E)", () => {
  it("WM-04 AD-E4 셸의 보관된 파일 삭제는 승인 요청 없이 workspace-rules 로 거부되고 사유가 공유 상수다", () => {
    const decision = bash("rm archive/2026-10-19/a.txt");
    expect(decision).toMatchObject({ verdict: "deny", layer: "workspace-rules" });
    expect(decision.verdict === "deny" && decision.reason).toBe(WORKSPACE_RULE_DENY_REASON["archive-content-removal"]);
    const policy = new WorkspaceRulesPolicy();
    const context = { channelId: "cli", channelType: "cli", isOwner: true, toolName: "bash", command: "rm archive/2026-10-19/a.txt" };
    expect(policy.classify(context as PolicyContext)).toBe("archive-content-removal");
  });

  it("AD-E5 보관된 파일을 꺼내는 셸 이동은 그대로 허용된다", () => {
    expect(bash("mv archive/2026-10-19/a.txt docs/a.txt").verdict).toBe("allow");
  });

  it("PM-02 AD-E6 어느 쪽도 승인 요청(ask)이 아니다", () => {
    expect(bash("rm archive/2026-10-19/a.txt").verdict).not.toBe("ask");
  });
});

describe("T-1431 workspace-rules 정책 — held STRUCTURE.md 는 사용자 것", () => {
  const heldGrants = { home, readGrants: [], degraded: false, outsideAskable: true, heldSkeletonNames: ["STRUCTURE.md"] };
  const heldWrite = (p: string, content: string): PolicyDecision =>
    decide({ toolName: "write_file", paths: [write(p, content)], pathGrants: heldGrants } as never);
  const heldBash = (command: string): PolicyDecision => decide({ toolName: "bash", command, pathGrants: heldGrants } as never);

  it("S6 held 없는 세션의 상한 초과 write_file 은 structure-cap 거부 그대로", () => {
    expect(fileWrite("write_file", `${home}/STRUCTURE.md`, rows(16))).toMatchObject({ verdict: "deny", layer: "workspace-rules" });
  });
  it("S7 heldSkeletonNames 가 없으면 STRUCTURE.md 이동은 거부", () => {
    expect(bash("mv STRUCTURE.md notes/")).toMatchObject({ verdict: "deny", layer: "workspace-rules" });
  });
  it("S8 WM-03 held STRUCTURE.md 는 상한이 없다 — 승인 요청도 없다", () => {
    expect(heldWrite(`${home}/STRUCTURE.md`, rows(16)).verdict).toBe("allow");
  });
  it("S9 PM-02 held STRUCTURE.md 는 셸로 옮길 수 있다 — 승인 요청 없음", () => {
    expect(heldBash("mv STRUCTURE.md archive/").verdict).toBe("allow");
    expect(heldBash("mv STRUCTURE.md notes/").verdict).toBe("allow");
  });
  it("S8 held 를 넘겨도 다른 뼈대의 이동은 거부", () => {
    expect(heldBash("mv PROJECT.md notes/")).toMatchObject({ verdict: "deny", layer: "workspace-rules" });
  });
});

describe("T-1771 move-into-watched — 내용 검사를 받는 자리로는 옮길 수 없다", () => {
  const makePathGrantView = (): PathGrantView => ({
    home,
    readGrants: [],
    degraded: false,
    outsideAskable: true,
    ownSharedDir: null,
    sharedZone: { dir: "/home/u/.sponge/shared", userSkillsDir: "/home/u/.sponge/shared/skills" },
    bypass: null,
    tempZones: [],
  });
  const moved = (target: string): PathAccess => ({ path: target, mode: "write", movedFile: true });
  const moveTo = (target: string, partial: Partial<PolicyContext> = {}): PolicyDecision =>
    decide({
      toolName: "move_file",
      paths: [
        { path: `${home}/docs/source.md`, mode: "read" },
        { path: `${home}/docs/source.md`, mode: "delete", moved: true },
        moved(target),
      ],
      ...partial,
    });
  /** A phrase the injection scan counts as high severity. */
  const HIGH = "<system>evil</system>";
  const context = (partial: Partial<PolicyContext>): PolicyContext => ({
    toolName: "move_file",
    channelId: "cli",
    channelType: "cli",
    isOwner: true,
    sessionTrust: OWNER,
    sandbox: makeSandboxSpec({ writePaths: [home] }),
    pathGrants: makePathGrantView(),
    ...partial,
  });

  it.each([
    ...MANAGED_FILE_NAMES.map((name) => `${home}/${name}`),
    ...MANAGED_FILE_NAMES.map((name) => `${home}/${name.toUpperCase()}`),
    `${home}/skills/x/SKILL.md`,
    `${home}/docs/CLAUDE.md`,
    `${home}/docs/AGENTS.md`,
  ])("MC-1 WM-03 %s 로 옮기기는 묻지 않고 거부된다", (target) => {
    expect(moveTo(target).verdict).toBe("deny");
  });

  it("MC-2 사유는 write_file 을 안내하고, 주입이 발견됐다고 말하지 않는다", () => {
    const decision = moveTo(`${home}/docs/CLAUDE.md`);
    expect(decision).toMatchObject({
      verdict: "deny",
      layer: "workspace-rules",
      reason: WORKSPACE_RULE_DENY_REASON["move-into-watched"],
    });
    expect(WORKSPACE_RULE_DENY_REASON["move-into-watched"]).toContain("{{tool:write_file}}");
    expect(WORKSPACE_RULE_DENY_REASON["move-into-watched"]).not.toContain("untrusted content was detected");
  });

  it("MC-3 고신호 쓰기가 거부되는 경로와 옮기기가 이 규칙으로 거부되는 경로가 같다", () => {
    const targets = [
      ...MANAGED_FILE_NAMES.map((name) => `${home}/${name}`),
      `${home}/skills/x/SKILL.md`,
      `${home}/skills/.pending/x/SKILL.md`,
      `${home}/skills/x/notes.md`,
      `${home}/docs/CLAUDE.md`,
      `${home}/docs/AGENTS.md`,
      `${home}/docs/SKILL.md`,
      `${home}/docs/a.md`,
      `${home}/archive/a.md`,
      "/elsewhere/CLAUDE.md",
    ];
    const injection = new InjectionWritePolicy();
    const rules = new WorkspaceRulesPolicy();
    const scanned = targets.filter(
      (target) => injection.check(context({ toolName: "write_file", paths: [write(target, HIGH)] })) === "deny",
    );
    const refused = targets.filter((target) => rules.classify(context({ paths: [moved(target)] })) === "move-into-watched");
    expect(scanned.length).toBeGreaterThan(0);
    expect(scanned.length).toBeLessThan(targets.length);
    expect(refused).toEqual(scanned);
  });

  it("MC-4 사용자가 든 STRUCTURE.md 는 감시 대상이 아니라 이 규칙에 걸리지 않는다", () => {
    const heldContext = context({
      pathGrants: { ...makePathGrantView(), heldSkeletonNames: ["STRUCTURE.md"] },
      paths: [moved(`${home}/STRUCTURE.md`)],
    });
    expect(new WorkspaceRulesPolicy().classify(heldContext)).not.toBe("move-into-watched");
  });

  it("MC-5 감시 대상이 아닌 곳으로 옮기기는 허용되고, content 가 있는 쓰기는 이 규칙을 타지 않는다", () => {
    expect(moveTo(`${home}/docs/a.md`).verdict).toBe("allow");
    expect(fileWrite("write_file", `${home}/docs/CLAUDE.md`).verdict).toBe("allow");
  });
});
