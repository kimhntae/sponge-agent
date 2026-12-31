import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  resolvePathBoundary,
  type SandboxProjectSource,
} from "../../../src/app/security/sandbox-resolver.js";
import { DEFAULT_SANDBOX_CONFIG } from "../../../src/contracts/config/sandbox-config.js";
import type { ProjectManifest } from "../../../src/contracts/projects/manifest.js";
import { makeTempDir, cleanupDir } from "../../helpers/temp-dir.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { ProjectStore } from "../../../src/platform/projects/store.js";
import { TRUST_CLAMP_RULES } from "../../../src/app/security/tool-capability-tables.js";
import { decidePathTier } from "../../../src/core/security/path-tier.js";
import { foldPathName } from "../../../src/core/security/folded-path.js";
import { NARROWEST_TRUST, type InputTrust } from "../../../src/contracts/projects/context.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../helpers/shared-zone-fixture.js";
import { realPrompts } from "../../helpers/prompt-templates.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";

function manifest(name: string): ProjectManifest {
  return {
    name,
    createdAt: "2026-01-01",
    templateVersion: 1,
    agent: {} as ProjectManifest["agent"],
  };
}

/**
 * `resolvePathBoundary`는 2026-08-22부터 반환 직전 `normalizeSandboxSpec`(realpath 정규화)을
 * 거친다(declare-paths-realpath 수정 — `PathBoundaryPolicy`가 `context.paths`와 비교하는
 * 양쪽을 일관되게 만들기 위함). 그래서 이 파일의 픽스처는 **실제로 존재하는** 임시
 * 디렉토리 아래에 둔다 — 심볼릭 경로가 아닌 순수 문자열(`/home/u`처럼)을 쓰면 호스트마다
 * 결과가 달라진다(macOS는 없는 조상을 시스템 루트까지 거슬러 올라가며 `/System/Volumes/Data`
 * 류의 접두어를 붙일 수 있고, 그 붙는 지점도 automount 설정에 따라 호스트마다 다르다 —
 * 직접 겪은 사례). 임시 루트 자신은 반드시 존재하므로, 그 밑의 하위 경로는 어떤
 * 호스트에서도 "임시 루트의 realpath + 상대경로"로 정확히 계산할 수 있다
 * (`fs-tools.test.ts`가 이미 쓰는 관례와 동일).
 */
let tmp: string;
let HOME: string;
let DATA: string;

beforeEach(() => {
  tmp = makeTempDir("sponge-sandbox-resolver-");
  HOME = path.join(tmp, "home", "u");
  DATA = path.join(HOME, ".sponge");
});

afterEach(() => cleanupDir(tmp));

/** `p`가 `tmp` 밑의 경로일 때 realpath 정규화 후 기대값. */
function rp(p: string): string {
  return path.join(fs.realpathSync.native(tmp), path.relative(tmp, p));
}

function makeProjects(names: readonly string[]): SandboxProjectSource {
  return {
    projectDir: (name) => path.join(DATA, "projects", name),
    loadManifest: (name) =>
      names.includes(name) ? { ok: true, value: manifest(name) } : { ok: false, reason: "missing" },
  };
}

/**
 * 기본 픽스처. `trust`는 `live-owner` — 기존 케이스 전부가 carve-out 없는 상태를
 * 기대하기 때문이다(2026-09-18 축 추가 시에도 기대값을 고치지 않기 위한 선택).
 * carve-out 자체는 아래 별도 describe가 본다.
 */
function base() {
  return {
    config: DEFAULT_SANDBOX_CONFIG,
    homeDir: HOME,
    spongeDataDir: DATA,
    trust: "live-owner" as const,
    gatewayPort: null,
    mcpPort: null,
    guideDir: null,
    bundledSkillsDir: null,
    bypassOn: false,
  };
}

describe("resolvePathBoundary — 셸이 연결하지 못하는 포트 (T-2361)", () => {
  type Ports = Pick<Parameters<typeof resolvePathBoundary>[0], "gatewayPort" | "mcpPort" | "browserControlPorts">;
  const portsOf = (ports: Ports, session: { sessionKey: string; trust: "live-owner" | "deferred-owner" }) =>
    resolvePathBoundary({ ...base(), ...ports, ...session, projects: makeProjects(["daily"]) }).spec.denyOutboundPorts;
  const OWNER = { sessionKey: "project:daily:tg", trust: "live-owner" } as const;

  it.each([OWNER, { sessionKey: "project:daily:cron:job", trust: "deferred-owner" } as const])(
    "PM-14 MCP 포트가 Gateway 다음, 조종 포트 앞에 든다 — $trust",
    (session) => {
      expect(portsOf({ gatewayPort: 4317, mcpPort: 4318, browserControlPorts: [51001, 51002] }, session)).toEqual([4317, 4318, 51001, 51002]);
    },
  );

  it("조종 포트를 주지 않으면 Gateway 와 MCP 둘이다", () => {
    expect(portsOf({ gatewayPort: 4317, mcpPort: 4318 }, OWNER)).toEqual([4317, 4318]);
  });

  it("null 은 목록에 남지 않는다", () => {
    expect(portsOf({ gatewayPort: 4317, mcpPort: null, browserControlPorts: [51001] }, OWNER)).toEqual([4317, 51001]);
    expect(portsOf({ gatewayPort: null, mcpPort: null }, OWNER)).toEqual([]);
  });
});

describe("resolvePathBoundary — 쓰기 경계", () => {
  // 집은 프로젝트 디렉토리 하나다(project-fs-boundary D-A1).
  it("프로젝트 디렉토리와 자기 공유 폴더만 허용한다", () => {
    const spec = resolvePathBoundary({
      ...base(),
      sessionKey: "project:daily:tg",
      projects: makeProjects(["daily"]),
    }).spec;
    expect(spec.writePaths).toEqual([rp(path.join(DATA, "projects", "daily")), rp(path.join(DATA, "shared", "daily"))]);
  });

  it("매니페스트를 못 읽어도 프로젝트 디렉토리는 유지한다", () => {
    const spec = resolvePathBoundary({
      ...base(),
      sessionKey: "project:ghost:cli",
      projects: makeProjects([]),
    }).spec;
    expect(spec.writePaths).toEqual([rp(path.join(DATA, "projects", "ghost")), rp(path.join(DATA, "shared", "ghost"))]);
  });

  it("D-B12 폐지된 allowedPaths는 설정에 있어도 경계에 들어가지 않는다 (D-B12)", () => {
    // 타입에서 사라진 키 — 구 설정 객체가 흘러들어온 상황을 흉내 낸다.
    const legacy = { ...DEFAULT_SANDBOX_CONFIG, allowedPaths: { read: [], write: [path.join(tmp, "extra")] } };
    const spec = resolvePathBoundary({
      ...base(),
      config: legacy,
      sessionKey: "project:alpha:cli",
      projects: makeProjects(["alpha"]),
    }).spec;
    expect(spec.writePaths).toEqual([rp(path.join(DATA, "projects", "alpha")), rp(path.join(DATA, "shared", "alpha"))]);
  });
});

/** 데이터 디렉토리 봉인 (project-fs-boundary D-A3). */
describe("resolvePathBoundary — 데이터 디렉토리 봉인", () => {
  it("T-A22 dataDir 전체를 읽기 거부하고 현재 프로젝트·공용 구역(과 그 안의 skills)만 재허용한다", () => {
    const spec = resolvePathBoundary({
      ...base(),
      sessionKey: "project:alpha:cli",
      projects: makeProjects(["alpha", "beta"]),
    }).spec;
    expect(spec.denyReadPaths).toContain(rp(DATA));
    expect(spec.allowReadPaths).toEqual([
      rp(path.join(DATA, "projects", "alpha")),
      rp(path.join(DATA, "shared")),
      rp(path.join(DATA, "shared", "skills")),
    ]);
    // 개별 항목은 봉인에 흡수됐다 — 타 프로젝트·설정을 따로 적지 않는다.
    expect(spec.denyReadPaths).not.toContain(rp(path.join(DATA, "projects", "beta")));
  });

  it("사용자 denyRead는 그대로 거부 목록에 더해진다", () => {
    const notes = path.join(tmp, "private", "notes");
    const spec = resolvePathBoundary({
      ...base(),
      config: { ...DEFAULT_SANDBOX_CONFIG, denyRead: [notes] },
      sessionKey: "project:alpha:cli",
      projects: makeProjects(["alpha"]),
    }).spec;
    expect(spec.denyReadPaths).toContain(rp(notes));
  });
});

/** grant 합류 (project-fs-boundary Phase B D-B2·D-B5). */
describe("resolvePathBoundary — grant", () => {
  function projectsWithGrants(grants: ProjectManifest["grants"]): SandboxProjectSource {
    return {
      projectDir: (name) => path.join(DATA, "projects", name),
      loadManifest: (name) => ({ ok: true, value: { ...manifest(name), ...(name === "alpha" ? { grants } : {}) } }),
    };
  }
  const grantRecord = (p: string, mode: "read" | "write") => ({
    path: fs.realpathSync.native(path.dirname(p)) + path.sep + path.basename(p),
    mode,
    grantedAt: "2026-09-24T00:00:00.000Z",
    via: "cli",
  });

  it("T-B19 영구 쓰기 grant는 live-owner 세션의 writePaths에 들어간다", () => {
    const out = path.join(tmp, "outside");
    fs.mkdirSync(out, { recursive: true });
    const { spec, grants } = resolvePathBoundary({
      ...base(),
      sessionKey: "project:alpha:cli",
      projects: projectsWithGrants([grantRecord(out, "write")]),
    });
    expect(spec.writePaths).toContain(rp(out));
    expect(grants.readGrants).toEqual([]);
    expect(grants.degraded).toBe(false);
  });

  it("T-B31 비-owner 세션에서 쓰기 grant는 읽기로 강등된다 (OQ-1, D-B11-2)", () => {
    const out = path.join(tmp, "outside");
    fs.mkdirSync(out, { recursive: true });
    const { spec, grants } = resolvePathBoundary({
      ...base(),
      trust: "deferred-owner",
      sessionKey: "project:alpha:cli",
      projects: projectsWithGrants([grantRecord(out, "write")]),
    });
    expect(spec.writePaths).not.toContain(rp(out));
    expect(grants.readGrants).toContain(rp(out));
  });

  it("T-B30 다른 프로젝트의 grant는 적용되지 않는다 (PM-09)", () => {
    const out = path.join(tmp, "outside");
    fs.mkdirSync(out, { recursive: true });
    const { spec, grants } = resolvePathBoundary({
      ...base(),
      sessionKey: "project:beta:cli",
      projects: projectsWithGrants([grantRecord(out, "write")]),
    });
    expect(spec.writePaths).not.toContain(rp(out));
    expect(grants.readGrants).toEqual([]);
  });

  it("T-B19 봉인을 품거나 봉인 안인 쓰기 grant는 버리고 경고한다 — 로그에 경로 없음 (D-B2)", () => {
    fs.mkdirSync(path.join(DATA, "projects", "beta"), { recursive: true });
    const logger = new InMemoryStructuredLogger();
    const { spec } = resolvePathBoundary({
      ...base(),
      logger,
      sessionKey: "project:alpha:cli",
      projects: projectsWithGrants([grantRecord(HOME, "write"), grantRecord(path.join(DATA, "projects", "beta"), "write")]),
    });
    expect(spec.writePaths).toEqual([rp(path.join(DATA, "projects", "alpha")), rp(path.join(DATA, "shared", "alpha"))]);
    const dropped = logger.snapshot().filter((e) => e.event === "sandbox.write_root_dropped");
    expect(dropped).toHaveLength(2);
    expect(JSON.stringify(dropped)).not.toContain(tmp);
  });

  it("T-B25 세션 grant가 합류한다", () => {
    const out = path.join(tmp, "outside");
    fs.mkdirSync(out, { recursive: true });
    const { grants } = resolvePathBoundary({
      ...base(),
      sessionKey: "project:alpha:cli",
      projects: projectsWithGrants([]),
      sessionGrants: [{ path: rp(out), mode: "read" }],
    });
    expect(grants.readGrants).toEqual([rp(out)]);
  });

  it("T-B33 realpath가 바뀐 grant는 적용하지 않는다 (OQ-2)", () => {
    const real = path.join(tmp, "real");
    const link = path.join(tmp, "link");
    fs.mkdirSync(real, { recursive: true });
    fs.symlinkSync(real, link);
    const logger = new InMemoryStructuredLogger();
    const { spec } = resolvePathBoundary({
      ...base(),
      logger,
      sessionKey: "project:alpha:cli",
      // 기록 시점 문자열이 지금의 realpath와 다르다(= 심링크가 끼어들었다).
      projects: projectsWithGrants([{ ...grantRecord(real, "write"), path: path.join(fs.realpathSync.native(tmp), "link") }]),
    });
    expect(spec.writePaths).not.toContain(rp(real));
    expect(logger.snapshot().some((e) => e.event === "path_grant.stale")).toBe(true);
  });

  it("T-B23 매니페스트를 못 읽으면 degraded", () => {
    const { grants } = resolvePathBoundary({
      ...base(),
      sessionKey: "project:ghost:cli",
      projects: makeProjects([]),
    });
    expect(grants.degraded).toBe(true);
  });

  /** 실제 `ProjectStore` 위에서 `project.json` 의 내용만 바꿔 경계를 계산한다. */
  function resolveWithManifest(prepare: (manifestFile: string) => void) {
    const store = new ProjectStore({ dataDir: DATA });
    const file = store.manifestPath("alpha");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    prepare(file);
    return resolvePathBoundary({ ...base(), sessionKey: "project:alpha:cli", projects: store });
  }

  it.each([
    ["JSON 파싱 실패", "{not json"],
    ["검증 실패", "{}"],
  ])("project.json 의 %s 는 던지지 않고 degraded", (_label, body) => {
    const { grants } = resolveWithManifest((file) => fs.writeFileSync(file, body, "utf-8"));
    expect(grants.degraded).toBe(true);
  });

  it("project.json 읽기 IO 오류(EISDIR)는 degraded 가 아니라 던진다", () => {
    expect(() => resolveWithManifest((file) => fs.mkdirSync(file))).toThrow(/EISDIR/);
  });
});

