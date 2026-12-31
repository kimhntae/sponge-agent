import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  resolvePathBoundary,
  type ResolveSandboxParams,
  type SandboxProjectSource,
} from "../../../src/app/security/sandbox-resolver.js";
import { DEFAULT_SANDBOX_CONFIG } from "../../../src/contracts/config/sandbox-config.js";
import type { ProjectManifest } from "../../../src/contracts/projects/manifest.js";
import { makeTempDir, cleanupDir } from "../../helpers/temp-dir.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { decidePathTier } from "../../../src/core/security/path-tier.js";
import { NARROWEST_TRUST } from "../../../src/contracts/projects/context.js";

/**
 * 임시 구역(명세 PM-23) — 해석기가 `tempZoneRoots`를 쓰기 목록에 더하고, 같은 목록을 보는 판정 함수가 같은 답을 낸다.
 *
 * 구역 루트 `T`는 이 파일의 임시 루트 아래 `zone` 폴더다(집·데이터 폴더와 겹치지 않는다). 데이터 폴더가 `T`를 품는
 * 경우(R-5)와 `T`가 봉인 안인 경우(R-6)는 `T`를 바꿔서 만든다. 실제 `/tmp`는 쓰지 않는다 — 해석기가 값을 주입받으므로
 * 호스트(macOS `/private/tmp`, Linux CI의 `/tmp` 아래 데이터 폴더)에 결과가 묶이지 않는다.
 */

function manifest(name: string): ProjectManifest {
  return {
    name,
    createdAt: "2026-01-01",
    templateVersion: 1,
    agent: {} as ProjectManifest["agent"],
  };
}

let tmp: string;
let HOME: string;
let DATA: string;
let T: string;
let realT: string;

beforeEach(() => {
  tmp = makeTempDir("sponge-temp-zone-");
  HOME = path.join(tmp, "home", "u");
  DATA = path.join(HOME, ".sponge");
  T = path.join(tmp, "zone");
  fs.mkdirSync(T, { recursive: true });
  realT = fs.realpathSync.native(T);
});

afterEach(() => cleanupDir(tmp));

const rp = (p: string): string => path.join(fs.realpathSync.native(tmp), path.relative(tmp, p));

function projects(): SandboxProjectSource {
  return {
    projectDir: (name) => path.join(DATA, "projects", name),
    loadManifest: (name) => ({ ok: true, value: manifest(name) }),
  };
}

type Over = Partial<ResolveSandboxParams>;

/** The project folders pinned around the approval record in every session (T-1187) — not zone roots. */
// T-1559: only the home is pinned; `skills/` was pinned too while the approval record lived there (T-1187).
const projectPins = (): string[] => [rp(path.join(DATA, "projects", "alpha"))];
/** The zone roots on the `denyUnlinkPaths` axis — the axis minus the project pins. */
const zoneUnlink = (r: ReturnType<typeof boundary>): readonly string[] =>
  r.spec.denyUnlinkPaths.filter((p) => !projectPins().includes(p));

function boundary(over: Over = {}) {
  return resolvePathBoundary({
    config: DEFAULT_SANDBOX_CONFIG,
    homeDir: HOME,
    spongeDataDir: DATA,
    trust: "live-owner",
    gatewayPort: null,
    mcpPort: null,
    guideDir: null,
    bundledSkillsDir: null,
    bypassOn: false,
    sessionKey: "project:alpha:cli",
    projects: projects(),
    tempZoneRoots: [T],
    ...over,
  });
}

const tier = (r: ReturnType<typeof boundary>, p: string, mode: "read" | "write") =>
  decidePathTier({ path: p, mode }, r.spec, r.grants);

