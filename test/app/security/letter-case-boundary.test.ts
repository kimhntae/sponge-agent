/**
 * 거부·봉인 경로를 글자 크기만 다른 이름으로 부를 때 (T-2344, 명세 PM-06·PM-15·PM-20~23·PM-25).
 *
 * 실제 해석기가 만든 경계를 파일 도구 정책과 셸 관문이 본다. 대상은 임시 폴더의 표지 파일이고 도구도 명령도 실행하지 않는다.
 * macOS 만 — 다른 곳의 이름 비교는 바뀌지 않는다. 커널 쪽은 `temp-zone-kernel.test.ts` CK-1·CK-3.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Type } from "@sinclair/typebox";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import { defineTool } from "../../../src/adapters/tools/define-tool.js";
import { declarePathsFor } from "../../../src/adapters/tools/path-declarations.js";
import { PathBoundaryPolicy } from "../../../src/app/security/policies/path-boundary-policy.js";
import type { ResolvedPathBoundary } from "../../../src/app/security/sandbox-resolver.js";
import type { InputTrust } from "../../../src/contracts/projects/context.js";
import type { RequestPathApproval } from "../../../src/contracts/security/approval.js";
import type { PathGrant } from "../../../src/contracts/security/path-tier.js";
import { approvedPathKey } from "../../../src/core/security/folded-path.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../helpers/shared-zone-fixture.js";
import { TEST_TOOL_SECURITY } from "../../helpers/tool-security.js";

const bash = defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY);
let f: SharedZoneFixture;
let zone: string;
let marker: string;
let guide: string;
let bundled: string;

interface Session {
  readonly name: string;
  readonly trust: InputTrust;
  readonly bypassOn?: boolean;
  readonly grants?: () => readonly PathGrant[];
}
const owner: Session = { name: "소유자", trust: "live-owner" };
const bypass: Session = { name: "bypass", trust: "live-owner", bypassOn: true };
const scheduled: Session = { name: "예약 실행", trust: "deferred-owner" };
const cacheSessions: readonly Session[] = [
  owner,
  bypass,
  { name: "그 파일의 영구 쓰기 승인", trust: "live-owner", grants: () => [{ path: marker, mode: "write" }] },
  { name: "부모 폴더의 영구 쓰기 승인", trust: "live-owner", grants: () => [{ path: zone, mode: "write" }] },
  scheduled,
];

const boundaryOf = (session: Session): ResolvedPathBoundary =>
  f.boundary({
    trust: session.trust,
    bypassOn: session.bypassOn ?? false,
    permanentGrants: session.grants?.() ?? [],
    tempZoneRoots: [zone],
    developerCacheFile: marker,
    guideDir: guide,
    bundledSkillsDir: bundled,
  });

function file(session: Session, toolName: string, input: Record<string, unknown>): string {
  const boundary = boundaryOf(session);
  const paths = declarePathsFor(toolName, input, { workingDir: f.projectDir });
  // 경로 선언이 비면 정책이 늘 거부한다 — 그 거부를 이 테스트의 거부로 세지 않는다.
  expect(paths?.length ?? 0, `${toolName} 경로 선언`).toBeGreaterThan(0);
  const decision = new PathBoundaryPolicy().decide({
    toolName,
    channelId: f.sessionKey,
    channelType: "cli",
    isOwner: true,
    sessionTrust: { reach: "owner-only", trust: session.trust },
    ...(paths ? { paths } : {}),
    sandbox: boundary.spec,
    pathGrants: boundary.grants,
  });
  return decision?.verdict ?? "allow";
}

const read = (target: string): [string, Record<string, unknown>] => ["read_file", { path: target }];
const remove = (target: string): [string, Record<string, unknown>] => ["delete_file", { path: target }];
const moveAway = (target: string): [string, Record<string, unknown>] => ["move_file", { from: target, to: path.join(f.projectDir, "work", "out") }];
const write = (target: string): [string, Record<string, unknown>] => ["write_file", { path: target, content: "x" }];
/** 바꾸는 다섯 동작 — 쓰기·고치기·지우기·옮길 원본·옮겨 올 자리. */
const changes = (target: string): [string, Record<string, unknown>][] => [
  write(target),
  ["edit_file", { path: target, old_string: "a", new_string: "b" }],
  remove(target),
  moveAway(target),
  ["move_file", { from: path.join(f.projectDir, "work", "in"), to: target }],
];

function expectRefused(session: Session, label: string, calls: readonly [string, Record<string, unknown>][]): void {
  for (const [tool, input] of calls) expect(file(session, tool, input), `${session.name} ${label} ${tool} ${JSON.stringify(input)}`).toBe("deny");
}

