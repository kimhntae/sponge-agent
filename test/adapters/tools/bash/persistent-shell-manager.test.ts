import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { tmpdir } from "node:os";
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import type { SandboxSpawner } from "../../../../src/adapters/tools/bash/persistent-shell.js";
import { childProcessEnv } from "../../../../src/platform/config/env.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import type { KernelSandbox } from "../../../../src/contracts/security/sandbox.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";
import { describeKernel, machineKernel } from "../../../helpers/kernel-backend.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { fakeKernel, passThroughSpawner } from "../../../helpers/fake-kernel.js";
import { gatedSpawner } from "../../../helpers/gated-spawner.js";
import { eventually } from "../../../helpers/process-liveness.js";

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

describe("PersistentShellManager — 거둔 환경 변수 (T-2233)", () => {
  const KEY = "T2233_FAKE_KEY";
  const ASK = `printf '%s' "\${${KEY}-unset}"`;
  const NONE: ReadonlySet<string> = new Set();
  const HELD: ReadonlySet<string> = new Set([KEY]);
  let mgr: PersistentShellManager;
  let home: string;
  beforeEach(() => {
    home = realpathSync(makeTempDir("sponge-withdrawn-env-"));
    mkdirSync(join(home, "sub"));
    mgr = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: home });
  });
  afterEach(async () => {
    await mgr.disposeAll();
    cleanupDir(home);
  });

  /** 레지스트리의 `childEnv` 가 넘기는 모양 — 거둔 이름은 env 에 없고 프로필 뒤 unset 목록에 있다. */
  function shellFor(withdrawnEnv: ReadonlySet<string>, inGateway: boolean) {
    const env: NodeJS.ProcessEnv = { PATH: process.env["PATH"], HOME: home };
    if (inGateway && !withdrawnEnv.has(KEY)) env[KEY] = "fake";
    return mgr.getOrCreate("s1", { kernel: FAKE_KERNEL, env, clearSecretsAfterStartup: [...withdrawnEnv], withdrawnEnv });
  }
  async function ask(withdrawnEnv: ReadonlySet<string>, opts: { inGateway?: boolean; command?: string } = {}) {
    const shell = shellFor(withdrawnEnv, opts.inGateway ?? true);
    const restarted = mgr.consumeWithdrawnRestart("s1");
    const out = await shell.execute(opts.command ?? ASK, 10_000, never);
    return { shell, restarted, stdout: out.stdout.trim(), cwd: out.cwd };
  }
  /** 셸이 읽는 로그인 프로필마다 키를 넣는다 — 기계의 기본 셸이 zsh 든 bash 든 같은 상황이 되게. */
  const profileExports = () => {
    for (const name of [".zprofile", ".zshrc", ".bash_profile", ".bashrc", ".profile"]) {
      writeFileSync(join(home, name), `export ${KEY}=from-profile\n`);
    }
  };

  it("T-2233 B1 떠 있는 셸이 가진 키가 거둬지면 한 번 다시 뜨고 값이 없다", async () => {
    const before = await ask(NONE);
    expect(before.stdout).toBe("fake");
    const after = await ask(HELD);
    expect(after).toMatchObject({ stdout: "unset", restarted: true });
    expect(after.shell).not.toBe(before.shell);
    const next = await ask(HELD);
    expect(next.shell).toBe(after.shell);
    expect(next.restarted).toBe(false);
  });

  it("T-2233 B3 로그인 프로필이 내보내도 새 셸에 값이 없다", async () => {
    profileExports();
    expect((await ask(HELD)).stdout).toBe("unset");
  });

  it("T-2233 B5 새로 거둘 이름이 없으면 다시 뜨지 않는다", async () => {
    const first = await ask(HELD, { command: "cd sub && pwd" });
    const same = await ask(HELD, { command: "pwd" });
    const fewer = await ask(NONE, { command: "pwd" });
    for (const later of [same, fewer]) {
      expect(later.shell).toBe(first.shell);
      expect(later.restarted).toBe(false);
      expect(later.cwd).toBe(join(home, "sub"));
    }
  });

  it("T-2233 B6 거둔 채 시작된 셸은 다시 켜고 또 꺼도 그대로이고, 새 셸에는 값이 있다", async () => {
    const first = await ask(HELD, { command: "cd sub && pwd" });
    for (const step of [NONE, HELD]) {
      const later = await ask(step);
      expect(later.shell).toBe(first.shell);
      expect(later).toMatchObject({ stdout: "unset", restarted: false, cwd: join(home, "sub") });
    }
    await mgr.release("s1");
    expect((await ask(NONE)).stdout).toBe("fake");
  });

  it.each([true, false])("T-2233 B9 Gateway 에 없는 키도 떠 있는 셸을 한 번 다시 띄운다 (프로필에 있음: %s)", async (inProfile) => {
    if (inProfile) profileExports();
    const before = await ask(NONE, { inGateway: false });
    expect(before.stdout).toBe(inProfile ? "from-profile" : "unset");
    const after = await ask(HELD, { inGateway: false });
    expect(after).toMatchObject({ stdout: "unset", restarted: true });
    const next = await ask(HELD, { inGateway: false });
    expect(next.shell).toBe(after.shell);
    expect(next.restarted).toBe(false);
  });
});

