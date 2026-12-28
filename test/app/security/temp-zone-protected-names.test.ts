/**
 * 임시 구역 바로 아래의 보호 이름(`archive`·`memory`·`skills`·`todo.md` …)은 파일 도구가 묻지 않고 지우고 옮긴다
 * (T-2362, 명세 PM-23). 프로젝트 집·승인 폴더의 같은 이름과 구역의 코드 캐시 폴더(T-2345·T-2368)는 그대로 거부된다.
 *
 * 실제 해석기가 만든 경계와 실제 경로 선언을 실제 정책 엔진이 본다. 구역은 격리한 임시 폴더에 주입하고 도구는 실행하지
 * 않는다. 판정 함수만 보는 표는 `test/core/security/delete-guard.test.ts` 의 "임시 구역 뿌리".
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Type } from "@sinclair/typebox";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import { defineTool } from "../../../src/adapters/tools/define-tool.js";
import { declarePathsFor } from "../../../src/adapters/tools/path-declarations.js";
import { DELETE_GUARD_DENY_REASON } from "../../../src/app/security/delete-guard-reasons.js";
import { InjectionWritePolicy } from "../../../src/app/security/injection-write-policy.js";
import { DeleteGuardPolicy } from "../../../src/app/security/policies/delete-guard-policy.js";
import { ElevatedExecPolicy } from "../../../src/app/security/policies/elevated-exec-policy.js";
import { ManagedNamesPolicy } from "../../../src/app/security/policies/managed-names-policy.js";
import { PathBoundaryPolicy } from "../../../src/app/security/policies/path-boundary-policy.js";
import { GlobToolPolicy } from "../../../src/app/security/tool-capability-tables.js";
import { LayeredToolPolicyEngine } from "../../../src/app/security/tool-policy-engine.js";
import type { InputTrust } from "../../../src/contracts/projects/context.js";
import type { RequestPathApproval } from "../../../src/contracts/security/approval.js";
import type { PathGrant } from "../../../src/contracts/security/path-tier.js";
import type { PolicyContext, PolicyDecision } from "../../../src/contracts/security/tool-policy.js";
import type { DeleteGuardRule } from "../../../src/core/security/delete-guard.js";
import { makeLogger } from "../../helpers/logger.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../helpers/shared-zone-fixture.js";
import { TEST_TOOL_SECURITY } from "../../helpers/tool-security.js";

type Action = "delete" | "move";
interface Session {
  readonly name: string;
  readonly trust: InputTrust;
  readonly bypassOn?: boolean;
}
interface Options {
  readonly zones?: readonly string[];
  readonly grants?: readonly string[];
  readonly cacheNames?: readonly string[];
  readonly ignoresLetterCase?: (target: string) => boolean;
  readonly logger?: ReturnType<typeof makeLogger>;
}

const OWNER: Session = { name: "소유자", trust: "live-owner" };
const SESSIONS: readonly Session[] = [
  OWNER,
  { name: "bypass", trust: "live-owner", bypassOn: true },
  { name: "예약 실행", trust: "deferred-owner" },
];
const THIRD: Session = { name: "제3자 입력", trust: "third-party" };
const ACTIONS: readonly Action[] = ["delete", "move"];
const FOLDERS = ["archive", "memory", "skills"];
const FILES = ["memory.md", "todo.md", "PROJECT.md", "STRUCTURE.md"];
const INSIDE = ["archive/a.md", "memory/x.md"];
const ALLOW = { verdict: "allow" };

let f: SharedZoneFixture;
let zone: string;

/** 보호 이름을 실제로 만든다 — 없는 파일이라서 갈린 결과가 아니게. */
function seedNames(root: string): void {
  for (const name of FOLDERS) fs.mkdirSync(path.join(root, name), { recursive: true });
  for (const name of [...FILES, ...INSIDE]) fs.writeFileSync(path.join(root, name), "x");
}

beforeEach(() => {
  f = makeSharedZoneFixture();
  zone = path.join(f.tmp, "ztop", "zone");
  seedNames(zone);
  seedNames(f.projectDir);
});
afterEach(() => f.cleanup());

const boundaryOf = (session: Session, options: Options = {}) =>
  f.boundary({
    trust: session.trust,
    bypassOn: session.bypassOn ?? false,
    tempZoneRoots: options.zones ?? [zone],
    permanentGrants: (options.grants ?? []).map((granted): PathGrant => ({ path: granted, mode: "write" })),
    ...(options.cacheNames ? { tempCodeCacheNames: options.cacheNames } : {}),
  });