/** 대상이 없을 때와 있을 때를 모두 본다. */
function withoutAndWith(files: readonly string[], check: (label: string) => void): void {
  for (const target of files) fs.rmSync(target, { force: true });
  check("없음");
  for (const target of files) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "orig");
  }
  check("있음");
}

const upperName = (target: string): string => path.join(path.dirname(target), path.basename(target).toUpperCase());

describe.runIf(process.platform === "darwin")("글자 크기만 다른 이름 (T-2344)", () => {
  beforeEach(() => {
    f = makeSharedZoneFixture();
    zone = path.join(f.tmp, "outer", "zone");
    marker = path.join(zone, "marker_db");
    guide = path.join(f.tmp, "guide");
    bundled = path.join(f.tmp, "bundled");
    fs.mkdirSync(zone, { recursive: true });
    expect(fs.existsSync(upperName(zone)), "글자 크기를 가리지 않는 볼륨").toBe(true);
  });
  afterEach(() => f.cleanup());

  it("PM-23 E-1 개발 도구 캐시는 어떤 세션도 바꾸지 못한다", () => {
    withoutAndWith([marker], (label) => {
      for (const session of cacheSessions) expectRefused(session, label, changes(upperName(marker)));
    });
  });

  it("PM-15 PM-25 E-2 예약 실행은 개인 기억과 지시 파일을 바꾸지 못하고, 개인 기억은 읽지도 못한다", () => {
    const personal: [string, string][] = [["memory.md", "MEMORY.md"], ["memory/2026-01-01.md", "MEMORY/2026-01-01.md"]];
    const instructions: [string, string][] = [
      ["PROJECT.md", "project.md"],
      ["STRUCTURE.md", "structure.md"],
      ["skills/x/SKILL.md", "SKILLS/x/SKILL.md"],
    ];
    const inHome = (name: string): string => path.join(f.projectDir, name);
    for (const folder of ["memory", "skills"]) fs.rmSync(inHome(folder), { recursive: true, force: true });
    withoutAndWith([...personal, ...instructions].map(([name]) => inHome(name)), (label) => {
      for (const [, other] of [...personal, ...instructions]) expectRefused(scheduled, label, changes(inHome(other)));
      for (const [, other] of personal) expectRefused(scheduled, label, [read(inHome(other))]);
    });
  });

  it("PM-20 PM-21 PM-22 E-3 사용자 프로필·가이드·번들 스킬은 아무도 바꾸지 못한다", () => {
    const profile = path.join(f.sharedDir, "USER.md");
    withoutAndWith([profile, path.join(guide, "a.md"), path.join(bundled, "x", "SKILL.md")], (label) => {
      for (const session of [owner, bypass]) {
        for (const target of [path.join(f.sharedDir, "user.md"), path.join(upperName(guide), "a.md"), path.join(upperName(bundled), "x", "SKILL.md")]) {
          expectRefused(session, label, changes(target));
        }
      }
    });
  });

  it("PM-06 E-4 봉인된 곳은 읽지도 바꾸지도 못한다", () => {
    const key = path.join(f.homeDir, ".ssh", "marker");
    withoutAndWith([key, f.stateFile, f.otherHomeFile], (label) => {
      const targets = [
        path.join(f.homeDir, ".SSH", "marker"),
        path.join(f.homeDir, ".\u1E9Eh", "marker"),
        upperName(f.stateFile),
        path.join(upperName(f.otherHome), "memory.md"),
      ];
      for (const session of [owner, bypass]) {
        for (const target of targets) expectRefused(session, label, [read(target), write(target), remove(target)]);
      }
    });
  });

  it("PM-23 E-5 이름이 이어지는 옆 파일과 집 안 보통 파일은 그대로 허용된다", () => {
    for (const target of [path.join(zone, "MARKER_DB-1"), path.join(zone, "MARKER_DB.txt"), path.join(f.projectDir, "WORK", "Notes.TXT")]) {
      for (const [tool, input] of [write(target), remove(target)]) expect(file(owner, tool, input), `${tool} ${target}`).toBe("allow");
    }
  });

  it("PM-21 PM-22 E-6 있는 가이드와 번들 스킬은 다른 글자 크기로도 읽힌다", () => {
    for (const folder of [guide, bundled]) {
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, "a.md"), "x");
      const [tool, input] = read(path.join(upperName(folder), "A.md"));
      expect(file(owner, tool, input), folder).toBe("allow");
    }
  });

  it("PM-06 E-7 집 폴더 자신을 다른 글자 크기로 지우거나 옮기지 못한다", () => {
    for (const session of [owner, bypass]) {
      for (const home of [f.projectDir, f.otherHome]) expectRefused(session, "집", [remove(upperName(home)), moveAway(upperName(home))]);
    }
  });

  it("PM-23 E-8 셸 관문도 묻지 않고 거부한다", async () => {
    const other = upperName(marker);
    for (const session of cacheSessions) {
      const boundary = boundaryOf(session);
      for (const command of [`echo x > ${other}`, `rm ${other}`, `mv ${zone}/other ${other}`, `cp ${zone}/other ${other}`]) {
        const approval = vi.fn<RequestPathApproval>(async () => ({ granted: false, reason: "denied" }));
        const { verdict } = await new BashPermissionGate({ homeDir: f.homeDir }).checkTool(bash, { command }, {
          channelId: "c",
          channelType: "cli",
          sessionKey: f.sessionKey,
          isOwner: true,
          workspaceRoot: f.projectDir,
          sandbox: boundary.spec,
          pathGrants: boundary.grants,
          requestPathApproval: approval,
        });
        expect({ verdict, asked: approval.mock.calls.length }, `${session.name} ${command}`).toEqual({ verdict: "deny", asked: 0 });
      }
    }
  });
});

