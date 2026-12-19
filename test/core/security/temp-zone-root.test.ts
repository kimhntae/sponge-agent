import { describe, it, expect } from "vitest";
import { TEMP_ZONE_ROOT, buildTempZoneRoots } from "../../../src/core/security/sandbox-defaults.js";
import { claudeSandboxSettings } from "../../../src/adapters/providers/claudecode/sandbox-claude-settings.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";

/**
 * 임시 구역 상수·목록 생성과 claudecode 설정 변환 (명세 PM-23). 해석기·판정은 `test/app/security/temp-zone.test.ts`가 본다.
 */
describe("임시 구역 — 상수·claudecode 설정 (PM-23)", () => {
  it("PM-23 C-1 상수는 /tmp 하나다 — 목록은 buildTempZoneRoots 가 만든다", () => {
    expect(TEMP_ZONE_ROOT).toBe("/tmp");
  });

  it("PM-23 CC-1 쓰기 목록에 구역이 있으면 claudecode 설정의 쓰기 허용에 그대로 실린다, 없으면 실리지 않는다", () => {
    const spec = (writePaths: string[]) => makeSandboxSpec({ writePaths });
    const withZone: Record<string, any> = claudeSandboxSettings(spec(["/proj", "/private/tmp"]), true);
    const withoutZone: Record<string, any> = claudeSandboxSettings(spec(["/proj"]), true);
    expect(withZone.sandbox.filesystem.allowWrite).toEqual(["/proj", "/private/tmp"]);
    expect(withoutZone.sandbox.filesystem.allowWrite).toEqual(["/proj"]);
  });
});

describe("임시 구역 — 목록 생성 buildTempZoneRoots (PM-23)", () => {
  const ONLY_TMP = ["/tmp"];

  it("PM-23 Z-1 TMPDIR 가 있으면 /tmp 다음에 그 경로가 온다", () => {
    expect(buildTempZoneRoots("/var/folders/ab/cd1234/T")).toEqual(["/tmp", "/var/folders/ab/cd1234/T"]);
  });

  it("PM-23 Z-2 설정 안 된 값(빈 문자열)은 /tmp 하나다", () => {
    expect(buildTempZoneRoots("")).toEqual(ONLY_TMP);
  });

  it("PM-23 Z-3 정규화 뒤 /tmp 와 같으면 /tmp 하나다", () => {
    for (const value of ["/tmp", "/tmp/", "/tmp/./", "//tmp"]) {
      expect(buildTempZoneRoots(value), value).toEqual(ONLY_TMP);
    }
  });

  it("PM-23 Z-4 루트 파일 시스템은 열지 않는다", () => {
    for (const value of ["/", "//", "/var/.."]) {
      expect(buildTempZoneRoots(value), value).toEqual(ONLY_TMP);
    }
  });

  it("PM-23 Z-5 한 단계짜리 경로는 정규화 뒤에 판정해 열지 않는다", () => {
    for (const value of ["/var", "/Users", "/var/folders/.."]) {
      expect(buildTempZoneRoots(value), value).toEqual(ONLY_TMP);
    }
  });

  it("PM-23 Z-6 절대 경로가 아니면 열지 않는다", () => {
    for (const value of ["tmp", "./T", "~/tmp"]) {
      expect(buildTempZoneRoots(value), value).toEqual(ONLY_TMP);
    }
  });

  it("PM-23 Z-7 끝 슬래시는 정규형으로 줄인다", () => {
    expect(buildTempZoneRoots("/var/folders/ab/cd1234/T/")[1]).toBe("/var/folders/ab/cd1234/T");
  });

  it("PM-23 Z-8 존재 확인을 하지 않는다 — 없는 경로도 그대로 싣는다", () => {
    expect(buildTempZoneRoots("/nonexistent-zz/a/T")).toEqual(["/tmp", "/nonexistent-zz/a/T"]);
  });

  it("PM-23 Z-9 같은 입력은 같은 결과이고 반환 배열을 고쳐도 다음 호출이 바뀌지 않는다", () => {
    const first = buildTempZoneRoots("/var/folders/ab/cd1234/T");
    first.push("/evil");
    expect(buildTempZoneRoots("/var/folders/ab/cd1234/T")).toEqual(["/tmp", "/var/folders/ab/cd1234/T"]);
  });

  it("PM-23 Z-10 어떤 입력에도 /var/tmp 는 들어가지 않는다", () => {
    for (const value of ["", "/", "/tmp", "/var/folders/ab/cd1234/T", "/var/tmp/x/y"]) {
      expect(buildTempZoneRoots(value), value).not.toContain("/var/tmp");
    }
  });
});
