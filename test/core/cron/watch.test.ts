import { describe, expect, it } from "vitest";
import {
  decideWatch,
  isNewerThanCursor,
  normalizeWatchPath,
  normalizeWatchPaths,
  type WatchScan,
} from "../../../src/core/cron/watch.js";

describe("normalizeWatchPath — 공용 구역 기준 상대경로", () => {
  it.each([
    ["/etc", "절대경로"],
    ["../x", "공용 구역 밖으로 나감"],
    ["a/../../x", "정규화하면 밖"],
    ["..", "공용 구역의 부모"],
    ["", "빈 문자열"],
    ["C:\\Users\\x", "윈도우 절대경로"],
  ])("PM-18 W7 %s (%s) 는 거부된다", (raw) => {
    expect(normalizeWatchPath(raw).ok).toBe(false);
  });

  it.each([
    ["daily/out", "daily/out"],
    ["a/./b//", "a/b"],
    ["daily/out/", "daily/out"],
    ["a/../b", "b"],
  ])("PM-18 W7 %s 는 %s 로 정규화된다", (raw, expected) => {
    expect(normalizeWatchPath(raw)).toEqual({ ok: true, value: expected });
  });

  it("목록 중 하나라도 밖이면 목록 전체를 거부한다", () => {
    expect(normalizeWatchPaths(["daily/out", "../x"]).ok).toBe(false);
  });

  it("빈 목록은 거부한다", () => {
    expect(normalizeWatchPaths([]).ok).toBe(false);
  });

  it("정규화 뒤 같은 경로는 하나로 합친다", () => {
    expect(normalizeWatchPaths(["a", "a/", "b", "./a"])).toEqual({ ok: true, value: ["a", "b"] });
  });
});

describe("isNewerThanCursor", () => {
  it("W1 커서가 없으면 모든 파일이 새것이다", () => {
    expect(isNewerThanCursor(0, undefined)).toBe(true);
  });

  it("W2 커서와 같은 시각은 새것이 아니다(엄격 비교)", () => {
    expect(isNewerThanCursor(1_000, 1_000)).toBe(false);
    expect(isNewerThanCursor(999, 1_000)).toBe(false);
  });

  it("W3·W9 커서보다 늦으면 새것이다", () => {
    expect(isNewerThanCursor(1_001, 1_000)).toBe(true);
  });
});

describe("decideWatch", () => {
  const scans = (...entries: Array<[string, WatchScan]>) => entries.map(([path, scan]) => ({ path, scan }));

  it("W2 모든 경로가 그대로면 건너뛴다", () => {
    expect(decideWatch(scans(["a", "unchanged"]))).toEqual({ run: false, missing: [], truncated: [] });
  });

  it("W3 바뀐 경로가 있으면 실행한다", () => {
    expect(decideWatch(scans(["a", "changed"])).run).toBe(true);
  });

  it("W10 빈 경로는 건너뛰고 경고하지 않는다, 사라진 경로는 건너뛰고 경고 대상이다", () => {
    expect(decideWatch(scans(["a", "unchanged"]))).toEqual({ run: false, missing: [], truncated: [] });
    expect(decideWatch(scans(["a", "missing"]))).toEqual({ run: false, missing: ["a"], truncated: [] });
  });

  it("X3 경로가 여럿이면 하나라도 바뀌었을 때 실행하고, 사라진 경로마다 경고 대상이다", () => {
    expect(decideWatch(scans(["a", "changed"], ["b", "unchanged"])).run).toBe(true);
    expect(decideWatch(scans(["a", "missing"], ["b", "changed"]))).toEqual({ run: true, missing: ["a"], truncated: [] });
    expect(decideWatch(scans(["a", "missing"], ["b", "missing"]))).toEqual({ run: false, missing: ["a", "b"], truncated: [] });
    expect(decideWatch(scans(["a", "unchanged"], ["b", "unchanged"])).run).toBe(false);
  });

  it("X5 판정할 수 없는 경로(상한 초과)는 실행 쪽으로 기운다", () => {
    expect(decideWatch(scans(["a", "truncated"]))).toEqual({ run: true, missing: [], truncated: ["a"] });
  });
});
