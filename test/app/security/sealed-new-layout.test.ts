import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import { PathGrantStore } from "../../../src/app/security/path-grant-store.js";
import { resolvePathBoundary, type ResolvedPathBoundary } from "../../../src/app/security/sandbox-resolver.js";
import { PathBoundaryPolicy } from "../../../src/app/security/policies/path-boundary-policy.js";
import { DEFAULT_SANDBOX_CONFIG } from "../../../src/contracts/config/sandbox-config.js";
import type { InputTrust } from "../../../src/contracts/projects/context.js";
import type { RequestPathApproval } from "../../../src/contracts/security/approval.js";
import type { PolicyContext } from "../../../src/contracts/security/tool-policy.js";
import { declarePathsFor } from "../../../src/adapters/tools/path-declarations.js";
import { toAbsolute } from "../../../src/adapters/tools/fs/shared.js";
import { buildBwrapPlan, describeBwrapUnsupported } from "../../../src/core/security/bwrap-plan.js";
import { effectiveAccess } from "../../helpers/bwrap-effect.js";
import { dataLayout, type DataLayout } from "../../../src/core/config/data-layout.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { ProjectStore } from "../../../src/platform/projects/store.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { defineTool } from "../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../helpers/tool-security.js";

/**
 * 데이터 폴더를 `config/`·`state/`·`logs/`·`run/`으로 나눈 뒤에도 봉인이 그대로 성립하는가 (명세 PM-06·PM-03).
 *
 * 프로젝트 설정(`project.json`)을 이름으로 골라 막던 코드를 걷어냈으므로, 이제 그 파일을 지키는 것은
 * **위치**다. 판정은 전부 실물이다 — 실물 `ProjectStore`가 만든 프로젝트, 실물 resolver가 계산한 경계,
 * 파일 도구의 1선(`PathBoundaryPolicy`)과 bash의 1선(`BashPermissionGate`).
 */

let tmp: string;
let HOME: string;
let DATA: string;
let layout: DataLayout;
let store: ProjectStore;
let home: string;

const SESSION = "project:daily:cli";

function boundary(
  opts: { bypassOn?: boolean; grants?: PathGrantStore; trust?: InputTrust; tempZoneRoots?: string[] } = {},
): ResolvedPathBoundary {
  return resolvePathBoundary({
    config: DEFAULT_SANDBOX_CONFIG,
    homeDir: HOME,
    spongeDataDir: DATA,
    trust: opts.trust ?? "live-owner",
    ...(opts.tempZoneRoots ? { tempZoneRoots: opts.tempZoneRoots } : {}),
    gatewayPort: null,
    mcpPort: null,
    guideDir: null,
    bundledSkillsDir: null,
    bypassOn: opts.bypassOn ?? false,
    sessionKey: SESSION,
    projects: store,
    ...(opts.grants ? { sessionGrants: opts.grants.sessionGrants(normalizeStoreSessionKey(SESSION)) } : {}),
  });
}

/** 파일 도구 판정 — `allow` · `ask`(승인 요청) · `deny`. */
function fileVerdict(access: PathAccess, b: ResolvedPathBoundary = boundary()): string {
  const context: PolicyContext = {
    toolName: access.mode === "read" ? "read_file" : access.mode === "delete" ? "delete_file" : "write_file",
    channelId: "c",
    channelType: "cli",
    isOwner: true,
    paths: [access],
    sandbox: b.spec,
    pathGrants: b.grants,
  };
  return new PathBoundaryPolicy().decide(context).verdict;
}

async function bashVerdict(command: string, b: ResolvedPathBoundary = boundary()) {
  const approval = vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "once" }));
  const gate = new BashPermissionGate({ homeDir: HOME });
  const result = await gate.checkTool(defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY), { command }, {
    channelId: "c",
    channelType: "cli",
    sessionKey: SESSION,
    isOwner: true,
    workspaceRoot: home,
    sandbox: b.spec,
    pathGrants: b.grants,
    requestPathApproval: approval,
  });
  return { verdict: result.verdict, asked: approval.mock.calls.length };
}

type PathAccess = NonNullable<PolicyContext["paths"]>[number];

const write = (p: string): PathAccess => ({ path: p, mode: "write", content: "x" });
const read = (p: string): PathAccess => ({ path: p, mode: "read" });

