import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { tmpdir } from "node:os";
import { readdirSync, realpathSync } from "node:fs";
import { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import type { KernelSandbox } from "../../../../src/contracts/security/sandbox.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";
import { describeKernel, machineKernel } from "../../../helpers/kernel-backend.js";
import { fakeKernel, passThroughSpawner } from "../../../helpers/fake-kernel.js";

const never = new AbortController().signal;
/** 셸 동작만 보는 테스트의 커널 — 패스스루 spawner 와 함께 쓴다(실제 커널로 가지 않는다). */
const FAKE_KERNEL = fakeKernel();

describe("PersistentShellManager", () => {
  let mgr: PersistentShellManager;

  afterEach(async () => {
    await mgr?.disposeAll();
  });

  it("T2-1: reuses the same shell for the same sessionKey", () => {
    mgr = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: tmpdir() });
    const a = mgr.getOrCreate("s1", { kernel: FAKE_KERNEL });
    const b = mgr.getOrCreate("s1", { kernel: FAKE_KERNEL });
    expect(a).toBe(b);
  });

  it("T2-2: isolates state between sessions (H3 regression)", async () => {
    // Use "/" so B's initial cwd is never "/tmp" regardless of OS tmpdir() value.
    mgr = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: "/" });
    const a = mgr.getOrCreate("A", { kernel: FAKE_KERNEL });
    const b = mgr.getOrCreate("B", { kernel: FAKE_KERNEL });
    await a.execute("cd /tmp", 5000, never);
    const rb = await b.execute("pwd", 5000, never);
    expect(rb.cwd.endsWith("/tmp")).toBe(false);
  });

  it("T2-3: self-heals a dead shell on next getOrCreate", async () => {
    mgr = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: tmpdir() });
    const a = mgr.getOrCreate("s1", { kernel: FAKE_KERNEL });
    await a.dispose();
    expect(a.alive).toBe(false);
    const b = mgr.getOrCreate("s1", { kernel: FAKE_KERNEL });
    expect(b).not.toBe(a);
    expect(b.alive).toBe(true);
  });

  it("T2-4: release disposes and removes the shell", async () => {
    mgr = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: tmpdir() });
    const a = mgr.getOrCreate("s1", { kernel: FAKE_KERNEL });
    await mgr.release("s1");
    expect(a.alive).toBe(false);
    expect(mgr.size).toBe(0);
  });

  it("T2-5: disposeAll disposes every shell", async () => {
    mgr = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: tmpdir() });
    mgr.getOrCreate("a", { kernel: FAKE_KERNEL });
    mgr.getOrCreate("b", { kernel: FAKE_KERNEL });
    expect(mgr.size).toBe(2);
    await mgr.disposeAll();
    expect(mgr.size).toBe(0);
  });

  it("T2-6: evicts the LRU shell past maxShells", async () => {
    mgr = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: tmpdir(), maxShells: 2 });
    const a = mgr.getOrCreate("a", { kernel: FAKE_KERNEL });
    await a.execute("echo 1", 5000, never); // a is most-recently used
    mgr.getOrCreate("b", { kernel: FAKE_KERNEL });
    await new Promise((r) => setTimeout(r, 5));
    mgr.getOrCreate("c", { kernel: FAKE_KERNEL }); // exceeds max → evict LRU (b, least recent activity)
    expect(mgr.size).toBe(2);
  });

  it("T2-7: disposes idle shells via sweep", async () => {
    mgr = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: tmpdir(), idleTimeoutMs: 1 });
    // Let the startup step finish first — it records activity when it ends, which under load could land after
    // the wait below and make the shell look busy.
    await mgr.getOrCreate("idle", { kernel: FAKE_KERNEL }).execute("true", 10_000, new AbortController().signal);
    // Force a sweep by waiting past idle threshold then calling the private sweep
    await new Promise((r) => setTimeout(r, 10));
    // @ts-expect-error access private sweep for deterministic test
    mgr.sweepIdle();
    expect(mgr.size).toBe(0);
  });

  // T-122 — 유휴 판정은 주입한 시계 하나로 돈다(셸의 활동 시각 기록도 같은 시계).
  describe("유휴 판정 시계 주입", () => {
    let t = 0;
    const sweep = (): void => {
      // @ts-expect-error access private sweep for deterministic test
      mgr.sweepIdle();
    };

    beforeEach(() => {
      t = 0;
    });

    it("SH-1 생성 뒤 유휴 한도 직전(999ms)에는 셸이 남는다", () => {
      mgr = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: tmpdir(), idleTimeoutMs: 1_000, nowMs: () => t });
      mgr.getOrCreate("idle", { kernel: FAKE_KERNEL });
      t = 999;
      sweep();
      expect(mgr.size).toBe(1);
    });

    it("SH-2 유휴 한도를 넘으면(1001ms) 셸이 처분된다 — 진짜 시간을 기다리지 않는다", () => {
      mgr = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: tmpdir(), idleTimeoutMs: 1_000, nowMs: () => t });
      mgr.getOrCreate("idle", { kernel: FAKE_KERNEL });
      t = 1_001;
      sweep();
      expect(mgr.size).toBe(0);
    });

    it("SH-3 명령 실행이 활동 시각을 주입 시계로 갱신한다", async () => {
      mgr = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: tmpdir(), idleTimeoutMs: 1_000, nowMs: () => t });
      const shell = mgr.getOrCreate("busy", { kernel: FAKE_KERNEL });
      t = 5_000;
      await shell.execute("true", 5000, never);
      expect(shell.lastActivityAt).toBe(5_000);
      t = 5_999;
      sweep();
      expect(mgr.size).toBe(1);
      t = 6_001;
      sweep();
      expect(mgr.size).toBe(0);
    });
  });

  // TC-CWD-1: workingDir override 적용
  it("TC-CWD-1: getOrCreate uses workingDir override for new shell", async () => {
    const realTmpDir = realpathSync(tmpdir());
    mgr = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: "/default" });
    const shell = mgr.getOrCreate("s-override", { kernel: FAKE_KERNEL, workingDir: realTmpDir });
    const result = await shell.execute("pwd", 5000, never);
    expect(result.stdout.trim()).toBe(realTmpDir);
  });

  // TC-CWD-2: opts 없으면 manager 기본 workingDir 사용
  it("TC-CWD-2: getOrCreate without opts uses manager default workingDir", async () => {
    const realTmpDir = realpathSync(tmpdir());
    mgr = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: realTmpDir });
    const shell = mgr.getOrCreate("s-default", { kernel: FAKE_KERNEL });
    const result = await shell.execute("pwd", 5000, never);
    expect(result.stdout.trim()).toBe(realTmpDir);
  });

  // TC-CWD-3: 이미 살아있는 shell은 opts workingDir 무시
  it("TC-CWD-3: workingDir override is ignored for existing alive shell", async () => {
    const dir = tmpdir();
    mgr = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: dir });
    const shell1 = mgr.getOrCreate("s-existing", { kernel: FAKE_KERNEL });
    await shell1.execute("cd /tmp", 5000, never);
    // 같은 sessionKey로 다른 workingDir 오버라이드 시도
    const shell2 = mgr.getOrCreate("s-existing", { kernel: FAKE_KERNEL, workingDir: "/totally/different" });
    expect(shell2).toBe(shell1);
    const result = await shell2.execute("pwd", 5000, never);
    // cwd는 이미 cd /tmp 이후 /tmp이어야 함 (오버라이드 무시)
    expect(result.stdout.trim()).toBe("/tmp");
  });
});