describe("임시 구역 — 해석기 (PM-23)", () => {
  it("PM-23 R-1 소유자 세션 — 쓰기 목록에 realpath(T)가 한 번 들어가고 집·공유 폴더도 그대로다", () => {
    const { spec } = boundary();
    expect(spec.writePaths.filter((p) => p === realT)).toHaveLength(1);
    expect(spec.writePaths).toContain(rp(path.join(DATA, "projects", "alpha")));
    expect(spec.writePaths).toContain(rp(path.join(DATA, "shared", "alpha")));
  });

  it("PM-23 R-2 예약 실행 — 승인 없이도 구역이 열리고, 다른 경로의 쓰기 승인은 여전히 읽기로 강등된다", () => {
    const other = path.join(tmp, "other");
    fs.mkdirSync(other, { recursive: true });
    const realOther = fs.realpathSync.native(other);
    const { spec, grants } = boundary({
      trust: "deferred-owner",
      sessionGrants: [{ path: realOther, mode: "write" }],
    });
    expect(spec.writePaths).toContain(realT);
    expect(spec.writePaths).not.toContain(realOther);
    expect(grants.readGrants).toContain(realOther);
  });

  it("PM-16 PM-17 R-3 제3자 입력·신뢰 미설정 세션 — 쓰기 목록에도 읽기 재허용에도 구역이 없다", () => {
    for (const trust of ["third-party", NARROWEST_TRUST.trust] as const) {
      const { spec } = boundary({ trust });
      expect(spec.writePaths, trust).not.toContain(realT);
      expect([...spec.writePaths, ...spec.allowReadPaths].some((p) => p.startsWith(realT)), trust).toBe(false);
    }
  });

  it("PM-23 R-4 tempZoneRoots를 생략하거나 빈 목록으로 주면 구역이 없고 경고도 없다", () => {
    for (const tempZoneRoots of [undefined, []]) {
      const logger = new InMemoryStructuredLogger();
      const { spec } = boundary({ tempZoneRoots, logger });
      expect(spec.writePaths, String(tempZoneRoots)).not.toContain(realT);
      expect(logger.snapshot().filter((e) => e.event === "sandbox.write_root_dropped")).toHaveLength(0);
    }
  });

  it("PM-06 R-5 T가 봉인(데이터 폴더)을 품으면 구역을 끄고 경고한다 — 로그에 경로 없음", () => {
    const logger = new InMemoryStructuredLogger();
    const { spec } = boundary({ tempZoneRoots: [tmp], logger });
    expect(spec.writePaths).not.toContain(fs.realpathSync.native(tmp));
    const dropped = logger.snapshot().filter((e) => e.event === "sandbox.write_root_dropped");
    expect(dropped).toHaveLength(1);
    expect(JSON.stringify(dropped)).not.toContain(tmp);
  });

  it("PM-06 R-6 T가 봉인 안이면 구역을 끄고 경고한다", () => {
    const sealed = path.join(DATA, "projects", "beta");
    fs.mkdirSync(sealed, { recursive: true });
    const logger = new InMemoryStructuredLogger();
    const { spec } = boundary({ tempZoneRoots: [sealed], logger });
    expect(spec.writePaths).not.toContain(fs.realpathSync.native(sealed));
    expect(logger.snapshot().filter((e) => e.event === "sandbox.write_root_dropped")).toHaveLength(1);
  });

  it("PM-23 R-7 T를 가리키는 심볼릭 링크를 줘도 쓰기 목록에는 실경로가 들어간다", () => {
    const link = path.join(tmp, "zone-link");
    fs.symlinkSync(T, link);
    const { spec } = boundary({ tempZoneRoots: [link] });
    expect(spec.writePaths).toContain(realT);
    expect(spec.writePaths).not.toContain(link);
  });

  it("PM-14 R-8 bypass 세션 — 구역은 쓰기 목록과 폴더 자체 삭제 거부(denyUnlinkPaths, T-077)에 한 원소씩만 늘고 나머지 스펙은 구역이 없을 때와 같다", () => {
    const on = boundary({ bypassOn: true });
    const off = boundary({ bypassOn: true, tempZoneRoots: [] });
    expect(on.spec.writePaths.filter((p) => !off.spec.writePaths.includes(p))).toEqual([realT]);
    expect(on.spec.denyUnlinkPaths.filter((p) => !off.spec.denyUnlinkPaths.includes(p))).toEqual([realT]);
    expect({ ...on.spec, writePaths: [], denyUnlinkPaths: [] }).toEqual({ ...off.spec, writePaths: [], denyUnlinkPaths: [] });
  });
});