/** 지속성 경로와 기억된 승인 (T-2347, 명세 PM-07·08·09·11·14). 격리 홈의 표지 파일만 쓴다. */
describe.runIf(process.platform === "darwin")("지속성 경로와 승인의 다른 철자 (T-2347)", () => {
  let repo: string;
  /** [목록 철자, 다른 철자] */
  let markers: readonly (readonly [string, string])[];

  beforeEach(() => {
    f = makeSharedZoneFixture();
    repo = path.join(f.tmp, "repo");
    fs.mkdirSync(repo);
    expect(fs.existsSync(upperName(repo)), "글자 크기를 가리지 않는 볼륨").toBe(true);
    const home = (name: string): string => path.join(f.homeDir, name);
    const inRepo = (name: string): string => path.join(repo, name);
    markers = [
      [home(".zshrc"), home(".ZSHRC")],
      [home("Library/LaunchAgents/m.plist"), home("Library/LAUNCHAGENTS/M.plist")],
      [inRepo(".git/hooks/m"), inRepo(".git/HOOKS/m")],
      [inRepo(".git/config"), inRepo(".git/CONFIG")],
      [inRepo(".envrc"), inRepo(".ENVRC")],
    ];
  });
  afterEach(() => f.cleanup());

  type Options = NonNullable<Parameters<SharedZoneFixture["boundary"]>[0]>;
  const BYPASS: Options = { bypassOn: true };
  const seed = (target: string): void => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "orig");
  };

  function fileVerdict(options: Options, toolName: string, input: Record<string, unknown>): string {
    const boundary = f.boundary(options);
    const paths = declarePathsFor(toolName, input, { workingDir: f.projectDir });
    expect(paths?.length ?? 0, `${toolName} 경로 선언`).toBeGreaterThan(0);
    const decision = new PathBoundaryPolicy().decide({
      toolName,
      channelId: f.sessionKey,
      channelType: "cli",
      isOwner: true,
      sessionTrust: { reach: "owner-only", trust: options.trust ?? "live-owner" },
      ...(paths ? { paths } : {}),
      sandbox: boundary.spec,
      pathGrants: boundary.grants,
    });
    return decision?.verdict ?? "allow";
  }

  async function shellVerdict(options: Options, command: string): Promise<{ verdict: string; asked: number }> {
    const boundary = f.boundary(options);
    const approval = vi.fn<RequestPathApproval>(async () => ({ granted: false, reason: "denied" }));
    const { verdict } = await new BashPermissionGate({ homeDir: f.homeDir }).checkTool(bash, { command }, {
      channelId: "c",
      channelType: "cli",
      sessionKey: f.sessionKey,
      isOwner: true,
      workspaceRoot: f.projectDir,
      sandbox: boundary.spec,
      pathGrants: boundary.grants,
      requestPathApproval: approval,
    });
    return { verdict, asked: approval.mock.calls.length };
  }
  const commands = (target: string): string[] => [
    `echo x > ${target}`,
    `rm ${target}`,
    `mv ${target} ${repo}/out`,
    `cp ${repo}/in ${target}`,
  ];

  /** 부모 폴더 없음 → 파일만 없음 → 있음. */
  async function inEveryState(check: (label: string) => void | Promise<void>): Promise<void> {
    await check("부모 폴더 없음");
    for (const [listed] of markers) fs.mkdirSync(path.dirname(listed), { recursive: true });
    await check("파일 없음");
    for (const [listed] of markers) seed(listed);
    await check("있음");
  }

  it("PM-07 R-4 승인한 파일이 다른 철자로 생겨도 승인은 지금 철자로 살아 있다", () => {
    const [listed, other] = [path.join(repo, "note.md"), path.join(repo, "NOTE.md")];
    seed(listed);
    for (const scope of ["permanentGrants", "sessionGrants"] as const) {
      for (const mode of ["write", "read"] as const) {
        const logger = new InMemoryStructuredLogger();
        const recorded: readonly PathGrant[] = [{ path: other, mode }];
        const { spec, grants, notApplied } = f.boundary({ [scope]: recorded, logger });
        expect(notApplied, `${scope} ${mode}`).toEqual([]);
        expect(logger.snapshot().filter((e) => e.event === "path_grant.stale")).toHaveLength(0);
        expect(mode === "write" ? spec.writePaths : grants.readGrants).toContain(listed);
        expect(recorded).toEqual([{ path: other, mode }]);
      }
    }
  });

  it("PM-04 R-5 링크로 바뀐 승인은 여전히 stale 이고 대상을 열지 않는다", () => {
    const target = path.join(f.tmp, "elsewhere", "LINK.md");
    seed(target);
    const plain = path.join(f.tmp, "elsewhere", "secret.md");
    seed(plain);
    for (const [name, to] of [["link.md", target], ["other.md", plain]] as const) {
      const link = path.join(repo, name);
      fs.symlinkSync(to, link);
      for (const mode of ["write", "read"] as const) {
        const logger = new InMemoryStructuredLogger();
        const { spec, grants, notApplied } = f.boundary({ permanentGrants: [{ path: link, mode }], logger });
        expect(notApplied).toEqual([{ path: link, mode, reason: "stale" }]);
        expect(logger.snapshot().filter((e) => e.event === "path_grant.stale")).toHaveLength(1);
        expect(JSON.stringify([spec.writePaths, grants.readGrants, grants.foldedGrants]).toLowerCase()).not.toContain("elsewhere");
      }
    }
  });

  it("PM-09 R-6 볼륨이 확인되지 않으면 글자 크기만 달라도 stale 이고 다른 철자를 덮지 않는다", () => {
    const [listed, other] = [path.join(repo, "note.md"), path.join(repo, "NOTE.md")];
    seed(listed);
    const { notApplied } = f.boundary({ permanentGrants: [{ path: other, mode: "write" }], everyLetterCaseOpens: () => false });
    expect(notApplied).toEqual([{ path: other, mode: "write", reason: "stale" }]);
    const exact = f.boundary({ permanentGrants: [{ path: listed, mode: "write" }], everyLetterCaseOpens: () => false });
    expect(exact.spec.writePaths).toContain(listed);
    expect(exact.grants.foldedGrants).toEqual({ write: [], read: [] });
  });

  it("PM-06 R-7 봉인 안을 다른 철자로 적은 옛 승인은 적용되지 않는다", () => {
    const { spec, grants, notApplied } = f.boundary({ permanentGrants: [{ path: upperName(f.stateFile), mode: "write" }] });
    expect(notApplied).toHaveLength(1);
    expect(spec.writePaths.map(approvedPathKey)).not.toContain(approvedPathKey(f.stateFile));
    expect(grants.foldedGrants).toEqual({ write: [], read: [] });
  });

  it("PM-11 R-8 접힌 승인도 세션의 신뢰를 따른다", () => {
    const target = path.join(repo, "note.md");
    const keys = [approvedPathKey(target)];
    const of = (trust: InputTrust) => f.boundary({ trust, permanentGrants: [{ path: target, mode: "write" }] }).grants.foldedGrants;
    expect(of("live-owner")).toEqual({ write: keys, read: [] });
    expect(of("deferred-owner")).toEqual({ write: [], read: keys });
    expect(of("third-party")).toEqual({ write: [], read: [] });
  });

  it("PM-14 E-9 bypass 에서 파일 도구는 다른 철자의 지속성 경로를 바꾸기 전에 묻는다", async () => {
    await inEveryState((label) => {
      for (const [, other] of markers) {
        for (const [tool, input] of changes(other)) expect(fileVerdict(BYPASS, tool, input), `${label} ${tool} ${other}`).toBe("ask");
      }
      const holder = path.join(f.homeDir, ".local", "SHARE");
      for (const [tool, input] of [remove(holder), moveAway(holder)]) expect(fileVerdict(BYPASS, tool, input), `${label} ${tool} ${holder}`).toBe("ask");
      // 봉인 구역도 품은 폴더는 묻지 않고 거부한다 — 다른 철자도 같은 답이다.
      for (const [name, other] of [["Library", "LIBRARY"], [".config", ".CONFIG"]] as const) {
        const listedAnswer = fileVerdict(BYPASS, ...remove(path.join(f.homeDir, name)));
        expect(["ask", "deny"]).toContain(listedAnswer);
        expect(fileVerdict(BYPASS, ...remove(path.join(f.homeDir, other))), `${label} ${other}`).toBe(listedAnswer);
      }
      for (const [tool, input] of changes(path.join(repo, "PLAIN.txt"))) expect(fileVerdict(BYPASS, tool, input), `${label} ${tool}`).toBe("allow");
    });
  });

  it("PM-14 E-10 bypass 에서 셸 관문도 다른 철자의 지속성 경로를 묻는다", async () => {
    await inEveryState(async (label) => {
      for (const [, other] of markers) {
        for (const command of commands(other)) {
          const { verdict, asked } = await shellVerdict(BYPASS, command);
          expect({ verdict, asked: asked > 0 }, `${label} ${command}`).toEqual({ verdict: "deny", asked: true });
        }
      }
      for (const command of commands(path.join(repo, "PLAIN.txt"))) {
        expect((await shellVerdict(BYPASS, command)).asked, `${label} ${command}`).toBe(0);
      }
    });
  });

  it("PM-07 PM-08 E-11 한 철자로 승인한 파일은 다른 철자로도 묻지 않는다", async () => {
    await inEveryState(async (label) => {
      for (const [listed, other] of markers) {
        for (const approved of [listed, other]) {
          for (const scope of ["permanentGrants", "sessionGrants"] as const) {
            for (const bypassOn of [true, false]) {
              const options: Options = { bypassOn, [scope]: [{ path: approved, mode: "write" }] };
              for (const target of [listed, other]) {
                const where = `${label} ${scope} bypass=${bypassOn} 승인 ${approved} 대상 ${target}`;
                for (const [tool, input] of [write(target), remove(target)]) expect(fileVerdict(options, tool, input), `${where} ${tool}`).toBe("allow");
                for (const command of [`echo x > ${target}`, `rm ${target}`]) {
                  expect(await shellVerdict(options, command), `${where} ${command}`).toEqual({ verdict: "allow", asked: 0 });
                }
              }
            }
          }
        }
      }
    });
  });

  it("PM-08 PM-09 E-12 읽기 승인·다른 파일·한 번 승인은 다른 철자의 쓰기를 열지 않는다", async () => {
    await inEveryState((label) => {
      for (const [listed, other] of markers) {
        const sibling = path.join(path.dirname(listed), "sibling");
        for (const bypassOn of [true, false]) {
          for (const [tool, input] of [write(other), remove(other)]) {
            expect(fileVerdict({ bypassOn, permanentGrants: [{ path: listed, mode: "read" }] }, tool, input), `${label} 읽기 ${other}`).toBe("ask");
            expect(fileVerdict({ bypassOn, permanentGrants: [{ path: sibling, mode: "write" }] }, tool, input), `${label} 옆 ${other}`).toBe("ask");
            expect(fileVerdict({ bypassOn }, tool, input), `${label} 없음 ${other}`).toBe("ask");
          }
        }
      }
    });
  });

  it("PM-06 E-13 부모 폴더를 다른 철자로 승인해도 늘 거부하는 경로는 거부한다", async () => {
    const zoneDir = path.join(f.tmp, "outer", "zone");
    const docs = path.join(f.tmp, "app", "guide");
    const cache = path.join(zoneDir, "marker_db");
    for (const folder of [zoneDir, docs]) fs.mkdirSync(folder, { recursive: true });
    for (const bypassOn of [true, false]) {
      const options: Options = {
        bypassOn,
        tempZoneRoots: [zoneDir],
        developerCacheFile: cache,
        guideDir: docs,
        permanentGrants: [zoneDir, path.dirname(docs), f.homeDir].map((folder) => ({ path: upperName(folder), mode: "write" as const })),
      };
      const targets = [upperName(cache), path.join(upperName(docs), "a.md"), path.join(f.sharedDir, "user.md"), path.join(f.homeDir, ".SSH", "m"), upperName(f.stateFile)];
      for (const target of targets) {
        for (const [tool, input] of [write(target), remove(target)]) expect(fileVerdict(options, tool, input), `${tool} ${target}`).toBe("deny");
        expect(await shellVerdict(options, `echo x > ${target}`), target).toEqual({ verdict: "deny", asked: 0 });
      }
    }
  });
});