function decide(session: Session, action: Action, target: string, options: Options = {}): PolicyDecision {
  const [toolName, input] =
    action === "delete"
      ? ["delete_file", { path: target, recursive: true }]
      : ["move_file", { from: target, to: path.join(f.projectDir, "work", "moved.txt") }];
  const boundary = boundaryOf(session, options);
  const paths = declarePathsFor(toolName, input, { workingDir: f.projectDir });
  // 경로 선언이 비면 엔진이 늘 거부한다 — 그 거부를 이 테스트의 거부로 세지 않는다.
  expect(paths?.length ?? 0, `${toolName} 경로 선언`).toBeGreaterThan(0);
  return new LayeredToolPolicyEngine({
    globalLayer: new GlobToolPolicy([]),
    elevatedExecPolicy: new ElevatedExecPolicy(),
    pathBoundaryPolicy: new PathBoundaryPolicy(),
    injectionWritePolicy: new InjectionWritePolicy(),
    deleteGuardPolicy: new DeleteGuardPolicy(options.logger, f.homeDir, options.ignoresLetterCase),
    managedNamesPolicy: new ManagedNamesPolicy(() => []),
  }).decide({
    toolName,
    channelId: f.sessionKey,
    channelType: "cli",
    isOwner: session.trust !== "third-party",
    sessionTrust: { reach: "owner-only", trust: session.trust },
    sandbox: boundary.spec,
    pathGrants: boundary.grants,
    ...(paths ? { paths } : {}),
  });
}

function expectGuardDeny(decision: PolicyDecision, rule: DeleteGuardRule, label: string): void {
  expect(decision, label).toMatchObject({ verdict: "deny", layer: "delete-guard", reason: DELETE_GUARD_DENY_REASON[rule] });
}