describe("임시 구역 — 루트가 여럿일 때 (PM-23 /tmp 와 $TMPDIR)", () => {
  let T2: string;
  let realT2: string;
  const droppedCount = (logger: InMemoryStructuredLogger): number =>
    logger.snapshot().filter((e) => e.event === "sandbox.write_root_dropped").length;

  beforeEach(() => {
    T2 = path.join(tmp, "zone2");
    fs.mkdirSync(T2, { recursive: true });
    realT2 = fs.realpathSync.native(T2);
  });

  it("PM-23 RZ-1 소유자 — 두 루트가 각각 한 번씩 쓰기 목록과 구역 필드에 들어가고 경고는 없다", () => {
    const logger = new InMemoryStructuredLogger();
    const { spec, grants } = boundary({ tempZoneRoots: [T, T2], logger });
    expect(spec.writePaths.filter((p) => p === realT)).toHaveLength(1);
    expect(spec.writePaths.filter((p) => p === realT2)).toHaveLength(1);
    expect(grants.tempZones).toEqual([realT, realT2]);
    expect(spec.writePaths).toContain(rp(path.join(DATA, "projects", "alpha")));
    expect(droppedCount(logger)).toBe(0);
  });

  it("PM-23 RZ-2 같은 실경로(링크로 가리킨 같은 폴더)는 한 번만 들어간다", () => {
    const link = path.join(tmp, "zone-link2");
    fs.symlinkSync(T, link);
    const { spec, grants } = boundary({ tempZoneRoots: [T, link] });
    expect(spec.writePaths.filter((p) => p === realT)).toHaveLength(1);
    expect(grants.tempZones).toEqual([realT]);
  });

  it("PM-06 PM-23 RZ-3 봉인 안의 루트는 걸러지고 경고 1회, 나머지 루트는 열린다", () => {
    const sealed = path.join(DATA, "projects", "beta");
    fs.mkdirSync(sealed, { recursive: true });
    const logger = new InMemoryStructuredLogger();
    const { spec, grants } = boundary({ tempZoneRoots: [T, sealed], logger });
    expect(spec.writePaths).not.toContain(fs.realpathSync.native(sealed));
    expect(grants.tempZones).toEqual([realT]);
    expect(droppedCount(logger)).toBe(1);
  });

  it("PM-06 PM-23 RZ-4 봉인을 품는 루트는 걸러지고 경고 1회", () => {
    const logger = new InMemoryStructuredLogger();
    const { spec, grants } = boundary({ tempZoneRoots: [T, tmp], logger });
    expect(spec.writePaths).not.toContain(fs.realpathSync.native(tmp));
    expect(grants.tempZones).toEqual([realT]);
    expect(droppedCount(logger)).toBe(1);
  });

  it("PM-06 PM-23 RZ-5 걸러질 루트가 둘이면 경고도 루트마다 1회씩 둘이다", () => {
    const sealed = path.join(DATA, "projects", "beta");
    fs.mkdirSync(sealed, { recursive: true });
    const logger = new InMemoryStructuredLogger();
    const { grants } = boundary({ tempZoneRoots: [T, sealed, tmp], logger });
    expect(grants.tempZones).toEqual([realT]);
    expect(droppedCount(logger)).toBe(2);
  });

  it("PM-23 RZ-6 예약 실행 — 두 루트 모두 승인 없이 쓰기 목록에 있다", () => {
    const { spec, grants } = boundary({ trust: "deferred-owner", tempZoneRoots: [T, T2] });
    expect(spec.writePaths).toEqual(expect.arrayContaining([realT, realT2]));
    expect(grants.tempZones).toEqual([realT, realT2]);
  });

  it("PM-16 PM-17 PM-23 RZ-7 제3자 입력 세션 — 어느 루트도 열리지 않고 경고도 없다", () => {
    const logger = new InMemoryStructuredLogger();
    const { spec, grants } = boundary({ trust: "third-party", tempZoneRoots: [T, T2], logger });
    expect(spec.writePaths).not.toContain(realT);
    expect(spec.writePaths).not.toContain(realT2);
    expect(grants.tempZones).toEqual([]);
    expect(droppedCount(logger)).toBe(0);
  });

  it("PM-23 RZ-8 tempZoneRoots 를 생략하거나 빈 목록으로 주면 구역이 없고 경고도 없다", () => {
    for (const tempZoneRoots of [undefined, []]) {
      const logger = new InMemoryStructuredLogger();
      const { spec, grants } = boundary({ tempZoneRoots, logger });
      expect(spec.writePaths).not.toContain(realT);
      expect(grants.tempZones).toEqual([]);
      expect(droppedCount(logger)).toBe(0);
    }
  });
});