/** 살아 있는 셸을 다시 띄운 사유 — 접근 경계가 바뀐 것과 끈 스킬의 키를 거둔 것을 가른다 (T-2387). */
describe("PersistentShellManager — 다시 띄운 사유", () => {
  const KEY = "SPONGE_T_KEY";
  const HELD: ReadonlySet<string> = new Set([KEY]);
  const NONE = [false, false, false, false];
  const BOUNDARY = [true, false, false, false];
  const WITHDRAWN = [false, true, false, false];
  let mgr: PersistentShellManager;
  let logger: InMemoryStructuredLogger;
  beforeEach(() => {
    logger = new InMemoryStructuredLogger();
    mgr = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: tmpdir(), logger });
  });
  afterEach(async () => {
    await mgr.disposeAll();
  });
  const open = (by: { port?: number; held?: boolean } = {}, key = "s1") =>
    mgr.getOrCreate(key, {
      kernel: fakeKernel({ denyOutboundPorts: by.port === undefined ? [] : [by.port] }),
      env: { PATH: process.env["PATH"], ...(by.held ? {} : { [KEY]: "fake-value" }) },
      ...(by.held ? { withdrawnEnv: HELD } : {}),
    });
  const reasons = (key = "s1") => [
    mgr.consumeBoundaryRestart(key),
    mgr.consumeWithdrawnRestart(key),
    mgr.consumeEndedRestart(key),
    mgr.consumeClosedRestart(key),
  ];
  const recreated = () => logger.snapshot().filter((entry) => entry.event === "bash.shell.recreated");

  it("V1·L2 커널 경계만 바뀌면 경계 사유가 한 번이다", () => {
    const old = open();
    expect(open({ port: 1 })).not.toBe(old);
    expect(reasons()).toEqual(BOUNDARY);
    expect(reasons()).toEqual(NONE);
    expect(recreated()).toMatchObject([{ reason: "boundary_changed" }]);
  });

  it("V2·L1 키만 거두면 거둔 사유가 한 번이고 로그에 값이 없다", () => {
    const old = open();
    const next = open({ held: true });
    expect(next).not.toBe(old);
    expect(reasons()).toEqual(WITHDRAWN);
    expect(reasons()).toEqual(NONE);
    expect(open({ held: true })).toBe(next);
    expect(reasons()).toEqual(NONE);
    expect(recreated()).toMatchObject([{ reason: "env_withdrawn" }]);
    expect(JSON.stringify(recreated())).not.toContain("fake-value");
  });

  it("V3·L2 둘이 함께 바뀌면 경계 사유다", () => {
    open();
    open({ port: 1, held: true });
    expect(reasons()).toEqual(BOUNDARY);
    expect(recreated()).toMatchObject([{ reason: "boundary_changed" }]);
  });

  it("V4 맞지 않는 쪽을 먼저 읽어도 사유를 삼키지 않는다", () => {
    open();
    open({ port: 1 });
    expect(mgr.consumeWithdrawnRestart("s1")).toBe(false);
    expect(mgr.consumeBoundaryRestart("s1")).toBe(true);
    open({ port: 1, held: true });
    expect(mgr.consumeBoundaryRestart("s1")).toBe(false);
    expect(mgr.consumeWithdrawnRestart("s1")).toBe(true);
  });

  it("V5 알리기 전에 또 다시 뜨면 나중 사유만 남는다", () => {
    open({}, "a");
    open({ port: 1 }, "a");
    open({ port: 1, held: true }, "a");
    expect(reasons("a")).toEqual(WITHDRAWN);
    open({}, "b");
    open({ held: true }, "b");
    open({ port: 1, held: true }, "b");
    expect(reasons("b")).toEqual(BOUNDARY);
  });

  it("V6 스스로 끝난 셸 뒤에 키를 거둔 것은 끝난 셸이다", async () => {
    const shell = open();
    await shell.execute("true", 10_000, never);
    await expect(shell.execute("exit 0", 10_000, never)).rejects.toThrow(/shell exited/);
    open({ held: true });
    expect(reasons()).toEqual([false, false, true, false]);
  });

  it("V7 다른 세션에는 알리지 않는다", () => {
    open();
    open({ held: true });
    open({ held: true }, "s2");
    expect(reasons("s2")).toEqual(NONE);
    expect(reasons()).toEqual(WITHDRAWN);
  });

  it.each([{ port: 1 }, { held: true }])("V8 release 가 사유를 지운다 (%o)", async (by) => {
    open();
    open(by);
    await mgr.release("s1");
    open(by);
    expect(reasons()).toEqual(NONE);
  });
});

