import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { STALE_TEMP_MS, writeFileAtomic } from "../../../src/platform/fs/atomic.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "sponge-atomic-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("writeFileAtomic", () => {
  it("대상 경로에 내용을 그대로 쓴다", () => {
    const target = path.join(dir, "out.json");
    writeFileAtomic(target, '{"a":1}');
    expect(readFileSync(target, "utf-8")).toBe('{"a":1}');
  });

  it("존재하지 않는 상위 디렉토리를 생성한다", () => {
    const target = path.join(dir, "nested", "sub", "out.json");
    writeFileAtomic(target, "content");
    expect(readFileSync(target, "utf-8")).toBe("content");
  });

  it("tmp 파일을 남기지 않고 rename으로 마무리한다", () => {
    const target = path.join(dir, "out.json");
    writeFileAtomic(target, "final");
    const entries = readdirSync(dir);
    expect(entries).toEqual(["out.json"]);
  });

  it("기존 파일을 덮어쓴다", () => {
    const target = path.join(dir, "out.json");
    writeFileAtomic(target, "first");
    writeFileAtomic(target, "second");
    expect(readFileSync(target, "utf-8")).toBe("second");
  });
});

describe("writeFileAtomic — 새로 만드는 폴더는 소유자 전용 (T-2337)", () => {
  const mode = (p: string) => statSync(p).mode & 0o777;
  let umask: number;
  beforeEach(() => {
    umask = process.umask();
  });
  afterEach(() => {
    process.umask(umask);
  });

  it.each([0o022, 0o002])("SA-13·SA-15 umask %o — 만든 폴더는 모두 700, 있던 폴더는 그대로", (mask) => {
    process.umask(mask);
    chmodSync(dir, 0o755);
    writeFileAtomic(path.join(dir, "a", "b", "out.json"), "x");
    expect([dir, path.join(dir, "a"), path.join(dir, "a", "b")].map(mode)).toEqual([0o755, 0o700, 0o700]);
  });

  it("SA-16 파일 권한은 달라지지 않는다", () => {
    process.umask(0o022);
    writeFileAtomic(path.join(dir, "a", "plain"), "x");
    writeFileAtomic(path.join(dir, "a", "given"), "x", { mode: 0o600 });
    expect([mode(path.join(dir, "a", "plain")), mode(path.join(dir, "a", "given"))]).toEqual([0o644, 0o600]);
  });
});

/** Backdates a path's mtime by `ms`. */
function age(file: string, ms: number): void {
  const t = new Date(Date.now() - ms);
  utimesSync(file, t, t);
}

const tmpLeft = (d: string) => readdirSync(d).filter((n) => n.includes(".tmp-"));
const TWO_HOURS = 2 * 3_600_000;

describe("writeFileAtomic — 남은 임시 파일 청소 (T-1543 D3)", () => {
  it("C3 같은 대상의 1시간 넘은 임시 파일을 쓰기 뒤에 지운다", () => {
    const target = path.join(dir, "a.json");
    const stale = `${target}.tmp-1-1`;
    writeFileSync(stale, "torn");
    age(stale, TWO_HOURS);
    writeFileAtomic(target, "new");
    expect(readdirSync(dir)).toEqual(["a.json"]);
    expect(readFileSync(target, "utf-8")).toBe("new");
  });

  it("C4 1시간 안 된 임시 파일은 남긴다 — 다른 프로세스가 쓰는 중일 수 있다", () => {
    const target = path.join(dir, "a.json");
    const fresh = `${target}.tmp-1-2`;
    writeFileSync(fresh, "in flight");
    age(fresh, 30 * 60_000);
    writeFileAtomic(target, "new");
    expect(readdirSync(dir).sort()).toEqual(["a.json", "a.json.tmp-1-2"]);
    expect(STALE_TEMP_MS).toBe(3_600_000);
  });

  it("C5 다른 대상의 임시 파일·비슷한 이름은 나이와 무관하게 남긴다", () => {
    const target = path.join(dir, "a.json");
    const others = ["b.json.tmp-1-1", "a.jsonx.tmp-1-1", "a.json.bak"];
    for (const name of others) {
      writeFileSync(path.join(dir, name), "keep");
      age(path.join(dir, name), TWO_HOURS);
    }
    writeFileAtomic(target, "new");
    expect(readdirSync(dir).sort()).toEqual(["a.json", ...others].sort());
  });

  it("C6 지울 수 없는 오래된 임시 항목이 있어도 쓰기는 성공한다", () => {
    const target = path.join(dir, "a.json");
    const stuck = `${target}.tmp-9-9`;
    mkdirSync(stuck);
    writeFileSync(path.join(stuck, "inner"), "x");
    age(stuck, TWO_HOURS);
    expect(() => writeFileAtomic(target, "new")).not.toThrow();
    expect(readFileSync(target, "utf-8")).toBe("new");
  });
});

describe("writeFileAtomic — exclusive (T-1543 D4)", () => {
  it("C7 대상이 있으면 EEXIST 로 던지고 대상·폴더를 건드리지 않는다", () => {
    const target = path.join(dir, "a.json");
    writeFileSync(target, "old");
    const before = statSync(target).mtimeMs;
    expect(() => writeFileAtomic(target, "new", { exclusive: true })).toThrow(
      expect.objectContaining({ code: "EEXIST" }),
    );
    expect(readFileSync(target, "utf-8")).toBe("old");
    expect(statSync(target).mtimeMs).toBe(before);
    expect(tmpLeft(dir)).toEqual([]);
  });

  it("C8 대상이 없으면 상위 폴더까지 만들고 임시 파일을 남기지 않는다", () => {
    const target = path.join(dir, "nested", "a.json");
    writeFileAtomic(target, "first", { exclusive: true });
    expect(readFileSync(target, "utf-8")).toBe("first");
    expect(tmpLeft(path.dirname(target))).toEqual([]);
  });

  it("C9 같은 대상에 두 번이면 둘째가 EEXIST, 내용은 첫째 값", () => {
    const target = path.join(dir, "a.json");
    writeFileAtomic(target, "first", { exclusive: true });
    expect(() => writeFileAtomic(target, "second", { exclusive: true })).toThrow(
      expect.objectContaining({ code: "EEXIST" }),
    );
    expect(readFileSync(target, "utf-8")).toBe("first");
    expect(tmpLeft(dir)).toEqual([]);
  });
});

describe("writeFileAtomic — mode", () => {
  it("C10 새 파일도, 이미 0o644 인 파일도 mode 0o600 이 된다", () => {
    const fresh = path.join(dir, "fresh.json");
    writeFileAtomic(fresh, "x", { mode: 0o600 });
    expect(statSync(fresh).mode & 0o777).toBe(0o600);
    const loose = path.join(dir, "loose.json");
    writeFileSync(loose, "x", { mode: 0o644 });
    writeFileAtomic(loose, "y", { mode: 0o600 });
    expect(statSync(loose).mode & 0o777).toBe(0o600);
  });
});
