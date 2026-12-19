/**
 * 변수로 가린 임시 구역 폴더 자체의 삭제·이동 (T-077, 명세 PM-04·PM-23) — 순수 층.
 *
 * 게이트 쪽은 맨 앞 `$TMPDIR`·`${TMPDIR}` 를 Gateway 시작 때 정한 구역 루트로 푸는 세 읽기(쓰기 대상·리터럴·삭제 대상),
 * 커널 쪽은 `denyUnlinkPaths` 가 Seatbelt 에 내는 줄과 한 번 승인(`extendKernelForOnce`)의 뺄셈을 본다.
 * 실제 커널 동작은 `test/adapters/tools/bash/temp-zone-kernel.test.ts` K-6·K-7·K-G1, 게이트 판정은
 * `temp-zone-gate-multi.test.ts` GZ-10·GZ-12·GZ-13 이 본다.
 */
import { describe, expect, it } from "vitest";
import { resolveLiteralPath } from "../../../src/core/security/literal-path.js";
import { listLiteralPaths, listRemovalTargets } from "../../../src/core/security/path-escape.js";
import { listWriteTargets, readShellPieces } from "../../../src/core/security/shell-write-targets.js";
import { privateFileLooksWritten } from "../../../src/core/security/private-file-write.js";
import {
  buildTempZoneRoots,
  tmpdirZoneRoot,
  zoneRootsNotGranted,
} from "../../../src/core/security/sandbox-defaults.js";
import { buildSeatbeltProfile } from "../../../src/core/security/sandbox-profile.js";
import { kernelFingerprint } from "../../../src/adapters/tools/bash/persistent-shell.js";
import { extendKernelForOnce } from "../../../src/adapters/tools/bash/one-shot.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";

const H = "/H";
const Z = "/zz-t077/z/T";

describe("resolveLiteralPath — 맨 앞 $TMPDIR (T-077)", () => {
  it("PM-23 LP-T1 맨 앞 `$TMPDIR`·`${TMPDIR}` 는 구역 루트로 풀린다", () => {
    expect(resolveLiteralPath("$TMPDIR", H, Z)).toBe(Z);
    expect(resolveLiteralPath("${TMPDIR}", H, Z)).toBe(Z);
    expect(resolveLiteralPath("$TMPDIR/", H, Z)).toBe(Z);
    expect(resolveLiteralPath("$TMPDIR/a/b", H, Z)).toBe(`${Z}/a/b`);
  });

  it("PM-23 LP-T2 다른 변수·맨 앞이 아닌 자리는 풀지 않는다", () => {
    for (const token of ["$TMPDIRX/a", "${TMPDIRX}", "$TMPDIR_X", "x$TMPDIR", "${TMPDIR_OLD}/a"]) {
      expect(resolveLiteralPath(token, H, Z), token).toBeUndefined();
    }
  });

  it("PM-23 LP-T3 구역 루트가 없으면(구역이 `/tmp` 하나) 풀지 않고 `$HOME` 풀이는 그대로다", () => {
    expect(resolveLiteralPath("$TMPDIR", H, undefined)).toBeUndefined();
    expect(resolveLiteralPath("${TMPDIR}/a", H)).toBeUndefined();
    expect(resolveLiteralPath("$HOME/a", H, Z)).toBe(resolveLiteralPath("$HOME/a", H));
  });
});

describe("세 읽기가 같은 단어를 같은 경로로 본다 (T-077)", () => {
  const bases = { homeDir: H, tmpDir: Z };

  it("PM-23 PE-T1 쓰기 대상·리터럴·삭제 대상", () => {
    expect(listWriteTargets(`echo x > "$TMPDIR"/a`, bases)).toEqual([`${Z}/a`]);
    expect(listWriteTargets(`echo x > \${TMPDIR}/a`, bases)).toEqual([`${Z}/a`]);
    expect(listLiteralPaths(`cat "$TMPDIR"/a`, bases)).toEqual([`${Z}/a`]);
    expect(listLiteralPaths(`cat \${TMPDIR}/a`, bases)).toEqual([`${Z}/a`]);
    expect(listRemovalTargets(`rm -rf "$TMPDIR"`, bases)).toEqual([Z]);
    expect(listRemovalTargets(`mv "\${TMPDIR}" /x`, bases)).toEqual([Z, "/x"]);
  });

  it("PM-23 PE-T2 숫자 앞 리다이렉트 — fd 숫자가 경로에 섞이지 않는다", () => {
    expect(listWriteTargets(`cmd 2>"$TMPDIR"/e`, bases)).toEqual([`${Z}/e`]);
    expect(listWriteTargets(`cmd 2>"$TMPDIR"`, bases)).toEqual([Z]);
  });

  it("PM-23 PE-T3 구역 루트가 없으면 세 읽기 모두 `$TMPDIR` 을 내지 않는다", () => {
    expect(listWriteTargets(`echo x > "$TMPDIR"/a`, { homeDir: H })).toEqual([]);
    expect(listLiteralPaths(`cat "$TMPDIR"/a`, { homeDir: H })).toEqual([]);
    expect(listRemovalTargets(`rm -rf "$TMPDIR"`, { homeDir: H })).toEqual([]);
  });

  it("PM-25 PE-T4 `homePrefixed` 의 뜻은 그대로다 — `$TMPDIR` 대상은 따로 표시되고 예약 실행의 사유 고르기는 변하지 않는다", () => {
    const [target] = readShellPieces(`echo x > "$TMPDIR"/a`)[0]!.writeTargets;
    expect(target).toMatchObject({ literal: false, homePrefixed: false, tmpPrefixed: true });
    // A target that is not literal still counts as a possible personal-layer write, as before T-077.
    expect(privateFileLooksWritten(`echo x > "$TMPDIR"/a`)).toBe(true);
  });
});

