import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, closeSync, mkdtempSync, readdirSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { KernelPipeError, makeKernelPipe } from "../../../src/platform/process/kernel-pipe.js";

const linux = process.platform === "linux";
const fdCount = (): number => readdirSync("/proc/self/fd").length;

describe("T-1047 makeKernelPipe", () => {
  let dir: string;
  let fifoDir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "kernel-pipe-test-"));
    fifoDir = mkdtempSync(path.join(dir, "fifos-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(!linux)("K1 쓰기 끝에 쓴 바이트를 reader 가 읽고, 쓰기 끝을 닫으면 reader 가 닫힌다", async () => {
    const pipe = makeKernelPipe("mkfifo", fifoDir, "stdout");
    let text = "";
    pipe.reader.on("data", (c: Buffer) => (text += c.toString()));
    const closed = new Promise<void>((r) => pipe.reader.once("close", () => r()));
    writeSync(pipe.writeFd, "hello\n");
    closeSync(pipe.writeFd);
    await closed;
    expect(text).toBe("hello\n");
  });

  it.skipIf(!linux)("K2 만든 직후 FIFO 이름이 폴더에 남지 않는다", () => {
    const folder = fifoDir;
    const pipe = makeKernelPipe("mkfifo", folder, "stdout");
    expect(readdirSync(folder)).toEqual([]);
    pipe.reader.destroy();
    closeSync(pipe.writeFd);
  });

  for (const [label, mkfifo] of [
    ["없는 경로", "/nonexistent/mkfifo"],
    ["비정상 종료", "stub"],
  ] as const) {
    it.skipIf(!linux)(`K3 mkfifo 가 실패하면(${label}) KernelPipeError, fd·이름이 남지 않는다`, () => {
      let program: string = mkfifo;
      if (mkfifo === "stub") {
        program = path.join(dir, "fail-mkfifo.sh");
        writeFileSync(program, "#!/bin/sh\nexit 1\n");
        chmodSync(program, 0o755);
      }
      const folder = fifoDir;
      const before = fdCount();
      expect(() => makeKernelPipe(program, folder, "stderr")).toThrow(KernelPipeError);
      expect(fdCount()).toBe(before);
      expect(readdirSync(folder)).toEqual([]);
    });
  }
});