describe("resolvePathBoundary — 읽기 경계", () => {
  it("자격증명과 에이전트 자체 시크릿을 거부한다", () => {
    const spec = resolvePathBoundary({
      ...base(),
      sessionKey: "project:alpha:cli",
      projects: makeProjects(["alpha"]),
    }).spec;
    expect(spec.denyReadPaths).toContain(rp(path.join(HOME, ".ssh")));
    expect(spec.denyReadPaths).toContain(rp(path.join(HOME, ".claude.json")));
  });

  it("설정의 추가 거부 경로를 병합한다", () => {
    const notes = path.join(tmp, "private", "notes");
    const spec = resolvePathBoundary({
      ...base(),
      config: { ...DEFAULT_SANDBOX_CONFIG, denyRead: [notes] },
      sessionKey: "project:alpha:cli",
      projects: makeProjects(["alpha"]),
    }).spec;
    expect(spec.denyReadPaths).toContain(rp(notes));
  });
});

/** protected set(설정 폴더·상태 폴더) — 가드레일 자기 수정 방어 G1. 훅은 설정 폴더 아래에서만 불러온다. */
describe("resolvePathBoundary — protected set은 denyWritePaths에 무조건 들어간다", () => {
  /** 프로젝트 설정(`project.json`)의 위치 — 프로젝트 폴더가 아니라 상태 폴더 아래다(명세 WM-02). */
  const manifestOf = (name: string) => rp(path.join(DATA, "state", "projects", name, "project.json"));
  const globals = () => [rp(path.join(DATA, "config")), rp(path.join(DATA, "state"))];
  const covered = (spec: { denyWritePaths: readonly string[] }, target: string): boolean =>
    spec.denyWritePaths.some((deny) => target === deny || target.startsWith(deny + path.sep));

  it("R-5 live-owner(개인층 carve-out 없음)에서도 설정·상태 폴더가 포함된다", () => {
    const spec = resolvePathBoundary({
      ...base(),
      sessionKey: "project:alpha:cli",
      projects: makeProjects(["alpha"]),
    }).spec;
    expect(spec.denyWritePaths).toEqual(expect.arrayContaining(globals()));
    expect(covered(spec, manifestOf("alpha"))).toBe(true);
  });

  it("R-5 deferred-owner — 개인층 carve-out과 공존한다", () => {
    const spec = resolvePathBoundary({
      ...base(),
      trust: "deferred-owner",
      sessionKey: "project:alpha:cron:job",
      projects: makeProjects(["alpha"]),
    }).spec;
    expect(spec.denyWritePaths).toEqual(expect.arrayContaining(globals()));
    expect(covered(spec, manifestOf("alpha"))).toBe(true);
    expect(spec.denyWritePaths).toContain(rp(path.join(DATA, "projects", "alpha", "memory.md")));
  });

  it("오염 문자열(undefined·null)이 섞이지 않는다", () => {
    const spec = resolvePathBoundary({
      ...base(),
      sessionKey: "project:daily:tg",
      projects: makeProjects(["daily"]),
    }).spec;
    expect(spec.denyWritePaths.some((p) => p.includes("undefined") || p.includes("null"))).toBe(false);
  });

  it("WM-02 S-5 프로젝트 설정은 프로젝트 폴더 밖이다 — 프로젝트 폴더 안에 파일 단위 carve-out이 없다", () => {
    const spec = resolvePathBoundary({
      ...base(),
      sessionKey: "project:alpha:cli",
      projects: makeProjects(["alpha"]),
    }).spec;
    const projectDir = spec.writePaths[0] ?? "";
    expect(manifestOf("alpha").startsWith(projectDir + path.sep)).toBe(false);
    expect(spec.denyWritePaths).not.toContain(projectDir);
    // 프로젝트 폴더에 `project.json`이라는 이름의 파일이 있어도 그것은 sponge가 읽지 않는 평범한 파일이다.
    expect(covered(spec, path.join(projectDir, "project.json"))).toBe(false);
  });

  it("PM-03 U-4 다른 프로젝트의 설정도 쓰기 거부에 덮인다 — 봉인 규칙과 독립", () => {
    const spec = resolvePathBoundary({
      ...base(),
      sessionKey: "project:alpha:cli",
      projects: makeProjects(["alpha", "beta", "gamma"]),
    }).spec;
    for (const name of ["alpha", "beta", "gamma"]) expect(covered(spec, manifestOf(name))).toBe(true);
    // 이름만 비슷한 경로는 덮이지 않는다 — 접두사 일치가 폴더 경계를 지킨다.
    expect(covered(spec, rp(path.join(DATA, "state-backup", "x")))).toBe(false);
    expect(covered(spec, rp(path.join(DATA, "projects", "alpha", "state", "x")))).toBe(false);
  });

  it("H-3 데이터 폴더 밖의 hooks 폴더는 쓰기 금지 목록에 없다 — 게이트웨이를 켠 자리의 hooks/ 는 불러오지 않는다", () => {
    for (const trust of ["live-owner", "deferred-owner"] as const) {
      const spec = resolvePathBoundary({
        ...base(),
        trust,
        sessionKey: trust === "live-owner" ? "project:alpha:cli" : "project:alpha:cron:job",
        projects: makeProjects(["alpha"]),
      }).spec;
      const outsideHooks = spec.denyWritePaths.filter(
        (deny) => path.basename(deny) === "hooks" && !deny.startsWith(rp(DATA) + path.sep),
      );
      expect(outsideHooks).toEqual([]);
      expect(spec.denyWritePaths).toEqual(expect.arrayContaining(globals()));
    }
  });
});

/**
 * T-1272 — 훅 이름 점검(`core/security/protected-paths.ts`)은 `cd` 뒤 상대 경로(`cd <집>/config && echo x > hooks/a.sh`)를
 * 글자로 풀지 않고 커널에 맡긴다. 그 전제 — 설정 폴더 쓰기 거부가 신뢰·bypass·승인과 무관하다 — 를 조합 전부로 고정한다.
 * 하나라도 빠지면 보안 결함이다(기대값을 고치지 않는다).
 */
describe("T-1272 설정 폴더는 신뢰·bypass·승인 조합 전부에서 denyWritePaths 에 있다", () => {
  const configDir = () => rp(path.join(DATA, "config"));
  const covered = (spec: { denyWritePaths: readonly string[] }, target: string): boolean =>
    spec.denyWritePaths.some((deny) => target === deny || target.startsWith(deny + path.sep));
  const writeRecord = (p: string) => ({ path: rp(p), mode: "write" as const, grantedAt: "2026-11-13T00:00:00.000Z", via: "cli" });

  type GrantCase = "none" | "data-write" | "config-write" | "session-config-write";
  const GRANT_CASES: readonly GrantCase[] = ["none", "data-write", "config-write", "session-config-write"];
  const TRUSTS = Object.keys(TRUST_CLAMP_RULES) as InputTrust[];

  function resolveWith(trust: InputTrust, bypassOn: boolean, grantCase: GrantCase) {
    fs.mkdirSync(path.join(DATA, "config", "hooks"), { recursive: true });
    const grants =
      grantCase === "data-write"
        ? [writeRecord(DATA)]
        : grantCase === "config-write"
          ? [writeRecord(path.join(DATA, "config"))]
          : [];
    return resolvePathBoundary({
      ...base(),
      trust,
      bypassOn,
      sessionKey: "project:alpha:cli",
      projects: {
        projectDir: (name) => path.join(DATA, "projects", name),
        loadManifest: (name) => ({ ok: true, value: { ...manifest(name), grants } }),
      },
      ...(grantCase === "session-config-write"
        ? { sessionGrants: [{ path: configDir(), mode: "write" as const }] }
        : {}),
    });
  }

  const combos = TRUSTS.flatMap((trust) =>
    [false, true].flatMap((bypassOn) => GRANT_CASES.map((grantCase) => [trust, bypassOn, grantCase] as const)),
  );

  it("신뢰 축 값은 세 가지 이상이다 — 조합이 비지 않는다", () => {
    expect(TRUSTS).toEqual(expect.arrayContaining(["live-owner", "deferred-owner", "third-party"]));
  });

  it.each(combos)("trust=%s bypass=%s grant=%s → 설정 폴더와 훅 폴더가 쓰기 거부에 덮인다", (trust, bypassOn, grantCase) => {
    const { spec, grants } = resolveWith(trust, bypassOn, grantCase);
    const hookFile = path.join(configDir(), "hooks", "a.sh");
    expect(spec.denyWritePaths).toContain(configDir());
    expect(covered(spec, hookFile)).toBe(true);
    expect(decidePathTier({ path: hookFile, mode: "write" }, spec, grants).tier).toBe("hard");
    // T-1753 CR-R1: the critical path roots ride on every combination as well.
    expect([...spec.denyUnlinkRoots].sort()).toEqual(["/", rp(HOME)].sort());
  });

  it("T-1753 CR-R1 핵심 경로 뿌리는 모든 신뢰·bypass 에서 실리고 bypass 의 broadWrite 에는 없다", () => {
    for (const trust of TRUSTS) {
      for (const bypassOn of [false, true]) {
        const { spec } = resolveWith(trust, bypassOn, "none");
        expect([...spec.denyUnlinkRoots].sort(), `${trust} bypass=${bypassOn}`).toEqual(["/", rp(HOME)].sort());
        if (spec.broadWrite !== null) expect(Object.keys(spec.broadWrite)).not.toContain("denyUnlinkRoots");
      }
    }
    expect(resolveWith("live-owner", true, "none").spec.broadWrite).not.toBeNull();
  });

  it("신뢰 등급이 가장 좁은 값(NARROWEST_TRUST)이어도 덮인다", () => {
    const { spec } = resolveWith(NARROWEST_TRUST.trust, false, "none");
    expect(spec.denyWritePaths).toContain(configDir());
  });
});

/**
 * 명세 PM-17 — 제3자 입력 세션은 밖을 승인 대상으로 삼지 않고, 기록된 grant도 적용하지 않는다.
 * 신뢰 축 값은 `TRUST_CLAMP_RULES`(= `Record<InputTrust, …>`)에서 가져온다 — 목록을 여기 복제하지 않는다.
 */