describe("임시 구역 — 판정 입력의 구역 필드 (PM-23)", () => {
  it("PM-23 C-1a 구역을 쓰기 목록에 넣은 세션만 판정 입력에 그 실경로가 실린다", () => {
    expect(boundary().grants.tempZones).toEqual([realT]);
    expect(boundary({ trust: "deferred-owner" }).grants.tempZones).toEqual([realT]);
  });

  it("PM-16 PM-17 C-15 제3자 입력·신뢰 미설정 세션은 구역 필드가 null 이다", () => {
    for (const trust of ["third-party", NARROWEST_TRUST.trust] as const) {
      expect(boundary({ trust }).grants.tempZones, trust).toEqual([]);
    }
  });

  it("PM-06 C-16·C-17 구역이 봉인 안이거나 봉인을 품어 열리지 않은 환경은 구역 필드가 null 이다", () => {
    const sealed = path.join(DATA, "projects", "beta");
    fs.mkdirSync(sealed, { recursive: true });
    expect(boundary({ tempZoneRoots: [sealed] }).grants.tempZones).toEqual([]);
    expect(boundary({ tempZoneRoots: [tmp] }).grants.tempZones).toEqual([]);
    expect(boundary({ tempZoneRoots: [] }).grants.tempZones).toEqual([]);
  });

  it("PM-23 C-18 커널에 넘기는 스펙에는 구역 필드가 없고, 구역은 쓰기 목록에 한 번만 있다", () => {
    const { spec } = boundary();
    expect("tempZones" in spec).toBe(false);
    expect(spec.writePaths.filter((p) => p === realT)).toHaveLength(1);
  });
});

describe("임시 구역 — 판정 (PM-23)", () => {
  it("PM-23 PM-09 P-1·P-2 C-1a 소유자 — 구역 아래 쓰기·읽기는 묻지 않고, 규칙 라벨은 승인과 다른 temp-zone 이다", () => {
    const r = boundary();
    expect(tier(r, path.join(realT, "a", "b.py"), "write")).toEqual({ tier: "free", rule: "temp-zone" });
    expect(tier(r, path.join(realT, "a", "b.py"), "read")).toEqual({ tier: "free", rule: "temp-zone" });
  });

  it("PM-23 C-1a 예약 실행에서도 구역 판정의 라벨은 temp-zone 이다", () => {
    const r = boundary({ trust: "deferred-owner" });
    expect(tier(r, path.join(realT, "x"), "write")).toEqual({ tier: "free", rule: "temp-zone" });
  });

  it("PM-06 P-3 구역 안의 심볼릭 링크가 봉인을 가리키면 실경로로 거부된다 — bypass로도 뒤집히지 않는다", () => {
    const sealed = path.join(DATA, "projects", "beta");
    fs.mkdirSync(sealed, { recursive: true });
    const link = path.join(T, "link");
    fs.symlinkSync(sealed, link);
    const resolved = fs.realpathSync.native(link);
    for (const bypassOn of [false, true]) {
      const r = boundary({ bypassOn });
      expect(tier(r, resolved, "write"), String(bypassOn)).toEqual({ tier: "hard", rule: "write-sealed" });
      expect(tier(r, resolved, "read"), String(bypassOn)).toEqual({ tier: "hard", rule: "read-denied" });
    }
  });

  it("PM-16 PM-17 P-4 제3자 입력 세션 — 구역 읽기·쓰기 모두 묻지 않고 거부된다", () => {
    const r = boundary({ trust: "third-party" });
    expect(tier(r, path.join(realT, "x"), "write")).toEqual({ tier: "hard", rule: "third-party-outside" });
    expect(tier(r, path.join(realT, "x"), "read")).toEqual({ tier: "hard", rule: "third-party-outside" });
  });

  it("PM-04 PM-05 P-5 이름이 T로 시작하는 형제 경로는 구역이 아니다 — 여전히 묻는다", () => {
    const r = boundary();
    expect(tier(r, `${realT}-sib/x`, "write")).toEqual({ tier: "ask", rule: "outside" });
  });

  it("PM-09 P-6 T의 상위 폴더로 넓어지지 않는다", () => {
    const r = boundary();
    expect(tier(r, path.join(path.dirname(realT), "x"), "write")).toEqual({ tier: "ask", rule: "outside" });
  });

  it("PM-23 P-7 tempZoneRoots 없이 만든 스펙은 구역 경로 쓰기를 여전히 묻는다", () => {
    const r = boundary({ tempZoneRoots: [] });
    expect(tier(r, path.join(realT, "x"), "write")).toEqual({ tier: "ask", rule: "outside" });
  });
});