describe("구역 루트 목록 (T-077)", () => {
  it("PM-23 SD-T1 `$TMPDIR` 구역 루트는 `/tmp` 가 아닌 루트이고, `/tmp` 하나뿐이면 없다", () => {
    expect(tmpdirZoneRoot(["/tmp"])).toBeUndefined();
    expect(tmpdirZoneRoot(["/tmp", Z])).toBe(Z);
    expect(tmpdirZoneRoot(buildTempZoneRoots("/tmp"))).toBeUndefined();
    expect(tmpdirZoneRoot(buildTempZoneRoots(`${Z}/`))).toBe(Z);
  });

  it("PM-07 SD-T2 승인된 쓰기 경로가 같거나 품는 루트만 빠진다", () => {
    expect(zoneRootsNotGranted(["/tmp", Z], [])).toEqual(["/tmp", Z]);
    expect(zoneRootsNotGranted(["/tmp", Z], [Z])).toEqual(["/tmp"]);
    expect(zoneRootsNotGranted(["/tmp", Z], ["/zz-t077/z"])).toEqual(["/tmp"]);
    expect(zoneRootsNotGranted(["/tmp", Z], [`${Z}/sub`])).toEqual(["/tmp", Z]);
  });
});

describe("커널 축 denyUnlinkPaths (T-077)", () => {
  it("PM-23 SP-T1 루트 항목 자체의 unlink 거부 줄이 그 루트를 여는 쓰기 허용 줄보다 뒤에 온다", () => {
    const profile = buildSeatbeltProfile(makeSandboxSpec({ writePaths: ["/p", Z], denyUnlinkPaths: [Z] })).split("\n");
    const allow = profile.indexOf(`(allow file-write* (subpath "${Z}"))`);
    const deny = profile.indexOf(`(deny file-write-unlink (literal "${Z}"))`);
    expect(allow).toBeGreaterThan(-1);
    expect(deny).toBeGreaterThan(allow);
  });

  it("PM-23 SP-T2 빈 목록이면 프로필에 unlink 줄이 없다(이전과 같은 출력)", () => {
    const profile = buildSeatbeltProfile(makeSandboxSpec({ writePaths: ["/p", Z] }));
    expect(profile).not.toContain("file-write-unlink");
  });

  it("PM-23 PS-T1 셸 지문 — 빈 목록은 축이 없던 때와 같은 지문, 루트가 있으면 다른 지문", () => {
    const kernel = (denyUnlinkPaths: readonly string[]) => ({
      backend: "macos-seatbelt" as const,
      spec: makeSandboxSpec({ writePaths: ["/p", Z], denyUnlinkPaths }),
    });
    const empty = kernelFingerprint(kernel([]));
    expect(empty.split("\u0001")).toHaveLength(8);
    expect(kernelFingerprint(kernel([Z]))).not.toBe(empty);
  });

  it("PM-07 OS-T1 한 번 승인이 덮는 루트만 그 명령의 축에서 빠지고, 원래 경계는 그대로다", () => {
    const base = { backend: "macos-seatbelt" as const, spec: makeSandboxSpec({ writePaths: ["/p", Z], denyUnlinkPaths: [Z] }) };
    expect(extendKernelForOnce(base, [Z]).spec.denyUnlinkPaths).toEqual([]);
    expect(extendKernelForOnce(base, [`${Z}/a`]).spec.denyUnlinkPaths).toEqual([Z]);
    expect(base.spec.denyUnlinkPaths).toEqual([Z]);
  });
});