describe("resolvePathBoundary — PM-17 제3자 입력 세션", () => {
  function projectsWithGrants(grants: ProjectManifest["grants"]): SandboxProjectSource {
    return {
      projectDir: (name) => path.join(DATA, "projects", name),
      loadManifest: (name) => ({ ok: true, value: { ...manifest(name), grants } }),
    };
  }
  const record = (p: string, mode: "read" | "write") => ({
    path: fs.realpathSync.native(path.dirname(p)) + path.sep + path.basename(p),
    mode,
    grantedAt: "2026-09-24T00:00:00.000Z",
    via: "cli",
  });
  /** 밖 폴더 4개 — 영구·세션 × 읽기·쓰기 grant를 각각 다른 경로에 기록한다. */
  function fixture() {
    const dirs = {
      persistentRead: path.join(tmp, "out-pr"),
      persistentWrite: path.join(tmp, "out-pw"),
      sessionRead: path.join(tmp, "out-sr"),
      sessionWrite: path.join(tmp, "out-sw"),
    };
    for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
    return {
      dirs,
      projects: projectsWithGrants([record(dirs.persistentRead, "read"), record(dirs.persistentWrite, "write")]),
      sessionGrants: [
        { path: rp(dirs.sessionRead), mode: "read" as const },
        { path: rp(dirs.sessionWrite), mode: "write" as const },
      ],
    };
  }
  const resolveFor = (trust: InputTrust) => {
    const f = fixture();
    const resolved = resolvePathBoundary({
      ...base(),
      trust,
      sessionKey: "project:alpha:cli",
      projects: f.projects,
      sessionGrants: f.sessionGrants,
    });
    return { ...resolved, dirs: f.dirs };
  };
  const tier = (r: ReturnType<typeof resolveFor>, mode: "read" | "write", dir: string) =>
    decidePathTier({ path: path.join(rp(dir), "file.txt"), mode }, r.spec, r.grants);

  it("PM-17 제3자는 기록된 grant 전부 무시 — 영구·세션 × 읽기·쓰기 4종이 밖 hard(third-party-outside)", () => {
    const r = resolveFor("third-party");
    expect(r.grants.outsideAskable).toBe(false);
    expect(r.grants.readGrants).toEqual([]);
    for (const dir of Object.values(r.dirs)) {
      expect(tier(r, "read", dir)).toEqual({ tier: "hard", rule: "third-party-outside" });
      expect(tier(r, "write", dir)).toEqual({ tier: "hard", rule: "third-party-outside" });
    }
  });

  it("PM-17 신뢰 축 전수 — third-party만 grant를 무시하고 밖을 묻지 않는다", () => {
    for (const trust of Object.keys(TRUST_CLAMP_RULES) as InputTrust[]) {
      const r = resolveFor(trust);
      const isThirdParty = trust === "third-party";
      expect(r.grants.outsideAskable, trust).toBe(!isThirdParty);
      // 읽기 grant 경로: 제3자만 hard, 그 외는 grant로 free.
      expect(tier(r, "read", r.dirs.persistentRead), trust).toEqual(
        isThirdParty ? { tier: "hard", rule: "third-party-outside" } : { tier: "free", rule: "grant" },
      );
    }
  });

  it("PM-17 신뢰 미설정(NARROWEST_TRUST)은 third-party와 같다 — fail-closed", () => {
    const r = resolveFor(NARROWEST_TRUST.trust);
    expect(r.grants.outsideAskable).toBe(false);
    expect(tier(r, "read", r.dirs.persistentRead)).toEqual({ tier: "hard", rule: "third-party-outside" });
  });

  it("PM-17 live-owner는 기록된 grant를 적용한다 — 쓰기 grant는 쓰기로, 미기록 밖은 ask", () => {
    const r = resolveFor("live-owner");
    expect(tier(r, "write", r.dirs.persistentWrite)).toEqual({ tier: "free", rule: "grant" });
    expect(tier(r, "write", r.dirs.sessionWrite)).toEqual({ tier: "free", rule: "grant" });
    expect(tier(r, "read", r.dirs.persistentRead)).toEqual({ tier: "free", rule: "grant" });
    const unrecorded = path.join(tmp, "out-none");
    fs.mkdirSync(unrecorded, { recursive: true });
    expect(tier(r, "read", unrecorded)).toEqual({ tier: "ask", rule: "outside" });
  });

  it("PM-11 deferred-owner는 읽기 grant 적용 · 쓰기 grant는 쓰기로 적용되지 않고 읽기로 강등 (현행 유지)", () => {
    const r = resolveFor("deferred-owner");
    expect(r.grants.outsideAskable).toBe(true);
    expect(tier(r, "read", r.dirs.persistentRead)).toEqual({ tier: "free", rule: "grant" });
    // 쓰기 grant 경로: 읽기는 되지만(강등) 쓰기는 여전히 묻기 등급 — 크론은 승인 표면이 없어 거부된다.
    expect(tier(r, "read", r.dirs.persistentWrite)).toEqual({ tier: "free", rule: "grant" });
    expect(tier(r, "write", r.dirs.persistentWrite)).toEqual({ tier: "ask", rule: "outside" });
  });

  it("PM-06 사용자 스킬 읽기(공유 읽기 구역)는 제3자에게도 free — 밖 hard가 아니다", () => {
    const skills = path.join(DATA, "shared", "skills");
    fs.mkdirSync(skills, { recursive: true });
    const r = resolvePathBoundary({
      ...base(),
      trust: "third-party",
      sessionKey: "project:alpha:cli",
      projects: projectsWithGrants([]),
    });
    expect(decidePathTier({ path: path.join(rp(skills), "s", "SKILL.md"), mode: "read" }, r.spec, r.grants)).toEqual(
      { tier: "free", rule: "shared-read" },
    );
  });

  it.each([undefined, "", "owner", "__proto__", "toString"])(
    "T-1838 EQ-7 형식 밖 신뢰 %s 는 third-party 와 같게 판정된다 — grant 무시·밖 hard·묻지 않음",
    (bogus) => {
      const r = resolveFor(bogus as unknown as InputTrust);
      const third = resolveFor("third-party");
      expect(r.grants.outsideAskable).toBe(third.grants.outsideAskable);
      expect(r.grants.readGrants).toEqual(third.grants.readGrants);
      for (const key of Object.keys(r.dirs) as (keyof typeof r.dirs)[]) {
        for (const mode of ["read", "write"] as const) {
          expect(tier(r, mode, r.dirs[key]), `${key} ${mode}`).toEqual(tier(third, mode, third.dirs[key]));
        }
      }
      const unrecorded = path.join(tmp, "out-none");
      fs.mkdirSync(unrecorded, { recursive: true });
      expect(tier(r, "read", unrecorded)).toEqual(tier(third, "read", unrecorded));
      const skills = path.join(DATA, "shared", "skills");
      fs.mkdirSync(skills, { recursive: true });
      const skill = { path: path.join(rp(skills), "s", "SKILL.md"), mode: "read" as const };
      expect(decidePathTier(skill, r.spec, r.grants)).toEqual(decidePathTier(skill, third.spec, third.grants));
    },
  );
});

/**
 * 가이드 폴더(명세 PM-21) — 해석기의 결과를 `decidePathTier`에 그대로 넣어 판정까지 본다.
 * `G`는 집 밖(설치 위치)의 실재하는 폴더다. 세션 셋 = live-owner · deferred-owner · third-party.
 */
