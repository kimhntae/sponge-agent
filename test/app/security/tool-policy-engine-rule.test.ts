/**
 * 정책 체인의 최종 거부가 경로 규칙(`rule`)을 지니는가 — run 20261025_cron-check-bash-gate §5 CB-10·CB-11 (D2).
 *
 * 경로 관문(`path-boundary`)이 hard 로 거부하면 엔진의 최종 결정에 그 규칙이 남는다(체인 재조립에서 유실 없음).
 * 경로 규칙이 정하지 않은 거부(trust-clamp·전역 레이어 등)에는 `rule` 키 자체가 없다.
 */
import { describe, it, expect } from "vitest";
import { ManagedNamesPolicy } from "../../../src/app/security/policies/managed-names-policy.js";
import { GlobToolPolicy } from "../../../src/app/security/tool-capability-tables.js";
import { ElevatedExecPolicy } from "../../../src/app/security/policies/elevated-exec-policy.js";
import { PathBoundaryPolicy } from "../../../src/app/security/policies/path-boundary-policy.js";
import { DeleteGuardPolicy } from "../../../src/app/security/policies/delete-guard-policy.js";
import { LayeredToolPolicyEngine } from "../../../src/app/security/tool-policy-engine.js";
import { InjectionWritePolicy } from "../../../src/app/security/injection-write-policy.js";
import type { PolicyContext } from "../../../src/contracts/security/tool-policy.js";
import type { PathGrantView } from "../../../src/contracts/security/path-tier.js";
import type { SandboxSpec } from "../../../src/contracts/security/sandbox.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";

const H = "/h";
const D = "/h/.sponge";
const P = "/h/.sponge/projects/daily";
const personal = [`${P}/memory.md`, `${P}/todo.md`, `${P}/memory`];
const instruction = [`${P}/PROJECT.md`, `${P}/STRUCTURE.md`, `${P}/skills`];

const cronSpec: SandboxSpec = makeSandboxSpec({
  writePaths: [P],
  denyWritePaths: [...personal, ...instruction, `${D}/config`, `${D}/state`],
  denyReadPaths: [D, `${H}/.ssh`, ...personal],
  allowReadPaths: [P],
});
const cronView: PathGrantView = {
  home: P,
  ownSharedDir: null,
  sharedZone: { dir: `${D}/shared`, userSkillsDir: `${D}/shared/skills` },
  readGrants: [],
  degraded: false,
  outsideAskable: true,
  bypass: null,
  tempZones: [],
  carveOuts: { personalRead: personal, instructionWrite: instruction, personalWrite: personal },
};

const CRON = { reach: "owner-only", trust: "deferred-owner" } as const;

function ctx(overrides: Partial<PolicyContext>): PolicyContext {
  return {
    toolName: "write_file",
    channelId: "project:daily:cron:dry-run",
    channelType: "cli",
    isOwner: false,
    sessionTrust: CRON,
    sandbox: cronSpec,
    pathGrants: cronView,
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

describe("엔진 최종 결정의 rule (CB-10·CB-11)", () => {
  it("PM-25 CB-10 지시 파일 쓰기 — 최종 결정이 layer path-boundary, rule write-instruction", () => {
    const decision = engineWith().decide(
      ctx({ paths: [{ path: `${P}/PROJECT.md`, mode: "write", content: "x" }] }),
    );
    expect(decision.verdict).toBe("deny");
    if (decision.verdict !== "deny") return;
    expect(decision.layer).toBe("path-boundary");
    expect(decision.rule).toBe("write-instruction");
  });

  it("CB-10 다른 hard 규칙도 최종 결정에 그대로 남는다 — 봉인 읽기는 read-denied, 일반 carve-out 쓰기는 write-carved-out", () => {
    const read = engineWith().decide(ctx({ toolName: "read_file", paths: [{ path: `${D}/sessions.json`, mode: "read" }] }));
    expect(read).toMatchObject({ verdict: "deny", layer: "path-boundary", rule: "read-denied" });
    // config/ 는 앞 레이어(protected-config-hooks)가 먼저 막으므로, 경로 관문까지 오는 carve-out 경로를 쓴다.
    const locked = `${P}/locked.txt`;
    const write = engineWith().decide(
      ctx({
        sandbox: { ...cronSpec, denyWritePaths: [...cronSpec.denyWritePaths, locked] },
        paths: [{ path: locked, mode: "write", content: "x" }],
      }),
    );
    expect(write).toMatchObject({ verdict: "deny", layer: "path-boundary", rule: "write-carved-out" });
  });

  it("CB-10 승인 저장소를 못 읽는 세션의 밖 경로 거부는 rule outside", () => {
    const decision = engineWith().decide(
      ctx({ toolName: "read_file", pathGrants: { ...cronView, degraded: true }, paths: [{ path: "/o/x", mode: "read" }] }),
    );
    expect(decision).toMatchObject({ verdict: "deny", layer: "path-boundary", rule: "outside" });
  });

  it("CB-11 trust-clamp 거부에는 rule 키가 없다", () => {
    const decision = engineWith().decide(
      ctx({
        sessionTrust: { reach: "third-party", trust: "third-party" },
        paths: [{ path: `${P}/a.md`, mode: "write", content: "x" }],
      }),
    );
    expect(decision.verdict).toBe("deny");
    if (decision.verdict !== "deny") return;
    expect(decision.layer).toBe("trust-clamp");
    expect("rule" in decision).toBe(false);
  });

  it("CB-11 전역 레이어 거부·경로 선언 없음 거부에도 rule 키가 없다", () => {
    const global = engineWith(new GlobToolPolicy([{ effect: "deny", tools: ["write_file"] }])).decide(
      ctx({ paths: [{ path: `${P}/a.md`, mode: "write", content: "x" }] }),
    );
    expect(global.verdict).toBe("deny");
    if (global.verdict === "deny") expect("rule" in global).toBe(false);
    const noPaths = engineWith().decide(ctx({ paths: [] }));
    expect(noPaths.verdict).toBe("deny");
    if (noPaths.verdict === "deny") {
      expect(noPaths.layer).toBe("path-boundary");
      expect("rule" in noPaths).toBe(false);
    }
  });
});
