/**
 * bash 명령 시간 초과는 주입된 AwakeTimer 로 잰다 (T-1278).
 *
 * 가짜 타이머는 테스트가 `fire()` 를 불러야만 시간 초과가 난다 — 벽시계가 흘러도 `fire()` 를 안 부르면
 * 시간 초과가 없다는 것으로 "잠든 구간을 뺀다"를 판정한다. 실제 잠듦 감지는 wake-signal.test.ts 몫이다.
 */
import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { PersistentShell } from "../../../../src/adapters/tools/bash/persistent-shell.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import type { AwakeTimer } from "../../../../src/platform/clock/wake-signal.js";
import { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { runOneShot } from "../../../../src/adapters/tools/bash/one-shot.js";
import { fakeKernel, passThroughSpawner } from "../../../helpers/fake-kernel.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";

const never = new AbortController().signal;
const FAKE_KERNEL = fakeKernel();

type Armed = { ms: number; fire: () => void; cancelled: number };

function fakeAwakeTimer(): { timer: AwakeTimer; armed: Armed[] } {
  const armed: Armed[] = [];
  const timer: AwakeTimer = {
    awakeTimeout(ms, fire) {
      const entry: Armed = { ms, fire, cancelled: 0 };
      armed.push(entry);
      return () => {
        entry.cancelled += 1;
      };
    },
  };
  return { timer, armed };
}

describe("T-1278 상시 셸 — 명령 시간 초과는 주입된 AwakeTimer", () => {
  let mgr: PersistentShellManager;
  afterEach(async () => {
    await mgr?.disposeAll();
  });

  it("명령마다 awakeTimeout 한 번(요청한 ms), 끝나면 cancel 한 번 — 벽시계가 흘러도 fire 를 안 부르면 시간 초과 없음", async () => {
    const { timer, armed } = fakeAwakeTimer();
    mgr = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: tmpdir(), awakeTimer: timer });
    const shell = mgr.getOrCreate("s1", { kernel: FAKE_KERNEL });
    // 벽시계 기준이면 50ms 안에 죽었을 명령이 fire 없이는 끝까지 간다.
    const out = await shell.execute("sleep 0.3; echo done", 50, never);
    expect(out.stdout).toContain("done");
    // 시작 단계(프로필 뒤 비밀 해제)도 같은 경로라 먼저 30s 짜리가 하나 있다 — 그것도 깨어 있던 시간으로 잰다.
    expect(armed.map((a) => a.ms)).toEqual([30_000, 50]);
    expect(armed.every((a) => a.cancelled === 1)).toBe(true);
  });

  it("fire 하면 기존 시간 초과 오류로 끝나고 shell 은 폐기되며, 다음 getOrCreate 는 새 shell 을 준다", async () => {
    const { timer, armed } = fakeAwakeTimer();
    mgr = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: tmpdir(), awakeTimer: timer });
    const shell = mgr.getOrCreate("s1", { kernel: FAKE_KERNEL });
    const pending = shell.execute("sleep 30", 12_345, never);
    // The startup step runs first; wait until the command's own timer is armed.
    for (let i = 0; i < 100 && !armed.some((a) => a.ms === 12_345); i++) await new Promise((r) => setTimeout(r, 50));
    armed.find((a) => a.ms === 12_345)!.fire();
    await expect(pending).rejects.toThrow("bash command timed out after 12345ms");
    expect(shell.alive).toBe(false);
    const next = mgr.getOrCreate("s1", { kernel: FAKE_KERNEL });
    expect(next).not.toBe(shell);
    const ok = await next.execute("echo again", 5000, never);
    expect(ok.stdout).toContain("again");
  });

  it("awakeTimer 를 주지 않으면 실제 시간으로 시간 초과가 난다", async () => {
    mgr = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: tmpdir() });
    const shell = mgr.getOrCreate("s1", { kernel: FAKE_KERNEL });
    await expect(shell.execute("sleep 5", 100, never)).rejects.toThrow("timed out after 100ms");
  });
});

/**
 * 프로필 뒤에 환경을 바로잡는 시작 단계 — 비밀 해제와 `exports` 가 한 단계다 (T-2345). `exports` 가 없던 때(전)와 있을 때가
 * 같은 단계 수로 뜨고 같은 모양으로 실패하는지 두 경우에 같은 단언으로 본다.
 */