/** 종료 절차가 부르는 `disposeAll()`이 살아 있던 셸의 임시 디렉토리를 모두 지운다(`TMPDIR`을 전용 폴더로 돌려 다른 파일과 섞이지 않게 한다). */
describe("PersistentShellManager — disposeAll 임시 디렉토리 정리", () => {
  let root: string;
  let mgr: PersistentShellManager | undefined;
  const shellDirs = () => readdirSync(root).filter((name) => name.startsWith("sponge-shell-"));

  beforeEach(() => {
    root = makeTempDir("sponge-shell-root-");
    vi.stubEnv("TMPDIR", root);
  });

  afterEach(async () => {
    await mgr?.disposeAll();
    mgr = undefined;
    vi.unstubAllEnvs();
    cleanupDir(root);
  });

  it("T-S2: 세션 2개의 셸을 disposeAll() 하면 sponge-shell-* 2개가 모두 사라진다", async () => {
    mgr = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: root });
    await mgr.getOrCreate("s1", { kernel: FAKE_KERNEL }).execute("echo a", 5000, never);
    await mgr.getOrCreate("s2", { kernel: FAKE_KERNEL }).execute("echo b", 5000, never);
    expect(shellDirs()).toHaveLength(2);
    await mgr.disposeAll();
    expect(shellDirs()).toEqual([]);
  });

  it("T-S3: disposeAll()을 두 번 불러도 던지지 않는다", async () => {
    mgr = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: root });
    await mgr.getOrCreate("s1", { kernel: FAKE_KERNEL }).execute("echo a", 5000, never);
    await mgr.disposeAll();
    await expect(mgr.disposeAll()).resolves.toBeUndefined();
    expect(shellDirs()).toEqual([]);
  });
});