/** 맵에서 이미 빠진 셸의 정리도 `disposeAll` 이 기다린다 — 그 사이 Gateway 가 끝나면 신호가 나가지 않는다 (PM-34, T-2287). */
describe("PersistentShellManager — 진행 중인 정리 (PM-34)", () => {
  let gate: ReturnType<typeof gatedSpawner>;
  let mgr: PersistentShellManager;
  let now: number;
  const tick = (ms = 50): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  beforeEach(() => {
    gate = gatedSpawner();
    now = 0;
    mgr = new PersistentShellManager({ spawnSandboxed: gate.spawner, workingDir: tmpdir(), maxShells: 2, idleTimeoutMs: 1_000, nowMs: () => now });
  });
  afterEach(async () => {
    const closed = mgr.disposeAll();
    await tick(0);
    gate.releaseAll();
    await closed;
  });
  const open = (key: string, port?: number) =>
    mgr.getOrCreate(key, { kernel: fakeKernel(port === undefined ? {} : { denyOutboundPorts: [port] }) });

  const ways: Record<string, () => void> = {
    교체: () => void open("s1", 1),
    "유휴 정리": () => {
      now = 1_001;
      // @ts-expect-error access private sweep for deterministic test
      mgr.sweepIdle();
    },
    "개수 한도": () => {
      now = 1;
      open("s2");
      open("s3");
    },
    release: () => void mgr.release("s1"),
  };

  it.each(Object.keys(ways))("PM-34 M1 %s 로 시작된 정리가 끝나야 disposeAll 이 돌아온다", async (way) => {
    open("s1");
    ways[way]!();
    expect(gate.ends).toHaveLength(1);
    let done = false;
    const all = mgr.disposeAll().then(() => (done = true));
    await tick();
    // 나머지 셸을 모두 풀어도 먼저 시작된 정리가 남아 있으면 돌아오지 않는다.
    for (const end of gate.ends.slice(1)) end.release(true);
    await tick();
    expect(done).toBe(false);
    gate.ends[0]!.release(true);
    await all;
  });

  it("M2 하나의 확인이 거짓이어도 던지지 않고 둘 다 끝난 뒤 돌아온다", async () => {
    open("s1");
    open("s2");
    let done = false;
    const all = mgr.disposeAll().then(() => (done = true));
    await tick();
    gate.ends[0]!.release(false);
    await tick();
    expect(done).toBe(false);
    gate.ends[1]!.release(true);
    await expect(all).resolves.toBe(true);
  });

  it("M3 이전 셸의 정리가 끝나지 않아도 새 셸은 바로 된다", async () => {
    const old = open("s1");
    const next = open("s1", 1);
    expect(next).not.toBe(old);
    expect((await next.execute("echo ok", 10_000, never)).stdout).toBe("ok\n");
    expect(gate.ends).toHaveLength(1);
  });
});

