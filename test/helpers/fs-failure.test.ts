/**
 * `failFsCalls` 계약 (T-1886 design §3 D1 · §5 FF-1~FF-4).
 */
import fs, { readFileSync } from "node:fs";
import fsPromises, { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { failFsCalls } from "./fs-failure.js";

let dir: string;
const originalRead = fs.readFileSync;
const originalWrite = fs.writeFileSync;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-failure-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function caught(body: () => unknown): NodeJS.ErrnoException {
  try {
    body();
  } catch (error) {
    return error as NodeJS.ErrnoException;
  }
  throw new Error("did not throw");
}

describe("failFsCalls", () => {
  it("FF-1 술어가 맞는 동기 호출만 Node 모양의 EACCES 로 던지고, 밖은 그대로 된다", () => {
    const inside = path.join(dir, "in");
    fs.mkdirSync(inside);
    const fault = failFsCalls(fs, "writeFileSync", (p) => p.startsWith(inside));
    try {
      const target = path.join(inside, "a.txt");
      const error = caught(() => fs.writeFileSync(target, "x"));
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ code: "EACCES", errno: -13, syscall: "open", path: target });
      expect(error.message).toBe(`EACCES: permission denied, open '${target}'`);
      expect(fs.existsSync(target)).toBe(false);
      fs.writeFileSync(path.join(dir, "b.txt"), "y");
      expect(fs.readFileSync(path.join(dir, "b.txt"), "utf8")).toBe("y");
      expect(fault.hits()).toBe(1);
    } finally {
      fault.restore();
    }
  });

  it("FF-2 fs/promises 함수는 거부하고, 이름 import 에도 닿는다", async () => {
    const target = path.join(dir, "gone");
    fs.mkdirSync(target);
    const fault = failFsCalls(fsPromises, "rm", (p) => p === target);
    try {
      await expect(rm(target, { recursive: true })).rejects.toMatchObject({ code: "EACCES", errno: -13, syscall: "rm", path: target });
      await expect(fsPromises.rm(target, { recursive: true })).rejects.toMatchObject({ code: "EACCES" });
      expect(fs.existsSync(target)).toBe(true);
    } finally {
      fault.restore();
    }
    await rm(target, { recursive: true });
    expect(fs.existsSync(target)).toBe(false);
  });

  it("FF-4 이름으로 가져온 동기 함수에도 닿고, 다른 경로는 정상으로 읽는다", () => {
    const blocked = path.join(dir, "x.txt");
    const open = path.join(dir, "y.txt");
    fs.writeFileSync(blocked, "X");
    fs.writeFileSync(open, "Y");
    const fault = failFsCalls(fs, "readFileSync", (p) => p === blocked);
    try {
      expect(caught(() => readFileSync(blocked, "utf8"))).toMatchObject({ code: "EACCES", syscall: "open", path: blocked });
      expect(readFileSync(open, "utf8")).toBe("Y");
    } finally {
      fault.restore();
    }
  });

  it("FF-3 restore 뒤 기본 객체·이름 import 모두 원래 함수이고, 두 번 불러도 된다", () => {
    const file = path.join(dir, "r.txt");
    fs.writeFileSync(file, "R");
    const fault = failFsCalls(fs, "readFileSync", (p) => p === file);
    expect(() => fs.readFileSync(file)).toThrow(/EACCES/);
    fault.restore();
    expect(() => fault.restore()).not.toThrow();
    expect(fs.readFileSync).toBe(originalRead);
    expect(readFileSync(file, "utf8")).toBe("R");
  });

  it("FF-3 본문이 던져도 finally 의 restore 가 되돌린다", () => {
    const file = path.join(dir, "f.txt");
    expect(() => {
      const fault = failFsCalls(fs, "writeFileSync", (p) => p === file);
      try {
        fs.writeFileSync(file, "z");
      } finally {
        fault.restore();
      }
    }).toThrow(/EACCES/);
    expect(fs.writeFileSync).toBe(originalWrite);
    fs.writeFileSync(file, "ok");
    expect(fs.readFileSync(file, "utf8")).toBe("ok");
  });

  it("FF-5 술어가 맞은 호출이 없으면 restore 가 던진다 — 주입이 빗나간 것을 드러낸다", () => {
    const fault = failFsCalls(fs, "readFileSync", () => false);
    expect(() => fault.restore()).toThrow(/no readFileSync call matched/);
    expect(fs.readFileSync).toBe(originalRead);
  });
});