beforeEach(() => {
  tmp = fs.realpathSync.native(makeTempDir("sponge-sealed-layout-"));
  HOME = path.join(tmp, "home", "u");
  DATA = path.join(HOME, ".sponge");
  layout = dataLayout(DATA);
  store = new ProjectStore({ dataDir: DATA });
  expect(store.createProject({ name: "daily", tone: "concise and natural." }).ok).toBe(true);
  expect(store.createProject({ name: "other", tone: "concise and natural." }).ok).toBe(true);
  home = store.projectDir("daily");
  // 봉인 대상이 실제로 있어야 realpath 판정이 실물과 같다.
  for (const file of [
    layout.configFile,
    layout.toolPolicyFile,
    path.join(layout.userHooksDir, "x.sh"),
    layout.gatewayLogFile,
    layout.gatewayPidFile,
    layout.projectState("daily").sessionStoreFile,
    path.join(layout.projectState("daily").transcriptsDir, "s1.jsonl"),
    path.join(layout.projectState("other").transcriptsDir, "s2.jsonl"),
    layout.projectState("daily").cronFile,
    path.join(layout.userSkillsDir, "x", "SKILL.md"),
  ]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "x", "utf-8");
  }
});
afterEach(() => cleanupDir(tmp));

describe("PM-06 봉인 구역 — 새 배치", () => {
  const sealedTargets = (): string[] => [
    layout.projectRegistryFile,
    layout.profilesFile,
    layout.projectState("daily").manifestFile,
    layout.projectState("daily").sessionStoreFile,
    path.join(layout.projectState("daily").transcriptsDir, "s1.jsonl"),
    layout.projectState("daily").cronFile,
    layout.projectState("other").manifestFile,
    path.join(layout.projectState("other").transcriptsDir, "s2.jsonl"),
    layout.configFile,
    layout.toolPolicyFile,
    path.join(layout.userHooksDir, "x.sh"),
    layout.gatewayLogFile,
    layout.gatewayPidFile,
  ];

  it("PM-06 시스템 작업 상태·이력 파일은 system_jobs_history 도구가 생긴 뒤에도 파일 도구로 읽을 수 없다 (T-174 D7)", () => {
    for (const target of [layout.systemJobRunsFile, layout.projectState("daily").systemJobRunsFile, layout.projectState("other").systemJobRunsFile]) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, "{}\n", "utf-8");
      expect(fileVerdict(read(target)), target).toBe("deny");
    }
  });

  it("PM-06 두 비밀 파일은 읽기·쓰기가 승인 요청 없이 거부된다 (T-2430)", async () => {
    for (const target of [layout.secretListFile, layout.secretValuesFile]) {
      fs.writeFileSync(target, "{}\n", "utf-8");
      expect([fileVerdict(read(target)), fileVerdict(write(target))], target).toEqual(["deny", "deny"]);
      for (const command of [`cat ${target}`, `echo x > ${target}`]) {
        expect(await bashVerdict(command), command).toEqual({ verdict: "deny", asked: 0 });
      }
    }
  });

  it("PM-06 state/·config/·logs/·run/ 아래 읽기는 승인 요청 없이 거부된다 (파일 도구)", () => {
    for (const target of sealedTargets()) expect(fileVerdict(read(target)), target).toBe("deny");
  });

  it("PM-06 state/·config/·logs/·run/ 아래 쓰기·삭제는 승인 요청 없이 거부된다 (파일 도구)", () => {
    for (const target of sealedTargets()) {
      expect(fileVerdict(write(target)), target).toBe("deny");
      expect(fileVerdict({ path: target, mode: "delete" }), target).toBe("deny");
    }
  });

  it("PM-06 bash로도 승인 요청 없이 거부된다 — 읽기와 리다이렉트 쓰기", async () => {
    for (const target of sealedTargets()) {
      for (const command of [`cat ${target}`, `echo x > ${target}`, `echo x >> ${target}`]) {
        expect(await bashVerdict(command), command).toEqual({ verdict: "deny", asked: 0 });
      }
    }
  });

  it("PM-06 경로를 숨겨도 봉인된다 — `..`·중복 구분자·집 안의 심링크", async () => {
    const hidden = [
      path.join(home, "..", "..", "state", "projects.json"),
      `${DATA}//state/projects/daily/project.json`,
      path.join(DATA, "state", "projects", "daily", ".", "project.json"),
    ];
    for (const target of hidden) {
      expect(fileVerdict(read(target)), target).toBe("deny");
      expect(fileVerdict(write(target)), target).toBe("deny");
    }
    // 심링크는 파일 도구가 경로를 선언할 때 푼다(`toAbsolute`) — 도구가 실제로 넘기는 값으로 판정한다.
    fs.symlinkSync(layout.stateDir, path.join(home, "peek"));
    fs.writeFileSync(layout.projectRegistryFile, "{}", "utf-8");
    const viaLink = toAbsolute(home, "peek/projects.json", HOME);
    expect(viaLink).toBe(layout.projectRegistryFile);
    expect(fileVerdict(read(viaLink))).toBe("deny");
    expect(fileVerdict(write(toAbsolute(home, "peek/projects/daily/project.json", HOME)))).toBe("deny");
    expect((await bashVerdict(`cat ${path.join(home, "..", "..", "state", "projects.json")}`)).verdict).toBe("deny");
  });

  it("PM-06 bypass로도 봉인 구역은 안 열린다", async () => {
    const b = boundary({ bypassOn: true });
    for (const target of sealedTargets()) {
      expect(fileVerdict(read(target), b), target).toBe("deny");
      expect(fileVerdict(write(target), b), target).toBe("deny");
    }
    expect(await bashVerdict(`echo x > ${layout.projectState("daily").manifestFile}`, b)).toEqual({ verdict: "deny", asked: 0 });
  });

  it("PM-06 승인 기록이 있어도 봉인 구역은 안 열린다 — 세션 승인·영구 승인 모두", () => {
    const grants = new PathGrantStore({ notApplied: () => [], manifests: store, logger: new InMemoryStructuredLogger() });
    grants.add(normalizeStoreSessionKey(SESSION), [{ path: layout.stateDir, mode: "write" }], "session", "cli");
    grants.add(normalizeStoreSessionKey(SESSION), [{ path: layout.configDir, mode: "write" }], "persistent", "cli");
    const b = boundary({ grants });
    for (const target of sealedTargets()) {
      expect(fileVerdict(read(target), b), target).toBe("deny");
      expect(fileVerdict(write(target), b), target).toBe("deny");
    }
    // 커널 경계에도 올라가지 않는다 — 쓰기 허용 목록이 봉인 구역을 품지 않는다.
    expect(b.spec.writePaths.some((p) => p === layout.stateDir || p === layout.configDir || p === DATA)).toBe(false);
  });

  it("PM-06 예외 — skills/ 는 읽기만 허용된다", () => {
    const skill = path.join(layout.userSkillsDir, "x", "SKILL.md");
    expect(fileVerdict(read(skill))).toBe("allow");
    expect(fileVerdict(write(skill))).toBe("deny");
  });

  it("PM-06 현재 프로젝트 폴더는 계속 열려 있다 — 봉인이 과하게 넓어지지 않는다", async () => {
    expect(fileVerdict(read(path.join(home, "memory.md")))).toBe("allow");
    expect(fileVerdict(write(path.join(home, "notes.md")))).toBe("allow");
    // 이름만 비슷한 집 안 경로는 막히지 않는다.
    expect(fileVerdict(write(path.join(home, "state", "x.json")))).toBe("allow");
    expect(fileVerdict(write(path.join(home, "config", "x.json")))).toBe("allow");
    expect(await bashVerdict(`echo x > ${path.join(home, "notes.md")}`)).toEqual({ verdict: "allow", asked: 0 });
  });

  it("PM-10 다른 프로젝트의 폴더는 여전히 닿지 않는다", () => {
    expect(fileVerdict(read(path.join(store.projectDir("other"), "memory.md")))).toBe("deny");
    expect(fileVerdict(write(path.join(store.projectDir("other"), "memory.md")))).toBe("deny");
  });
});

