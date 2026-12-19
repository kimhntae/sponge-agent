import { describe, it, expect } from "vitest";
import path from "node:path";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import {
  buildDataDirReadHoles,
  buildDefaultDenyReadPaths,
  homePinnedFolders,
} from "../../../src/core/security/sandbox-defaults.js";
import { isReadDenied } from "../../../src/core/security/path-boundary.js";
import { decidePathTier } from "../../../src/core/security/path-tier.js";
import type { SandboxSpec } from "../../../src/contracts/security/sandbox.js";
import type { PathGrantView } from "../../../src/contracts/security/path-tier.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";

const ctx = { homeDir: "/home/u", spongeDataDir: "/home/u/.sponge" };

describe("buildDefaultDenyReadPaths", () => {
  it("자격증명 경로를 포함한다", () => {
    const paths = buildDefaultDenyReadPaths(ctx);
    for (const expected of [
      "/home/u/.ssh",
      "/home/u/.aws",
      "/home/u/.gnupg",
      "/home/u/.netrc",
      "/home/u/.config/gh",
      "/home/u/.kube",
      "/home/u/.docker",
      "/home/u/Library/Keychains",
    ]) {
      expect(paths).toContain(expected);
    }
  });

  // 에이전트가 자기 OAuth 토큰·API 키를 읽어 유출하는 경로. 자격증명 목록에서
  // 흔히 빠지지만 개인 비서에서는 가장 가까운 표적이다.
  it("에이전트 자체 시크릿을 포함한다", () => {
    const paths = buildDefaultDenyReadPaths(ctx);
    expect(paths).toContain("/home/u/.claude");
    expect(paths).toContain("/home/u/.claude.json");
    expect(paths).toContain("/home/u/.config/anthropic");
  });

  // 데이터 디렉토리 봉인(project-fs-boundary D-A3) — 설정·타 프로젝트·transcript를 한 항목으로.
  it("sponge 데이터 디렉토리 전체를 포함한다", () => {
    expect(buildDefaultDenyReadPaths(ctx)).toContain("/home/u/.sponge");
  });

  it("재허용은 현재 프로젝트와 사용자 스킬 두 곳뿐이다", () => {
    expect(
      buildDataDirReadHoles({
        spongeDataDir: "/home/u/.sponge",
        currentProjectDir: "/home/u/.sponge/projects/daily",
        sharedZoneReadable: false,
      }),
    ).toEqual(["/home/u/.sponge/projects/daily", "/home/u/.sponge/shared/skills"]);
  });

  it("PM-06 보관 폴더는 커널 봉인이 다시 여는 경로에 들어 있지 않다", () => {
    const layout = dataLayout("/home/u/.sponge");
    const archive = layout.projectArchive("news", "20261013-030405").dir;
    const within = (child: string, parent: string): boolean => child === parent || child.startsWith(parent + path.sep);
    // 읽기 봉인 대상(데이터 폴더)이 보관 폴더의 조상이다
    expect(buildDefaultDenyReadPaths(ctx).some((denied) => within(archive, denied))).toBe(true);
    // 다시 여는 경로는 같은 이름으로 다시 만든 프로젝트의 집이어도 보관 폴더와 조상·자손 관계가 아니다
    for (const currentProjectDir of [layout.projectHome("daily"), layout.projectHome("news")]) {
      for (const hole of buildDataDirReadHoles({ spongeDataDir: layout.root, currentProjectDir, sharedZoneReadable: true })) {
        expect(within(archive, hole), hole).toBe(false);
        expect(within(hole, archive), hole).toBe(false);
      }
    }
    // 쓰기가 통째로 거부되는 state/ 가 보관 폴더의 조상이다
    expect(within(archive, layout.stateDir)).toBe(true);
  });

  it("모든 경로가 절대경로다", () => {
    for (const p of buildDefaultDenyReadPaths(ctx)) {
      expect(path.isAbsolute(p)).toBe(true);
    }
  });
});