describe("구역 폴더 자체 삭제 거부 축 denyUnlinkPaths (T-077, PM-23·PM-07)", () => {
  it("PM-23 SR-1 소유자 세션 — 쓰기 목록에 넣은 구역 루트가 그대로 실린다", () => {
    expect(zoneUnlink(boundary())).toEqual([realT]);
    // T-1187: the project pins ride on the same axis, after the zone roots.
    expect(boundary().spec.denyUnlinkPaths).toEqual([realT, ...projectPins()]);
  });

  it("PM-07 SR-2 루트와 같거나 루트를 품는 쓰기 승인이 있으면 빠지고, 루트 아래만 덮는 승인이면 남는다", () => {
    const same = boundary({ sessionGrants: [{ path: realT, mode: "write" }] });
    expect(zoneUnlink(same)).toEqual([]);
    // A parent that does not hold the sealed data folder (the test root does, so its grant would be dropped).
    const outer = path.join(tmp, "outer");
    fs.mkdirSync(path.join(outer, "zone"), { recursive: true });
    const parent = boundary({
      tempZoneRoots: [path.join(outer, "zone")],
      sessionGrants: [{ path: rp(outer), mode: "write" }],
    });
    expect(zoneUnlink(parent)).toEqual([]);
    fs.mkdirSync(path.join(T, "sub"));
    const below = boundary({ sessionGrants: [{ path: path.join(realT, "sub"), mode: "write" }] });
    expect(zoneUnlink(below)).toEqual([realT]);
    const readOnly = boundary({ sessionGrants: [{ path: realT, mode: "read" }] });
    expect(zoneUnlink(readOnly)).toEqual([realT]);
  });

  it("PM-23 SR-4 뷰의 tmpdirZone — `/tmp` 가 아닌 구역 루트가 열렸을 때만 그 실경로, 아니면 없다", () => {
    // `/tmp` stands first like `buildTempZoneRoots` puts it; `T` plays `$TMPDIR`.
    expect(boundary({ tempZoneRoots: ["/tmp", T] }).grants.tmpdirZone).toBe(realT);
    expect(boundary({ tempZoneRoots: ["/tmp"] }).grants.tmpdirZone).toBeUndefined();
    expect(boundary({ trust: "third-party", tempZoneRoots: ["/tmp", T] }).grants.tmpdirZone).toBeUndefined();
  });

  it("PM-16 SR-3 제3자 입력 세션·구역 없음 — 거부할 루트도 없다", () => {
    expect(zoneUnlink(boundary({ trust: "third-party" }))).toEqual([]);
    expect(zoneUnlink(boundary({ tempZoneRoots: [] }))).toEqual([]);
  });
});