/** 끝난 셸을 맵에서 빼는 자리마다 그 사실을 기억한다 — 다음 결과가 새 셸임을 알린다 (T-2363). */
describe("PersistentShellManager — 끝난 셸의 기억", () => {
  let gate: ReturnType<typeof gatedSpawner>;
  let mgr: PersistentShellManager;
  let root: string;
  let now: number;
  const tick = (ms = 50): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  beforeEach(() => {
    gate = gatedSpawner();
    root = realpathSync(makeTempDir("sponge-ended-shell-"));
    now = 0;
    mgr = new PersistentShellManager({ spawnSandboxed: gate.spawner, workingDir: root, maxShells: 2, idleTimeoutMs: 1_000, nowMs: () => now });
  });
  afterEach(async () => {
    const closed = mgr.disposeAll();
    await tick(0);
    gate.releaseAll();
    await closed;
    cleanupDir(root);
  });
  const open = (key: string, workingDir = root) => mgr.getOrCreate(key, { kernel: FAKE_KERNEL, workingDir });
  const sweep = (): void => {
    // @ts-expect-error access private sweep for deterministic test
    mgr.sweepIdle();
  };
  /** 띄운 순서로 `index` 번째 셸을 `key` 로 열어, (`ran` 이면 한 번 돌린 뒤) 스스로 끝나게 한다. */
  async function dead(key: string, index = 0, ran = true) {
    const shell = open(key);
    if (ran) await shell.execute("true", 10_000, never);
    (await gate.child(index)).kill("SIGKILL");
    expect(await eventually(() => !shell.alive, 10_000)).toBe(true);
    return shell;
  }

  it("M5 다음 명령이 새 셸을 띄우면 한 번 알린다 — 경계 알림은 아니다", async () => {
    const old = await dead("s1");
    expect(open("s1")).not.toBe(old);
    expect(mgr.consumeBoundaryRestart("s1")).toBe(false);
    expect(mgr.consumeEndedRestart("s1")).toBe(true);
    expect(mgr.consumeEndedRestart("s1")).toBe(false);
  });

  it("M6 주기 정리가 먼저 치워도 기억한다", async () => {
    await dead("s1");
    sweep();
    expect(mgr.size).toBe(0);
    open("s1");
    expect(mgr.consumeEndedRestart("s1")).toBe(true);
    expect(mgr.consumeEndedRestart("s1")).toBe(false);
  });

  it("M7 끝난 셸이 개수 한도로 밀려나도 기억한다", async () => {
    await dead("s1");
    now = 1;
    open("s2");
    open("s3");
    open("s1");
    expect([mgr.consumeEndedRestart("s1"), mgr.consumeEndedRestart("s2"), mgr.consumeEndedRestart("s3")]).toEqual([true, false, false]);
    expect(mgr.consumeEndedRestart("s1")).toBe(false);
  });

  const closers: Record<string, () => void> = {
    "다음 명령": () => void open("s1"),
    "주기 정리": sweep,
    release: () => void mgr.release("s1"),
  };
  it.each(Object.keys(closers))("M8 스스로 끝나 닫히는 중인 셸은 %s 에도 한 번만 닫히고, disposeAll 이 기다린다", async (by) => {
    await dead("s1");
    expect(gate.ends).toHaveLength(1);
    closers[by]!();
    expect(gate.ends).toHaveLength(1);
    let done = false;
    const all = mgr.disposeAll().then(() => (done = true));
    await tick();
    for (const end of gate.ends.slice(1)) end.release(true);
    await tick();
    expect(done).toBe(false);
    gate.ends[0]!.release(true);
    await all;
  });

  /** 없는 폴더에서 열어 뜨지 못한 셸. */
  async function neverStarted(key: string) {
    await expect(open(key, join(root, "missing")).execute("true", 10_000, never)).rejects.toThrow(/ENOENT/);
  }

  it("M9 뜬 적 없는 셸은 끝난 셸로 치지 않는다", async () => {
    await neverStarted("s1");
    open("s1");
    expect(mgr.consumeEndedRestart("s1")).toBe(false);
  });

  it("M9b 뜨지 못한 셸이 앞 셸의 기억을 지우지 않는다", async () => {
    await dead("s1");
    await neverStarted("s1");
    open("s1");
    expect(mgr.consumeEndedRestart("s1")).toBe(true);
    expect(mgr.consumeEndedRestart("s1")).toBe(false);
  });

  it.each([false, true])("M10 release 가 기억을 지운다 — 주기 정리가 먼저: %s", async (swept) => {
    await dead("s1");
    if (swept) sweep();
    void mgr.release("s1");
    open("s1");
    expect(mgr.consumeEndedRestart("s1")).toBe(false);
    expect(mgr.consumeBoundaryRestart("s1")).toBe(false);
  });

  it("M11 다른 세션에는 알리지 않는다", async () => {
    await dead("s1");
    open("s1");
    open("s2");
    expect(mgr.consumeEndedRestart("s2")).toBe(false);
    expect(mgr.consumeEndedRestart("s1")).toBe(true);
  });

  it("M12 살아 있는 셸을 쓰지 않아 거두거나 한도로 밀어낸 것은 끝난 셸이 아니다", async () => {
    await open("s1").execute("true", 10_000, never);
    now = 1_001;
    sweep();
    expect(mgr.size).toBe(0);
    await open("s1").execute("true", 10_000, never);
    expect(mgr.consumeEndedRestart("s1")).toBe(false);
    now = 1_002;
    open("s2");
    open("s3");
    open("s1");
    expect(mgr.consumeEndedRestart("s1")).toBe(false);
  });

  it("M13 명령을 한 번도 돌리지 않은 셸이 끝난 것은 알리지 않는다", async () => {
    await dead("s1", 0, false);
    open("s1");
    expect(mgr.consumeEndedRestart("s1")).toBe(false);
  });

  /** 살아 있는 `s1` 을 매니저가 거두는 두 길. */
  const reapers: Record<string, () => void> = {
    "주기 정리": () => {
      now += 1_001;
      sweep();
    },
    "개수 한도": () => {
      now += 1;
      open("s2");
      open("s3");
    },
  };
  const ran = (key: string) => open(key).execute("true", 10_000, never);
  const taken = (key: string) => [mgr.consumeEndedRestart(key), mgr.consumeClosedRestart(key)];

  it.each(Object.keys(reapers))("M14 살아 있는 셸을 %s 로 거두면 한 번 알린다", async (by) => {
    await ran("s1");
    reapers[by]!();
    open("s1");
    expect(mgr.consumeBoundaryRestart("s1")).toBe(false);
    expect(taken("s1")).toEqual([false, true]);
    expect(mgr.consumeClosedRestart("s1")).toBe(false);
  });

  it.each(Object.keys(reapers))("M15 명령을 돌리지 않은 셸을 %s 로 거둔 것은 알리지 않는다", (by) => {
    open("s1");
    reapers[by]!();
    open("s1");
    expect(taken("s1")).toEqual([false, false]);
  });

  it.each(Object.keys(reapers))("M16 %s 로 거둔 기억을 release 가 지운다", async (by) => {
    await ran("s1");
    reapers[by]!();
    void mgr.release("s1");
    open("s1");
    expect([...taken("s1"), mgr.consumeBoundaryRestart("s1")]).toEqual([false, false, false]);
  });

  it("M16b 살아 있는 셸을 바로 release 한 것은 알리지 않는다", async () => {
    await ran("s1");
    void mgr.release("s1");
    open("s1");
    expect([...taken("s1"), mgr.consumeBoundaryRestart("s1")]).toEqual([false, false, false]);
  });

  it("M17 거둔 것을 다른 세션에는 알리지 않는다", async () => {
    await ran("s1");
    reapers["주기 정리"]!();
    open("s1");
    open("s2");
    expect(mgr.consumeClosedRestart("s2")).toBe(false);
    expect(mgr.consumeClosedRestart("s1")).toBe(true);
  });

  it.each(Object.keys(reapers))("M18 끝난 셸을 %s 가 치운 것은 거둔 셸이 아니다", async (by) => {
    await dead("s1");
    reapers[by]!();
    open("s1");
    expect(mgr.consumeClosedRestart("s1")).toBe(false);
    expect(mgr.consumeEndedRestart("s1")).toBe(true);
  });

  it("M19 끝난 뒤 새 셸을 거두면 마지막 사유만 남는다", async () => {
    await dead("s1");
    await ran("s1");
    reapers["주기 정리"]!();
    open("s1");
    expect(taken("s1")).toEqual([false, true]);
  });

  it("M19b 거둔 뒤 새 셸이 끝나면 마지막 사유만 남는다", async () => {
    await ran("s1");
    reapers["주기 정리"]!();
    await dead("s1", 1);
    open("s1");
    expect(taken("s1")).toEqual([true, false]);
  });

  it("M20 뜨지 못한 셸과 돌린 적 없는 셸은 거둔 기억을 지우지 않는다", async () => {
    await ran("s1");
    reapers["주기 정리"]!();
    await neverStarted("s1");
    open("s1");
    reapers["주기 정리"]!();
    open("s1");
    expect(mgr.consumeClosedRestart("s1")).toBe(true);
    expect(mgr.consumeClosedRestart("s1")).toBe(false);
  });
});