describe("가이드 폴더 — 읽기 전용 경로 (PM-21)", () => {
  const TRUSTS: readonly InputTrust[] = ["live-owner", "deferred-owner", "third-party"];
  const READ_DENIED = { tier: "hard", rule: "read-denied" } as const;
  const SHARED_READ = { tier: "free", rule: "shared-read" } as const;
  const CARVED_OUT = { tier: "hard", rule: "write-carved-out" } as const;
  const ASK = { tier: "ask", rule: "outside" } as const;

  let root: string;
  let G: string;
  beforeEach(() => {
    root = path.join(tmp, "install");
    G = path.join(root, "docs");
    fs.mkdirSync(G, { recursive: true });
    fs.writeFileSync(path.join(G, "01-installation.md"), "# 설치\n");
    fs.writeFileSync(path.join(G, "03-gateway.md"), "# 게이트웨이\n");
    fs.mkdirSync(path.join(DATA, "projects", "alpha"), { recursive: true });
  });

  type Options = {
    trust?: InputTrust;
    guideDir?: string | null;
    bypassOn?: boolean;
    grants?: ProjectManifest["grants"];
    sessionGrants?: Array<{ path: string; mode: "read" | "write" }>;
    denyRead?: string[];
  };
  function resolve(options: Options = {}) {
    return resolvePathBoundary({
      ...base(),
      trust: options.trust ?? "live-owner",
      guideDir: options.guideDir === undefined ? G : options.guideDir,
      bundledSkillsDir: null,
      bypassOn: options.bypassOn ?? false,
      config: { ...DEFAULT_SANDBOX_CONFIG, denyRead: options.denyRead ?? [] },
      sessionKey: "project:alpha:cli",
      projects: {
        projectDir: (name) => path.join(DATA, "projects", name),
        loadManifest: (name) => ({ ok: true, value: { ...manifest(name), grants: options.grants ?? [] } }),
      },
      ...(options.sessionGrants ? { sessionGrants: options.sessionGrants } : {}),
    });
  }
  const tier = (r: ReturnType<typeof resolve>, mode: "read" | "write" | "delete", target: string) =>
    decidePathTier({ path: target, mode }, r.spec, r.grants);
  const grant = (p: string, mode: "read" | "write") => ({
    path: rp(p),
    mode,
    grantedAt: "2026-10-11T00:00:00.000Z",
    via: "cli" as const,
  });
  const doc = () => path.join(rp(G), "03-gateway.md");

  it("PM-21 S1 소유자 1:1 — 가이드 읽기는 묻지 않고 허용된다", () => {
    const r = resolve({ trust: "live-owner" });
    expect(tier(r, "read", doc())).toEqual(SHARED_READ);
    expect(r.spec.allowReadPaths).toContain(rp(G));
  });

  it("PM-21 S2 예약 실행 — 같은 읽기가 같은 판정이다", () => {
    expect(tier(resolve({ trust: "deferred-owner" }), "read", doc())).toEqual(SHARED_READ);
  });

  it("PM-21 PM-17 S3 제3자 입력 세션 — 가이드 읽기는 free도 ask도 아니고, allowReadPaths에 없다", () => {
    const r = resolve({ trust: "third-party" });
    expect(r.spec.allowReadPaths).not.toContain(rp(G));
    expect(tier(r, "read", doc())).toEqual({ tier: "hard", rule: "third-party-outside" });
  });

  it("PM-17 S4 제3자 입력 세션 — 가이드를 덮는 읽기 grant(세션·영구)가 있어도 같다", () => {
    for (const options of [{ grants: [grant(G, "read")] }, { sessionGrants: [{ path: rp(G), mode: "read" as const }] }]) {
      const r = resolve({ trust: "third-party", ...options });
      expect(r.spec.allowReadPaths).not.toContain(rp(G));
      expect(tier(r, "read", doc()).tier).toBe("hard");
    }
  });

  it("PM-21 S5 소유자 1:1 — 가이드의 파일 고치기·새 파일·폴더 자체 쓰기는 승인 없이 거부된다", () => {
    const r = resolve({ trust: "live-owner" });
    expect(tier(r, "write", doc())).toEqual(CARVED_OUT);
    expect(tier(r, "write", path.join(rp(G), "new.md"))).toEqual(CARVED_OUT);
    expect(tier(r, "write", rp(G))).toEqual(CARVED_OUT);
    expect(tier(r, "delete", doc())).toEqual(CARVED_OUT);
  });

  it("PM-21 PM-14 S6 bypass 세션에서도 가이드 쓰기는 열리지 않는다", () => {
    const r = resolve({ trust: "live-owner", bypassOn: true });
    expect(r.grants.bypass).not.toBeNull();
    expect(tier(r, "write", doc())).toEqual(CARVED_OUT);
    expect(tier(r, "write", path.join(rp(G), "new.md"))).toEqual(CARVED_OUT);
    expect(tier(r, "write", rp(G))).toEqual(CARVED_OUT);
    expect(tier(r, "delete", doc())).toEqual(CARVED_OUT);
  });

  it("PM-21 S7 가이드 안·가이드의 부모를 덮는 쓰기 grant가 있어도 쓰기는 거부된다", () => {
    const inside = resolve({ grants: [grant(G, "write")] });
    expect(inside.spec.writePaths).not.toContain(rp(G));
    expect(tier(inside, "write", doc())).toEqual(CARVED_OUT);

    const parent = resolve({ grants: [grant(root, "write")] });
    expect(parent.spec.writePaths).toContain(rp(root));
    expect(tier(parent, "write", doc())).toEqual(CARVED_OUT);
    // 부모 grant는 가이드 밖에는 그대로 듣는다.
    expect(tier(parent, "write", path.join(rp(root), "README.md"))).toEqual({ tier: "free", rule: "grant" });
  });

  it("PM-21 S8 세 세션 모두 denyWritePaths에 가이드가 있고 쓰기가 hard다", () => {
    for (const trust of TRUSTS) {
      const r = resolve({ trust });
      expect(r.spec.denyWritePaths, trust).toContain(rp(G));
      expect(tier(r, "write", doc()), trust).toEqual(CARVED_OUT);
    }
  });

  it("PM-05 S9 가이드가 아닌 밖 경로는 여전히 묻는다 — 형제 폴더·설치 루트·이름 앞부분만 같은 폴더", () => {
    // 가이드(`docs/`)의 형제 `dev/`(저장소 전용 문서), 설치 루트, 이름 앞부분만 같은 `docs-old/`.
    for (const relative of ["dev/spec", "docs-old"]) fs.mkdirSync(path.join(root, relative), { recursive: true });
    const r = resolve({ trust: "live-owner" });
    const without = resolve({ trust: "live-owner", guideDir: null });
    for (const relative of ["dev/spec/x.md", "README.md", "docs-old/x.md"]) {
      const target = path.join(rp(root), relative);
      expect(tier(r, "read", target), relative).toEqual(ASK);
      expect(tier(r, "write", target), relative).toEqual(ASK);
      expect(tier(r, "read", target)).toEqual(tier(without, "read", target));
    }
  });

  it("S10 guideDir를 심링크 경유 철자로 줘도 스펙은 realpath 철자로 같다", () => {
    const link = path.join(tmp, "install-link");
    fs.symlinkSync(root, link);
    const viaLink = resolve({ guideDir: path.join(link, "docs") });
    const viaReal = resolve({ guideDir: rp(G) });
    expect(viaLink.spec.allowReadPaths).toEqual(viaReal.spec.allowReadPaths);
    expect(viaLink.spec.denyWritePaths).toEqual(viaReal.spec.denyWritePaths);
    expect(viaLink.spec.allowReadPaths).toContain(rp(G));
    expect(viaLink.spec.denyWritePaths).toContain(rp(G));
    expect(JSON.stringify(viaLink.spec)).not.toContain("install-link");
    expect(tier(viaLink, "read", doc())).toEqual(SHARED_READ);
    expect(tier(viaLink, "write", doc())).toEqual(CARVED_OUT);
  });

  it("PM-21 S11 loadGuide가 준 dir·블록의 index 경로 — 소유자는 free, 제3자는 free가 아니다", async () => {
    const { loadGuide } = await import("../../../src/platform/projects/guide-loader.js");
    // The guide keeps one folder per language; the block points at the chosen language folder's index file.
    fs.mkdirSync(path.join(G, "ko"), { recursive: true });
    fs.writeFileSync(path.join(G, "ko", "01-installation.md"), "# 설치\n");
    fs.writeFileSync(path.join(G, "ko", "README.md"), "# 가이드\n\n## Contents\n\n| 문서 | 내용 |\n|---|---|\n| [01-installation.md](01-installation.md) | 설치 |\n");
    const guide = loadGuide(root, new InMemoryStructuredLogger(), realPrompts().guideUsage.body);
    expect(guide).toBeDefined();
    const found = [...(guide?.toc ?? "").matchAll(/<index>(.*?)<\/index>/g)].map((match) => match[1] ?? "");
    expect(found).toHaveLength(1);
    const owner = resolve({ trust: "live-owner", guideDir: guide?.dir ?? null });
    const third = resolve({ trust: "third-party", guideDir: guide?.dir ?? null });
    for (const location of found) {
      expect(tier(owner, "read", location), location).toEqual(SHARED_READ);
      expect(tier(third, "read", location).tier, location).not.toBe("free");
    }
  });

  it("T-003 guideDir 가 docs 루트이면 모든 언어 폴더와 라우터가 읽기 허용·쓰기 거부다", () => {
    for (const relative of ["ko/01-installation.md", "en/01-installation.md", "README.md"]) {
      fs.mkdirSync(path.dirname(path.join(G, relative)), { recursive: true });
      fs.writeFileSync(path.join(G, relative), "# 문서\n");
      const target = path.join(rp(G), relative);
      const r = resolve({ trust: "live-owner" });
      expect(tier(r, "read", target), relative).toEqual(SHARED_READ);
      expect(tier(r, "write", target), relative).toEqual(CARVED_OUT);
    }
  });

  it("PM-06 S12 가이드가 있어도 봉인 구역의 판정은 그대로다", () => {
    fs.mkdirSync(path.join(DATA, "projects", "beta"), { recursive: true });
    fs.mkdirSync(path.join(DATA, "state"), { recursive: true });
    const sealed = [path.join(rp(DATA), "projects", "beta", "memory.md"), path.join(rp(DATA), "state", "sessions.json")];
    for (const trust of TRUSTS) {
      const withGuide = resolve({ trust });
      const without = resolve({ trust, guideDir: null });
      for (const target of sealed) {
        for (const mode of ["read", "write"] as const) {
          expect(tier(withGuide, mode, target), `${trust} ${mode} ${target}`).toEqual(tier(without, mode, target));
          expect(tier(withGuide, mode, target).tier).toBe("hard");
        }
      }
    }
  });

  it("S13 guideDir가 null이면 두 목록에 가이드가 없다 — 가이드 항목 말고는 같은 스펙이다", () => {
    for (const trust of TRUSTS) {
      const without = resolve({ trust, guideDir: null });
      const withGuide = resolve({ trust });
      expect(without.spec.allowReadPaths, trust).not.toContain(rp(G));
      expect(without.spec.denyWritePaths, trust).not.toContain(rp(G));
      expect(withGuide.spec.allowReadPaths.filter((p) => p !== rp(G))).toEqual(without.spec.allowReadPaths);
      expect(withGuide.spec.denyWritePaths.filter((p) => p !== rp(G))).toEqual(without.spec.denyWritePaths);
      expect(withGuide.spec.writePaths).toEqual(without.spec.writePaths);
      expect(withGuide.spec.denyReadPaths).toEqual(without.spec.denyReadPaths);
    }
  });

  it("S14 집 안 읽기·쓰기는 변화 없다", () => {
    const r = resolve({ trust: "live-owner" });
    const inHome = path.join(rp(DATA), "projects", "alpha", "work", "a.md");
    expect(tier(r, "read", inHome)).toEqual({ tier: "free", rule: "home" });
    expect(tier(r, "write", inHome)).toEqual({ tier: "free", rule: "home" });
  });

  /** 가이드가 읽기 거부 영역 안에 놓인 세 경우 — 설계 §3 A1 "봉인이 가이드를 이긴다". */
  const sealedGuides = (): Array<{ label: string; guideDir: string; denyRead: string[] }> => {
    const underData = path.join(DATA, "guide");
    fs.mkdirSync(underData, { recursive: true });
    fs.writeFileSync(path.join(underData, "03-gateway.md"), "# 게이트웨이\n");
    return [
      { label: "ⓐ 데이터 폴더(봉인) 아래", guideDir: underData, denyRead: [] },
      { label: "ⓑ denyRead가 가이드의 부모", guideDir: G, denyRead: [root] },
      { label: "ⓒ denyRead가 가이드 자체", guideDir: G, denyRead: [G] },
    ];
  };

  it("PM-06 PM-21 S15 읽기 거부 영역 안의 가이드는 다시 열리지 않는다 — bypass·읽기 grant가 있어도", () => {
    for (const variant of sealedGuides()) {
      const target = path.join(rp(variant.guideDir), "03-gateway.md");
      const cases: Options[] = [
        { trust: "live-owner" },
        { trust: "deferred-owner" },
        { trust: "live-owner", bypassOn: true },
        { trust: "live-owner", grants: [grant(variant.guideDir, "read")] },
      ];
      for (const options of cases) {
        const r = resolve({ ...options, guideDir: variant.guideDir, denyRead: variant.denyRead });
        const label = `${variant.label} ${JSON.stringify(options.trust)} bypass=${String(options.bypassOn ?? false)}`;
        expect(r.spec.allowReadPaths, label).not.toContain(rp(variant.guideDir));
        expect(tier(r, "read", target), label).toEqual(READ_DENIED);
      }
    }
  });

  it("PM-21 S16 읽기 거부 영역 안의 가이드도 쓰기 거부 목록에는 있다 — 세 세션 + bypass", () => {
    for (const variant of sealedGuides()) {
      const target = path.join(rp(variant.guideDir), "03-gateway.md");
      const cases: Options[] = [...TRUSTS.map((trust) => ({ trust })), { trust: "live-owner", bypassOn: true }];
      for (const options of cases) {
        const r = resolve({ ...options, guideDir: variant.guideDir, denyRead: variant.denyRead });
        expect(r.spec.denyWritePaths, variant.label).toContain(rp(variant.guideDir));
        expect(tier(r, "write", target), variant.label).toEqual(CARVED_OUT);
      }
    }
  });

  it("PM-17 PM-06 S17 읽기 거부 영역 안의 가이드 — 제3자 입력 세션도 read-denied다", () => {
    for (const variant of sealedGuides()) {
      const r = resolve({ trust: "third-party", guideDir: variant.guideDir, denyRead: variant.denyRead });
      expect(r.spec.allowReadPaths, variant.label).not.toContain(rp(variant.guideDir));
      expect(tier(r, "read", path.join(rp(variant.guideDir), "03-gateway.md")), variant.label).toEqual(READ_DENIED);
    }
  });
});

/**
 * 번들 스킬 폴더(명세 PM-22) — 가이드 묶음과 같은 방식으로 해석기의 결과를 `decidePathTier`에 넣어 판정까지 본다.
 * `B`는 집 밖(설치 위치)의 실재하는 폴더다. 가이드와 갈리는 점은 하나 — 제3자 입력 세션에서도 읽힌다.
 */
