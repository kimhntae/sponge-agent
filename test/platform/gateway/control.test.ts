import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { writeGatewayPidFile, readGatewayPidFile } from "../../../src/platform/gateway/pid-file.js";
import {
  identifyGatewayProcess,
  isProcessAlive,
  readGatewayProcess,
  readProcessCommand,
  stopGateway,
} from "../../../src/platform/gateway/control.js";

/**
 * 프로세스를 띄우고 **명령줄이 자기 것이 될 때까지** 기다린다. `spawn` 직후에는 아직 exec 전이라
 * 부모(테스트 워커)의 명령줄이 보일 수 있다 — 그때 읽으면 판정이 흔들린다.
 */
async function spawnSleeper(extraArgs: string[] = []) {
  const proc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", ...extraArgs], {
    stdio: "ignore",
    detached: true,
  });
  proc.unref();
  const deadline = Date.now() + 5_000;
  while (!(readProcessCommand(proc.pid!) ?? "").includes("setTimeout(")) {
    if (Date.now() > deadline) throw new Error("띄운 프로세스의 명령줄을 읽지 못했습니다");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return proc;
}
const GATEWAY_ARGV = ["/opt/sponge/src/entrypoints/gateway/index.ts"];

describe("gateway control", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-control-test-"));
  const pidPath = path.join(tmpDir, "gateway.pid");

  const spawned: Array<Awaited<ReturnType<typeof spawnSleeper>>> = [];
  const track = (proc: Awaited<ReturnType<typeof spawnSleeper>>) => {
    spawned.push(proc);
    return proc;
  };

  afterEach(() => {
    for (const proc of spawned.splice(0)) proc.kill("SIGKILL");
    try {
      fs.unlinkSync(pidPath);
    } catch {
      // already removed
    }
  });

  it("isProcessAlive returns true for the current process", () => {
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  it("isProcessAlive returns false for a pid that does not exist", () => {
    // Extremely unlikely to be a real pid on any platform.
    expect(isProcessAlive(999_999)).toBe(false);
  });

  it("stopGateway reports not-running and clears a stale pid file", () => {
    writeGatewayPidFile(pidPath, 999_999);
    const result = stopGateway(pidPath);
    expect(result).toEqual({ ok: false, reason: "not-running" });
    expect(readGatewayPidFile(pidPath)).toBeUndefined();
  });

  it("stopGateway reports not-running when no pid file exists", () => {
    const result = stopGateway(pidPath);
    expect(result).toEqual({ ok: false, reason: "not-running" });
  });

  it("stopGateway terminates a live process and removes the pid file", async () => {
    const proc = track(await spawnSleeper(GATEWAY_ARGV));
    writeGatewayPidFile(pidPath, proc.pid!);

    const result = stopGateway(pidPath);
    expect(result).toEqual({ ok: true, pid: proc.pid });
    expect(readGatewayPidFile(pidPath)).toBeUndefined();
  });
  it("U-25 pid 파일이 없으면 실행 중이 아니다", () => {
    expect(readGatewayProcess(pidPath)).toEqual({ running: false });
  });

  it("U-26 pid 파일이 살아 있는 Gateway를 가리키면 그 pid를 돌려준다", () => {
    writeGatewayPidFile(pidPath, process.pid);
    expect(readGatewayProcess(pidPath, () => "gateway")).toEqual({ running: true, pid: process.pid });
  });

  it("U-27 죽은 프로세스를 가리키는 stale pid 파일은 실행 중이 아니고 파일이 정리된다", () => {
    writeGatewayPidFile(pidPath, 999_999);
    expect(readGatewayProcess(pidPath)).toEqual({ running: false });
    expect(fs.existsSync(pidPath)).toBe(false);
  });

  it("U-28 pid 파일 내용이 숫자가 아니면 예외 없이 실행 중이 아니다", () => {
    fs.writeFileSync(pidPath, "not-a-pid", "utf-8");
    expect(readGatewayProcess(pidPath)).toEqual({ running: false });
  });

  describe("재사용된 pid — pid 파일이 Gateway가 아닌 살아 있는 프로세스를 가리킨다", () => {
    it("stopGateway는 신호를 보내지 않고 stale 파일만 지운다", async () => {
      const proc = track(await spawnSleeper());
      writeGatewayPidFile(pidPath, proc.pid!);

      expect(stopGateway(pidPath)).toEqual({ ok: false, reason: "not-running" });
      expect(readGatewayPidFile(pidPath)).toBeUndefined();
      // SIGTERM이 갔다면 이 사이에 죽는다.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(isProcessAlive(proc.pid!)).toBe(true);
      expect(proc.signalCode).toBeNull();
    });

    it("readGatewayProcess는 실행 중이 아니라고 하고 stale 파일을 지운다", async () => {
      const proc = track(await spawnSleeper());
      writeGatewayPidFile(pidPath, proc.pid!);

      expect(readGatewayProcess(pidPath)).toEqual({ running: false });
      expect(fs.existsSync(pidPath)).toBe(false);
      expect(isProcessAlive(proc.pid!)).toBe(true);
    });

    it("명령줄에 Gateway 진입점이 있으면 실행 중으로 읽는다", async () => {
      const proc = track(await spawnSleeper(GATEWAY_ARGV));
      writeGatewayPidFile(pidPath, proc.pid!);

      expect(readGatewayProcess(pidPath)).toEqual({ running: true, pid: proc.pid });
    });
  });

  describe("identifyGatewayProcess", () => {
    // 실제 `ps`를 띄운다 — 다른 워커가 프로세스를 몰아 띄우는 순간에는 구현의 읽기 제한 시간을 넘겨 unknown이 나온다.
    // 판정이 틀린 게 아니라 부하라서 다시 시도한다.
    it("실제 프로세스의 명령줄을 읽는다", { retry: 3 }, async () => {
      const proc = track(await spawnSleeper(GATEWAY_ARGV));
      expect(readProcessCommand(proc.pid!)).toContain(GATEWAY_ARGV[0]);
      expect(identifyGatewayProcess(proc.pid!)).toBe("gateway");
      expect(identifyGatewayProcess(process.pid)).toBe("other");
    });

    // 서비스로 뜬 Gateway 는 언어 변수가 없다. macOS `ps` 는 그때 한글을 `M-…` 로 낸다(Linux 는 /proc 를 읽는다).
    it.each([
      ["언어 변수가 없어도", undefined],
      ["LC_ALL=C 여도", "C"],
    ])("T-2335 %s 명령줄의 한글 경로를 그대로 읽는다", { retry: 3 }, async (_label, lcAll) => {
      vi.stubEnv("LANG", undefined);
      vi.stubEnv("LC_ALL", lcAll);
      vi.stubEnv("LC_CTYPE", undefined);
      try {
        const profile = "--user-data-dir=/tmp/sponge 데이터/프로필";
        const proc = track(await spawnSleeper(["--", profile]));
        expect(readProcessCommand(proc.pid!)).toContain(profile);
      } finally {
        vi.unstubAllEnvs(); // 워커 프로세스를 다른 파일과 함께 쓴다
      }
    });

    it("세션 기동·서비스 정의·pnpm gateway의 명령줄을 모두 Gateway로 본다", () => {
      const commands = [
        "/usr/bin/node --require /x/tsx/dist/preflight.cjs --import file:///x/tsx/dist/loader.mjs /x/src/entrypoints/gateway/index.ts",
        "/usr/bin/node --import /x/tsx/dist/loader.mjs /x/src/entrypoints/gateway/index.ts",
        "node /x/node_modules/.bin/tsx src/entrypoints/gateway/index.ts",
      ];
      for (const command of commands) expect(identifyGatewayProcess(1, () => command)).toBe("gateway");
    });

    it("다른 프로그램·빈 명령줄(좀비)은 other다", () => {
      expect(identifyGatewayProcess(1, () => "/Applications/Safari.app/Contents/MacOS/Safari")).toBe("other");
      expect(identifyGatewayProcess(1, () => "node /x/src/entrypoints/cli/index.ts")).toBe("other");
      expect(identifyGatewayProcess(1, () => "")).toBe("other");
    });

    it("명령줄을 읽지 못하면 unknown이고, 그때는 살아 있는 프로세스를 Gateway로 본다", () => {
      expect(identifyGatewayProcess(1, () => undefined)).toBe("unknown");
      writeGatewayPidFile(pidPath, process.pid);
      expect(readGatewayProcess(pidPath, () => "unknown")).toEqual({ running: true, pid: process.pid });
    });
  });
});

describe("isProcessAlive — kill 오류는 code 칸으로만 읽는다 (T-732 C7)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["EPERM", Object.assign(new Error("x"), { code: "EPERM" }), true],
    ["Error 가 아닌 EPERM 객체", { code: "EPERM" }, true],
    ["ESRCH", Object.assign(new Error("x"), { code: "ESRCH" }), false],
    ["code 없음", new Error("x"), false],
    ["null", null, false],
  ] as Array<[string, unknown, boolean]>)("%s → %s, 던지지 않는다", (_label, thrown, alive) => {
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw thrown;
    });
    expect(isProcessAlive(12345)).toBe(alive);
  });
});
