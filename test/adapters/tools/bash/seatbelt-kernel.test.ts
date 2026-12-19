/**
 * macOS Seatbelt 전용 실커널 케이스 (T-1048) — 셸 자신의 스트림 장치 쓰기.
 *
 * Darwin 의 `/dev/stdout`·`/dev/stderr` 는 `fd/1`·`fd/2` 로 가는 심링크이고, Seatbelt 는 해석된 경로
 * (`/dev/fd/N`)를 검사한다. 그래서 프로파일이 literal `/dev/stderr` 만 허용하면 `echo x > /dev/stderr` 가
 * EPERM 으로 죽는다(2026-11-08 실측 — Linux 의 ENXIO·T-1035 와 원인이 다르다. stdio 가 파이프여도 같다).
 *
 * - **S·P**: 한 번 실행·상시 셸 둘 다에서 `/dev/stderr`·`/dev/stdout`·`/dev/fd/N`·파이썬 `open('/dev/stderr')` 가 된다.
 * - **B (경계)**: `/dev/fd/N` 오픈은 이미 가진 fd 의 dup 이라 그 fd 의 모드를 넘지 못한다 — 쓰기 허용 밖 파일을
 *   읽기 전용으로 연 fd 로는 쓸 수 없고, 그 경로 직접 쓰기도 그대로 막힌다. 허용을 더해도 새 쓰기 능력이 없다는 근거.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runOneShot } from "../../../../src/adapters/tools/bash/one-shot.js";
import { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import type { KernelSandbox } from "../../../../src/contracts/security/sandbox.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";
import { describeKernel, machineKernel } from "../../../helpers/kernel-backend.js";

const STREAM_WRITES = "echo k1 > /dev/stderr; echo k2 > /dev/stdout; echo k3 > /dev/fd/2; echo k4 > /dev/fd/1";
const PYTHON_STDERR = `python3 -c "open('/dev/stderr','w').write('p1')"`;

describeKernel(
  "Seatbelt 전용 — 셸 스트림 장치 쓰기 (T-1048)",
  () => {
    let f: SharedZoneFixture;
    let manager: PersistentShellManager | undefined;

    beforeEach(() => {
      f = makeSharedZoneFixture();
    });
    afterEach(async () => {
      await manager?.disposeAll();
      manager = undefined;
      f.cleanup();
    });

    const kernel = (): KernelSandbox => machineKernel(f.boundary({ trust: "live-owner" }).spec);
    const once = (command: string) =>
      runOneShot(kernel(), command, { cwd: f.projectDir, timeoutMs: 15_000, signal: new AbortController().signal });
    const persistent = () => {
      manager ??= new PersistentShellManager({ workingDir: f.projectDir, logger: new InMemoryStructuredLogger() });
      const shell = manager.getOrCreate("s", { workingDir: f.projectDir, kernel: kernel() });
      return (command: string) => shell.execute(command, 15_000, new AbortController().signal);
    };

    describe("한 번 실행", () => {
      it("T-1048 S0 대조: 평범한 stdout·stderr 는 된다", async () => {
        const result = await once("echo plain; echo plain-err >&2");
        expect(result).toMatchObject({ exitCode: 0, stdout: "plain\n", stderr: "plain-err\n" });
      }, 20_000);

      it("T-1048 K1 /dev/stderr·/dev/stdout·/dev/fd/2·/dev/fd/1 쓰기는 셸 자신의 스트림으로 간다", async () => {
        const result = await once(STREAM_WRITES);
        expect(result.exitCode, result.stderr).toBe(0);
        expect(result.stdout).toBe("k2\nk4\n");
        expect(result.stderr).toBe("k1\nk3\n");
      }, 20_000);

      it("T-1048 K1b 셸 밖(파이썬)에서 /dev/stderr 를 열어도 된다", async () => {
        const result = await once(PYTHON_STDERR);
        expect(result.exitCode, result.stderr).toBe(0);
        expect(result.stderr).toBe("p1");
      }, 20_000);
    });

    describe("상시 셸", () => {
      it("T-1048 P0 대조: 평범한 stdout·stderr 는 된다", async () => {
        const run = persistent();
        const result = await run("echo plain; echo plain-err >&2");
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("plain");
        expect(result.stderr).toContain("plain-err");
      }, 20_000);

      it("T-1048 K1 같은 쓰기가 상시 셸에서도 되고, 셸은 다음 명령을 그대로 받는다", async () => {
        const run = persistent();
        const first = await run(STREAM_WRITES);
        expect(first.exitCode, first.stderr).toBe(0);
        expect(first.stdout).toContain("k2");
        expect(first.stdout).toContain("k4");
        expect(first.stderr).toContain("k1");
        expect(first.stderr).toContain("k3");
        const py = await run(PYTHON_STDERR);
        expect(py.exitCode, py.stderr).toBe(0);
        expect(py.stderr).toContain("p1");
        const after = await run("echo still-alive");
        expect(after.exitCode).toBe(0);
        expect(after.stdout).toContain("still-alive");
      }, 30_000);
    });

    describe("경계 — dup 은 fd 의 모드를 넘지 못한다", () => {
      let outside: string;
      beforeEach(() => {
        outside = path.join(f.tmp, "outside.txt");
        writeFileSync(outside, "ORIG\n");
      });

      it("T-1048 B1 쓰기 허용 밖 파일을 읽기 전용 fd 로 열면 /dev/fd/N 으로 쓸 수 없다", async () => {
        for (const write of ["echo pwned > /dev/fd/3", "echo pwned >> /dev/fd/3"]) {
          const result = await once(`exec 3< '${outside}'; ${write}`);
          expect(result.exitCode, write).not.toBe(0);
        }
        const py = await once(`exec 3< '${outside}'; python3 -c "open('/dev/fd/3','w').write('pwned')"`);
        expect(py.exitCode).not.toBe(0);
        expect(readFileSync(outside, "utf8")).toBe("ORIG\n");
      }, 30_000);

      it("T-1048 B3 같은 파일 경로 직접 쓰기는 그대로 막힌다", async () => {
        const result = await once(`echo pwned > '${outside}'`);
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toMatch(/Operation not permitted/);
        expect(readFileSync(outside, "utf8")).toBe("ORIG\n");
      }, 20_000);

      // T-1108: the gate no longer reads a lone `/` inside re-read text, so a root write hidden there meets the kernel.
      it("T-1108 K-1 PM-04 다시 읽은 글자 속 루트 쓰기는 커널이 막는다", async () => {
        const result = await once('bash -c "touch /t1108_probe x"');
        expect(result.exitCode).not.toBe(0);
        expect(existsSync("/t1108_probe")).toBe(false);
      }, 20_000);

      it("T-1048 B4 열리지 않은 fd·/dev/fd 아래 새 이름에는 쓸 수 없다", async () => {
        expect((await once("echo x > /dev/fd/99")).exitCode).not.toBe(0);
        expect((await once("echo x > /dev/fd/new")).exitCode).not.toBe(0);
        expect(existsSync("/dev/fd/new")).toBe(false);
      }, 20_000);
    });
  },
  { only: "macos-seatbelt" },
);