describe("번들 스킬 폴더 — 읽기 전용 경로 (PM-22)", () => {
  const TRUSTS: readonly InputTrust[] = ["live-owner", "deferred-owner", "third-party"];
  const READ_DENIED = { tier: "hard", rule: "read-denied" } as const;
  const SHARED_READ = { tier: "free", rule: "shared-read" } as const;
  const CARVED_OUT = { tier: "hard", rule: "write-carved-out" } as const;
  const ASK = { tier: "ask", rule: "outside" } as const;
  const THIRD_PARTY_OUTSIDE = { tier: "hard", rule: "third-party-outside" } as const;

  let root: string;
  let B: string;
  let G: string;
  const seedSkill = (dir: string): void => {
    fs.mkdirSync(path.join(dir, "web-access", "scripts"), { recursive: true });
    fs.writeFileSync(path.join(dir, "web-access", "SKILL.md"), "---\nname: web-access\n---\n지침\n");
    fs.writeFileSync(path.join(dir, "web-access", "scripts", "x.sh"), "echo x\n");
  };
  beforeEach(() => {
    root = path.join(tmp, "install");
    B = path.join(root, "skills");
    G = path.join(root, "docs");
    seedSkill(B);
    fs.mkdirSync(G, { recursive: true });
    fs.writeFileSync(path.join(G, "03-gateway.md"), "# 게이트웨이\n");
    fs.mkdirSync(path.join(DATA, "projects", "alpha"), { recursive: true });
  });

  type Options = {
    trust?: InputTrust;
    bundledSkillsDir?: string | null;
    guideDir?: string | null;
    bypassOn?: boolean;
    grants?: ProjectManifest["grants"];
    sessionGrants?: Array<{ path: string; mode: "read" | "write" }>;
    denyRead?: string[];
  };
  function resolve(options: Options = {}) {
    return resolvePathBoundary({
      ...base(),
      trust: options.trust ?? "live-owner",
      guideDir: options.guideDir ?? null,
      bundledSkillsDir: options.bundledSkillsDir === undefined ? B : options.bundledSkillsDir,
      bypassOn: options.bypassOn ?? false,
      config: { ...DEFAULT_SANDBOX_CONFIG, denyRead: options.denyRead ?? [] },
      sessionKey: "project:alpha:cli",
      projects: {
        projectDir: (name) => path.join(DATA, "projects", name),
        loadManifest: (name) => ({ ok: true, value: { ...manifest(name), grants: options.grants ?? [] } }),
      },
      ...(options.sessionGrants ? { sessionGrants: options.sessionGrants } : {}),
    });
  }
  const tier = (r: ReturnType<typeof resolve>, mode: "read" | "write" | "delete", target: string) =>
    decidePathTier({ path: target, mode }, r.spec, r.grants);
  const grant = (p: string, mode: "read" | "write") => ({
    path: rp(p),
    mode,
    grantedAt: "2026-10-13T00:00:00.000Z",
    via: "cli" as const,
  });
  const skillMd = (dir = B) => path.join(rp(dir), "web-access", "SKILL.md");
  const companion = (dir = B) => path.join(rp(dir), "web-access", "scripts", "x.sh");
  /** 번들 폴더가 아닌 설치 위치의 경로 넷 — 형제 폴더·부모의 파일·이름 앞부분만 같은 폴더·부모 폴더 자체. */
  const neighbors = (): string[] => {
    for (const relative of ["src", "skills-extra"]) fs.mkdirSync(path.join(root, relative), { recursive: true });
    return [
      path.join(rp(root), "src", "a.ts"),
      path.join(rp(root), "package.json"),
      path.join(rp(root), "skills-extra", "a.md"),
      rp(root),
    ];
  };

  it("PM-22 S1 세 세션 모두 — 지침 파일과 딸린 파일 읽기는 묻지 않고 허용된다", () => {
    for (const trust of TRUSTS) {
      const r = resolve({ trust });
      expect(tier(r, "read", skillMd()), trust).toEqual(SHARED_READ);
      expect(tier(r, "read", companion()), trust).toEqual(SHARED_READ);
      expect(r.spec.allowReadPaths.filter((p) => p === rp(B)), trust).toEqual([rp(B)]);
    }
  });

  it("PM-22 PM-17 S2 밖을 묻지 않는 세션(제3자·신뢰 미설정)에서도 번들 읽기는 닫히지 않는다", () => {
    for (const trust of ["third-party", NARROWEST_TRUST.trust] as const) {
      const r = resolve({ trust });
      expect(r.grants.outsideAskable, trust).toBe(false);
      expect(tier(r, "read", skillMd()), trust).toEqual(SHARED_READ);
    }
  });

  it("PM-22 PM-05 S3 소유자 세션 — 번들 폴더가 아닌 설치 위치의 경로는 여전히 묻는다", () => {
    const r = resolve({ trust: "live-owner" });
    for (const target of neighbors()) expect(tier(r, "read", target), target).toEqual(ASK);
  });

  it("PM-22 PM-17 S4 제3자 입력 세션 — 같은 경로들은 묻지 않고 거부된다", () => {
    const r = resolve({ trust: "third-party" });
    for (const target of neighbors()) expect(tier(r, "read", target), target).toEqual(THIRD_PARTY_OUTSIDE);
  });

  it("PM-22 S5 세 세션 모두 — 고치기·지우기·새 파일·폴더 자체 삭제는 승인 없이 거부된다", () => {
    for (const trust of TRUSTS) {
      const r = resolve({ trust });
      expect(r.spec.denyWritePaths, trust).toContain(rp(B));
      expect(tier(r, "write", skillMd()), trust).toEqual(CARVED_OUT);
      expect(tier(r, "delete", skillMd()), trust).toEqual(CARVED_OUT);
      expect(tier(r, "write", path.join(rp(B), "new-skill", "SKILL.md")), trust).toEqual(CARVED_OUT);
      expect(tier(r, "delete", rp(B)), trust).toEqual(CARVED_OUT);
    }
  });

  it("PM-22 PM-14 S6 bypass 세션에서도 번들 스킬 쓰기는 열리지 않는다", () => {
    const r = resolve({ trust: "live-owner", bypassOn: true });
    expect(r.grants.bypass).not.toBeNull();
    expect(tier(r, "write", skillMd())).toEqual(CARVED_OUT);
    expect(tier(r, "delete", skillMd())).toEqual(CARVED_OUT);
    expect(tier(r, "write", path.join(rp(B), "new-skill", "SKILL.md"))).toEqual(CARVED_OUT);
    expect(tier(r, "delete", rp(B))).toEqual(CARVED_OUT);
  });

  it("PM-22 S7 번들 폴더·그 부모·그 안을 덮는 쓰기 grant가 있어도 쓰기는 거부된다 — 거부는 폴더 밖으로 번지지 않는다", () => {
    const self = resolve({ grants: [grant(B, "write")] });
    expect(self.spec.writePaths).not.toContain(rp(B));
    expect(tier(self, "write", skillMd())).toEqual(CARVED_OUT);

    const parent = resolve({ grants: [grant(root, "write")] });
    expect(parent.spec.writePaths).toContain(rp(root));
    expect(tier(parent, "write", skillMd())).toEqual(CARVED_OUT);
    expect(tier(parent, "delete", skillMd())).toEqual(CARVED_OUT);
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    expect(tier(parent, "write", path.join(rp(root), "src", "a.ts"))).toEqual({ tier: "free", rule: "grant" });

    const inside = path.join(rp(B), "web-access");
    const session = resolve({ sessionGrants: [{ path: inside, mode: "write" }] });
    expect(session.spec.writePaths).not.toContain(inside);
    expect(tier(session, "write", skillMd())).toEqual(CARVED_OUT);
  });

  /** 번들 폴더가 읽기 거부 영역 안에 놓인 네 경우 — 봉인·자격증명·설정 denyRead(부모·자체). */
  const sealedBundles = (): Array<{ label: string; dir: string; denyRead: string[] }> => {
    const underData = path.join(DATA, "bundled");
    const underCredentials = path.join(HOME, ".ssh", "skills");
    seedSkill(underData);
    seedSkill(underCredentials);
    return [
      { label: "① 데이터 폴더(봉인) 아래", dir: underData, denyRead: [] },
      { label: "② 자격증명 경로 아래", dir: underCredentials, denyRead: [] },
      { label: "③ denyRead가 번들 폴더의 부모", dir: B, denyRead: [root] },
      { label: "③ denyRead가 번들 폴더 자체", dir: B, denyRead: [B] },
    ];
  };

  it("PM-22 PM-06 S8 읽기 거부 영역 안의 번들 폴더는 다시 열리지 않는다 — 쓰기 거부는 그대로다", () => {
    for (const variant of sealedBundles()) {
      const cases: Options[] = [
        ...TRUSTS.map((trust) => ({ trust })),
        { trust: "live-owner", bypassOn: true },
        { trust: "live-owner", grants: [grant(variant.dir, "read")] },
      ];
      for (const options of cases) {
        const r = resolve({ ...options, bundledSkillsDir: variant.dir, denyRead: variant.denyRead });
        const label = `${variant.label} ${String(options.trust)} bypass=${String(options.bypassOn ?? false)}`;
        expect(r.spec.allowReadPaths, label).not.toContain(rp(variant.dir));
        expect(tier(r, "read", skillMd(variant.dir)), label).toEqual(READ_DENIED);
        expect(r.spec.denyWritePaths, label).toContain(rp(variant.dir));
        expect(tier(r, "write", skillMd(variant.dir)), label).toEqual(CARVED_OUT);
      }
    }
  });

  it("PM-22 S9 필드·대상을 심링크 경유 철자로 줘도 판정은 실경로끼리와 같다", () => {
    const link = path.join(tmp, "install-link");
    fs.symlinkSync(root, link);
    const viaLinkDir = path.join(link, "skills");
    const realTarget = skillMd();
    const linkTarget = path.join(link, "skills", "web-access", "SKILL.md");
    const viaReal = resolve({ bundledSkillsDir: rp(B) });
    const viaLink = resolve({ bundledSkillsDir: viaLinkDir });
    expect(viaLink.spec).toEqual(viaReal.spec);
    for (const r of [viaReal, viaLink]) {
      // 대상 철자는 도구가 선언할 때 realpath로 풀린다(`declarePathsFor`) — 여기서도 같은 풀이를 거친 값을 넣는다.
      for (const target of [realTarget, fs.realpathSync.native(linkTarget)]) {
        expect(tier(r, "read", target)).toEqual(SHARED_READ);
        expect(tier(r, "write", target)).toEqual(CARVED_OUT);
      }
    }
  });

  it("PM-22 S10 bundledSkillsDir가 null이면 스펙이 번들 항목 없이 그대로다 — 그 위치의 읽기는 묻는다", () => {
    for (const trust of TRUSTS) {
      const withBundle = resolve({ trust });
      const without = resolve({ trust, bundledSkillsDir: null });
      expect(without.spec.allowReadPaths, trust).not.toContain(rp(B));
      expect(without.spec.denyWritePaths, trust).not.toContain(rp(B));
      for (const list of [without.spec.allowReadPaths, without.spec.denyWritePaths, without.spec.denyReadPaths]) {
        expect(list.every((p) => typeof p === "string" && p.length > 0), trust).toBe(true);
      }
      expect(withBundle.spec.allowReadPaths.filter((p) => p !== rp(B)), trust).toEqual(without.spec.allowReadPaths);
      expect(withBundle.spec.denyWritePaths.filter((p) => p !== rp(B)), trust).toEqual(without.spec.denyWritePaths);
      expect(withBundle.spec.writePaths, trust).toEqual(without.spec.writePaths);
      expect(withBundle.spec.denyReadPaths, trust).toEqual(without.spec.denyReadPaths);
    }
    expect(tier(resolve({ bundledSkillsDir: null }), "read", skillMd())).toEqual(ASK);
  });

  it("PM-22 PM-21 S11 가이드와 번들을 함께 줘도 두 폴더의 조건이 서로 새지 않는다", () => {
    const guideDoc = path.join(rp(G), "03-gateway.md");
    const third = resolve({ trust: "third-party", guideDir: G });
    expect(tier(third, "read", guideDoc)).toEqual(THIRD_PARTY_OUTSIDE);
    expect(third.spec.allowReadPaths).not.toContain(rp(G));
    expect(tier(third, "read", skillMd())).toEqual(SHARED_READ);

    for (const trust of ["live-owner", "deferred-owner"] as const) {
      const owner = resolve({ trust, guideDir: G });
      expect(tier(owner, "read", guideDoc), trust).toEqual(SHARED_READ);
      expect(tier(owner, "read", skillMd()), trust).toEqual(SHARED_READ);
    }
    for (const trust of TRUSTS) {
      const r = resolve({ trust, guideDir: G });
      expect(tier(r, "write", guideDoc), trust).toEqual(CARVED_OUT);
      expect(tier(r, "write", skillMd()), trust).toEqual(CARVED_OUT);
    }
  });

  it("PM-22 PM-17 S12 제3자 입력 세션 — 형제 경로의 읽기 grant(영구·세션)는 여전히 무시된다", () => {
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    const sibling = path.join(rp(root), "src", "a.ts");
    for (const options of [
      { grants: [grant(path.join(root, "src"), "read")] },
      { sessionGrants: [{ path: path.join(rp(root), "src"), mode: "read" as const }] },
    ]) {
      const r = resolve({ trust: "third-party", ...options });
      expect(r.grants.readGrants).toEqual([]);
      expect(tier(r, "read", sibling)).toEqual(THIRD_PARTY_OUTSIDE);
      expect(tier(r, "read", skillMd())).toEqual(SHARED_READ);
    }
  });

  it("PM-22 S13 번들 폴더가 없는 경로여도 해석은 던지지 않고 쓰기는 열리지 않는다", () => {
    const missing = path.join(root, "no-such-skills");
    for (const options of [{ trust: "live-owner" as const }, { trust: "live-owner" as const, bypassOn: true }]) {
      const r = resolve({ ...options, bundledSkillsDir: missing });
      expect(tier(r, "write", path.join(rp(missing), "x", "SKILL.md"))).toEqual(CARVED_OUT);
      expect(tier(r, "delete", rp(missing))).toEqual(CARVED_OUT);
    }
  });
});

/**
 * PM-22 S14 — `bundledSkillsDir`가 옵셔널로 되돌아가면 이 파일이 typecheck에서 실패한다(위 R-7과 같은 양방향 게이트).
 * 선택 필드면 새 호출부가 조용히 "번들 스킬 쓰기 거부 없음"으로 샌다.
 */
function _resolveWithoutBundledSkillsDir(): void {
  // @ts-expect-error bundledSkillsDir 은 필수다 — 빠뜨리면 컴파일되지 않아야 한다
  resolvePathBoundary({
    sessionKey: "project:x:cli",
    config: DEFAULT_SANDBOX_CONFIG,
    projects: makeProjects([]),
    homeDir: "/home/u",
    spongeDataDir: "/home/u/.sponge",
    trust: "live-owner",
    gatewayPort: null,
    mcpPort: null,
    bypassOn: false,
    guideDir: null,
  }).spec;
}

describe("PM-22 S14 — bundledSkillsDir 누락은 컴파일 오류다", () => {
  it("PM-22 S14 이 파일이 typecheck를 통과한다는 사실 자체가 단언이다", () => {
    expect(typeof _resolveWithoutBundledSkillsDir).toBe("function");
  });
});

/**
 * 공용 구역(명세 PM-18·PM-19) — 해석기가 세션마다 내는 읽기 재허용·쓰기 루트·자기 공유 폴더.
 * 케이스 번호는 run `20261013_agent-harness-5-shared-zone`의 합격선이다.
 */
