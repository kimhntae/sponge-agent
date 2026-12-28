/** 볼륨이 글자 크기를 가리지 않는지 파일 시스템에 묻는다 (T-2344). N-6 말고는 가짜 조회다. */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { everyLetterCaseOpens, ignoresLetterCase, type LookUpEntry } from "../../../src/platform/sandbox/normalize.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

/** `경로 → [장치, 번호]`. 없는 이름은 `null` 이다. */
const disk = (entries: Record<string, readonly [number, number]>): LookUpEntry => (target) => {
  const entry = entries[target];
  return entry ? { dev: BigInt(entry[0]), ino: BigInt(entry[1]) } : null;
};
const TOP = { "/": [1, 1], "/v": [1, 2] } as const;
const ignoring = disk({ ...TOP, "/v/Dir": [1, 3], "/v/dIR": [1, 3] });
const missing = disk({ ...TOP, "/v/Dir": [1, 3] });
const different = disk({ ...TOP, "/v/Dir": [1, 3], "/v/dIR": [1, 4] });

describe("ignoresLetterCase (T-2344)", () => {
  it("N-1 글자 크기를 바꿔 찾아도 같은 항목이면 가리지 않는 볼륨이다", () => {
    expect(ignoresLetterCase("/v/Dir", "darwin", ignoring)).toBe(true);
  });

  it("N-2 바꾼 이름이 없거나 다른 항목이면 가리는 볼륨이다", () => {
    expect(ignoresLetterCase("/v/Dir", "darwin", missing)).toBe(false);
    expect(ignoresLetterCase("/v/Dir", "darwin", different)).toBe(false);
  });

  it("N-3 대상이 없으면 가장 가까운 있는 조상으로 답한다", () => {
    expect(ignoresLetterCase("/v/Dir/no/file", "darwin", ignoring)).toBe(true);
    expect(ignoresLetterCase("/v/Dir/no/file", "darwin", missing)).toBe(false);
  });

  it("N-4 볼륨의 맨 위까지 물을 이름이 없으면 가리지 않는 것으로 본다 — 바깥 볼륨의 답을 쓰지 않는다", () => {
    const mounted = disk({ ...TOP, "/v/Mount": [9, 1], "/v/Mount/123": [9, 2] });
    for (const target of ["/v/Mount", "/v/Mount/new", "/v/Mount/123"]) {
      expect(ignoresLetterCase(target, "darwin", mounted), target).toBe(true);
    }
  });

  it("N-5 macOS 밖은 묻지 않고 아니오다", () => {
    const lookUp = vi.fn(ignoring);
    expect(ignoresLetterCase("/v/Dir", "linux", lookUp)).toBe(false);
    expect(lookUp).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === "darwin")("N-6 실제 임시 폴더에서 직접 잰 답과 같다", () => {
    const dir = fs.realpathSync.native(makeTempDir("sponge-letter-case-"));
    try {
      const file = path.join(dir, "marker");
      fs.writeFileSync(file, "");
      const measured = fs.lstatSync(path.join(dir, "MARKER"), { throwIfNoEntry: false })?.ino === fs.lstatSync(file).ino;
      expect(ignoresLetterCase(file)).toBe(measured);
      expect(ignoresLetterCase(path.join(dir, "none", "file"))).toBe(measured);
    } finally {
      cleanupDir(dir);
    }
  });
});

describe("everyLetterCaseOpens (T-2347)", () => {
  const V = { "/": [1, 1], "/v": [1, 2], "/V": [1, 2] } as const;
  const opened = { ...V, "/v/Dir": [1, 3], "/v/dIR": [1, 3], "/v/Dir/a": [1, 4], "/v/Dir/A": [1, 4] } as const;

  it("PM-07 N-7 모든 단계가 확인되면 있는 경로도 아직 없는 경로도 예다", () => {
    for (const target of ["/v/Dir/a", "/v/Dir", "/v/Dir/no", "/v/Dir/no/file"]) {
      expect(everyLetterCaseOpens(target, "darwin", disk(opened)), target).toBe(true);
    }
  });

  it("PM-09 N-8 한 단계라도 없거나 다른 항목이면 아니오다", () => {
    for (const name of ["/V", "/v/dIR", "/v/Dir/A"]) {
      const { [name as keyof typeof opened]: _gone, ...rest } = opened;
      expect(everyLetterCaseOpens("/v/Dir/a", "darwin", disk(rest)), `${name} 없음`).toBe(false);
      expect(everyLetterCaseOpens("/v/Dir/a", "darwin", disk({ ...opened, [name]: [1, 99] })), `${name} 다름`).toBe(false);
    }
  });

  it("PM-09 N-9 안쪽 볼륨이 가리면 바깥 볼륨의 답을 쓰지 않는다", () => {
    const inner = disk({ ...V, "/v/M": [9, 1], "/v/m": [9, 1], "/v/M/Dir": [9, 2] });
    for (const target of ["/v/M/Dir", "/v/M/Dir/new", "/v/M/new"]) expect(everyLetterCaseOpens(target, "darwin", inner), target).toBe(false);
  });

  it("PM-09 N-10 안쪽 볼륨에 물을 글자가 없으면 아니오다 — ignoresLetterCase 는 예다", () => {
    const inner = disk({ ...V, "/v/M": [9, 1], "/v/m": [9, 1], "/v/M/123": [9, 2] });
    for (const target of ["/v/M/new", "/v/M/123", "/v/M/123/new"]) {
      expect(everyLetterCaseOpens(target, "darwin", inner), target).toBe(false);
      expect(ignoresLetterCase(target, "darwin", inner), target).toBe(true);
    }
  });

  it("PM-09 N-11 다른 철자가 원본을 가리키는 링크면 아니오다", () => {
    const linked = disk({ ...V, "/v/Dir": [1, 3], "/v/dIR": [1, 7] });
    expect(everyLetterCaseOpens("/v/Dir", "darwin", linked)).toBe(false);
  });

  it("N-12 macOS 밖은 묻지 않고 아니오다", () => {
    const lookUp = vi.fn(disk(opened));
    expect(everyLetterCaseOpens("/v/Dir", "linux", lookUp)).toBe(false);
    expect(lookUp).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === "darwin")("N-13 실제 임시 폴더에서 직접 잰 답과 같다", () => {
    const dir = fs.realpathSync.native(makeTempDir("sponge-letter-case-"));
    try {
      const file = path.join(dir, "marker");
      fs.writeFileSync(file, "");
      const measured = fs.lstatSync(path.join(dir, "MARKER"), { throwIfNoEntry: false })?.ino === fs.lstatSync(file).ino;
      expect(everyLetterCaseOpens(file)).toBe(measured);
      expect(everyLetterCaseOpens(path.join(dir, "none", "file"))).toBe(measured);
    } finally {
      cleanupDir(dir);
    }
  });
});