// 기본 `~/.sponge` 상시 봉인 — run 20260929_default-sponge-seal §5 S1~S6 (2026-09-28 F-8).
describe("기본 ~/.sponge 상시 봉인 (F-8)", () => {
  const home = "/home/u";
  /** 변경 전 기본 배포 목록 — 자격증명 → 에이전트 시크릿 → 데이터 디렉토리. */
  const BEFORE_DEFAULT = [
    "/home/u/.ssh",
    "/home/u/.aws",
    "/home/u/.gnupg",
    "/home/u/.netrc",
    "/home/u/.config/gh",
    "/home/u/.kube",
    "/home/u/.docker",
    "/home/u/Library/Keychains",
    "/home/u/.cargo/credentials",
    "/home/u/.cargo/credentials.toml",
    "/home/u/.claude",
    "/home/u/.claude.json",
    "/home/u/.config/anthropic",
    "/home/u/.sponge",
  ];

  const specFor = (spongeDataDir: string, currentProjectDir: string): SandboxSpec => makeSandboxSpec({
    writePaths: [currentProjectDir],
    denyReadPaths: buildDefaultDenyReadPaths({ homeDir: home, spongeDataDir }),
    allowReadPaths: buildDataDirReadHoles({ spongeDataDir, currentProjectDir, sharedZoneReadable: false }),
  });

  it("PM-06 기본 배포 봉인 목록은 변경 전과 원소·순서가 같다 (G3)", () => {
    const paths = buildDefaultDenyReadPaths({ homeDir: home, spongeDataDir: "/home/u/.sponge" });
    expect(paths).toEqual(BEFORE_DEFAULT);
    expect(paths.filter((p) => p === "/home/u/.sponge")).toHaveLength(1);
  });

  it("PM-06 SPONGE_DATA_DIR이 바깥이어도 ~/.sponge는 봉인된다 (F-8)", () => {
    const paths = buildDefaultDenyReadPaths({ homeDir: home, spongeDataDir: "/tmp/data" });
    expect(paths).toEqual([...BEFORE_DEFAULT.slice(0, -1), "/tmp/data", "/home/u/.sponge"]);
  });

  it("PM-06 안쪽 배치에서도 ~/.sponge는 봉인된다", () => {
    const paths = buildDefaultDenyReadPaths({ homeDir: home, spongeDataDir: "/home/u/.sponge/dev" });
    expect(paths.slice(-2)).toEqual(["/home/u/.sponge/dev", "/home/u/.sponge"]);
    expect(paths.filter((p) => p.startsWith("/home/u/.sponge"))).toHaveLength(2);
  });

  it("PM-06 PM-14 바깥 배치 — 기본 설정은 거부, 현재 프로젝트·스킬은 허용", () => {
    const spec = specFor("/tmp/data", "/tmp/data/projects/p");
    for (const denied of [
      "/home/u/.sponge/sponge.config.json",
      "/home/u/.sponge/projects/x/a",
      "/home/u/.sponge/shared/skills/s/SKILL.md", // 원래 설치의 스킬 — 의도된 거부
      "/tmp/data/sponge.config.json",
      "/tmp/data/projects/q/a",
      "/home/u/.ssh/id_rsa",
    ]) {
      expect(isReadDenied(denied, spec), denied).toBe(true);
    }
    for (const allowed of ["/tmp/data/projects/p/a", "/tmp/data/shared/skills/s/SKILL.md"]) {
      expect(isReadDenied(allowed, spec), allowed).toBe(false);
    }
  });

  it("PM-06 안쪽 배치 — 더 깊은 현재 프로젝트 재허용이 ~/.sponge 봉인을 이긴다", () => {
    const spec = specFor("/home/u/.sponge/dev", "/home/u/.sponge/dev/projects/p");
    for (const allowed of ["/home/u/.sponge/dev/projects/p/a", "/home/u/.sponge/dev/shared/skills/s/SKILL.md"]) {
      expect(isReadDenied(allowed, spec), allowed).toBe(false);
    }
    for (const denied of [
      "/home/u/.sponge/sponge.config.json",
      "/home/u/.sponge/dev/sponge.config.json",
      "/home/u/.sponge/dev/projects/q/a",
    ]) {
      expect(isReadDenied(denied, spec), denied).toBe(true);
    }
  });

  it("PM-06 기본 배치 — 재허용 판정 변화 없음", () => {
    const spec = specFor("/home/u/.sponge", "/home/u/.sponge/projects/p");
    expect(isReadDenied("/home/u/.sponge/projects/p/a", spec)).toBe(false);
    expect(isReadDenied("/home/u/.sponge/shared/skills/s/SKILL.md", spec)).toBe(false);
    expect(isReadDenied("/home/u/.sponge/sponge.config.json", spec)).toBe(true);
    expect(isReadDenied("/home/u/.sponge/projects/q/a", spec)).toBe(true);
  });

  it("PM-06 PM-14 쓰기 — 바깥 배치에서 ~/.sponge 쓰기는 hard, 현재 프로젝트 쓰기는 유지", () => {
    const view = (projectDir: string): PathGrantView => ({
      home: projectDir,
      ownSharedDir: null,
      sharedZone: { dir: "/tmp/data/shared", userSkillsDir: "/tmp/data/shared/skills" },
      readGrants: [],
      degraded: false,
      outsideAskable: true,
      bypass: null,
      tempZones: [],
    });
    const outer = specFor("/tmp/data", "/tmp/data/projects/p");
    expect(
      decidePathTier({ path: "/home/u/.sponge/sponge.config.json", mode: "write" }, outer, view("/tmp/data/projects/p")),
    ).toEqual({ tier: "hard", rule: "write-sealed" });
    expect(
      decidePathTier({ path: "/tmp/data/projects/p/a", mode: "write" }, outer, view("/tmp/data/projects/p")).tier,
    ).toBe("free");

    const nested = specFor("/home/u/.sponge/dev", "/home/u/.sponge/dev/projects/p");
    expect(
      decidePathTier(
        { path: "/home/u/.sponge/dev/projects/p/a", mode: "write" },
        nested,
        view("/home/u/.sponge/dev/projects/p"),
      ).tier,
    ).toBe("free");
  });
});

