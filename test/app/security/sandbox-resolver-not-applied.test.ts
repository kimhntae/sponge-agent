/**
 * 해석기가 뺀 기록 승인의 보고 — `/grants` 의 "적용 안 됨" (T-1246 design §5 R1~R7).
 * 판정(`spec`·`grants`)은 그대로고, 빠진 승인만 `notApplied` 로 나온다. 실제 임시 폴더·심볼릭 링크를 쓴다.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { resolvePathBoundary, type SandboxProjectSource } from "../../../src/app/security/sandbox-resolver.js";
import { DEFAULT_SANDBOX_CONFIG } from "../../../src/contracts/config/sandbox-config.js";
import type { ProjectManifest } from "../../../src/contracts/projects/manifest.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { isWithin } from "../../../src/core/security/path-boundary.js";
import { makeTempDir, cleanupDir } from "../../helpers/temp-dir.js";

let tmp: string;
let HOME: string;
let DATA: string;

beforeEach(() => {
  tmp = makeTempDir("sponge-not-applied-");
  HOME = path.join(tmp, "home", "u");
  DATA = path.join(HOME, ".sponge");
});

afterEach(() => cleanupDir(tmp));

const rp = (p: string): string => path.join(fs.realpathSync.native(tmp), path.relative(tmp, p));

function manifest(name: string, grants: ProjectManifest["grants"]): ProjectManifest {
  return {
    name,
    createdAt: "2026-01-01",
    templateVersion: 1,
    agent: {} as ProjectManifest["agent"],
    grants,
  };
}

function projectsWithGrants(grants: ProjectManifest["grants"]): SandboxProjectSource {
  return {
    projectDir: (name) => path.join(DATA, "projects", name),
    loadManifest: (name) => ({ ok: true, value: manifest(name, grants) }),
  };
}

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
    sessionKey: "project:alpha:cli",
  };
}

const record = (p: string, mode: "read" | "write") => ({ path: p, mode, grantedAt: "2026-11-12T00:00:00.000Z", via: "cli" });

/** 링크로 기록한 승인 — 기록 문자열이 지금의 realpath 와 다르다. */
function staleLink(): string {
  const real = path.join(tmp, "real");
  fs.mkdirSync(real, { recursive: true });
  fs.symlinkSync(real, path.join(tmp, "link"));
  return path.join(fs.realpathSync.native(tmp), "link");
}

/** 봉인 안(다른 프로젝트)과 봉인을 품는(사용자 홈) 경로 — 둘 다 realpath 로. */
function sealedPaths(): { inside: string; containing: string } {
  fs.mkdirSync(path.join(DATA, "projects", "beta"), { recursive: true });
  return {
    inside: fs.realpathSync.native(path.join(DATA, "projects", "beta")),
    containing: fs.realpathSync.native(HOME),
  };
}

