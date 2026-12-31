/**
 * 파일 도구 `delete_file` 로 임시 구역 폴더 자체를 지우려 하면 승인 창 없이 거부된다 (명세 PM-23, T-880).
 *
 * 경로 판정은 구역 루트도 구역 안(`temp-zone` free)으로 본다. 그 루트를 지키는 것은 삭제 보호(정책 체인 9번)이고,
 * 그 보호가 닿는 이유는 해석기가 구역 루트를 쓰기 목록(`writePaths`)에 넣기 때문이다 — 삭제 보호는 쓰기 목록의 원소
 * 자체(`sandbox-root`)와 그 상위(`root-ancestor`), `/` 직속(`critical-path`)을 지우지 못하게 한다. 이 파일은 그
 * 조합을 실제 해석기 + 엔진 + `delete_file` 선언자로 묶어 고정한다(run 20261108_t880-delete-file-tmp-root §5 C0~C10).
 *
 * 구역 루트 Z 는 테스트 임시 폴더 아래에 주입한다. 실제 `/tmp`·`$TMPDIR` 는 구역으로 주지 않는다 — 결과가 호스트에
 * 묶이지 않게. 데이터 폴더·집은 Z 의 상위와도 겹치지 않도록 다른 임시 폴더에 둔다(Z 의 상위가 봉인을 품으면
 * 경로 관문이 먼저 거부해 삭제 보호를 볼 수 없다).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { ManagedNamesPolicy } from "../../../src/app/security/policies/managed-names-policy.js";
import fs from "node:fs";
import path from "node:path";
import { resolvePathBoundary } from "../../../src/app/security/sandbox-resolver.js";
import { DEFAULT_SANDBOX_CONFIG } from "../../../src/contracts/config/sandbox-config.js";
import type { ProjectManifest } from "../../../src/contracts/projects/manifest.js";
import type { InputTrust, SessionTrust } from "../../../src/contracts/projects/context.js";
import { NARROWEST_TRUST } from "../../../src/contracts/projects/context.js";
import { GlobToolPolicy } from "../../../src/app/security/tool-capability-tables.js";
import { ElevatedExecPolicy } from "../../../src/app/security/policies/elevated-exec-policy.js";
import { PathBoundaryPolicy } from "../../../src/app/security/policies/path-boundary-policy.js";
import { DeleteGuardPolicy } from "../../../src/app/security/policies/delete-guard-policy.js";
import { LayeredToolPolicyEngine } from "../../../src/app/security/tool-policy-engine.js";
import { InjectionWritePolicy } from "../../../src/app/security/injection-write-policy.js";
import { DELETE_GUARD_DENY_REASON } from "../../../src/app/security/delete-guard-reasons.js";
import type { DeleteGuardRule } from "../../../src/core/security/delete-guard.js";
import { isWithin } from "../../../src/core/security/path-boundary.js";
import { declareDeleteFilePaths } from "../../../src/adapters/tools/fs/delete-file-tool.js";
import type { PolicyDecision } from "../../../src/contracts/security/tool-policy.js";
import { makeTempDirOutsideTmp, cleanupDir } from "../../helpers/temp-dir.js";

function manifest(name: string): ProjectManifest {
  return {
    name,
    createdAt: "2026-01-01",
    templateVersion: 1,
    agent: {} as ProjectManifest["agent"],
  };
}

const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const CRON: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };

let zoneParent: string;
let dataParent: string;
let HOME: string;
let DATA: string;
/** Zone root as injected (lexical). */
let Z: string;
/** Zone root realpath — what the resolver puts on the write list. */
let realZ: string;

beforeEach(() => {
  zoneParent = makeTempDirOutsideTmp("sponge-t880-zone-");
  dataParent = makeTempDirOutsideTmp("sponge-t880-data-");
  HOME = path.join(dataParent, "home", "u");
  DATA = path.join(HOME, ".sponge");
  fs.mkdirSync(path.join(DATA, "projects", "alpha"), { recursive: true });
  Z = path.join(zoneParent, "zone");
  fs.mkdirSync(path.join(Z, "sub"), { recursive: true });
  fs.writeFileSync(path.join(Z, "f.txt"), "x");
  realZ = fs.realpathSync.native(Z);
});

afterEach(() => {
  cleanupDir(zoneParent);
  cleanupDir(dataParent);
});

function boundary(trust: InputTrust, bypassOn = false) {
  return resolvePathBoundary({
    config: DEFAULT_SANDBOX_CONFIG,
    homeDir: HOME,
    spongeDataDir: DATA,
    trust,
    gatewayPort: null,
    mcpPort: null,
    guideDir: null,
    bundledSkillsDir: null,
    bypassOn,
    sessionKey: "project:alpha:cli",
    projects: {
      projectDir: (name) => path.join(DATA, "projects", name),
      loadManifest: (name) => ({ ok: true, value: manifest(name) }),
    },
    tempZoneRoots: [Z],
  });
}

const engine = (): LayeredToolPolicyEngine =>
  new LayeredToolPolicyEngine({
    globalLayer: new GlobToolPolicy([]),
    elevatedExecPolicy: new ElevatedExecPolicy(),
    pathBoundaryPolicy: new PathBoundaryPolicy(),
    injectionWritePolicy: new InjectionWritePolicy(),
    deleteGuardPolicy: new DeleteGuardPolicy(undefined, HOME),
    managedNamesPolicy: new ManagedNamesPolicy(() => []),
  });