describe("임시 구역 바로 아래의 보호 이름 (T-2362)", () => {
  for (const session of SESSIONS) {
    it(`ZP-1 PM-23 ${session.name} — 보호 이름과 그 안을 묻지 않고 지우고 옮긴다`, () => {
      const link = path.join(f.tmp, "zlink");
      fs.symlinkSync(zone, link);
      for (const action of ACTIONS) {
        for (const name of [...FOLDERS, ...FILES, ...INSIDE]) {
          expect(decide(session, action, path.join(zone, name)), `${action} ${name}`).toEqual(ALLOW);
          expect(decide(session, action, path.join(link, name), { zones: [link] }), `링크 ${action} ${name}`).toEqual(ALLOW);
        }
      }
    });

    it(`ZP-3 PM-23 ${session.name} — 구역 자신·상위와 자리를 가리지 않는 규칙은 그대로 거부된다`, () => {
      const rows: readonly (readonly [string, DeleteGuardRule])[] = [
        [zone, "sandbox-root"],
        [path.dirname(zone), "root-ancestor"],
        [path.join(zone, ".git"), "git"],
        [path.join(zone, "CLAUDE.md"), "repo-doc"],
        [path.join(zone, "AGENTS.md"), "repo-doc"],
      ];
      for (const action of ACTIONS) {
        for (const [target, rule] of rows) expectGuardDeny(decide(session, action, target), rule, `${action} ${rule} ${target}`);
      }
    });

    it(`ZP-4 WM-03 PM-02 ${session.name} — 프로젝트 집의 뼈대는 구역이 열려 있어도 묻지 않고 거부된다`, () => {
      for (const action of ACTIONS) {
        for (const name of ["archive", "memory", "skills", "memory.md", "todo.md", "PROJECT.md", "memory/logs/2026-11-01.md"]) {
          expect(decide(session, action, path.join(f.projectDir, name)).verdict, `${action} ${name}`).toBe("deny");
        }
      }
      expect(decide(session, "delete", path.join(f.projectDir, "work", "a.txt"))).toEqual(ALLOW);
    });

    it(`ZP-9 PM-23 PM-07 ${session.name} — 구역의 코드 캐시 폴더는 그대로 거부된다`, () => {
      const cacheNames = ["tsx-501", "node-compile-cache", "jiti"];
      for (const exists of [false, true]) {
        for (const name of cacheNames) {
          const cache = path.join(zone, name);
          if (exists) {
            fs.mkdirSync(cache);
            fs.writeFileSync(path.join(cache, "f"), "x");
          }
          for (const grants of [[], [zone]]) {
            for (const action of ACTIONS) {
              for (const target of [cache, path.join(cache, "f")]) {
                const label = `${action} ${target} 승인=${grants.length} 있음=${exists}`;
                const decision = decide(session, action, target, { cacheNames, grants });
                expect(decision.verdict, label).toBe("deny");
                // 이 거부는 삭제 보호가 아니라 경로 관문의 것이다 — 규칙 7 이 빠져도 남는 이유.
                expect(decision, label).not.toMatchObject({ layer: "delete-guard" });
              }
            }
          }
        }
      }
      expect(decide(session, "delete", path.join(zone, "memory"), { cacheNames })).toEqual(ALLOW);
    });
  }

  it("ZP-2 PM-23 글자 크기만 다른 이름도 지울 수 있다 — 두 볼륨 모두", () => {
    for (const ignores of [true, false]) {
      for (const name of ["ARCHIVE", "Memory", "TODO.md"]) {
        expect(decide(OWNER, "delete", path.join(zone, name), { ignoresLetterCase: () => ignores }), `${name} ${ignores}`).toEqual(ALLOW);
      }
    }
  });

  it("ZP-5 승인 폴더의 보호 이름은 구역 밖이든 안이든 거부된다", () => {
    const granted = [path.join(f.tmp, "outer", "repo"), path.join(zone, "repo")];
    granted.forEach(seedNames);
    for (const root of granted) {
      for (const name of ["memory", "archive", "todo.md"]) {
        expectGuardDeny(decide(OWNER, "delete", path.join(root, name), { grants: granted }), "protected-child", `${root}/${name}`);
      }
      const otherCase = decide(OWNER, "delete", path.join(root, "MEMORY"), { grants: granted, ignoresLetterCase: () => true });
      expectGuardDeny(otherCase, "protected-child", `${root}/MEMORY`);
    }
  });

  it("ZP-5b PM-23 구역 폴더 자체를 승인해도 구역이다 — 안은 지우고 자신은 못 지운다", () => {
    const options: Options = { grants: [zone] };
    expect(decide(OWNER, "delete", path.join(zone, "memory"), options)).toEqual(ALLOW);
    expectGuardDeny(decide(OWNER, "delete", zone, options), "sandbox-root", "구역 자신");
  });

  it("ZP-6 PM-23 PM-16 제3자 입력 세션에는 구역이 열리지 않고 묻지 않고 거부된다", () => {
    expect(decide(THIRD, "delete", path.join(zone, "memory")).verdict).toBe("deny");
    expect(boundaryOf(THIRD).grants.tempZones).toEqual([]);
  });

  it("ZP-7 정책은 문맥이 준 구역만 연다 — 없거나 비면 거부한다", () => {
    const boundary = boundaryOf(OWNER);
    const policy = new DeleteGuardPolicy(undefined, f.homeDir);
    const context: PolicyContext = {
      toolName: "delete_file",
      channelId: f.sessionKey,
      channelType: "cli",
      isOwner: true,
      sandbox: boundary.spec,
      paths: [{ path: path.join(zone, "memory"), mode: "delete" }],
    };
    expect(boundary.spec.writePaths).toContain(zone);
    expect(policy.denyingRule(context)).toBe("protected-child");
    expect(policy.denyingRule({ ...context, pathGrants: { ...boundary.grants, tempZones: [] } })).toBe("protected-child");
    expect(policy.denyingRule({ ...context, pathGrants: { ...boundary.grants, tempZones: [zone] } })).toBeNull();
  });

  it("ZP-8 PM-23 데이터 폴더를 품은 폴더는 구역이 되지 않는다", () => {
    const options: Options = { zones: [f.tmp] };
    expect(boundaryOf(OWNER, options).grants.tempZones).toEqual([]);
    expect(decide(OWNER, "delete", path.join(f.tmp, "memory"), options).verdict).not.toBe("allow");
  });

  it("ZP-10 PM-23 PM-06 WM-03 구역 안의 링크 너머 집·다른 프로젝트의 파일은 묻지 않고 거부된다", () => {
    const links = path.join(f.tmp, "ztop", "links");
    fs.mkdirSync(links);
    fs.symlinkSync(path.join(f.projectDir, "memory"), path.join(links, "memory"));
    fs.symlinkSync(f.otherHome, path.join(links, "skills"));
    for (const target of ["memory/x.md", "skills/memory.md"]) {
      expect(fs.existsSync(path.join(links, target)), target).toBe(true);
      expect(decide(OWNER, "delete", path.join(links, target), { zones: [links] }).verdict, target).toBe("deny");
    }
  });

  it("ZP-11 PM-23 셸로 지울 때와 판정이 같다", async () => {
    const boundary = boundaryOf(OWNER);
    const approval = vi.fn<RequestPathApproval>(async () => ({ granted: false, reason: "denied" }));
    const bash = defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY);
    const target = path.join(zone, "memory");
    const { verdict } = await new BashPermissionGate({ homeDir: f.homeDir }).checkTool(bash, { command: `rm -r ${target}` }, {
      channelId: "c",
      channelType: "cli",
      sessionKey: f.sessionKey,
      isOwner: true,
      workspaceRoot: f.projectDir,
      sandbox: boundary.spec,
      pathGrants: boundary.grants,
      requestPathApproval: approval,
    });
    expect({ verdict, asked: approval.mock.calls.length }).toEqual({ verdict: "allow", asked: 0 });
    expect(decide(OWNER, "delete", target)).toEqual(ALLOW);
  });

  it("ZP-12 거부 로그는 거부한 것에만 남고 경로를 싣지 않는다", () => {
    const logger = makeLogger();
    const denied = () => logger.info.mock.calls.filter(([event]) => event === "delete_guard.denied");
    decide(OWNER, "delete", path.join(zone, "memory"), { logger });
    expect(denied()).toHaveLength(0);
    decide(OWNER, "delete", path.join(f.projectDir, "memory"), { logger });
    expect(denied()).toHaveLength(1);
    expect(JSON.stringify(denied())).not.toContain(f.projectDir);
  });
});
