import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { backupPathsOldestFirst, rotateFile, rotateFileKeepingAll } from "../../../src/platform/fs/rotate-file.js";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sponge-rotate-test-"));
}

describe("rotateFile", () => {
  it("TC-2.1: 백업을 한 칸씩 밀고 가장 오래된 것을 삭제한다", () => {
    const dir = tmpDir();
    const target = path.join(dir, "a.log");
    fs.writeFileSync(target, "current");
    fs.writeFileSync(`${target}.1`, "older");
    fs.writeFileSync(`${target}.2`, "oldest");

    rotateFile(target, 2);

    expect(fs.existsSync(target)).toBe(false);
    expect(fs.readFileSync(`${target}.1`, "utf8")).toBe("current");
    expect(fs.readFileSync(`${target}.2`, "utf8")).toBe("older");
    // 기존 .2("oldest")는 상한을 넘겨 삭제됐다 — .3은 만들어지지 않는다
    expect(fs.existsSync(`${target}.3`)).toBe(false);
  });

  it("TC-2.1b: 백업이 아직 없을 때도 본체를 .1로 옮긴다", () => {
    const dir = tmpDir();
    const target = path.join(dir, "a.log");
    fs.writeFileSync(target, "only");

    rotateFile(target, 2);

    expect(fs.existsSync(target)).toBe(false);
    expect(fs.readFileSync(`${target}.1`, "utf8")).toBe("only");
  });

  it("TC-2.2: 대상 파일이 없으면 예외 없이 무해하게 끝난다", () => {
    const dir = tmpDir();
    expect(() => rotateFile(path.join(dir, "missing.log"), 2)).not.toThrow();
  });

  it("TC-2.3: maxBackups=0이면 백업을 두지 않고 본체만 제거한다", () => {
    const dir = tmpDir();
    const target = path.join(dir, "a.log");
    fs.writeFileSync(target, "gone");

    rotateFile(target, 0);

    expect(fs.existsSync(target)).toBe(false);
    expect(fs.existsSync(`${target}.1`)).toBe(false);
  });

  it("반복 rotation에서 내용 순서가 보존된다", () => {
    const dir = tmpDir();
    const target = path.join(dir, "a.log");

    fs.writeFileSync(target, "gen1");
    rotateFile(target, 2);
    fs.writeFileSync(target, "gen2");
    rotateFile(target, 2);
    fs.writeFileSync(target, "gen3");

    expect(fs.readFileSync(target, "utf8")).toBe("gen3");
    expect(fs.readFileSync(`${target}.1`, "utf8")).toBe("gen2");
    expect(fs.readFileSync(`${target}.2`, "utf8")).toBe("gen1");
  });
});

describe("rotateFileKeepingAll·backupPathsOldestFirst (T-1541)", () => {
  const listing = (dir: string): Record<string, string> =>
    Object.fromEntries(
      fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => [entry.name, fs.readFileSync(path.join(dir, entry.name), "utf8")]),
    );

  it("R-1 본체만 있으면 .1 로 옮기고 아무것도 지우지 않는다", () => {
    const dir = tmpDir();
    const target = path.join(dir, "s.jsonl");
    fs.writeFileSync(target, "main");
    rotateFileKeepingAll(target);
    expect(listing(dir)).toEqual({ "s.jsonl.1": "main" });
  });

  it("R-2 본체·.1·.2 가 한 칸씩 밀려 .3 이 생긴다", () => {
    const dir = tmpDir();
    const target = path.join(dir, "s.jsonl");
    fs.writeFileSync(target, "main");
    fs.writeFileSync(`${target}.1`, "b1");
    fs.writeFileSync(`${target}.2`, "b2");
    rotateFileKeepingAll(target);
    expect(listing(dir)).toEqual({ "s.jsonl.1": "main", "s.jsonl.2": "b1", "s.jsonl.3": "b2" });
  });

  it("R-3 빈 번호(.3) 위의 .4 는 그대로 두고 아래만 밀어 채운다", () => {
    const dir = tmpDir();
    const target = path.join(dir, "s.jsonl");
    fs.writeFileSync(target, "main");
    fs.writeFileSync(`${target}.1`, "b1");
    fs.writeFileSync(`${target}.2`, "b2");
    fs.writeFileSync(`${target}.4`, "b4");
    rotateFileKeepingAll(target);
    expect(listing(dir)).toEqual({ "s.jsonl.1": "main", "s.jsonl.2": "b1", "s.jsonl.3": "b2", "s.jsonl.4": "b4" });
  });

  it("R-4 본체가 없으면 아무 일도 하지 않는다", () => {
    const dir = tmpDir();
    const target = path.join(dir, "s.jsonl");
    fs.writeFileSync(`${target}.1`, "b1");
    expect(() => rotateFileKeepingAll(target)).not.toThrow();
    expect(listing(dir)).toEqual({ "s.jsonl.1": "b1" });
  });

  it("R-5 backupPathsOldestFirst 는 번호를 숫자로 — 큰 것부터 돌려준다", () => {
    const dir = tmpDir();
    const target = path.join(dir, "s.jsonl");
    for (const n of [1, 2, 10]) fs.writeFileSync(`${target}.${n}`, String(n));
    expect(backupPathsOldestFirst(target)).toEqual([`${target}.10`, `${target}.2`, `${target}.1`]);
  });

  it("R-6 다른 이름·0·앞자리 0·폴더는 백업이 아니고 회전이 건드리지 않는다", () => {
    const dir = tmpDir();
    const target = path.join(dir, "s.jsonl");
    const others = ["s.jsonl.tmp", "s.jsonl.bak", "s.jsonl.1x", "s.jsonl.0", "s.jsonl.01", "s2.jsonl.1", "other.jsonl.1"];
    for (const name of others) fs.writeFileSync(path.join(dir, name), name);
    fs.mkdirSync(`${target}.3`);
    fs.writeFileSync(target, "main");
    fs.writeFileSync(`${target}.1`, "b1");
    expect(backupPathsOldestFirst(target)).toEqual([`${target}.1`]);
    rotateFileKeepingAll(target);
    expect(backupPathsOldestFirst(target)).toEqual([`${target}.2`, `${target}.1`]);
    for (const name of others) expect(fs.readFileSync(path.join(dir, name), "utf8")).toBe(name);
    expect(fs.statSync(`${target}.3`).isDirectory()).toBe(true);
  });

  it("R-7 폴더가 없으면 백업 목록은 비어 있다", () => {
    expect(backupPathsOldestFirst(path.join(tmpDir(), "missing", "s.jsonl"))).toEqual([]);
  });
});