/** `delete_file {path, recursive: true}` through the real declarer, resolver and engine. */
function decideDelete(target: string, sessionTrust: SessionTrust, bypassOn = false): PolicyDecision {
  const resolved = boundary(sessionTrust.trust, bypassOn);
  const paths = declareDeleteFilePaths(HOME)({ path: target, recursive: true });
  return engine().decide({
    toolName: "delete_file",
    channelId: "project:alpha:cli",
    channelType: "cli",
    isOwner: sessionTrust.trust !== "third-party",
    sessionTrust,
    sandbox: resolved.spec,
    pathGrants: resolved.grants,
    paths,
  });
}

/** A refusal by the delete guard with this rule's reason — a deny, never an approval window. */
function expectGuardDeny(decision: PolicyDecision, rule: DeleteGuardRule): void {
  expect(decision.verdict).toBe("deny");
  if (decision.verdict !== "deny") return;
  expect(decision.layer).toBe("delete-guard");
  expect(decision.reason).toBe(DELETE_GUARD_DENY_REASON[rule]);
}

describe("delete_file 의 임시 구역 폴더 자체 삭제 (PM-23, T-880)", () => {
  it("C0 전제 — 집·데이터 폴더가 구역 루트와 그 상위 밖에 있다", () => {
    const resolved = boundary("live-owner");
    expect(isWithin(fs.realpathSync.native(DATA), realZ)).toBe(false);
    expect(isWithin(fs.realpathSync.native(HOME), path.dirname(realZ))).toBe(false);
    expect(isWithin(resolved.grants.home, realZ)).toBe(false);
  });

  it("PM-23 C1 소유자 — 구역 루트 자체(끝 `/` 포함)는 창 없이 거부된다 (sandbox-root)", () => {
    expectGuardDeny(decideDelete(Z, OWNER), "sandbox-root");
    expectGuardDeny(decideDelete(`${Z}/`, OWNER), "sandbox-root");
  });

  it("PM-23 C2 링크로 바꿔 부른 구역 루트($TMPDIR 의 /var → /private/var 모양)도 거부된다", () => {
    const alias = path.join(dataParent, "alias");
    fs.symlinkSync(zoneParent, alias);
    expectGuardDeny(decideDelete(path.join(alias, "zone"), OWNER), "sandbox-root");
  });

  it("PM-23 C3 구역 루트의 상위는 창 없이 거부된다 (root-ancestor)", () => {
    expectGuardDeny(decideDelete(path.dirname(Z), OWNER), "root-ancestor");
  });

  it("PM-23 C4 `/tmp` 이름(끝 `/` 포함)은 호스트와 무관하게 거부된다 (critical-path)", () => {
    expectGuardDeny(decideDelete("/tmp", OWNER), "critical-path");
    expectGuardDeny(decideDelete("/tmp/", OWNER), "critical-path");
  });

  it("PM-23 C5 구역 안의 파일·폴더 삭제는 묻지 않고 허용된다", () => {
    expect(decideDelete(path.join(Z, "f.txt"), OWNER)).toEqual({ verdict: "allow" });
    expect(decideDelete(path.join(Z, "sub"), OWNER)).toEqual({ verdict: "allow" });
  });

  it("PM-23 C6 예약 실행 — 구역 루트·상위는 같은 사유로 거부, 구역 안은 허용", () => {
    expectGuardDeny(decideDelete(Z, CRON), "sandbox-root");
    expectGuardDeny(decideDelete(path.dirname(Z), CRON), "root-ancestor");
    expect(decideDelete(path.join(Z, "f.txt"), CRON)).toEqual({ verdict: "allow" });
    expect(decideDelete(path.join(Z, "sub"), CRON)).toEqual({ verdict: "allow" });
  });

  it("PM-14 PM-23 C7 bypass 를 켜도 구역 루트·상위·`/tmp` 삭제는 같은 사유로 거부된다", () => {
    expectGuardDeny(decideDelete(Z, OWNER, true), "sandbox-root");
    expectGuardDeny(decideDelete(path.dirname(Z), OWNER, true), "root-ancestor");
    expectGuardDeny(decideDelete("/tmp", OWNER, true), "critical-path");
  });

  it("PM-17 PM-23 C8 제3자 입력 세션 — 구역 루트도 구역 안 파일도 창 없이 거부된다", () => {
    expect(decideDelete(Z, NARROWEST_TRUST).verdict).toBe("deny");
    expect(decideDelete(path.join(Z, "f.txt"), NARROWEST_TRUST).verdict).toBe("deny");
  });

  it("PM-23 C9 구역 루트 실경로는 소유자·예약 실행의 쓰기 목록에 있고 제3자 세션에는 없다 — 삭제 보호가 기대는 결합", () => {
    expect(boundary("live-owner").spec.writePaths).toContain(realZ);
    expect(boundary("deferred-owner").spec.writePaths).toContain(realZ);
    expect(boundary("third-party").spec.writePaths).not.toContain(realZ);
  });

  it("PM-23 C10 이름이 구역 루트로 시작하는 형제 폴더는 구역이 아니다 — 묻지 않고 허용되지 않는다", () => {
    const sibling = `${Z}-sib`;
    fs.mkdirSync(sibling);
    expect(decideDelete(sibling, OWNER).verdict).not.toBe("allow");
  });
});
