/**
 * 치명 경로 삭제 가드 — 집 폴더가 링크 아래에 있을 때 (T-020, 명세 PM-14 결정 E).
 *
 * `findCriticalRemoval` 은 realpath 된 홈과 비교한다. 링크 쪽 절대경로로 쓴 리터럴(`rm -rf /home/me`, 실제 홈은
 * `/data/home/me`)은 bash 게이트처럼 실경로로 풀어야 같은 홈으로 판정된다. 여기서는 임시 폴더에 실제 링크를
 * 만들어 `DeleteGuardPolicy` 의 실제 풀기 배선을 거친다 — 실사용 홈·`~/.sponge` 는 쓰지 않는다.
 *
 * `rm -r`/`rm -f` 는 엔진에서 elevated-exec 가 먼저 거부하므로(PG-16), 링크 판정은 `denyingRule` 로 delete-guard
 * 자체를 보고, 엔진 순서가 걸린 bypass 사례(F-8)는 elevated-exec 에 걸리지 않는 `mv` 로 본다.
 */
import fs from "node:fs";
import { ManagedNamesPolicy } from "../../../../src/app/security/policies/managed-names-policy.js";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GlobToolPolicy } from "../../../../src/app/security/tool-capability-tables.js";
import { ElevatedExecPolicy } from "../../../../src/app/security/policies/elevated-exec-policy.js";
import { PathBoundaryPolicy } from "../../../../src/app/security/policies/path-boundary-policy.js";
import { DeleteGuardPolicy } from "../../../../src/app/security/policies/delete-guard-policy.js";
import { LayeredToolPolicyEngine } from "../../../../src/app/security/tool-policy-engine.js";
import { InjectionWritePolicy } from "../../../../src/app/security/injection-write-policy.js";
import type { PolicyContext } from "../../../../src/contracts/security/tool-policy.js";
import { makeTempDir } from "../../../helpers/temp-dir.js";
import { makeGuideBoundaryFixture, type GuideBoundaryFixture } from "../../../helpers/guide-boundary-fixture.js";

function bash(command: string, override: Partial<PolicyContext> = {}): PolicyContext {
  return { toolName: "bash", channelId: "test-session", channelType: "cli", isOwner: true, command, ...override };
}