// The purity of the core sandbox modules (no fs/child_process/os import) reads the sources as text:
// test/tooling/core/security/sandbox-defaults.test.ts.

/** 공용 구역의 재허용 — 제3자 입력 세션에는 열지 않고, 그 안의 사용자 스킬은 언제나 연다 (PM-18). */
describe("buildDataDirReadHoles — 공용 구역", () => {
  const context = { spongeDataDir: "/home/u/.sponge", currentProjectDir: "/home/u/.sponge/projects/daily" };

  it("PM-18 C-05 sharedZoneReadable:false면 공용 구역이 재허용에 없다 (R-3)", () => {
    const holes = buildDataDirReadHoles({ ...context, sharedZoneReadable: false });
    expect(holes).not.toContain("/home/u/.sponge/shared");
    expect(holes.some((hole) => hole.startsWith("/home/u/.sponge/shared/") && hole !== "/home/u/.sponge/shared/skills")).toBe(false);
  });

  it("PM-18 PM-06 C-06 사용자 스킬은 참·거짓 모두 열리고, 공용 구역은 참일 때만 열린다 (R-4)", () => {
    const open = buildDataDirReadHoles({ ...context, sharedZoneReadable: true });
    const closed = buildDataDirReadHoles({ ...context, sharedZoneReadable: false });
    expect(open).toContain("/home/u/.sponge/shared/skills");
    expect(closed).toContain("/home/u/.sponge/shared/skills");
    expect(open).toContain("/home/u/.sponge/shared");
    // 옛 위치는 어느 쪽에도 없다 — 옛 배치를 함께 읽지 않는다.
    expect([...open, ...closed]).not.toContain("/home/u/.sponge/skills");
  });

  it("C-06 인자를 빼면 컴파일되지 않는다 — 기본값이 넓은 쪽으로 새지 않게", () => {
    // @ts-expect-error sharedZoneReadable 은 필수다
    buildDataDirReadHoles(context);
  });
});

describe("고정 폴더 — 집 고정 (T-1559·T-1608)", () => {
  const H = "/d/projects/alpha";
  const S = `${H}/skills`;

  // T-1559: the approval record left the home, so `skills/` is no longer pinned (AR-1 asserted record + [skills/, home]).
  // T-1608: the helpers that created and watched pinned folders under a write root (AR-2~AR-5, PF-1~PF-3) left with it.
  it("SA-20 집 고정은 집 하나 — skills/ 는 내지 않는다", () => {
    expect(homePinnedFolders(H)).toEqual([H]);
    expect(homePinnedFolders(H)).not.toContain(S);
  });
});