describe("resolvePathBoundary — 적용되지 않는 승인 보고 (T-1246)", () => {
  it("PM-07 R1 링크가 바뀐 승인은 stale 로 보고되고 경계 어디에도 없다", () => {
    const link = staleLink();
    const logger = new InMemoryStructuredLogger();
    const resolved = resolvePathBoundary({ ...base(), logger, projects: projectsWithGrants([record(link, "read")]) });
    expect(resolved.notApplied).toEqual([{ path: link, mode: "read", reason: "stale" }]);
    expect(resolved.grants.readGrants).not.toContain(link);
    expect(resolved.grants.readGrants).not.toContain(rp(path.join(tmp, "real")));
    expect(logger.snapshot().filter((e) => e.event === "path_grant.stale")).toHaveLength(1);
  });

  it("PM-06 R2 봉인 안·봉인을 품는 쓰기 승인은 sealed 로 보고되고 쓰기·읽기 어디에도 없다", () => {
    const { inside, containing } = sealedPaths();
    const logger = new InMemoryStructuredLogger();
    const resolved = resolvePathBoundary({
      ...base(),
      logger,
      projects: projectsWithGrants([record(inside, "write"), record(containing, "write")]),
    });
    expect(resolved.notApplied).toEqual([
      { path: inside, mode: "write", reason: "sealed" },
      { path: containing, mode: "write", reason: "sealed" },
    ]);
    expect(resolved.spec.writePaths).not.toContain(inside);
    expect(resolved.spec.writePaths).not.toContain(containing);
    expect(resolved.grants.readGrants).toEqual([]);
    expect(logger.snapshot().filter((e) => e.event === "sandbox.write_root_dropped")).toHaveLength(2);
  });

  it("R3 적용되는 영구·세션 승인만 있으면 보고는 비고 경계는 그대로다", () => {
    const out = path.join(tmp, "outside");
    const out2 = path.join(tmp, "outside2");
    fs.mkdirSync(out, { recursive: true });
    fs.mkdirSync(out2, { recursive: true });
    const resolved = resolvePathBoundary({
      ...base(),
      projects: projectsWithGrants([record(rp(out), "write")]),
      sessionGrants: [{ path: rp(out2), mode: "read" }],
    });
    expect(resolved.notApplied).toEqual([]);
    expect(resolved.spec.writePaths).toContain(rp(out));
    expect(resolved.grants.readGrants).toEqual([rp(out2)]);
  });

  it.runIf(process.platform === "darwin")("PM-06 MA-17 데이터 볼륨 이름으로 적힌 옛 승인은 stale 이고, 모든 신뢰의 경계가 이름 없는 뿌리를 싣는다 (T-2064)", () => {
    const real = path.join(tmp, "granted");
    fs.mkdirSync(real);
    const old = `/System/Volumes/Data${rp(real)}`;
    const resolved = resolvePathBoundary({ ...base(), projects: projectsWithGrants([record(old, "write")]) });
    expect(resolved.notApplied).toEqual([{ path: old, mode: "write", reason: "stale" }]);
    for (const trust of ["live-owner", "deferred-owner", "third-party"] as const) {
      expect(resolvePathBoundary({ ...base(), trust, projects: projectsWithGrants([]) }).grants.unnamedRoots).toEqual(["/.vol", "/.nofollow", "/.resolve"]);
    }
  });

  it("PM-04 I16 끊긴 링크 이름으로 적힌 옛 승인은 stale 이고 링크의 대상을 열지 않는다 (T-2066)", () => {
    fs.symlinkSync(path.join(tmp, "nowhere"), path.join(tmp, "dangling"));
    const old = rp(path.join(tmp, "dangling"));
    const resolved = resolvePathBoundary({ ...base(), projects: projectsWithGrants([record(old, "write")]) });
    expect(resolved.notApplied).toEqual([{ path: old, mode: "write", reason: "stale" }]);
    for (const opened of [old, rp(path.join(tmp, "nowhere"))]) expect(resolved.spec.writePaths).not.toContain(opened);
  });

  it("R4 비 live-owner 세션의 쓰기→읽기 강등은 보고하지 않는다 — 빠진 것이 아니다", () => {
    const { inside } = sealedPaths();
    const resolved = resolvePathBoundary({
      ...base(),
      trust: "deferred-owner",
      projects: projectsWithGrants([record(inside, "write")]),
    });
    expect(resolved.notApplied).toEqual([]);
    expect(resolved.grants.readGrants).toContain(inside);
  });

  it("R5 제3자 입력 세션은 기록 승인을 훑지 않으므로 보고도 없다 (PM-17 축)", () => {
    const link = staleLink();
    const { inside } = sealedPaths();
    const resolved = resolvePathBoundary({
      ...base(),
      trust: "third-party",
      projects: projectsWithGrants([record(link, "read"), record(inside, "write")]),
    });
    expect(resolved.notApplied).toEqual([]);
  });

  it("PM-07 R6 봉인 안 읽기 승인은 해석기가 빼지 않으므로 보고하지 않고, 봉인은 여전히 읽기 거부 목록에 있다", () => {
    const { inside } = sealedPaths();
    const resolved = resolvePathBoundary({ ...base(), projects: projectsWithGrants([record(inside, "read")]) });
    expect(resolved.notApplied).toEqual([]);
    expect(resolved.spec.denyReadPaths.some((denied) => isWithin(inside, denied))).toBe(true);
  });

  it("R7 봉인에 걸려 빠진 임시 구역 루트는 승인이 아니므로 보고하지 않는다", () => {
    const sealedTemp = path.join(DATA, "tmp");
    fs.mkdirSync(sealedTemp, { recursive: true });
    const logger = new InMemoryStructuredLogger();
    const resolved = resolvePathBoundary({
      ...base(),
      logger,
      tempZoneRoots: [sealedTemp],
      projects: projectsWithGrants([]),
    });
    expect(logger.snapshot().some((e) => e.event === "sandbox.write_root_dropped")).toBe(true);
    expect(resolved.notApplied).toEqual([]);
  });
});