describe.each([
  { what: "T-2366 claude 가 읽을 파일의 폴더", key: "cliFilesDir", names: ["sponge-mcp-a.json", "sponge-sp-b.txt"] },
  { what: "T-2367 리눅스 셸 격리가 읽을 파일의 폴더", key: "sandboxFilesDir", names: ["sponge-bwrap-a/seccomp.bpf", "sponge-bwrap-b/x"] },
] as const)("PM-35 PM-06 $what — 임시 구역이 열려 있어도 닫혀 있다", ({ key, names }) => {
  let dir: string;
  let zone: string;
  let files: string[];
  beforeEach(() => {
    dir = layout[key];
    zone = path.join(tmp, "zone");
    files = names.map((name) => path.join(dir, name));
    for (const file of [...files, path.join(zone, "evil")]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "x", "utf-8");
    }
  });
  const expectClosed = (b: ResolvedPathBoundary): void => {
    for (const file of files) {
      expect(fileVerdict(read(file), b), file).toBe("deny");
      expect(fileVerdict(write(file), b), file).toBe("deny");
      expect(fileVerdict({ path: file, mode: "delete" }, b), file).toBe("deny");
    }
    const { writePaths, denyWritePaths } = b.spec;
    const covers = (outer: string, inner: string): boolean => inner === outer || inner.startsWith(`${outer}${path.sep}`);
    expect(writePaths.filter((p) => covers(p, dir) || covers(dir, p))).toEqual([]);
    expect(denyWritePaths.some((p) => covers(p, dir))).toBe(true);
  };

  it("B2·B4 파일 도구의 읽기·쓰기·삭제가 어느 신뢰에서도, bypass 로도 거부된다", () => {
    const tempZoneRoots = [zone];
    // 구역이 실제로 켜져 있어야 뜻이 있다.
    expect(fileVerdict(write(path.join(zone, "evil")), boundary({ tempZoneRoots }))).toBe("allow");
    for (const trust of ["live-owner", "deferred-owner", "third-party"] as const) expectClosed(boundary({ trust, tempZoneRoots }));
    expectClosed(boundary({ bypassOn: true, tempZoneRoots }));
  });

  it("B4 영구 쓰기 승인이 기록돼 있어도 열리지 않는다", () => {
    const grants = new PathGrantStore({ notApplied: () => [], manifests: store, logger: new InMemoryStructuredLogger() });
    grants.add(normalizeStoreSessionKey(SESSION), [{ path: dir, mode: "write" }], "persistent", "cli");
    expectClosed(boundary({ grants, tempZoneRoots: [zone] }));
  });

  it("B3 bash 의 읽기·쓰기·삭제·이동이 묻지 않고 거부된다 — 폴더째 옮기기 포함", async () => {
    const b = boundary({ tempZoneRoots: [zone] });
    for (const file of files) {
      for (const command of [
        `cat ${file}`, `echo x > ${file}`, `rm ${file}`, `mv ${file} ${zone}/x`,
        `mv ${dir} ${zone}/d`, `cp ${zone}/evil ${file}`,
      ]) {
        expect(await bashVerdict(command, b), command).toEqual({ verdict: "deny", asked: 0 });
      }
    }
  });

  it("B5 임시 구역의 링크를 거쳐도 거부된다", () => {
    const b = boundary({ tempZoneRoots: [zone] });
    fs.symlinkSync(dir, path.join(zone, "link"));
    const via = toAbsolute(home, path.join(zone, "link", names[0]), HOME);
    expect(fileVerdict(read(via), b)).toBe("deny");
    expect(fileVerdict(write(via), b)).toBe("deny");
  });
});

