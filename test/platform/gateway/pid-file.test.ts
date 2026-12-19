import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  writeGatewayPidFile,
  readGatewayPidFile,
  removeGatewayPidFile,
  removeGatewayPidFileIfOwner,
  GatewayPidFileUnreadableError,
} from "../../../src/platform/gateway/pid-file.js";

describe("gateway pid-file", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-pid-test-"));
  const pidPath = path.join(tmpDir, "gateway.pid");

  afterEach(() => {
    removeGatewayPidFile(pidPath);
  });

  it("returns undefined when the pid file does not exist", () => {
    expect(readGatewayPidFile(pidPath)).toBeUndefined();
  });

  it("writes and reads back a pid", () => {
    writeGatewayPidFile(pidPath, 12345);
    expect(readGatewayPidFile(pidPath)).toBe(12345);
  });

  it("부모 폴더(run/)가 없어도 만들고 쓴다 — 첫 기동", () => {
    const nested = path.join(path.dirname(pidPath), "run", "gateway.pid");
    writeGatewayPidFile(nested, 77);
    expect(readGatewayPidFile(nested)).toBe(77);
  });

  it("C14 없는 상태 폴더에 쓰면 폴더가 생기고 임시 파일이 남지 않는다 (T-1543)", () => {
    const nested = path.join(tmpDir, "fresh-state", "run", "gateway.pid");
    writeGatewayPidFile(nested, 4321);
    expect(readGatewayPidFile(nested)).toBe(4321);
    expect(fs.readdirSync(path.dirname(nested))).toEqual(["gateway.pid"]);
  });

  it("C15 긴 pid 뒤에 짧은 pid 를 쓰면 짧은 값으로 읽힌다 (T-1543)", () => {
    writeGatewayPidFile(pidPath, 12345);
    writeGatewayPidFile(pidPath, 12);
    expect(readGatewayPidFile(pidPath)).toBe(12);
    expect(fs.readdirSync(tmpDir).filter((f) => f.startsWith("gateway.pid.tmp-"))).toEqual([]);
  });

  it("returns undefined for corrupted pid file contents", () => {
    fs.writeFileSync(pidPath, "not-a-pid", "utf-8");
    expect(readGatewayPidFile(pidPath)).toBeUndefined();
  });

  it("removeGatewayPidFile is a no-op when the file is already gone", () => {
    expect(() => removeGatewayPidFile(pidPath)).not.toThrow();
  });

  describe("pid 파일 자리에 폴더가 있을 때 — 없음이 아닌 오류는 삼키지 않는다", () => {
    const blockedDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-pid-blocked-"));
    const blockedPath = path.join(blockedDir, "gateway.pid");
    const inner = path.join(blockedPath, "keep.txt");
    fs.mkdirSync(blockedPath);
    fs.writeFileSync(inner, "x", "utf-8");

    it("removeGatewayPidFile은 던지고 폴더와 그 안의 파일을 그대로 둔다", () => {
      expect(() => removeGatewayPidFile(blockedPath)).toThrow();
      expect(fs.readFileSync(inner, "utf-8")).toBe("x");
    });

    it("readGatewayPidFile은 undefined가 아니라 던진다", () => {
      expect(() => readGatewayPidFile(blockedPath)).toThrow();
    });
  });
});

describe("removeGatewayPidFileIfOwner — 자기 pid일 때만 지운다 (D6)", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-pid-owner-test-"));
  const pidPath = path.join(tmpDir, "gateway.pid");

  afterEach(() => {
    removeGatewayPidFile(pidPath);
  });

  it("T-16 W1 파일이 같은 pid면 지우고 true다", () => {
    fs.writeFileSync(pidPath, "4101", "utf-8");
    expect(removeGatewayPidFileIfOwner(pidPath, 4101)).toBe(true);
    expect(fs.existsSync(pidPath)).toBe(false);
  });

  it("T-17 W1·W4 파일이 다른 pid면 바이트 그대로 두고 false다", () => {
    fs.writeFileSync(pidPath, "4202", "utf-8");
    expect(removeGatewayPidFileIfOwner(pidPath, 4101)).toBe(false);
    expect(fs.readFileSync(pidPath, "utf-8")).toBe("4202");
  });

  it("T-18 파일이 없으면 예외 없이 false다", () => {
    expect(removeGatewayPidFileIfOwner(pidPath, 4101)).toBe(false);
  });

  it.each(["not-a-pid", "", "abc123"])("T-19 파손된 파일(%j)은 소유를 확인할 수 없어 지우지 않는다", (content) => {
    fs.writeFileSync(pidPath, content, "utf-8");
    expect(removeGatewayPidFileIfOwner(pidPath, 4101)).toBe(false);
    expect(fs.readFileSync(pidPath, "utf-8")).toBe(content);
  });

  it("T-20 쓴 직후 같은 pid로 부르면 지워진다 — 쓰는 형식과 읽는 형식이 맞는다 (개행이 붙어도)", () => {
    writeGatewayPidFile(pidPath, 4101);
    expect(removeGatewayPidFileIfOwner(pidPath, 4101)).toBe(true);
    fs.writeFileSync(pidPath, "4101\n", "utf-8");
    expect(removeGatewayPidFileIfOwner(pidPath, 4101)).toBe(true);
  });

  it("T-21 지울 수 없으면 던지지 않고 false다", () => {
    // 디렉토리는 pid 파일로 읽을 수 없다(EISDIR) — 읽기 단계의 IO 오류다.
    const dirAsFile = path.join(tmpDir, "as-dir.pid");
    fs.mkdirSync(dirAsFile, { recursive: true });
    expect(removeGatewayPidFileIfOwner(dirAsFile, 4101)).toBe(false);
    expect(fs.existsSync(dirAsFile)).toBe(true);
  });
});