/** 매니저가 띄우는 두 셸이 실제 `git` 폴더를 `/usr/bin` 앞에서 본다 (T-2331). 가짜 `git` 의 자리만 묻고 실행하지 않는다. */
/** 명령이 도는 셸은 쓰는 셸이다 — 주기 정리도 개수 한도도 닫지 않는다 (T-2372). */
describe("PersistentShellManager — 명령이 도는 셸", () => {
  let mgr: PersistentShellManager;
  let root: string;
  let now: number;
  const make = (spawnSandboxed: SandboxSpawner = passThroughSpawner()) =>
    new PersistentShellManager({ spawnSandboxed, workingDir: root, maxShells: 2, idleTimeoutMs: 1_000, nowMs: () => now });
  beforeEach(() => {
    root = realpathSync(makeTempDir("sponge-busy-shell-"));
    now = 0;
    mgr = make();
  });
  afterEach(async () => {
    await mgr.disposeAll();
    cleanupDir(root);
  });
  const open = (key: string) => mgr.getOrCreate(key, { kernel: FAKE_KERNEL });
  const sweep = (): void => {
    // @ts-expect-error access private sweep for deterministic test
    mgr.sweepIdle();
  };
  const taken = (key: string) => [mgr.consumeEndedRestart(key), mgr.consumeClosedRestart(key)];
  const started = async (name: string): Promise<void> => {
    expect(await eventually(() => existsSync(join(root, `${name}.started`)), 10_000)).toBe(true);
  };
  /** `key` 의 셸에서 `finish` 를 부를 때까지 도는 명령. 돌기 시작한 뒤에 돌아온다. */
  async function hold(key: string) {
    const shell = open(key);
    const result = shell.execute(
      `touch ${root}/${key}.started; until [ -e ${root}/${key}.go ]; do sleep 0.05; done; echo out`,
      20_000,
      never,
    );
    await started(key);
    const finish = async (): Promise<string> => {
      writeFileSync(join(root, `${key}.go`), "");
      return (await result).stdout;
    };
    return { shell, result, finish };
  }

  it("B1 유휴 정리는 도는 셸을 닫지 않고, 끝난 때부터 유휴를 센다", async () => {
    const held = await hold("s1");
    now = 10_000;
    sweep();
    expect([mgr.size, held.shell.alive, held.shell.busy]).toEqual([1, true, true]);
    expect(await held.finish()).toBe("out\n");
    expect(open("s1")).toBe(held.shell);
    expect(taken("s1")).toEqual([false, false]);
    now = 11_000;
    sweep();
    expect(mgr.size).toBe(1);
    now = 11_001;
    sweep();
    expect(mgr.size).toBe(0);
    open("s1");
    expect(taken("s1")).toEqual([false, true]);
  });

  it("B2 줄 선 명령도 센다", async () => {
    const shell = open("s1");
    let between: boolean | undefined;
    const first = shell.execute("echo one", 10_000, never).then((out) => {
      now += 1_001;
      between = shell.busy;
      sweep();
      return out.stdout;
    });
    const second = shell.execute("echo two", 10_000, never);
    expect(await first).toBe("one\n");
    expect([between, mgr.size]).toEqual([true, 1]);
    expect((await second).stdout).toBe("two\n");
  });

  it("B3 시작 단계를 기다리는 명령도 센다", async () => {
    const shell = open("s1");
    expect(shell.busy).toBe(false);
    const result = shell.execute("echo ok", 10_000, never);
    expect(shell.busy).toBe(true);
    now = 10_000;
    sweep();
    expect(mgr.size).toBe(1);
    expect((await result).stdout).toBe("ok\n");
  });

  it("B4 한도는 도는 셸 대신 쉬는 셸을 닫는다", async () => {
    const held = await hold("s1");
    now = 1;
    const idle = open("s2");
    await idle.execute("true", 10_000, never);
    now = 2;
    open("s3");
    expect([held.shell.alive, idle.alive, mgr.size]).toEqual([true, false, 2]);
    expect(await held.finish()).toBe("out\n");
  });

  it("B5 모두 도는 중이면 한도를 넘겨 띄운다", async () => {
    const one = await hold("s1");
    const two = await hold("s2");
    const three = open("s3");
    const result = three.execute("echo three", 10_000, never);
    expect([mgr.size, one.shell.alive, two.shell.alive, three.alive]).toEqual([3, true, true, true]);
    expect((await result).stdout).toBe("three\n");
    expect([await one.finish(), await two.finish()]).toEqual(["out\n", "out\n"]);
  });

  it.each(["모두 쉴 때", "하나가 계속 돌 때"])("B6 넘친 수는 다음 새 셸에서 돌아온다 — %s", async (when) => {
    const [one, two, three] = [await hold("s1"), await hold("s2"), await hold("s3")];
    const allIdle = when === "모두 쉴 때";
    now = 1;
    await one.finish();
    now = 2;
    if (allIdle) await two.finish();
    now = 3;
    await three.finish();
    expect(open("s1")).toBe(one.shell);
    expect(mgr.size).toBe(3);
    const four = open("s4");
    expect(mgr.size).toBe(2);
    expect([one, two, three].map((held) => held.shell.alive)).toEqual(allIdle ? [false, false, true] : [false, true, false]);
    expect(four.alive).toBe(true);
    if (!allIdle) expect(await two.finish()).toBe("out\n");
  });

  const endings: Record<string, (shell: ReturnType<typeof open>) => Promise<unknown>> = {
    "0 이 아닌 종료": (shell) => shell.execute("false", 10_000, never),
    중단: async (shell) => {
      const abort = new AbortController();
      const result = shell.execute(`touch ${root}/s1.started; sleep 30`, 20_000, abort.signal);
      const refused = expect(result).rejects.toThrow("aborted");
      await started("s1");
      abort.abort();
      await refused;
    },
    "시간 초과": (shell) => expect(shell.execute("sleep 30", 200, never)).rejects.toThrow("timed out"),
    "이미 중단된 신호": (shell) => expect(shell.execute("true", 10_000, AbortSignal.abort())).rejects.toThrow("aborted"),
  };
  it.each(Object.keys(endings))("B7 명령이 끝나면 어떤 끝이든 쉬는 셸이다 — %s", async (how) => {
    const shell = open("s1");
    await endings[how]!(shell);
    expect(shell.busy).toBe(false);
    if (how === "0 이 아닌 종료") expect(shell.alive).toBe(true);
    now += 1_001;
    sweep();
    expect(mgr.size).toBe(0);
  });

  it("B8 줄에서 중단된 명령도 수에서 빠진다", async () => {
    const held = await hold("s1");
    const abort = new AbortController();
    const queued = held.shell.execute("true", 10_000, abort.signal);
    const both = Promise.allSettled([held.result, queued]);
    abort.abort();
    await held.finish();
    expect((await both).map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    // 줄에서 중단된 것은 셸을 끝내지 않는다 — 살아 있으니 아래는 수가 줄었는지를 본다.
    expect([held.shell.alive, held.shell.busy]).toEqual([true, false]);
    now += 1_001;
    sweep();
    expect(mgr.size).toBe(0);
  });

  it("B9 도는 중에 스스로 끝난 셸은 죽은 셸이다", async () => {
    const gate = gatedSpawner();
    mgr = make(gate.spawner);
    const held = await hold("s1");
    const refused = expect(held.result).rejects.toThrow(/^shell exited \(/);
    (await gate.child(0)).kill("SIGKILL");
    expect(await eventually(() => !held.shell.alive, 10_000)).toBe(true);
    expect(held.shell.busy).toBe(false);
    sweep();
    expect([mgr.size, gate.ends.length]).toEqual([0, 1]);
    open("s1");
    expect(taken("s1")).toEqual([true, false]);
    gate.releaseAll();
    await refused;
    const closed = mgr.disposeAll();
    await new Promise((resolve) => setTimeout(resolve, 0));
    gate.releaseAll();
    await closed;
  });

  it("B10 한 번의 정리가 도는 것과 쉬는 것을 가른다", async () => {
    const held = await hold("s1");
    await open("s2").execute("true", 10_000, never);
    now = 10_000;
    sweep();
    expect([mgr.size, held.shell.alive]).toEqual([1, true]);
    open("s2");
    expect(open("s1")).toBe(held.shell);
    expect(taken("s2")).toEqual([false, true]);
    expect(taken("s1")).toEqual([false, false]);
    expect(await held.finish()).toBe("out\n");
  });

  it.each(["release", "disposeAll"] as const)("PM-34 B11 도는 셸도 %s 은 끝낸다", async (by) => {
    const shell = open("s1");
    const result = shell.execute(`touch ${root}/s1.started; sleep 30; touch ${root}/after`, 20_000, never);
    const refused = expect(result).rejects.toThrow("PersistentShell disposed");
    await started("s1");
    await (by === "release" ? mgr.release("s1") : mgr.disposeAll());
    await refused;
    expect([shell.alive, shell.busy, mgr.size]).toEqual([false, false, 0]);
    expect(existsSync(join(root, "after"))).toBe(false);
  });
});

describeKernel("PersistentShellManager — git 폴더", () => {
  const LOOKUP = `command -v git; sh -c 'command -v git'`;
  let root: string;
  let mgr: PersistentShellManager;

  beforeEach(() => {
    root = realpathSync.native(makeTempDir("sponge-git-dir-"));
  });
  afterEach(async () => {
    await mgr.disposeAll();
    cleanupDir(root);
  });

  const fakeGit = (name: string): string => {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(join(dir, "git"), "#!/bin/sh\n", { mode: 0o755 });
    return dir;
  };
  const start = (gitDir: string | undefined, profile = "export PATH=/usr/bin:/bin") => {
    writeFileSync(join(root, ".bash_profile"), `${profile}\n`);
    mgr = new PersistentShellManager({ workingDir: root, ...(gitDir === undefined ? {} : { gitDir }) });
    const kernel = machineKernel(makeSandboxSpec({ writePaths: [root] }));
    const env = { HOME: root, PATH: "/usr/bin:/bin" };
    return {
      lasting: (command: string) => mgr.getOrCreate("s", { kernel, env }).execute(command, 10_000, never),
      once: (command: string) => mgr.runOnce(kernel, command, { cwd: root, timeoutMs: 10_000, signal: never, env }),
    };
  };

  for (const [id, name] of [["SH-G1", "git-core"], ["SH-G4", "it's a git core"]] as const) {
    it(`${id} 로그인 프로필이 PATH 를 다시 짜도 두 셸과 그 자식이 폴더의 git 을 찾는다 (${name})`, async () => {
      const dir = fakeGit(name);
      const shells = start(dir);
      for (const run of [shells.lasting, shells.once]) {
        const out = await run(LOOKUP);
        expect(out).toMatchObject({ exitCode: 0, stderr: "" });
        expect(out.stdout.trim().split("\n")).toEqual([join(dir, "git"), join(dir, "git")]);
      }
    });
  }

  it("SH-G2 프로필이 앞에 둔 사용자의 git 이 이긴다", async () => {
    const mine = fakeGit("mine");
    const { lasting } = start(fakeGit("git-core"), `export PATH=${mine}:/usr/bin:/bin`);
    expect((await lasting(LOOKUP)).stdout.trim().split("\n")).toEqual([join(mine, "git"), join(mine, "git")]);
  });

  it("SH-G3 다른 도구의 자리는 같고, 달라진 환경 변수는 PATH 하나다", async () => {
    const dir = fakeGit("git-core");
    const probe = `for t in clang make python3; do command -v $t; done; echo ==; export -p`;
    const seen = async (gitDir: string | undefined): Promise<string[]> => {
      const out = (await start(gitDir).lasting(probe)).stdout.split("\n");
      await mgr.disposeAll();
      return out;
    };
    const [plain, changed] = [await seen(undefined), await seen(dir)];
    expect(changed.filter((line) => !plain.includes(line))).toEqual([`declare -x PATH="${dir}:/usr/bin:/bin"`]);
    expect(plain.filter((line) => !changed.includes(line))).toEqual([`declare -x PATH="/usr/bin:/bin"`]);
  });

  it("SH-G5 셸 안에서 바꾼 PATH 는 다음 명령에도 그대로다", async () => {
    const { lasting } = start(fakeGit("git-core"));
    await lasting("export PATH=/bin:/usr/bin");
    expect((await lasting("echo $PATH")).stdout.trim()).toBe("/bin:/usr/bin");
  });
});

/** 모든 셸이 받는 전용 `TMPDIR` 과 캐시 끄기 (T-2345). 두 셸·좁은 환경의 실제 값은 `temp-code-cache-kernel.test.ts` K-5 가 본다. */
describe("PersistentShellManager — 에이전트의 TMPDIR", () => {
  const PROBE = `printf '%s\\n' "$TMPDIR" "$TSX_DISABLE_CACHE" "$NODE_DISABLE_COMPILE_CACHE"`;
  let root: string;
  let own: string;
  let mgr: PersistentShellManager;

  beforeEach(() => {
    root = realpathSync.native(makeTempDir("sponge-agent-tmp-"));
    own = join(root, "own dir's");
  });
  afterEach(async () => {
    await mgr.disposeAll();
    cleanupDir(root);
  });

  /** `usable` 이 거짓이면 폴더를 쓸 수 없는 경우다. */
  const start = (options: { usable?: boolean; profile?: string; maxShells?: number } = {}) => {
    writeFileSync(join(root, ".bash_profile"), `${options.profile ?? ""}\n`);
    const remove = vi.fn(async () => cleanupDir(own));
    const agentTemp = {
      ensure: () => {
        if (options.usable === false) return null;
        mkdirSync(own, { recursive: true });
        return own;
      },
      remove,
    };
    mgr = new PersistentShellManager({
      workingDir: root,
      agentTemp,
      spawnSandboxed: passThroughSpawner(),
      ...(options.maxShells === undefined ? {} : { maxShells: options.maxShells }),
    });
    const env = { HOME: root, PATH: "/usr/bin:/bin", TMPDIR: "/inherited" };
    return { remove, run: (key: string, command: string) => mgr.getOrCreate(key, { kernel: FAKE_KERNEL, env }).execute(command, 10_000, never) };
  };

  it("PM-23 M-4 로그인 프로필이 다시 정해도 셸의 값은 전용 폴더이고 캐시는 꺼져 있다", async () => {
    const { run } = start({ profile: "export TMPDIR=/elsewhere; unset TSX_DISABLE_CACHE; export NODE_DISABLE_COMPILE_CACHE=" });
    expect((await run("s", PROBE)).stdout).toBe(`${own}\n1\n1\n`);
  });

  it("PM-35 M-3 셸 관리자를 거치지 않는 자식의 환경에는 전용 TMPDIR 도 캐시 끄기도 더하지 않는다", async () => {
    await start().run("s", "true");
    const env = childProcessEnv();
    expect(env["TMPDIR"]).toBe(process.env["TMPDIR"]);
    expect(env).not.toHaveProperty("TSX_DISABLE_CACHE");
    expect(env).not.toHaveProperty("NODE_DISABLE_COMPILE_CACHE");
  });

  it("M-2 폴더를 쓸 수 없으면 물려받은 TMPDIR 로 뜨고 캐시는 그래도 꺼져 있다", async () => {
    expect((await start({ usable: false }).run("s", PROBE)).stdout).toBe("/inherited\n1\n1\n");
  });

  it("M-5 M-7 셸이 닫혀도 폴더와 파일은 남고, 지워졌으면 다음 셸이 다시 만든다", async () => {
    const { run, remove } = start({ maxShells: 1 });
    await run("a", `echo kept > "$TMPDIR/f"`);
    expect((await run("b", `cat "$TMPDIR/f"`)).stdout).toBe("kept\n"); // 최대 수를 넘어 a 가 닫힌다.
    await mgr.release("b");
    expect(readdirSync(own)).toEqual(["f"]);
    cleanupDir(own);
    expect((await run("c", `ls "$TMPDIR" && echo ok`)).stdout).toBe("ok\n");
    expect(remove).not.toHaveBeenCalled();
  });

  it("M-6 disposeAll 은 셸이 모두 끝난 뒤에 폴더를 지우고, 두 번 불러도 던지지 않는다", async () => {
    const { run, remove } = start();
    await run("a", "true");
    const shell = mgr.getOrCreate("a", { kernel: FAKE_KERNEL });
    let ended = false;
    const dispose = shell.dispose.bind(shell);
    vi.spyOn(shell, "dispose").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      await dispose();
      expect(remove).not.toHaveBeenCalled();
      ended = true;
    });
    await mgr.disposeAll();
    expect(ended).toBe(true);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(readdirSync(root)).not.toContain("own dir's");
    await mgr.disposeAll();
  });
});