describe("공용 구역 — 해석기 (PM-18·PM-19)", () => {
  let f: SharedZoneFixture;
  beforeEach(() => {
    f = makeSharedZoneFixture();
  });
  afterEach(() => f.cleanup());

  const underZone = (f: SharedZoneFixture, paths: readonly string[]): string[] =>
    paths.filter((p) => p === f.sharedDir || p.startsWith(f.sharedDir + path.sep));

  it("PM-18 C-20 소유자·예약 실행의 스펙은 공용 구역 전체를 읽기 재허용에 싣는다", () => {
    for (const trust of ["live-owner", "deferred-owner"] as const) {
      const { spec } = f.boundary({ trust });
      expect(spec.allowReadPaths, trust).toContain(f.sharedDir);
      expect(spec.allowReadPaths, trust).toContain(f.userSkillsDir);
      expect(spec.denyReadPaths, trust).toContain(f.dataDir);
    }
  });

  it("PM-18 C-21 제3자 입력 세션의 스펙에는 공용 구역이 없고 사용자 스킬만 있다 (R-3·R-4)", () => {
    const { spec } = f.boundary({ trust: "third-party" });
    expect(underZone(f, spec.allowReadPaths)).toEqual([f.userSkillsDir]);
  });

  it("PM-19 PM-16 C-22 제3자 입력 세션에는 자기 공유 폴더도 쓰기 루트도 없다 (R-7)", () => {
    const { spec, grants } = f.boundary({ trust: "third-party" });
    expect(grants.ownSharedDir).toBeNull();
    expect(underZone(f, spec.writePaths)).toEqual([]);
    expect(decidePathTier({ path: path.join(f.ownShared, "x"), mode: "write" }, spec, grants)).toEqual({
      tier: "hard",
      rule: "third-party-shared",
    });
  });

  it("PM-16 C-22 신뢰 미설정(NARROWEST_TRUST)은 제3자와 같다 — 공용 구역이 열리지 않는다", () => {
    const { spec, grants } = f.boundary({ trust: NARROWEST_TRUST.trust });
    expect(grants.ownSharedDir).toBeNull();
    expect(underZone(f, spec.writePaths)).toEqual([]);
    expect(underZone(f, spec.allowReadPaths)).toEqual([f.userSkillsDir]);
  });

  it("PM-19 C-23 공유 폴더가 아직 없어도 뷰의 값과 쓰기 루트가 같은 문자열이고, 그 뷰로 쓰기가 free shared-own이다 (R-9)", () => {
    expect(fs.existsSync(f.ownShared)).toBe(false);
    const { spec, grants } = f.boundary();
    expect(grants.ownSharedDir).toBe(f.ownShared);
    expect(underZone(f, spec.writePaths)).toEqual([grants.ownSharedDir]);
    expect(decidePathTier({ path: path.join(f.ownShared, "out", "a.md"), mode: "write" }, spec, grants)).toEqual({
      tier: "free",
      rule: "shared-own",
    });
    // 판정이 폴더를 만들지 않는다 — 폴더는 에이전트의 첫 쓰기가 만든다.
    expect(fs.existsSync(f.ownShared)).toBe(false);
  });

  it("PM-19 C-24 데이터 폴더가 심링크 경유 경로이고 공용 구역도 없을 때 — 던지지 않고 실경로 접두사를 낸다 (R-9)", () => {
    const real = path.join(f.tmp, "real-home");
    const link = path.join(f.tmp, "link-home");
    fs.mkdirSync(path.join(real, ".sponge", "projects", "daily"), { recursive: true });
    fs.symlinkSync(real, link);
    const dataDir = path.join(link, ".sponge");
    const resolved = resolvePathBoundary({
      ...base(),
      homeDir: link,
      spongeDataDir: dataDir,
      sessionKey: "project:daily:cli",
      projects: {
        projectDir: (name) => path.join(dataDir, "projects", name),
        loadManifest: (name) => ({ ok: true, value: manifest(name) }),
      },
    });
    const expected = path.join(real, ".sponge", "shared", "daily");
    expect(resolved.grants.ownSharedDir).toBe(expected);
    expect(resolved.spec.writePaths).toContain(expected);
    // 선언 단계가 realpath로 바꾼 경로와 문자열로 맞는다.
    expect(decidePathTier({ path: path.join(expected, "a.md"), mode: "write" }, resolved.spec, resolved.grants)).toEqual({
      tier: "free",
      rule: "shared-own",
    });
    // R-02·R-03 (T-096) — 공용 구역 좌표도 같은 실경로 철자라, 공용 구역의 그 밖의 곳이 일반 봉인으로 떨어지지 않는다.
    const zone = path.join(real, ".sponge", "shared");
    expect(resolved.grants.sharedZone).toEqual({ dir: zone, userSkillsDir: path.join(zone, "skills") });
    expect(decidePathTier({ path: path.join(zone, "news", "x"), mode: "write" }, resolved.spec, resolved.grants)).toEqual({
      tier: "hard",
      rule: "write-shared-other",
    });
    expect(decidePathTier({ path: path.join(zone, "skills", "x"), mode: "write" }, resolved.spec, resolved.grants)).toEqual({
      tier: "hard",
      rule: "write-user-skills",
    });
  });

  it("PM-19 R-01 공용 구역 좌표는 소유자·예약 실행·제3자 세션 모두 채워진다 — 제3자는 자기 공유 폴더만 없다 (T-096)", () => {
    for (const trust of ["live-owner", "deferred-owner", "third-party"] as const) {
      const { grants } = f.boundary({ trust });
      expect(grants.sharedZone, trust).toEqual({ dir: f.sharedDir, userSkillsDir: f.userSkillsDir });
    }
    expect(f.boundary({ trust: "third-party" }).grants.ownSharedDir).toBeNull();
  });

  it("PM-19 PM-06 C-25 승인 기록에 다른 프로젝트의 공유 폴더 쓰기가 있어도 쓰기 루트에 나오지 않고 판정은 새 규칙의 hard 다 (T-3)", () => {
    const logger = new InMemoryStructuredLogger();
    const grants = [
      { path: f.otherShared, mode: "write" as const },
      { path: f.sharedDir, mode: "write" as const },
      { path: f.userSkillsDir, mode: "write" as const },
    ];
    for (const options of [{ sessionGrants: grants }, { permanentGrants: grants }, { sessionGrants: grants, bypassOn: true }]) {
      const resolved = f.boundary(options);
      expect(underZone(f, resolved.spec.writePaths), JSON.stringify(Object.keys(options))).toEqual([f.ownShared]);
      for (const [target, rule] of [
        [path.join(f.otherShared, "x"), "write-shared-other"],
        [path.join(f.sharedDir, "x.md"), "write-shared-other"],
        [path.join(f.userSkillsDir, "x"), "write-user-skills"],
      ] as const) {
        expect(decidePathTier({ path: target, mode: "write" }, resolved.spec, resolved.grants), target).toEqual({ tier: "hard", rule });
      }
    }
    expect(logger.snapshot()).toEqual([]);
  });

  it("PM-17 C-25 승인 기록에 공용 구역 읽기가 있어도 제3자 입력 세션에서는 읽히지 않는다 (T-3)", () => {
    const grants = [{ path: f.sharedDir, mode: "read" as const }];
    const resolved = f.boundary({ trust: "third-party", sessionGrants: grants, permanentGrants: grants });
    expect(resolved.grants.readGrants).toEqual([]);
    expect(decidePathTier({ path: f.otherSharedFile, mode: "read" }, resolved.spec, resolved.grants)).toEqual({
      tier: "hard",
      rule: "third-party-shared",
    });
  });

  it("PM-19 C-26 예약 실행에도 자기 공유 폴더가 쓰기 루트로 나간다 — 승인된 스킬 명령이 쓰는 길이다", () => {
    const { spec, grants } = f.boundary({ trust: "deferred-owner" });
    expect(grants.ownSharedDir).toBe(f.ownShared);
    expect(spec.writePaths).toContain(f.ownShared);
    expect(underZone(f, spec.writePaths)).toEqual([f.ownShared]);
  });

  it("PM-19 C-27 예약 이름의 프로젝트(옛 레지스트리에 남은 skills)는 던지지 않고 공유 폴더가 없다 (R-1)", () => {
    for (const project of ["skills", "Skills"]) {
      const { spec, grants } = f.boundary({ project });
      expect(grants.ownSharedDir, project).toBeNull();
      expect(underZone(f, spec.writePaths), project).toEqual([]);
      // 사용자 스킬 폴더가 쓰기로 열리지 않는다.
      expect(decidePathTier({ path: path.join(f.userSkillsDir, "x", "SKILL.md"), mode: "write" }, spec, grants), project).toEqual({
        tier: "hard",
        rule: "write-user-skills",
      });
    }
  });

  it("C-27 프로젝트를 지정하지 않은 세션 키는 기본 프로젝트의 공유 폴더를 받는다 — 프로젝트 없는 세션은 없다", () => {
    const resolved = resolvePathBoundary({
      ...base(),
      homeDir: f.homeDir,
      spongeDataDir: f.dataDir,
      sessionKey: "cli:main",
      projects: {
        projectDir: (name) => path.join(f.dataDir, "projects", name),
        loadManifest: (name) => ({ ok: true, value: manifest(name) }),
      },
    });
    expect(resolved.grants.ownSharedDir).toBe(f.ownShared);
  });

  it("PM-19 PM-14 bypass 스펙에서도 공용 구역 아래 쓰기 루트는 자기 공유 폴더 하나다 (R-8)", () => {
    const { spec, grants } = f.boundary({ bypassOn: true });
    expect(spec.broadWrite).not.toBeNull();
    expect(underZone(f, spec.writePaths)).toEqual([f.ownShared]);
    expect(grants.ownSharedDir).toBe(f.ownShared);
  });

  it("PM-19 프로젝트마다 자기 이름의 폴더만 받는다 — news 세션의 쓰기 루트에 daily의 공유 폴더가 없다", () => {
    const { spec, grants } = f.boundary({ project: "news" });
    expect(grants.ownSharedDir).toBe(f.otherShared);
    expect(underZone(f, spec.writePaths)).toEqual([f.otherShared]);
    expect(decidePathTier({ path: path.join(f.ownShared, "x"), mode: "write" }, spec, grants)).toEqual({
      tier: "hard",
      rule: "write-shared-other",
    });
  });
});

/** 사용자 프로필 파일 — 해석기가 쓰기 거부 목록에 조건 없이 싣는다 (명세 PM-20, UP-95). */
describe("사용자 프로필 — 해석기 (PM-20)", () => {
  let f: SharedZoneFixture;
  beforeEach(() => {
    f = makeSharedZoneFixture();
  });
  afterEach(() => f.cleanup());

  it("PM-20 UP-95 모든 좌표·bypass·승인 기록에서 프로필 파일이 쓰기 거부 목록에 있고 쓰기 루트에는 없다", () => {
    const profileFile = path.join(f.sharedDir, "USER.md");
    const grants = [{ path: profileFile, mode: "write" as const }];
    const variants: Array<Parameters<SharedZoneFixture["boundary"]>[0]> = [
      {},
      { bypassOn: true },
      { trust: "deferred-owner" },
      { trust: "third-party" },
      { trust: NARROWEST_TRUST.trust },
      { permanentGrants: grants },
      { sessionGrants: grants, bypassOn: true },
      { project: "skills" },
    ];
    for (const options of variants) {
      const { spec } = f.boundary(options);
      expect(spec.denyWritePaths, JSON.stringify(options)).toContain(profileFile);
      expect(spec.writePaths, JSON.stringify(options)).not.toContain(profileFile);
    }
  });

  it("PM-18 UP-95 공용 구역 읽기 허용은 그대로다 — 소유자 좌표에는 있고 제3자 좌표에는 없다", () => {
    for (const trust of ["live-owner", "deferred-owner"] as const) {
      expect(f.boundary({ trust }).spec.allowReadPaths, trust).toContain(f.sharedDir);
    }
    expect(f.boundary({ trust: "third-party" }).spec.allowReadPaths).not.toContain(f.sharedDir);
    // 자기 공유 폴더 쓰기(PM-19)도 그대로다.
    const { spec, grants } = f.boundary();
    expect(spec.writePaths).toContain(f.ownShared);
    expect(decidePathTier({ path: path.join(f.ownShared, "a.md"), mode: "write" }, spec, grants)).toEqual({
      tier: "free",
      rule: "shared-own",
    });
  });
});

/** "폴더 전체" 승인의 grant 가 판정·커널에 닿는 모양 (명세 PM-09·PM-07·PM-06, run 20261016_approval-folder-scope §5 F-26·F-27·F-27d). */
describe("resolvePathBoundary — 폴더 grant (PM-09)", () => {
  function projectsWithGrants(grants: ProjectManifest["grants"]): SandboxProjectSource {
    return {
      projectDir: (name) => path.join(DATA, "projects", name),
      loadManifest: (name) => ({ ok: true, value: { ...manifest(name), grants } }),
    };
  }
  const grantOn = (dir: string, mode: "read" | "write") => ({
    path: fs.realpathSync.native(dir),
    mode,
    grantedAt: "2026-10-16T00:00:00.000Z",
    via: "cli",
  });
  const resolveWith = (grants: ProjectManifest["grants"]) =>
    resolvePathBoundary({ ...base(), sessionKey: "project:alpha:cli", projects: projectsWithGrants(grants) });

  it("PM-07 PM-09 F-27 폴더 쓰기 grant 는 커널 쓰기 목록에 들어가고 형제 파일 쓰기는 묻지 않는다", () => {
    const out = path.join(tmp, "outside");
    fs.mkdirSync(out, { recursive: true });
    const { spec, grants } = resolveWith([grantOn(out, "write")]);
    expect(spec.writePaths).toContain(rp(out));
    for (const name of ["w1.txt", "w2.txt", "sub/w3.txt"]) {
      expect(decidePathTier({ path: path.join(rp(out), name), mode: "write" }, spec, grants).tier, name).toBe("free");
    }
  });

  it("PM-09 F-27d 폴더 읽기 grant 로는 쓰지 못한다 — 쓰기는 다시 묻는다", () => {
    const out = path.join(tmp, "outside");
    fs.mkdirSync(out, { recursive: true });
    const { spec, grants } = resolveWith([grantOn(out, "read")]);
    expect(decidePathTier({ path: path.join(rp(out), "a.txt"), mode: "read" }, spec, grants).tier).toBe("free");
    expect(decidePathTier({ path: path.join(rp(out), "a.txt"), mode: "write" }, spec, grants).tier).toBe("ask");
  });

  it("PM-09 F-27b 파일 grant 는 그 파일만 연다 — 형제 파일은 다시 묻는다", () => {
    const out = path.join(tmp, "outside");
    fs.mkdirSync(out, { recursive: true });
    const record = { ...grantOn(out, "write"), path: path.join(fs.realpathSync.native(out), "w1.txt") };
    const { spec, grants } = resolveWith([record]);
    expect(decidePathTier({ path: record.path, mode: "write" }, spec, grants).tier).toBe("free");
    expect(decidePathTier({ path: path.join(rp(out), "w2.txt"), mode: "write" }, spec, grants).tier).toBe("ask");
  });

  it("PM-06 F-26 폴더 읽기 grant 가 봉인을 품어도 봉인 경로 읽기는 계속 거부된다", () => {
    const { spec, grants } = resolveWith([grantOn(tmp, "read")]);
    const sealedFile = path.join(rp(DATA), "sessions.json");
    expect(decidePathTier({ path: sealedFile, mode: "read" }, spec, grants)).toEqual({ tier: "hard", rule: "read-denied" });
  });
});