/** 한 번짜리 실행 `runOnce` (명세 PM-25 — 승인된 스킬 명령, "한 번" 승인). 셸 프로세스를 띄우는 곳은 매니저 하나다. */
describeKernel("PersistentShellManager.runOnce (macOS)", () => {
  let mgr: PersistentShellManager;
  afterEach(async () => {
    await mgr?.disposeAll();
  });
  const kernel = (dir: string): KernelSandbox => (machineKernel(makeSandboxSpec({ writePaths: [dir] })));

  it("PM-25 PG-7 영속 셸 풀에 셸을 남기지 않는다", async () => {
    const dir = realpathSync.native(tmpdir());
    mgr = new PersistentShellManager({ workingDir: dir });
    mgr.getOrCreate("s1", { kernel: kernel(dir) });
    const before = mgr.size;
    const out = await mgr.runOnce(kernel(dir), "echo once", { cwd: dir, timeoutMs: 10_000, signal: never });
    expect(out.exitCode).toBe(0);
    expect(out.stdout).toContain("once");
    expect(mgr.size).toBe(before);
  });

  it("PM-25 PG-7 abort signal 이면 프로세스를 끝내고 오류로 돌려준다", async () => {
    const dir = realpathSync.native(tmpdir());
    mgr = new PersistentShellManager({ workingDir: dir });
    const ac = new AbortController();
    const started = Date.now();
    const p = mgr.runOnce(kernel(dir), "sleep 30", { cwd: dir, timeoutMs: 60_000, signal: ac.signal });
    setTimeout(() => ac.abort(), 200);
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

/** 매니저가 만드는 셸은 모두 주입한 spawner 로, 넘긴 그 커널 안에서 뜬다 (T-547 D1·D2). */
describe("PersistentShellManager — spawner 주입", () => {
  let mgr: PersistentShellManager | undefined;
  afterEach(async () => {
    await mgr?.disposeAll();
    mgr = undefined;
  });

  it("R-2a 셸 하나당 spawner 가 정확히 1회, getOrCreate 에 넘긴 그 커널과 함께 불린다 — 재사용은 다시 부르지 않는다", async () => {
    const spawner = passThroughSpawner();
    mgr = new PersistentShellManager({ spawnSandboxed: spawner, workingDir: tmpdir() });
    const kernelA = fakeKernel({ denyOutboundPorts: [1111] });
    const kernelB = fakeKernel({ denyOutboundPorts: [2222] });
    await mgr.getOrCreate("a", { kernel: kernelA }).execute("true", 5000, never);
    await mgr.getOrCreate("a", { kernel: kernelA }).execute("true", 5000, never);
    await mgr.getOrCreate("b", { kernel: kernelB }).execute("true", 5000, never);
    expect(spawner.calls.map((c) => c.kernel.spec.denyOutboundPorts)).toEqual([[1111], [2222]]);
    expect(spawner.calls.map((c) => c.kernel.backend)).toEqual([kernelA.backend, kernelB.backend]);
  });
});