describe("DeleteGuardPolicy — 링크 아래 집 폴더 (T-020)", () => {
  let root: string;
  let realHome: string;
  let linkHome: string;
  let policy: DeleteGuardPolicy;

  beforeEach(() => {
    // macOS 의 tmpdir 은 /var → /private/var 링크 아래라, 루트부터 실경로로 둔다(userHome 계약).
    root = fs.realpathSync.native(makeTempDir("sponge-t020-"));
    realHome = path.join(root, "data", "home", "me");
    fs.mkdirSync(path.join(realHome, "Documents"), { recursive: true });
    fs.writeFileSync(path.join(realHome, "Documents", "old.txt"), "x\n");
    fs.symlinkSync(path.join(root, "data", "home"), path.join(root, "home"));
    linkHome = path.join(root, "home", "me");
    policy = new DeleteGuardPolicy(undefined, realHome);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("F-1 링크 쪽으로 쓴 홈 삭제가 거부되고, 같은 이름의 로그가 남는다", () => {
    expect(policy.denyingRule(bash(`rm -rf ${linkHome}`))).toBe("critical-path");
    const info = vi.fn();
    const logger = { info, warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() } as never;
    new DeleteGuardPolicy(logger, realHome).check(bash(`rm -rf ${linkHome}`));
    expect(info).toHaveBeenCalledWith("delete_guard.denied", { tool: "bash", rule: "critical-path" });
  });

  it("F-2 실경로 쪽 홈 삭제는 지금처럼 거부된다", () => {
    expect(policy.denyingRule(bash(`rm -rf ${realHome}`))).toBe("critical-path");
  });

  it("F-3 링크 쪽 홈 직속 삭제가 거부된다", () => {
    expect(policy.denyingRule(bash(`rm -rf ${linkHome}/Documents`))).toBe("critical-path");
  });

  it("F-4 링크 쪽 홈 직속을 옮기는 명령이 거부된다", () => {
    expect(policy.denyingRule(bash(`mv ${linkHome}/Documents ${root}/elsewhere`))).toBe("critical-path");
  });

  it("F-5 홈 아래 일반 파일 삭제는 delete-guard 가 막지 않는다", () => {
    expect(policy.denyingRule(bash(`rm -f ${linkHome}/Documents/old.txt`))).toBeNull();
  });

  it("F-6 없는 항목 — 홈 직속은 거부, 부모도 없는 경로는 예외 없이 통과", () => {
    expect(policy.denyingRule(bash(`rm -rf ${linkHome}/nope`))).toBe("critical-path");
    expect(() => policy.denyingRule(bash(`rm -rf ${root}/nolink/x`))).not.toThrow();
    expect(policy.denyingRule(bash(`rm -rf ${root}/nolink/x`))).toBeNull();
  });

  it("F-7 받아들인 한계 — 집 폴더 자체가 링크면 링크 이름 삭제는 통과, 그 아래는 거부", () => {
    const dataMe = path.join(root, "data", "me");
    fs.mkdirSync(path.join(dataMe, "Documents"), { recursive: true });
    fs.mkdirSync(path.join(root, "Users"));
    fs.symlinkSync(dataMe, path.join(root, "Users", "me"));
    const guard = new DeleteGuardPolicy(undefined, dataMe);
    expect(guard.denyingRule(bash(`rm -rf ${root}/Users/me`))).toBeNull();
    expect(guard.denyingRule(bash(`rm -rf ${root}/Users/me/Documents`))).toBe("critical-path");
  });

  // T-697 사용자 결정 11-05: 끝 `/` 는 커널이 링크를 따라 대상을 지운다(macOS 실측) — 링크 이름 삭제 한계(F-7)는 끝 `/` 없는 꼴만.
  describe("끝 `/` 로 링크를 따르는 삭제 (T-697)", () => {
    let dataMe: string;
    let guard: DeleteGuardPolicy;
    beforeEach(() => {
      dataMe = path.join(root, "data", "me");
      fs.mkdirSync(path.join(dataMe, "Documents"), { recursive: true });
      fs.mkdirSync(path.join(root, "Users"));
      fs.symlinkSync(dataMe, path.join(root, "Users", "me"));
      guard = new DeleteGuardPolicy(undefined, dataMe);
    });

    it("PM-14 F-8 집 폴더를 가리키는 링크에 끝 `/` 를 붙인 삭제는 거부된다", () => {
      expect(guard.denyingRule(bash(`rm -rf ${root}/Users/me/`))).toBe("critical-path");
      expect(guard.denyingRule(bash(`rm -rf ${root}/Users/me`))).toBeNull();
    });

    it("PM-14 F-9 홈 직속을 가리키는 링크를 끝 `/` 로 옮기면 거부된다", () => {
      fs.mkdirSync(path.join(root, "p"));
      fs.symlinkSync(path.join(dataMe, "Documents"), path.join(root, "p", "docs"));
      expect(guard.denyingRule(bash(`mv ${root}/p/docs/ ${root}/x`))).toBe("critical-path");
      expect(guard.denyingRule(bash(`mv ${root}/p/docs ${root}/x`))).toBeNull();
    });

    it("F-10 새 거부 꼴도 같은 이름의 로그를 남긴다", () => {
      const info = vi.fn();
      const logger = { info, warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() } as never;
      new DeleteGuardPolicy(logger, dataMe).check(bash(`rm -rf ${root}/Users/me/`));
      expect(info).toHaveBeenCalledWith("delete_guard.denied", { tool: "bash", rule: "critical-path" });
    });
  });

  it("R-1 링크인 루트 직속(/tmp·/etc·/var)과 /·/usr 는 실경로로 풀어도 치명이다", () => {
    for (const target of ["/tmp", "/etc", "/var", "/", "/usr"]) {
      expect(policy.denyingRule(bash(`rm -rf ${target}`)), target).toBe("critical-path");
    }
  });

  it("R-2 루트 직속 아래는 그대로 치명이 아니다", () => {
    expect(policy.denyingRule(bash("rm -rf /tmp/sponge-nonexistent-x"))).toBeNull();
  });
});

describe("bypass 를 켠 세션 — 링크 쪽 경로 (T-020)", () => {
  let f: GuideBoundaryFixture;
  beforeEach(() => {
    f = makeGuideBoundaryFixture();
  });
  afterEach(() => f.cleanup());

  it("PM-14 PG-18 bypass 가 켜져 있어도 링크 쪽으로 쓴 홈 직속 옮기기는 delete-guard 가 거부한다", () => {
    const linkParent = path.join(f.tmp, "home-link");
    fs.symlinkSync(path.dirname(f.homeDir), linkParent);
    const source = path.join(linkParent, path.basename(f.homeDir), "Documents");
    const bypass = f.boundary({ bypassOn: true });
    expect(bypass.grants.bypass).not.toBeNull();
    const engine = new LayeredToolPolicyEngine({
      globalLayer: new GlobToolPolicy([]),
      elevatedExecPolicy: new ElevatedExecPolicy(),
      pathBoundaryPolicy: new PathBoundaryPolicy(),
      deleteGuardPolicy: new DeleteGuardPolicy(undefined, f.homeDir),
      managedNamesPolicy: new ManagedNamesPolicy(() => []),
      injectionWritePolicy: new InjectionWritePolicy(),
    });
    const decision = engine.decide(
      bash(`mv ${source} ${f.tmp}/moved-out`, {
        sessionTrust: { reach: "owner-only", trust: "live-owner" },
        sandbox: bypass.spec,
        pathGrants: bypass.grants,
        paths: [
          { path: path.join(f.homeDir, "Documents"), mode: "write", content: "" },
          { path: `${f.tmp}/moved-out`, mode: "write", content: "" },
        ],
      }),
    );
    expect(decision.verdict).toBe("deny");
    if (decision.verdict === "deny") expect(decision.layer).toBe("delete-guard");
  });

  it("PM-14 PG-18b bypass 가 켜져 있어도 홈 직속을 가리키는 링크를 끝 `/` 로 옮기면 delete-guard 가 거부한다 (T-697)", () => {
    const documents = path.join(f.homeDir, "Documents");
    fs.mkdirSync(documents, { recursive: true });
    const link = path.join(f.tmp, "docs-link");
    fs.symlinkSync(documents, link);
    const bypass = f.boundary({ bypassOn: true });
    const guard = new DeleteGuardPolicy(undefined, f.homeDir);
    const engine = new LayeredToolPolicyEngine({
      globalLayer: new GlobToolPolicy([]),
      elevatedExecPolicy: new ElevatedExecPolicy(),
      pathBoundaryPolicy: new PathBoundaryPolicy(),
      deleteGuardPolicy: guard,
      managedNamesPolicy: new ManagedNamesPolicy(() => []),
      injectionWritePolicy: new InjectionWritePolicy(),
    });
    const context = (command: string): PolicyContext =>
      bash(command, {
        sessionTrust: { reach: "owner-only", trust: "live-owner" },
        sandbox: bypass.spec,
        pathGrants: bypass.grants,
        paths: [{ path: `${f.tmp}/moved-out`, mode: "write", content: "" }],
      });
    const decision = engine.decide(context(`mv ${link}/ ${f.tmp}/moved-out`));
    expect(decision.verdict).toBe("deny");
    if (decision.verdict === "deny") expect(decision.layer).toBe("delete-guard");
    expect(guard.denyingRule(context(`mv ${link} ${f.tmp}/moved-out`))).toBeNull();
  });
});