/**
 * 예약 실행의 경계 (명세 PM-25·PM-02, run 20261017_cron-home-write D2·D3).
 * 지시 파일(`PROJECT.md`·`skills/`)은 개인층과 같은 carve-out 으로, 셸 네트워크는 새 축으로 표현된다.
 */
describe("예약 실행 — 지시 파일 carve-out 과 셸 네트워크 축 (PM-25)", () => {
  let f: SharedZoneFixture;
  beforeEach(() => {
    f = makeSharedZoneFixture();
  });
  afterEach(() => f.cleanup());

  // 2026-10-18 T-084: PM-25 개정(#640)으로 STRUCTURE.md 가 지시 파일에 들어갔다(이전: PROJECT.md·skills).
  const instruction = (): string[] => [
    path.join(f.projectDir, "PROJECT.md"),
    path.join(f.projectDir, "STRUCTURE.md"),
    path.join(f.projectDir, "skills"),
  ];
  const personal = (): string[] => [
    path.join(f.projectDir, "memory.md"),
    path.join(f.projectDir, "todo.md"),
    path.join(f.projectDir, "memory"),
  ];

  it("PM-25 RS-1 예약 실행 스펙은 지시 파일 3경로와 개인층 3경로를 도려내고 셸 네트워크를 막는다", () => {
    const { spec } = f.boundary({ trust: "deferred-owner" });
    for (const p of [...instruction(), ...personal()]) expect(spec.denyWritePaths).toContain(p);
    expect(spec.denyOutboundNetwork).toBe(true);
  });

  it("PM-25 RS-2 소유자 스펙에는 지시 파일이 없고 셸 네트워크가 열려 있다 — 그 밖 필드는 예약 실행과 같다", () => {
    const owner = f.boundary({ trust: "live-owner" }).spec;
    const cron = f.boundary({ trust: "deferred-owner" }).spec;
    for (const p of instruction()) expect(owner.denyWritePaths).not.toContain(p);
    expect(owner.denyOutboundNetwork).toBe(false);
    const carved = new Set([...instruction(), ...personal()]);
    // `denyReadPaths` differs by the personal layer and the user profile (PM-25, 2026-10-17); everything else is equal.
    const withheld = cron.denyReadPaths.filter((p) => !owner.denyReadPaths.includes(p));
    expect(withheld).toEqual(expect.arrayContaining(personal()));
    expect(withheld).toHaveLength(personal().length + 1);
    // T-1162: a scheduled run's shell reads are narrowed (`narrowRead`); the owner's are not.
    expect(owner.narrowRead).toBeNull();
    expect(cron.narrowRead).not.toBeNull();
    expect({
      ...cron,
      denyWritePaths: cron.denyWritePaths.filter((p) => !carved.has(p)),
      denyReadPaths: cron.denyReadPaths.filter((p) => !withheld.includes(p)),
      denyOutboundNetwork: false,
      narrowRead: null,
    }).toEqual(owner);
  });

  it("PM-25 PM-18 SR-2 예약 실행 뷰의 carve-out 은 개인층∪프로필(읽기)·지시 파일 3경로(쓰기)이고, 전부 스펙의 거부 목록에 있다", () => {
    const cron = f.boundary({ trust: "deferred-owner" });
    const profile = path.join(f.sharedDir, "USER.md");
    expect(cron.grants.carveOuts?.personalRead).toEqual([...personal(), profile]);
    expect(cron.grants.carveOuts?.instructionWrite).toEqual(instruction());
    for (const p of cron.grants.carveOuts?.personalRead ?? []) expect(cron.spec.denyReadPaths, p).toContain(p);
    for (const p of cron.grants.carveOuts?.instructionWrite ?? []) expect(cron.spec.denyWritePaths, p).toContain(p);
  });

  it("PM-25 SR-3 소유자 뷰의 carve-out 은 비었다", () => {
    expect(f.boundary({ trust: "live-owner" }).grants.carveOuts).toEqual({ personalRead: [], instructionWrite: [], personalWrite: [] });
  });

  it("PM-25 SR-4 데이터 폴더가 심볼릭 링크 아래여도 carve-out 경로는 realpath 이고 스펙의 같은 경로와 문자열이 같다", () => {
    const link = path.join(f.tmp, "link");
    fs.symlinkSync(f.tmp, link);
    const viaLink = (p: string): string => path.join(link, path.relative(f.tmp, p));
    const resolved = resolvePathBoundary({
      sessionKey: "project:daily:cron:job",
      config: DEFAULT_SANDBOX_CONFIG,
      projects: {
        projectDir: (name) => viaLink(path.join(path.dirname(f.projectDir), name)),
        loadManifest: () => ({ ok: false, reason: "missing" }) as never,
      },
      homeDir: viaLink(f.homeDir),
      spongeDataDir: viaLink(f.dataDir),
      trust: "deferred-owner",
      gatewayPort: null,
      mcpPort: null,
      bypassOn: false,
      guideDir: null,
      bundledSkillsDir: null,
    });
    const carve = resolved.grants.carveOuts!;
    expect(carve.personalRead).toEqual([...personal(), path.join(f.sharedDir, "USER.md")]);
    expect(carve.instructionWrite).toEqual(instruction());
    for (const p of carve.personalRead) expect(resolved.spec.denyReadPaths, p).toContain(p);
    for (const p of carve.instructionWrite) expect(resolved.spec.denyWritePaths, p).toContain(p);
  });

  it("PM-02 PM-11 RS-3 예약 실행의 쓰기 루트는 집·자기 공유 폴더·임시 구역뿐이고 쓰기 승인이 있어도 늘지 않는다", () => {
    const outside = path.join(f.tmp, "outside");
    fs.mkdirSync(outside, { recursive: true });
    const plain = f.boundary({ trust: "deferred-owner" }).spec.writePaths;
    const granted = f.boundary({
      trust: "deferred-owner",
      sessionGrants: [{ path: outside, mode: "write" }],
      permanentGrants: [{ path: outside, mode: "write" }],
    }).spec.writePaths;
    expect(granted).toEqual(plain);
    expect(plain).toContain(f.projectDir);
    expect(plain).toContain(f.ownShared);
    const tempRoots = new Set(
      ["/tmp", process.env["TMPDIR"]]
        .filter((p): p is string => typeof p === "string" && p.length > 0)
        .map((p) => fs.realpathSync.native(p).replace(/\/+$/, "")),
    );
    // 픽스처는 임시 구역 루트를 넘기지 않는다 — 남는 루트가 있다면 임시 구역이어야 한다.
    const rest = plain.filter((p) => p !== f.projectDir && p !== f.ownShared);
    for (const p of rest) expect(tempRoots.has(p.replace(/\/+$/, "")), p).toBe(true);
  });

  describe("셸 백엔드와 네트워크 (T-1162 단계 B)", () => {
    it("PM-25 R1 예약 실행 + macOS Seatbelt → 셸 네트워크가 열린다", () => {
      expect(f.boundary({ trust: "deferred-owner", shellBackend: "macos-seatbelt" }).spec.denyOutboundNetwork).toBe(false);
    });

    it("PM-25 R2 예약 실행 + Linux bubblewrap → 셸 네트워크가 열린다 (T-1178)", () => {
      expect(f.boundary({ trust: "deferred-owner", shellBackend: "linux-bwrap" }).spec.denyOutboundNetwork).toBe(false);
    });

    it("R3 예약 실행 + 백엔드 생략 → 닫힌 그대로(좁은 쪽)", () => {
      expect(f.boundary({ trust: "deferred-owner" }).spec.denyOutboundNetwork).toBe(true);
    });

    it("R4 소유자는 백엔드 생략·Linux·macOS 모두 열림 (회귀)", () => {
      expect(f.boundary({ trust: "live-owner" }).spec.denyOutboundNetwork).toBe(false);
      expect(f.boundary({ trust: "live-owner", shellBackend: "linux-bwrap" }).spec.denyOutboundNetwork).toBe(false);
      expect(f.boundary({ trust: "live-owner", shellBackend: "macos-seatbelt" }).spec.denyOutboundNetwork).toBe(false);
    });

    it("R5 제3자 + macOS Seatbelt → 닫힘", () => {
      expect(f.boundary({ trust: "third-party", shellBackend: "macos-seatbelt" }).spec.denyOutboundNetwork).toBe(true);
    });

    it("R6 백엔드는 네트워크만 바꾼다 — 예약 실행 스펙의 나머지 필드는 셋 다 같다", () => {
      const rest = (shellBackend?: "macos-seatbelt" | "linux-bwrap") => {
        const { spec } = f.boundary({ trust: "deferred-owner", ...(shellBackend ? { shellBackend } : {}) });
        const { denyOutboundNetwork: _network, ...others } = spec;
        return others;
      };
      expect(rest("macos-seatbelt")).toEqual(rest());
      expect(rest("linux-bwrap")).toEqual(rest());
    });
  });

  it("PM-25 PM-16 RS-4 제3자 스펙은 예약 실행과 같은 carve-out(지시 파일 포함)이고 셸 네트워크도 막힌다", () => {
    const third = f.boundary({ trust: "third-party" }).spec;
    const cron = f.boundary({ trust: "deferred-owner" }).spec;
    expect(third.denyWritePaths).toEqual(cron.denyWritePaths);
    for (const p of instruction()) expect(third.denyWritePaths).toContain(p);
    expect(third.denyOutboundNetwork).toBe(true);
  });
});

describe("PM-25 resolvePathBoundary — 개인 기억 읽기 경계", () => {
  const personalOf = (name: string) => ["memory.md", "todo.md", "memory"].map((e) => rp(path.join(DATA, "projects", name, e)));
  const profile = () => rp(path.join(DATA, "shared", "USER.md"));
  const resolve = (trust: InputTrust, sessionKey = "project:alpha:cli") =>
    resolvePathBoundary({ ...base(), trust, sessionKey, projects: makeProjects(["alpha", "beta"]) }).spec;

  it("PM-25 RD-1 크론의 denyReadPaths 에 개인층 3경로와 사용자 프로필이 들어간다", () => {
    const spec = resolve("deferred-owner", "project:alpha:cron:job");
    for (const entry of personalOf("alpha")) expect(spec.denyReadPaths).toContain(entry);
    expect(spec.denyReadPaths).toContain(profile());
  });

  it("PM-25 RD-2 소유자 대화의 denyReadPaths 에는 개인층·프로필이 없다", () => {
    const spec = resolve("live-owner");
    for (const entry of [...personalOf("alpha"), profile()]) expect(spec.denyReadPaths).not.toContain(entry);
  });

  it("PM-15 RD-3 제3자의 denyReadPaths 에도 개인층이 들어간다", () => {
    const spec = resolve("third-party", "project:alpha:tg:999");
    for (const entry of personalOf("alpha")) expect(spec.denyReadPaths).toContain(entry);
  });

  it("PM-15 RD-4 denyWritePaths 는 세 좌표 모두 변경 전과 같다 — 쓰기는 불변", () => {
    for (const trust of ["deferred-owner", "third-party"] as const) {
      const spec = resolve(trust);
      for (const entry of personalOf("alpha")) expect(spec.denyWritePaths).toContain(entry);
    }
    const owner = resolve("live-owner");
    for (const entry of personalOf("alpha")) expect(owner.denyWritePaths).not.toContain(entry);
  });

  it("PM-25 RD-5 다른 프로젝트의 크론이면 그 프로젝트의 개인층만 들어간다", () => {
    const spec = resolve("deferred-owner", "project:beta:cron:job");
    for (const entry of personalOf("beta")) expect(spec.denyReadPaths).toContain(entry);
    for (const entry of personalOf("alpha")) expect(spec.denyReadPaths).not.toContain(entry);
  });
});