describe("T-1949 읽기 거부는 이름 있는 오류 — 없음과도, 다른 IO 오류와도 다르다", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-pid-refused-test-"));
  const pidPath = path.join(tmpDir, "gateway.pid");
  const isRoot = process.getuid?.() === 0;

  afterEach(() => {
    vi.restoreAllMocks();
    if (fs.existsSync(pidPath)) fs.chmodSync(pidPath, 0o644);
    removeGatewayPidFile(pidPath);
  });

  function refuseReadWith(code: string): void {
    vi.spyOn(fs, "readFileSync").mockImplementation(() => {
      throw Object.assign(new Error(`${code}: refused`), { code });
    });
  }

  function thrownBy(fn: () => unknown): unknown {
    try {
      fn();
    } catch (error) {
      return error;
    }
    throw new Error("expected a throw");
  }

  it("P1 EPERM 이면 GatewayPidFileUnreadableError — 경로와 코드를 싣는다", () => {
    refuseReadWith("EPERM");
    const thrown = thrownBy(() => readGatewayPidFile(pidPath));
    expect(thrown).toBeInstanceOf(GatewayPidFileUnreadableError);
    expect(thrown).toMatchObject({ pidPath, code: "EPERM" });
  });

  it.skipIf(isRoot)("P2 실제 0o000 파일은 EACCES 로 같은 오류", () => {
    writeGatewayPidFile(pidPath, 4101);
    fs.chmodSync(pidPath, 0o000);
    const thrown = thrownBy(() => readGatewayPidFile(pidPath));
    expect(thrown).toBeInstanceOf(GatewayPidFileUnreadableError);
    expect(thrown).toMatchObject({ pidPath, code: "EACCES" });
  });

  it("P3 없는 파일은 지금처럼 undefined", () => {
    expect(readGatewayPidFile(pidPath)).toBeUndefined();
  });

  it("P4 손상 파일은 지금처럼 undefined", () => {
    fs.writeFileSync(pidPath, "not-a-pid", "utf-8");
    expect(readGatewayPidFile(pidPath)).toBeUndefined();
  });

  it.skipIf(isRoot)("P5 removeGatewayPidFileIfOwner 는 읽기 거부에도 던지지 않고 false, 파일은 남는다", () => {
    writeGatewayPidFile(pidPath, 4101);
    fs.chmodSync(pidPath, 0o000);
    expect(removeGatewayPidFileIfOwner(pidPath, 4101)).toBe(false);
    expect(fs.existsSync(pidPath)).toBe(true);
  });

  it("P6 EISDIR·EIO 는 원래 오류 그대로 — 이름 있는 오류가 아니다", () => {
    const dirAsFile = path.join(tmpDir, "as-dir.pid");
    fs.mkdirSync(dirAsFile, { recursive: true });
    const dirError = thrownBy(() => readGatewayPidFile(dirAsFile));
    expect(dirError).not.toBeInstanceOf(GatewayPidFileUnreadableError);
    expect(dirError).toMatchObject({ code: "EISDIR" });

    refuseReadWith("EIO");
    const ioError = thrownBy(() => readGatewayPidFile(pidPath));
    expect(ioError).not.toBeInstanceOf(GatewayPidFileUnreadableError);
    expect(ioError).toMatchObject({ code: "EIO" });
  });
});
