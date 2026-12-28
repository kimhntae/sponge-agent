/**
 * 보호되는 이름을 글자 크기만 다르게 불러 지우거나 옮길 때 (T-2348, 명세 WM-03·PM-14·PM-23).
 *
 * 실제 해석기가 만든 경계와 실제 경로 선언을 실제 정책 엔진이 본다. 대상은 임시 폴더이고 도구는 실행하지 않는다.
 * macOS 만 — 다른 곳의 이름 비교는 바뀌지 않는다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { declarePathsFor } from "../../../src/adapters/tools/path-declarations.js";
import { DELETE_GUARD_DENY_REASON } from "../../../src/app/security/delete-guard-reasons.js";
import { InjectionWritePolicy } from "../../../src/app/security/injection-write-policy.js";
import { DeleteGuardPolicy } from "../../../src/app/security/policies/delete-guard-policy.js";
import { ElevatedExecPolicy } from "../../../src/app/security/policies/elevated-exec-policy.js";
import { ManagedNamesPolicy } from "../../../src/app/security/policies/managed-names-policy.js";
import { PathBoundaryPolicy } from "../../../src/app/security/policies/path-boundary-policy.js";
import { GlobToolPolicy } from "../../../src/app/security/tool-capability-tables.js";
import { LayeredToolPolicyEngine } from "../../../src/app/security/tool-policy-engine.js";
import type { PolicyDecision } from "../../../src/contracts/security/tool-policy.js";
import type { DeleteGuardRule } from "../../../src/core/security/delete-guard.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../helpers/shared-zone-fixture.js";

type Action = "delete" | "move";
interface Options {
  readonly bypassOn?: boolean;
  /** 주지 않으면 파일 시스템에 묻는다. */
  readonly ignoresLetterCase?: (target: string) => boolean;
}

let f: SharedZoneFixture;
let granted: string;
let zone: string;

/** 이름 하나의 글자 크기를 바꾼다 — 대문자가 있으면 소문자로, 없으면 대문자로. */
const otherCase = (target: string): string => {
  const name = path.basename(target);
  return path.join(path.dirname(target), name === name.toLowerCase() ? name.toUpperCase() : name.toLowerCase());
};

function decide(action: Action, target: string, options: Options = {}): PolicyDecision {
  const [toolName, input] =
    action === "delete"
      ? ["delete_file", { path: target, recursive: true }]
      : ["move_file", { from: target, to: path.join(f.projectDir, "work", "moved.txt") }];
  const boundary = f.boundary({
    bypassOn: options.bypassOn ?? false,
    tempZoneRoots: [zone],
    permanentGrants: [{ path: granted, mode: "write" }],
  });
  const paths = declarePathsFor(toolName, input, { workingDir: f.projectDir });
  // 경로 선언이 비면 엔진이 늘 거부한다 — 그 거부를 이 테스트의 거부로 세지 않는다.
  expect(paths?.length ?? 0, `${toolName} 경로 선언`).toBeGreaterThan(0);
  return new LayeredToolPolicyEngine({
    globalLayer: new GlobToolPolicy([]),
    elevatedExecPolicy: new ElevatedExecPolicy(),
    pathBoundaryPolicy: new PathBoundaryPolicy(),
    injectionWritePolicy: new InjectionWritePolicy(),
    deleteGuardPolicy: new DeleteGuardPolicy(undefined, f.homeDir, options.ignoresLetterCase),
    managedNamesPolicy: new ManagedNamesPolicy(() => []),
  }).decide({
    toolName,
    channelId: f.sessionKey,
    channelType: "cli",
    isOwner: true,
    sessionTrust: { reach: "owner-only", trust: "live-owner" },
    sandbox: boundary.spec,
    pathGrants: boundary.grants,
    ...(paths ? { paths } : {}),
  });
}

/** 삭제와 옮길 원본, 소유자와 bypass 를 모두 본다. */
function everyWay(check: (action: Action, options: Options, label: string) => void): void {
  for (const action of ["delete", "move"] as const) {
    for (const bypassOn of [false, true]) check(action, { bypassOn }, `${action} bypass=${bypassOn}`);
  }
}