/**
 * `/proc` grant 의 소비 — run 20261103_t316-proc-self §5 R1·R2 (T-316, 명세 PM-07).
 * grant 는 bash 게이트가 판정한 모양(`/proc` 은 적힌 그대로)으로 저장되므로, stale 판정도 같은 모양으로 한다.
 */
describe("resolvePathBoundary — /proc grant 와 stale 판정 (T-316)", () => {
  const projectsWithGrants = (grants: ProjectManifest["grants"]): SandboxProjectSource => ({
    projectDir: (name) => path.join(DATA, "projects", name),
    loadManifest: (name) => ({ ok: true, value: { ...manifest(name), ...(grants ? { grants } : {}) } }),
  });
  const stale = (logger: InMemoryStructuredLogger) => logger.snapshot().filter((e) => e.event === "path_grant.stale");

  it("PM-07 R1 literal /proc/self/status 읽기 grant(세션·영구)는 path_grant.stale 없이 합류한다", () => {
    const logger = new InMemoryStructuredLogger();
    const { grants } = resolvePathBoundary({
      ...base(),
      logger,
      sessionKey: "project:alpha:cli",
      projects: projectsWithGrants([
        { path: "/proc/self/status", mode: "read", grantedAt: "2026-11-03T00:00:00.000Z", via: "cli" },
      ]),
      sessionGrants: [{ path: "/proc/self/cmdline", mode: "read" }],
    });
    expect(stale(logger)).toHaveLength(0);
    expect(grants.readGrants).toEqual(expect.arrayContaining(["/proc/self/status", "/proc/self/cmdline"]));
  });

  it("R2 비 /proc grant 의 realpath 가 달라졌으면 여전히 path_grant.stale 1건 — 필드 그대로", () => {
    const real = path.join(tmp, "real");
    const link = path.join(tmp, "link");
    fs.mkdirSync(real, { recursive: true });
    fs.symlinkSync(real, link);
    const logger = new InMemoryStructuredLogger();
    const { spec, grants } = resolvePathBoundary({
      ...base(),
      logger,
      sessionKey: "project:alpha:cli",
      projects: projectsWithGrants([
        { path: path.join(fs.realpathSync.native(tmp), "link"), mode: "write", grantedAt: "2026-11-03T00:00:00.000Z", via: "cli" },
      ]),
    });
    expect(spec.writePaths).not.toContain(rp(real));
    expect(grants.readGrants).not.toContain(rp(real));
    const events = stale(logger);
    expect(events).toHaveLength(1);
    // 경로는 싣지 않는다 — 세션 키만(기존 필드).
    const { event: _event, ...fields } = events[0]!;
    expect(Object.keys(fields).filter((k) => k !== "at" && k !== "level")).toEqual(["sessionKey"]);
    expect(fields["sessionKey"]).toBe("project:alpha:cli");
    expect(JSON.stringify(events)).not.toContain(tmp);
  });
});

describe("resolvePathBoundary — held 뼈대 이름 (T-1431)", () => {
  const resolve = (heldSkeletonNames?: (projectId: string) => readonly string[] | undefined) =>
    resolvePathBoundary({
      ...base(),
      sessionKey: "project:daily:cli",
      projects: makeProjects(["daily"]),
      ...(heldSkeletonNames ? { heldSkeletonNames } : {}),
    }).grants;

  it("G1 주입이 없으면 grants 에 heldSkeletonNames 키가 없다", () => {
    expect("heldSkeletonNames" in resolve()).toBe(false);
  });
  it("G2 빈 목록이면 주입 없음과 같은 grants", () => {
    const grants = resolve(() => []);
    expect("heldSkeletonNames" in grants).toBe(false);
    expect(grants).toStrictEqual(resolve());
  });
  it("G3 판정 실패(undefined)면 주입 없음과 같은 grants — 닫힌 쪽", () => {
    const grants = resolve(() => undefined);
    expect("heldSkeletonNames" in grants).toBe(false);
    expect(grants).toStrictEqual(resolve());
  });
  it("G4 held 가 있으면 그 목록을 싣고, 이 세션의 projectId 로 한 번 묻는다", () => {
    const asked: string[] = [];
    const grants = resolve((projectId) => (asked.push(projectId), ["STRUCTURE.md"]));
    expect(grants.heldSkeletonNames).toEqual(["STRUCTURE.md"]);
    expect(asked).toEqual(["daily"]);
  });
  it("G5 run 마다 다시 읽는다 — 풀린 이름은 다음 해석에서 빠진다", () => {
    let held: readonly string[] = ["STRUCTURE.md"];
    const source = () => held;
    expect(resolve(source).heldSkeletonNames).toEqual(["STRUCTURE.md"]);
    held = [];
    expect("heldSkeletonNames" in resolve(source)).toBe(false);
  });
});

describe("resolvePathBoundary — held 이름은 지시 계층 carve-out 에서 빠진다 (T-1442, PM-25)", () => {
  // `DATA` is set per test, so the paths are built inside each test.
  let structure: string;
  let others: string[];
  beforeEach(() => {
    const dir = path.join(DATA, "projects", "daily");
    // The spec holds realpath'd paths (the temp root sits behind `/var` → `/private/var` on macOS).
    structure = rp(path.join(dir, "STRUCTURE.md"));
    others = [rp(path.join(dir, "PROJECT.md")), rp(path.join(dir, "skills"))];
  });
  const resolve = (
    trust: "live-owner" | "deferred-owner" | "third-party",
    heldSkeletonNames?: (projectId: string) => readonly string[] | undefined,
  ) =>
    resolvePathBoundary({
      ...base(),
      trust,
      sessionKey: "project:daily:cli",
      projects: makeProjects(["daily"]),
      ...(heldSkeletonNames ? { heldSkeletonNames } : {}),
    });
  const held = () => ["STRUCTURE.md"];

  it("PM-25 SR-H1 예약 + held → 커널 spec 과 경로 판정 carve-out 둘 다 STRUCTURE.md 를 뺀다", () => {
    const { spec, grants } = resolve("deferred-owner", held);
    expect(spec.denyWritePaths).not.toContain(structure);
    for (const p of others) expect(spec.denyWritePaths).toContain(p);
    expect(grants.carveOuts?.instructionWrite).toEqual(others);
    for (const p of grants.carveOuts?.instructionWrite ?? []) expect(spec.denyWritePaths).toContain(p);
    expect(grants.heldSkeletonNames).toEqual(["STRUCTURE.md"]);
  });

  it("PM-25 SR-H2 held 는 한 호출에서 한 번만 묻는다", () => {
    let calls = 0;
    resolve("deferred-owner", () => (calls++, ["STRUCTURE.md"]));
    expect(calls).toBe(1);
  });

  it("PM-25 SR-H3 held 없음(주입 없음·빈 목록·판정 실패)은 지금 그대로 — STRUCTURE.md 가 막힌다", () => {
    const baseline = resolve("deferred-owner");
    expect(baseline.spec.denyWritePaths).toContain(structure);
    for (const source of [() => [], () => undefined]) {
      const r = resolve("deferred-owner", source);
      expect(r.spec.denyWritePaths).toEqual(baseline.spec.denyWritePaths);
      expect(r.grants.carveOuts?.instructionWrite).toEqual(baseline.grants.carveOuts?.instructionWrite);
    }
  });

  it("PM-25 SR-H4 live-owner 는 held 와 무관하게 그대로", () => {
    const withHeld = resolve("live-owner", held);
    const without = resolve("live-owner");
    expect(withHeld.spec.denyWritePaths).toEqual(without.spec.denyWritePaths);
    expect(withHeld.grants.carveOuts).toEqual({ personalRead: [], instructionWrite: [], personalWrite: [] });
  });

  it("PM-25 PM-16 SR-H5 제3자 spec 은 held 에서도 예약과 같다", () => {
    const third = resolve("third-party", held);
    const cron = resolve("deferred-owner", held);
    expect(third.spec.denyWritePaths).toEqual(cron.spec.denyWritePaths);
    expect(third.grants.carveOuts?.instructionWrite).not.toContain(structure);
  });
});

/**
 * T-1826 — the trust literals in the resolver now read the capability table. Each case pins, per trust, what the
 * boundary was before: the user profile read deny, bypass, and write grants applied as writes.
 */
describe("T-1826 EQ-SR 신뢰 등급 셋 × 경계 자리", () => {
  const TRUSTS = ["live-owner", "deferred-owner", "third-party"] as const;
  function resolveFor(trust: InputTrust, extra: { bypassOn?: boolean; grants?: ProjectManifest["grants"] } = {}) {
    fs.mkdirSync(path.join(DATA, "projects", "alpha"), { recursive: true });
    return resolvePathBoundary({
      ...base(),
      trust,
      bypassOn: extra.bypassOn ?? false,
      sessionKey: "project:alpha:cli",
      projects: {
        projectDir: (name) => path.join(DATA, "projects", name),
        loadManifest: (name) => ({ ok: true, value: { ...manifest(name), grants: extra.grants ?? [] } }),
      },
    });
  }

  it.each(TRUSTS)("PM-20 PM-25 T-1826 EQ-SR-1 %s — 사용자 프로필 읽기 차단은 live-owner 만 없다", (trust) => {
    const profile = rp(dataLayout(DATA).userProfileFile);
    const { spec } = resolveFor(trust);
    if (trust === "live-owner") expect(spec.denyReadPaths).not.toContain(profile);
    else expect(spec.denyReadPaths).toContain(profile);
  });

  it.each(TRUSTS)("PM-14 T-1826 EQ-SR-2 %s — bypass 켬은 live-owner 만 경계에 반영된다", (trust) => {
    const on = resolveFor(trust, { bypassOn: true });
    const off = resolveFor(trust, { bypassOn: false });
    if (trust === "live-owner") {
      expect(on.grants.bypass).not.toBeNull();
    } else {
      expect(on.grants.bypass).toBeNull();
      expect(on.spec).toEqual(off.spec);
    }
  });

  it.each(TRUSTS)("PM-17 T-1826 EQ-SR-3 %s — 쓰기 grant 는 live-owner 만 쓰기로 적용된다", (trust) => {
    const out = path.join(tmp, "outside");
    fs.mkdirSync(out, { recursive: true });
    const grant = { path: rp(out), mode: "write" as const, grantedAt: "2026-12-02T00:00:00.000Z", via: "cli" as const };
    const { spec, grants } = resolveFor(trust, { grants: [grant] });
    if (trust === "live-owner") expect(spec.writePaths).toContain(rp(out));
    else expect(spec.writePaths).not.toContain(rp(out));
    if (trust === "deferred-owner") expect(grants.readGrants).toContain(rp(out));
    if (trust === "third-party") expect(grants.readGrants).not.toContain(rp(out));
  });
});

describe("resolvePathBoundary — 글자 크기만 다른 이름으로도 거부할 경로 (T-2344)", () => {
  let f: SharedZoneFixture;
  beforeEach(() => {
    f = makeSharedZoneFixture();
  });
  afterEach(() => f.cleanup());

  const boundaries = () =>
    [{}, { bypassOn: true }, { trust: "deferred-owner" as const }, { trust: "third-party" as const }].map((options) =>
      f.boundary({
        ...options,
        guideDir: path.join(f.tmp, "guide"),
        bundledSkillsDir: path.join(f.tmp, "bundled"),
        tempZoneRoots: [path.join(f.tmp, "zone")],
        developerCacheFile: path.join(f.tmp, "zone", "marker_db"),
      }),
    );
  /** 전제 — 픽스처의 볼륨이 글자 크기를 가리지 않는다. */
  const expectIgnoringVolume = () => expect(fs.existsSync(f.homeDir.toUpperCase())).toBe(true);

  it.runIf(process.platform === "darwin")("R-1 쓰기 거부 목록의 모든 경로가 실린다", () => {
    expectIgnoringVolume();
    for (const { spec, grants } of boundaries()) {
      expect(spec.denyWritePaths).toContain(path.join(f.tmp, "zone", "marker_db"));
      expect((grants.foldedPaths ?? []).map((entry) => entry.path)).toEqual(expect.arrayContaining([...spec.denyWritePaths]));
    }
  });

  it.runIf(process.platform === "darwin")("PM-06 R-2 봉인 목록의 모든 경로도 접은 이름과 함께 실린다", () => {
    expectIgnoringVolume();
    for (const { spec, grants } of boundaries()) {
      const folded = grants.foldedPaths ?? [];
      expect(folded.map((entry) => entry.path)).toEqual(expect.arrayContaining([...spec.denyReadPaths]));
      for (const entry of folded) expect(entry.key).toBe(foldPathName(entry.path));
    }
  });

  it.runIf(process.platform !== "darwin")("R-3 macOS 밖에서는 비어 있다", () => {
    for (const { grants } of boundaries()) expect(grants.foldedPaths ?? []).toEqual([]);
  });
});
