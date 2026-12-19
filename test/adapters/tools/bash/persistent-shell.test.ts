import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { PersistentShell } from "../../../../src/adapters/tools/bash/persistent-shell.js";
import { kernelFingerprint } from "../../../../src/adapters/tools/bash/persistent-shell.js";
import type { KernelSandbox } from "../../../../src/contracts/security/sandbox.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";
import { fakeShellSandbox } from "../../../helpers/fake-kernel.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";

const never = new AbortController().signal;

describe("PersistentShell", () => {
  let shell: PersistentShell;

  afterEach(async () => {
    await shell?.dispose();
  });

  it("T1-1: executes a command and captures stdout", async () => {
    shell = new PersistentShell({ ...fakeShellSandbox(), workingDir: tmpdir() });
    const r = await shell.execute("echo hello", 5000, never);
    expect(r.stdout.trim()).toBe("hello");
    expect(r.exitCode).toBe(0);
    expect(r.cwd).toBeTruthy();
  });

  it("C14-1: 정상 명령의 stdout/stderr 는 그대로이고 읽기 실패 표시·경고가 없다", async () => {
    const logger = new InMemoryStructuredLogger();
    shell = new PersistentShell({ ...fakeShellSandbox(), workingDir: tmpdir(), logger });
    const r = await shell.execute("echo out; echo err >&2", 5000, never);
    expect(r.stdout.trim()).toBe("out");
    expect(r.stderr.trim()).toBe("err");
    expect(r.stdout).not.toContain("[output unreadable");
    expect(r.stderr).not.toContain("[output unreadable");
    expect(logger.snapshot().filter((e) => e.event === "bash.shell.output_unreadable")).toHaveLength(0);
  });

  it("T1-2: persists cwd across commands", async () => {
    shell = new PersistentShell({ ...fakeShellSandbox(), workingDir: tmpdir() });
    await shell.execute("cd /tmp", 5000, never);
    const r = await shell.execute("pwd", 5000, never);
    // macOS /tmp → /private/tmp realpath; accept either
    expect(r.cwd.endsWith("/tmp")).toBe(true);
    expect(r.stdout.trim().endsWith("/tmp")).toBe(true);
  });

  it("T1-3: persists env vars across commands (H1 regression)", async () => {
    shell = new PersistentShell({ ...fakeShellSandbox(), workingDir: tmpdir() });
    await shell.execute("export FOO=bar", 5000, never);
    const r = await shell.execute('echo "$FOO"', 5000, never);
    expect(r.stdout.trim()).toBe("bar");
  });

  it("T1-4: persists shell functions across commands", async () => {
    shell = new PersistentShell({ ...fakeShellSandbox(), workingDir: tmpdir() });
    await shell.execute("greet() { echo hi; }", 5000, never);
    const r = await shell.execute("greet", 5000, never);
    expect(r.stdout.trim()).toBe("hi");
  });

  it("T1-5: captures stderr separately (H5 regression)", async () => {
    shell = new PersistentShell({ ...fakeShellSandbox(), workingDir: tmpdir() });
    const r = await shell.execute("echo out; echo err 1>&2", 5000, never);
    expect(r.stdout.trim()).toBe("out");
    expect(r.stderr).toContain("err");
  });

  it("T1-6: captures non-zero exit code and shell survives", async () => {
    shell = new PersistentShell({ ...fakeShellSandbox(), workingDir: tmpdir() });
    const r1 = await shell.execute("false", 5000, never);
    expect(r1.exitCode).not.toBe(0);
    const r2 = await shell.execute("echo alive", 5000, never);
    expect(r2.stdout.trim()).toBe("alive");
  });

  it("T1-7: command output resembling the marker is safe", async () => {
    shell = new PersistentShell({ ...fakeShellSandbox(), workingDir: tmpdir() });
    const r = await shell.execute("echo __SPONGE_test__", 5000, never);
    expect(r.stdout).toContain("__SPONGE_test__");
    expect(r.exitCode).toBe(0);
  });

  it("T1-8: times out without hanging", async () => {
    shell = new PersistentShell({ ...fakeShellSandbox(), workingDir: tmpdir() });
    await expect(shell.execute("sleep 30", 400, never)).rejects.toThrow(/timed out/);
  });

  it("T1-9: aborts a running command", async () => {
    shell = new PersistentShell({ ...fakeShellSandbox(), workingDir: tmpdir() });
    const ac = new AbortController();
    const p = shell.execute("sleep 30", 10_000, ac.signal);
    setTimeout(() => ac.abort(), 200);
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });

  it("T1-10: truncates large output without crashing", async () => {
    shell = new PersistentShell({ ...fakeShellSandbox(), workingDir: tmpdir(), maxOutputBytes: 1000 });
    const r = await shell.execute("head -c 100000 /dev/zero | tr '\\0' 'a'", 5000, never);
    expect(Buffer.byteLength(r.stdout, "utf8")).toBeLessThan(2000);
    expect(r.stdout).toContain("truncated");
  });

  it("T1-11: dispose cleans up the temp directory and process", async () => {
    const s = new PersistentShell({ ...fakeShellSandbox(), workingDir: tmpdir() });
    await s.execute("echo x", 5000, never);
    // reach into tmp dir via a marker file path is internal; assert process death instead
    await s.dispose();
    expect(s.alive).toBe(false);
    // assign so afterEach no-ops on undefined
    shell = s;
  });

  it("T1-12: serializes concurrent executes without interleaving", async () => {
    shell = new PersistentShell({ ...fakeShellSandbox(), workingDir: tmpdir() });
    const [a, b] = await Promise.all([
      shell.execute("echo first", 5000, never),
      shell.execute("echo second", 5000, never),
    ]);
    expect(a.stdout.trim()).toBe("first");
    expect(b.stdout.trim()).toBe("second");
  });

  // ── spawn 실패(cwd 부재) — `error` 이벤트가 다음 틱에 와서 예전엔 EPIPE 또는 타임아웃까지 멈춤이 경합으로 갈렸다 ──
  const missingDir = () => join(tmpdir(), `sponge-missing-${randomUUID()}`);
  /** 멈춤을 테스트 타임아웃이 아니라 이 상한으로 잡아, 실패 원인이 "멈춤"임을 명확히 한다. */
  const raceHang = <T>(p: Promise<T>, ms = 5000): Promise<T> =>
    Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("HANG")), ms))]);

  it("SE-1 SE-2: 없는 cwd면 타임아웃을 기다리지 않고 ENOENT 원인 그대로 즉시 reject한다", async () => {
    const dir = missingDir();
    shell = new PersistentShell({ ...fakeShellSandbox(), workingDir: dir });
    const started = Date.now();
    const err = await raceHang(shell.execute("echo hi", 30_000, never)).then(
      () => null,
      (e: unknown) => e,
    );
    expect(Date.now() - started).toBeLessThan(3000);
    expect(err).toBeInstanceOf(Error);
    expect(err).toMatchObject({ code: "ENOENT" });
    expect((err as Error).message).toContain(dir);
  });

  it("SE-3: 없는 cwd 셸을 60번 만들어도 매번 ENOENT로 reject — 멈춤·EPIPE 0", async () => {
    const causes = new Set<string>();
    for (let i = 0; i < 60; i++) {
      const s = new PersistentShell({ ...fakeShellSandbox(), workingDir: missingDir() });
      try {
        const err = await raceHang(s.execute("echo hi", 30_000, never)).then(
          () => new Error("resolved"),
          (e: unknown) => e as Error,
        );
        causes.add((err as NodeJS.ErrnoException).code ?? err.message);
      } finally {
        await s.dispose();
      }
    }
    expect([...causes]).toEqual(["ENOENT"]);
  });

  it("SE-4: error 이벤트가 이미 도착한 뒤의 호출도 같은 ENOENT 원인으로 즉시 reject한다", async () => {
    shell = new PersistentShell({ ...fakeShellSandbox(), workingDir: missingDir() });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect(raceHang(shell.execute("echo hi", 30_000, never))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("SE-5: 없는 cwd 셸에 동시에 2번 호출해도 둘 다 reject하고 멈추지 않는다", async () => {
    shell = new PersistentShell({ ...fakeShellSandbox(), workingDir: missingDir() });
    const results = await raceHang(
      Promise.allSettled([shell.execute("echo a", 30_000, never), shell.execute("echo b", 30_000, never)]),
    );
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    for (const r of results) {
      expect((r as PromiseRejectedResult).reason).toMatchObject({ code: "ENOENT" });
    }
  });
});

/**
 * 셸은 생성 때 `tmpdir()` 아래에 `sponge-shell-*`를 만들고 `dispose()`만이 지운다 — 종료 절차가 `dispose`를 부르는 이유다.
 * `TMPDIR`을 이 테스트 전용 폴더로 돌려, 다른 테스트 파일이 같은 시각에 만드는 셸 폴더가 목록에 끼지 않게 한다.
 */
describe("PersistentShell — 임시 디렉토리 정리", () => {
  let root: string;
  let shell: PersistentShell | undefined;
  const shellDirs = () => readdirSync(root).filter((name) => name.startsWith("sponge-shell-"));

  beforeEach(() => {
    root = makeTempDir("sponge-shell-root-");
    vi.stubEnv("TMPDIR", root);
  });

  afterEach(async () => {
    await shell?.dispose();
    shell = undefined;
    vi.unstubAllEnvs();
    cleanupDir(root);
  });

  it("T-S1: dispose()가 셸의 임시 디렉토리(sponge-shell-*)를 지운다", async () => {
    shell = new PersistentShell({ ...fakeShellSandbox(), workingDir: root });
    await shell.execute("echo x", 5000, never);
    expect(shellDirs()).toHaveLength(1);
    await shell.dispose();
    expect(shellDirs()).toEqual([]);
  });

  it("T-S3: dispose()를 두 번 불러도 던지지 않는다", async () => {
    shell = new PersistentShell({ ...fakeShellSandbox(), workingDir: root });
    await shell.execute("echo x", 5000, never);
    await shell.dispose();
    await expect(shell.dispose()).resolves.toBeUndefined();
    expect(shellDirs()).toEqual([]);
  });
});

describe("kernelFingerprint — 셸 네트워크 축 (PM-25)", () => {
  const kernel = (denyOutboundNetwork: boolean): KernelSandbox => ({
    backend: "macos-seatbelt",
    spec: makeSandboxSpec({ writePaths: ["/a"], denyOutboundPorts: [4317], denyOutboundNetwork }),
  });

  it("PM-25 PS-1 denyOutboundNetwork 만 다르면 지문이 다르고, 같으면 같다 — 값이 바뀌면 영속 셸이 재시작된다", () => {
    expect(kernelFingerprint(kernel(true))).not.toBe(kernelFingerprint(kernel(false)));
    expect(kernelFingerprint(kernel(true))).toBe(kernelFingerprint(kernel(true)));
    expect(kernelFingerprint(kernel(false))).toBe(kernelFingerprint(kernel(false)));
  });
});

describe("PersistentShell — 커널 안에서만 뜬다 (T-547 D1·D2)", () => {
  it("R-2a 주입한 spawner 가 셸 하나당 정확히 1회, 넘긴 그 커널(백엔드·축)과 /bin/bash -l 로 불린다", async () => {
    const sandbox = fakeShellSandbox({ denyOutboundPorts: [4317], denyOutboundNetwork: true });
    const shell = new PersistentShell({ ...sandbox, workingDir: tmpdir() });
    try {
      const out = await shell.execute("echo hi", 5000, never);
      expect(out.stdout).toContain("hi");
      await shell.execute("echo again", 5000, never);
      expect(sandbox.spawnSandboxed.calls).toHaveLength(1);
      const [call] = sandbox.spawnSandboxed.calls;
      expect(call?.argv).toEqual(["/bin/bash", "-l"]);
      expect(call?.kernel.backend).toBe(sandbox.kernel.backend);
      expect(call?.kernel.spec.denyOutboundPorts).toEqual([4317]);
      expect(call?.kernel.spec.denyOutboundNetwork).toBe(true);
    } finally {
      await shell.dispose();
    }
  });
});