const FOLDERS = [".git", "archive", "memory", "skills"];
const FILES = ["memory.md", "todo.md", "PROJECT.md", "STRUCTURE.md", "CLAUDE.md"];

describe.runIf(process.platform === "darwin")("글자 크기만 다른 이름의 삭제 보호 (T-2348)", () => {
  beforeEach(() => {
    f = makeSharedZoneFixture();
    granted = path.join(f.tmp, "outer", "repo");
    zone = path.join(f.tmp, "ztop", "zone");
    for (const root of [granted, f.projectDir]) {
      for (const name of FOLDERS) fs.mkdirSync(path.join(root, name), { recursive: true });
      for (const name of FILES) fs.writeFileSync(path.join(root, name), "x");
    }
    fs.writeFileSync(path.join(granted, "archive", "a.md"), "x");
    fs.mkdirSync(zone, { recursive: true });
    expect(fs.existsSync(otherCase(zone)), "글자 크기를 가리지 않는 볼륨").toBe(true);
  });
  afterEach(() => f.cleanup());

  it("WM-03 PM-14 LE-1 집과 승인 폴더의 보호 이름은 제 이름으로 부른 것과 똑같이 거부된다", () => {
    for (const root of [f.projectDir, granted]) {
      for (const name of [...FOLDERS, ...FILES]) {
        const target = path.join(root, name);
        everyWay((action, options, label) => {
          const decision = decide(action, otherCase(target), options);
          expect(decision.verdict, `${label} ${name}`).toBe("deny");
          expect(decision, `${label} ${name}`).toEqual(decide(action, target, options));
        });
      }
    }
  });

  it("PM-14 PM-23 LE-2 승인 폴더·임시 구역 자신과 그 상위 폴더는 묻지 않고 거부된다", () => {
    const rows: [string, DeleteGuardRule][] = [
      [granted, "sandbox-root"],
      [zone, "sandbox-root"],
      [path.dirname(granted), "root-ancestor"],
      [path.dirname(zone), "root-ancestor"],
    ];
    for (const [target, rule] of rows) {
      everyWay((action, options, label) => {
        expect(decide(action, otherCase(target), options), `${label} ${rule}`).toMatchObject({
          verdict: "deny",
          layer: "delete-guard",
          reason: DELETE_GUARD_DENY_REASON[rule],
        });
      });
    }
  });

  it("LE-3 보호 이름이 아직 없어도 같은 판정이다", () => {
    for (const name of [".git", "archive"]) {
      const target = path.join(granted, name);
      fs.rmSync(target, { recursive: true });
      const decision = decide("delete", otherCase(target));
      expect(decision.verdict, name).toBe("deny");
      expect(decision, name).toEqual(decide("delete", target));
    }
  });

  it("PM-23 LE-4 보통 파일은 그대로 묻지 않고 지울 수 있다", () => {
    for (const target of [
      path.join(zone, "Notes.TXT"),
      path.join(f.projectDir, "Work", "Notes.TXT"),
      path.join(granted, ".GITIGNORE"),
      path.join(granted, "Archive2"),
    ]) {
      expect(decide("delete", target), target).toEqual({ verdict: "allow" });
    }
  });

  it("LE-5 보관 폴더 안의 파일은 옮길 수 있고 지울 수는 없다", () => {
    const target = path.join(granted, "ARCHIVE", "a.md");
    expect(decide("move", target)).toEqual({ verdict: "allow" });
    expect(decide("delete", target)).toMatchObject({ verdict: "deny", reason: DELETE_GUARD_DENY_REASON["archived-content"] });
  });

  it("LE-6 글자 크기를 가리는 볼륨이면 다른 이름으로 보고 판정하지 않는다", () => {
    const exact: Options = { ignoresLetterCase: () => false };
    for (const target of [...FOLDERS.map((name) => path.join(granted, name)), granted]) {
      expect(decide("delete", otherCase(target), exact), target).toEqual({ verdict: "allow" });
    }
  });
});
