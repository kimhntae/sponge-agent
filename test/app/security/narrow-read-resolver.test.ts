/**
 * 해석기가 내는 좁힌 읽기 축(`SandboxSpec.narrowRead`) — run 20261109_t1162-cron-shell-network §5 R-·Z-.
 * 예약 실행(deferred-owner)·제3자 세션은 홈과 사용자별 임시 부모를 좁히고, 도구 설치 폴더·승인된 읽기·임시 구역만
 * 다시 연다. 소유자 세션은 좁히지 않는다. 봉인과 같거나 그 아래인 허용 루트는 뺀다(봉인이 이긴다, PM-06).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { buildToolReadRoots, perUserTempParent } from "../../../src/core/security/sandbox-defaults.js";
import { isWithin } from "../../../src/core/security/path-boundary.js";
import { realpathOrSelf } from "../../../src/platform/sandbox/normalize.js";
import type { PathGrant } from "../../../src/contracts/security/path-tier.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../helpers/shared-zone-fixture.js";

describe("resolvePathBoundary — 좁힌 읽기 (T-1162)", () => {
  let f: SharedZoneFixture;
  beforeEach(() => {
    f = makeSharedZoneFixture();
  });
  afterEach(() => f.cleanup());

  const read = (p: string): PathGrant => ({ path: p, mode: "read" });
  const MAC_TMPDIR = "/var/folders/ab/cd/T/";

  it("PM-25 NR-R1 소유자 세션은 좁히지 않는다", () => {
    expect(f.boundary({ trust: "live-owner" }).spec.narrowRead).toBeNull();
    expect(f.boundary({ trust: "live-owner", tempZoneRoots: ["/tmp", MAC_TMPDIR] }).spec.narrowRead).toBeNull();
  });

  it("PM-25 NR-R2 예약 실행은 홈·사용자별 임시 부모를 좁히고 도구 루트·$TMPDIR 를 다시 연다", () => {
    const { spec } = f.boundary({ trust: "deferred-owner", tempZoneRoots: ["/tmp", MAC_TMPDIR] });
    const T = realpathOrSelf(MAC_TMPDIR);
    const userTemp = perUserTempParent(T);
    expect(spec.narrowRead?.denyRoots).toEqual([f.homeDir, ...(userTemp === undefined ? [] : [userTemp])]);
    expect(spec.narrowRead?.allowRoots).toEqual(expect.arrayContaining([...buildToolReadRoots(f.homeDir), T, realpathOrSelf("/tmp")]));
  });

  it("PM-08 NR-R3 이 프로젝트의 영구 읽기 승인이 다시 연 목록에 있고, 그 밖의 것은 없다 (PM-09)", () => {
    const ref = path.join(f.homeDir, "data", "ref");
    fs.mkdirSync(ref, { recursive: true });
    const { spec, grants } = f.boundary({ trust: "deferred-owner", permanentGrants: [read(ref)] });
    expect(grants.readGrants).toEqual([ref]);
    // 다시 연 목록 = 도구 루트 + 이 세션의 읽기 승인 + 임시 구역뿐 — 다른 프로젝트의 승인이 들어올 자리가 없다.
    expect(spec.narrowRead?.allowRoots).toEqual([...buildToolReadRoots(f.homeDir), ref]);
  });

  it("PM-06 NR-R4 봉인과 같거나 그 아래인 읽기 승인은 다시 연 목록에서 빠진다 — 봉인 밖 승인은 남는다", () => {
    const ref = path.join(f.homeDir, "data", "ref");
    fs.mkdirSync(ref, { recursive: true });
    const ssh = path.join(f.homeDir, ".ssh");
    const sealedGrants = [ssh, path.join(ssh, "keys"), path.join(f.otherHome, "notes")];
    const { spec } = f.boundary({ trust: "deferred-owner", permanentGrants: [...sealedGrants, ref].map(read) });
    const allowRoots = spec.narrowRead?.allowRoots ?? [];
    for (const sealed of sealedGrants) expect(allowRoots, sealed).not.toContain(sealed);
    expect(allowRoots).toContain(ref);
    for (const root of allowRoots) {
      expect(spec.denyReadPaths.some((seal) => isWithin(root, seal)), root).toBe(false);
    }
  });

  it("PM-25 NR-R5 제3자 세션도 좁힌다", () => {
    expect(f.boundary({ trust: "third-party" }).spec.narrowRead).not.toBeNull();
  });

  it("PM-23 NR-Z1 $TMPDIR 끝 `/` 와 /var 철자가 realpath 로 맞춰진다", () => {
    const { spec } = f.boundary({ trust: "deferred-owner", tempZoneRoots: ["/tmp", MAC_TMPDIR] });
    const T = realpathOrSelf("/var/folders/ab/cd/T");
    expect(spec.narrowRead?.allowRoots).toContain(T);
    for (const p of [...(spec.narrowRead?.denyRoots ?? []), ...(spec.narrowRead?.allowRoots ?? [])]) {
      expect(p.endsWith("/"), p).toBe(false);
    }
    if (fs.existsSync("/private/var/folders")) {
      expect(spec.narrowRead?.denyRoots).toContain("/private/var/folders/ab/cd");
      expect(spec.narrowRead?.allowRoots).toContain("/private/var/folders/ab/cd/T");
    }
  });

  it("PM-23 NR-Z2 $TMPDIR 이 없거나 /tmp 이면 홈만 좁힌다", () => {
    for (const tempZoneRoots of [undefined, ["/tmp"]]) {
      const { spec } = f.boundary({ trust: "deferred-owner", ...(tempZoneRoots ? { tempZoneRoots } : {}) });
      expect(spec.narrowRead?.denyRoots, String(tempZoneRoots)).toEqual([f.homeDir]);
    }
  });

  it("PM-23 NR-Z3 $TMPDIR 이 /var/folders 밖(홈 아래)이면 사용자별 부모를 좁히지 않고, 그 경로를 다시 연다", () => {
    const homeTmp = path.join(f.homeDir, "tmp");
    fs.mkdirSync(homeTmp, { recursive: true });
    const { spec } = f.boundary({ trust: "deferred-owner", tempZoneRoots: ["/tmp", homeTmp] });
    expect(spec.narrowRead?.denyRoots).toEqual([f.homeDir]);
    expect(spec.narrowRead?.allowRoots).toContain(homeTmp);
  });
});