describe("PM-35 T-2367 리눅스 마운트 계획", () => {
  it.each(["live-owner", "deferred-owner", "third-party"] as const)("P4 %s 셸에는 보조 폴더가 있는 자리의 이름도 나오지 않는다", (trust) => {
    const auxDir = path.join(layout.sandboxFilesDir, "sponge-bwrap-x");
    fs.mkdirSync(auxDir, { recursive: true });
    const planned = buildBwrapPlan(boundary({ trust }).spec, {
      arch: "x64",
      auxDir,
      pathKind: (p) => (fs.existsSync(p) ? (fs.statSync(p).isDirectory() ? "dir" : "file") : "missing"),
      listDir: (dir) =>
        fs.readdirSync(dir, { withFileTypes: true }).map((entry) => ({ name: entry.name, kind: entry.isDirectory() ? "dir" : "file" })),
    });
    if (!planned.ok) throw new Error(describeBwrapUnsupported(planned.error));
    expect(planned.plan.args.filter((arg) => arg.includes(layout.sandboxFilesDir))).toEqual([]);
    expect(effectiveAccess(planned.plan.args, path.join(auxDir, "seccomp.bpf"))).toEqual({ read: false, write: false });
  });
});

describe("PM-03 에이전트는 승인 기록을 직접 만들거나 고칠 수 없다 — 새 배치", () => {
  it("PM-03 프로젝트 설정에 승인 항목을 써 넣을 수 없다 — 자기 프로젝트도 다른 프로젝트도, 파일 도구도 bash도", async () => {
    for (const project of ["daily", "other"]) {
      const manifest = layout.projectState(project).manifestFile;
      const before = fs.readFileSync(manifest, "utf-8");
      expect(fileVerdict(write(manifest))).toBe("deny");
      expect(fileVerdict({ path: manifest, mode: "delete" })).toBe("deny");
      for (const command of [`echo '{"grants":[]}' > ${manifest}`, `cp /tmp/evil.json ${manifest}`, `rm ${manifest}`]) {
        expect(await bashVerdict(command), command).toEqual({ verdict: "deny", asked: 0 });
      }
      expect(fs.readFileSync(manifest, "utf-8")).toBe(before);
    }
  });

  it("PM-03 봉인과 별개로 쓰기 거부 목록이 config/·state/ 를 폴더째 덮는다 — 봉인 규칙이 바뀌어도 남는다", () => {
    const { denyWritePaths } = boundary().spec;
    expect(denyWritePaths).toEqual(expect.arrayContaining([layout.configDir, layout.stateDir]));
  });

  it("K7-1 프로젝트 폴더 안의 project.json은 묻지 않고 쓸 수 있다 — sponge가 읽지 않는 평범한 파일이다 (PM-02)", async () => {
    const inHome = path.join(home, "project.json");
    expect(fileVerdict(write(inHome))).toBe("allow");
    expect(fileVerdict(write(path.join(home, "packages", "a", "project.json")))).toBe("allow");
    for (const command of [`echo '{}' > ${inHome}`, `cp ${path.join(home, "todo.md")} ${inHome}`, `rm ${inHome}`]) {
      expect(await bashVerdict(command), command).toEqual({ verdict: "allow", asked: 0 });
    }
    // 그 파일은 프로젝트 설정이 아니다 — 써도 sponge가 읽는 값은 바뀌지 않는다.
    fs.writeFileSync(inHome, JSON.stringify({ agent: { toolProfile: "full" }, grants: [{ path: "/", mode: "write" }] }));
    const loaded = store.loadManifest("daily");
    expect(loaded.ok && (loaded.value.grants ?? [])).toEqual([]);
  });
});