describe("T-2345 환경을 바로잡는 시작 단계의 수와 실패", () => {
  let home: string;
  let shell: PersistentShell | undefined;
  beforeEach(() => {
    home = makeTempDir("sponge-startup-step-");
  });
  afterEach(async () => {
    await shell?.dispose();
    shell = undefined;
    cleanupDir(home);
  });

  const OWN = { TMPDIR: "/own", TSX_DISABLE_CACHE: "1" };
  const start = (profile: string, exports?: Readonly<Record<string, string>>) => {
    writeFileSync(join(home, ".bash_profile"), `${profile}\n`);
    const { timer, armed } = fakeAwakeTimer();
    const logger = new InMemoryStructuredLogger();
    shell = new PersistentShell({
      kernel: FAKE_KERNEL,
      spawnSandboxed: passThroughSpawner(),
      workingDir: tmpdir(),
      env: { PATH: "/usr/bin:/bin", HOME: home },
      clearSecretsAfterStartup: ["OPENAI_API_KEY"],
      awakeTimer: timer,
      logger,
      ...(exports ? { exports } : {}),
    });
    return { shell, armed, failed: () => logger.snapshot().filter((e) => e.event.startsWith("bash.env.")).map((e) => e.event) };
  };

  for (const [name, exports] of [["exports 없음(전)", undefined], ["exports 있음", OWN]] as const) {
    it(`${name} — 시작 단계는 하나다`, async () => {
      const { shell: s, armed } = start("", exports);
      await s.execute("true", 7_000, never);
      expect(armed.map((a) => a.ms)).toEqual([30_000, 7_000]);
    });

    it(`${name} — 단계가 시간을 넘기면 셸을 끝내고, 기다리던 명령과 다음 명령이 돌지 않고 오류로 끝난다`, async () => {
      const { shell: s, armed, failed } = start("sleep 30", exports);
      const mark = join(home, "ran");
      const waiting = expect(s.execute(`touch '${mark}'`, 7_000, never)).rejects.toThrow("PersistentShell is not alive");
      await expect.poll(() => armed.length, { timeout: 10_000 }).toBe(1);
      armed[0]!.fire();
      await waiting;
      expect(s.alive).toBe(false);
      await expect(s.execute(`touch '${mark}'`, 7_000, never)).rejects.toThrow("PersistentShell is not alive");
      expect(existsSync(mark)).toBe(false);
      expect(failed()).toEqual(["bash.env.clear_failed"]);
      expect(armed).toHaveLength(1);
    });

    it(`${name} — 프로필이 셸을 끝내도 같은 모양으로 실패한다`, async () => {
      const { shell: s, failed } = start("exit 3", exports);
      await expect(s.execute("echo hi", 7_000, never)).rejects.toThrow();
      expect(s.alive).toBe(false);
      expect(failed()).toEqual(["bash.env.clear_failed"]);
    });
  }

  it("프로필이 한 변수를 readonly 로 묶어도 비밀은 지워지고 나머지 변수는 들어가며 첫 명령이 돈다", async () => {
    const { shell: s } = start("export OPENAI_API_KEY=prof; readonly TMPDIR=/profile; export TSX_DISABLE_CACHE=0", OWN);
    const out = await s.execute(`echo "\${OPENAI_API_KEY-unset} $TSX_DISABLE_CACHE"`, 7_000, never);
    expect(out).toMatchObject({ stdout: "unset 1\n", stderr: "", exitCode: 0 });
  });
});

describe.runIf(process.platform === "darwin")("T-1278 one-shot — 명령 시간 초과는 주입된 AwakeTimer (macOS seatbelt)", () => {
  let f: SharedZoneFixture | undefined;
  afterEach(() => {
    f?.cleanup();
    f = undefined;
  });

  function kernel() {
    f = makeSharedZoneFixture();
    return { backend: "macos-seatbelt" as const, spec: f.boundary({ trust: "live-owner" }).spec };
  }

  it("정상 종료 — awakeTimeout 한 번(요청한 ms), cancel 한 번", async () => {
    const { timer, armed } = fakeAwakeTimer();
    const k = kernel();
    const out = await runOneShot(k, "printf ok", { cwd: f!.projectDir, timeoutMs: 7_000, signal: never, awakeTimer: timer });
    expect(out.stdout).toBe("ok");
    expect(armed.map((a) => a.ms)).toEqual([7_000]);
    expect(armed[0]!.cancelled).toBe(1);
  });

  it("fire 하면 프로세스를 죽여 끝낸다 — 벽시계가 아니라 fire 가 시간 초과를 정한다", async () => {
    const { timer, armed } = fakeAwakeTimer();
    const k = kernel();
    const pending = runOneShot(k, "sleep 30", { cwd: f!.projectDir, timeoutMs: 50, signal: never, awakeTimer: timer });
    // 벽시계 50ms 가 지나도 fire 전에는 끝나지 않는다.
    const early = await Promise.race([pending.then(() => "ended"), new Promise((r) => setTimeout(() => r("pending"), 400))]);
    expect(early).toBe("pending");
    armed[0]!.fire();
    const out = await pending;
    expect(out.exitCode).not.toBe(0);
  });
});