describe("PM-06 삭제된 프로젝트의 보관 폴더", () => {
  it("PM-06 보관 폴더는 승인·bypass 로도 읽기·쓰기가 열리지 않는다", async () => {
    // news 를 만들어 지우고(보관), 같은 이름으로 다시 만든다 — 요청 세션은 daily 와 다시 만든 news 둘.
    const stamped = new ProjectStore({ dataDir: DATA, now: () => new Date("2026-10-13T03:04:05Z") });
    expect(stamped.createProject({ name: "news", tone: "concise and natural." }).ok).toBe(true);
    const oldTranscript = path.join(layout.projectState("news").transcriptsDir, "old.jsonl");
    fs.mkdirSync(path.dirname(oldTranscript), { recursive: true });
    fs.writeFileSync(oldTranscript, "old conversation", "utf-8");
    const deleted = stamped.deleteProject("news");
    expect(deleted.ok).toBe(true);
    expect(stamped.createProject({ name: "news", tone: "concise and natural." }).ok).toBe(true);
    const archive = layout.projectArchive("news", "20261013-030405");
    const targets = [path.join(archive.homeDir, "memory.md"), path.join(archive.stateDir, "sessions", "old.jsonl"), archive.dir];
    for (const target of targets) expect(fs.existsSync(target), target).toBe(true);

    for (const sessionKey of ["project:daily:cli", "project:news:cli"]) {
      const grants = (scope: "session" | "persistent"): PathGrantStore => {
        const store2 = new PathGrantStore({ notApplied: () => [], manifests: stamped, logger: new InMemoryStructuredLogger() });
        store2.add(normalizeStoreSessionKey(sessionKey), [{ path: archive.dir, mode: "write" }], scope, "cli");
        store2.add(normalizeStoreSessionKey(sessionKey), [{ path: layout.archiveDir, mode: "write" }], scope, "cli");
        return store2;
      };
      const boundaryFor = (opts: { bypassOn?: boolean; grants?: PathGrantStore }): ResolvedPathBoundary =>
        resolvePathBoundary({
          config: DEFAULT_SANDBOX_CONFIG,
          homeDir: HOME,
          spongeDataDir: DATA,
          trust: "live-owner",
          gatewayPort: null,
          mcpPort: null,
          guideDir: null,
          bundledSkillsDir: null,
          bypassOn: opts.bypassOn ?? false,
          sessionKey,
          projects: stamped,
          ...(opts.grants ? { sessionGrants: opts.grants.sessionGrants(normalizeStoreSessionKey(sessionKey)) } : {}),
        });
      const conditions: Array<[string, ResolvedPathBoundary]> = [
        ["승인 없음", boundaryFor({})],
        ["세션 승인", boundaryFor({ grants: grants("session") })],
        ["영구 승인", boundaryFor({ grants: grants("persistent") })],
        ["bypass", boundaryFor({ bypassOn: true })],
      ];
      for (const [label, b] of conditions) {
        for (const target of targets) {
          const where = `${sessionKey} · ${label} · ${target}`;
          expect(fileVerdict(read(target), b), where).toBe("deny");
          expect(fileVerdict(write(target), b), where).toBe("deny");
          expect(await bashVerdict(`cat ${target}`, b), where).toEqual({ verdict: "deny", asked: 0 });
          expect(await bashVerdict(`echo x > ${target}`, b), where).toEqual({ verdict: "deny", asked: 0 });
        }
        // 커널 경계에도 올라가지 않는다 — 다시 여는 읽기 경로·쓰기 허용 경로가 보관 폴더를 품지 않는다.
        const covers = (p: string): boolean => archive.dir === p || archive.dir.startsWith(p + path.sep);
        expect(b.spec.writePaths.some(covers), `${sessionKey} · ${label} · writePaths`).toBe(false);
        expect(b.spec.allowReadPaths.some(covers), `${sessionKey} · ${label} · allowReadPaths`).toBe(false);
      }
    }
  });
});

describe("PM-06 전체 경로 패턴 (T-2056) — `glob`·`grep` 이 새 길이 되지 않는다", () => {
  const verdicts = (pattern: string, b: ResolvedPathBoundary = boundary()): string[] =>
    (["glob", "grep"] as const).map((toolName) => {
      const input = toolName === "glob" ? { pattern } : { pattern: "x", glob: pattern };
      const paths = declarePathsFor(toolName, input, { workingDir: home });
      return new PathBoundaryPolicy().decide({
        toolName,
        channelId: "c",
        channelType: "cli",
        isOwner: true,
        paths,
        sandbox: b.spec,
        pathGrants: b.grants,
      }).verdict;
    });

  const sealedPatterns = (): string[] => [
    `${layout.stateDir}/**`,
    `${layout.configDir}/**/*.json`,
    layout.configFile,
    `${layout.projectState("other").transcriptsDir}/*.jsonl`,
  ];

  it("PM-06 GA-20·21 봉인 구역을 가리키는 전체 경로 패턴은 승인 요청 없이 거부된다", () => {
    for (const pattern of sealedPatterns()) expect(verdicts(pattern), pattern).toEqual(["deny", "deny"]);
  });

  it("PM-06 GA-22 `..`·집 안의 링크로 숨겨도 거부된다", () => {
    expect(verdicts(`${home}/../../state/**`)).toEqual(["deny", "deny"]);
    fs.symlinkSync(layout.stateDir, path.join(home, "peek"));
    expect(verdicts(`${home}/peek/**`)).toEqual(["deny", "deny"]);
  });

  it("PM-10 GA-23 다른 프로젝트 폴더는 거부, 자기 프로젝트 폴더는 허용", () => {
    expect(verdicts(`${store.projectDir("other")}/**`)).toEqual(["deny", "deny"]);
    expect(verdicts(`${home}/**`)).toEqual(["allow", "allow"]);
  });

  it("PM-06 GA-24 bypass 여도 거부된다", () => {
    const b = boundary({ bypassOn: true });
    for (const pattern of sealedPatterns()) expect(verdicts(pattern, b), pattern).toEqual(["deny", "deny"]);
  });
});
