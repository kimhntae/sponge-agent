/**
 * 멈춘 셸 명령은 더 진행되지 않는다 — 실제 커널과 실제 프로세스 (명세 PM-34, T-2287, 합격선 K1~K7).
 * 셸이 스스로 끝난 때는 닫기를 부르지 않아도 배경이 끝난다 (T-2364, K8~K11).
 *
 * 두 백엔드 공통 단언은 파일로 한다: 명령이 적는 pid 는 bubblewrap 안에서는 네임스페이스 안의 번호라 밖에서 볼 수 없다.
 * pid 단언은 macOS 에만 둔다. 띄우는 것은 모두 30초 안에 스스로 끝난다.
 */
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import type { PersistentShell } from "../../../../src/adapters/tools/bash/persistent-shell.js";
import { describeKernel, machineBackend, machineKernel } from "../../../helpers/kernel-backend.js";
import { eventually, isAlive, readPid, reap } from "../../../helpers/process-liveness.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";

const never = new AbortController().signal;
const mac = machineBackend() === "macos-seatbelt";
const SOON_MS = 5_000;
const LONG_MS = 60_000;

describeKernel("PM-34 멈춘 명령은 더 진행되지 않는다", () => {
  let dir: string;
  let mgr: PersistentShellManager;
  const started: number[] = [];
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), "sponge-shell-stop-")));
    mgr = new PersistentShellManager({ workingDir: dir });
  });
  afterEach(async () => {
    await mgr.disposeAll();
    reap(started.splice(0));
    rmSync(dir, { recursive: true, force: true });
  });

  const file = (name: string): string => path.join(dir, name);
  const size = (name: string): number => (existsSync(file(name)) ? statSync(file(name)).size : 0);
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  const shell = (): PersistentShell => mgr.getOrCreate("s1", { kernel: machineKernel(makeSandboxSpec({ writePaths: [dir] })) });

  /** 명령이 파일에 적은 pid. 정리 목록에 넣는다(macOS 에서만 밖의 번호와 같다). */
  async function pid(name: string): Promise<number> {
    const value = await readPid(file(name));
    if (mac) started.push(value);
    return value;
  }
  async function soon<T>(work: Promise<T>): Promise<T> {
    const from = performance.now();
    try {
      return await work;
    } finally {
      expect(performance.now() - from).toBeLessThan(SOON_MS);
    }
  }
  async function staysStill(name: string): Promise<void> {
    const before = size(name);
    await sleep(1_000);
    expect(size(name)).toBe(before);
  }
  /** 도는 명령과 그 멈춤. 기다리기 전에 거부돼도 처리되지 않은 거부가 되지 않게 한다. */
  function run(command: string, timeoutMs = LONG_MS) {
    const abort = new AbortController();
    const result = shell().execute(command, timeoutMs, abort.signal);
    result.catch(() => undefined);
    return { result, abort: () => abort.abort() };
  }
  const STEPS = "sh -c 'echo $$ > pid; exec sleep 2'; touch after";
  /** 0.2초마다 `name` 에 덧붙이는 20초짜리 배경을 띄우고 정상으로 끝나는 명령. */
  async function startServer(name: string): Promise<number> {
    const out = await shell().execute(
      `( for i in $(seq 100); do echo x >> ${name}; sleep 0.2; done ) & echo $! > ${name}.pid`,
      LONG_MS,
      never,
    );
    expect(out.exitCode).toBe(0);
    expect(await eventually(() => size(name) > 2, 10_000)).toBe(true);
    return pid(`${name}.pid`);
  }

  it("PM-34 K1 멈추면 뒤 단계가 실행되지 않고 돌던 명령이 남지 않는다", async () => {
    const r = run(STEPS);
    const child = await pid("pid");
    r.abort();
    await soon(expect(r.result).rejects.toMatchObject({ name: "AbortError" }));
    if (mac) expect(isAlive(child)).toBe(false);
    await sleep(3_000);
    expect(existsSync(file("after"))).toBe(false);
  }, 60_000);

  it("PM-34 K2 신호를 무시하는 명령도 멈추면 남지 않는다", async () => {
    const r = run("trap '' INT TERM HUP; echo $$ > pid; for i in $(seq 100); do echo x >> beat; sleep 0.2; done");
    const shellPid = await pid("pid");
    expect(await eventually(() => size("beat") > 2, 10_000)).toBe(true);
    r.abort();
    await soon(expect(r.result).rejects.toMatchObject({ name: "AbortError" }));
    if (mac) expect(isAlive(shellPid)).toBe(false);
    await staysStill("beat");
  }, 60_000);

  it("PM-34 K3 앞선 명령이 & 로 띄운 서버도 다음 명령을 멈추면 함께 끝난다", async () => {
    const server = await startServer("server");
    const r = run("echo $$ > pid; sleep 20");
    await pid("pid");
    r.abort();
    await soon(expect(r.result).rejects.toMatchObject({ name: "AbortError" }));
    if (mac) expect(isAlive(server)).toBe(false);
    await staysStill("server");
  }, 60_000);

  it("PM-34 K4 명령의 시간 초과는 멈춤과 같다", async () => {
    // 시작 단계의 시간이 섞이지 않게 셸을 먼저 띄워 둔다.
    await shell().execute("true", LONG_MS, never);
    const r = run(STEPS, 1_000);
    const child = await pid("pid");
    await soon(expect(r.result).rejects.toThrow(/timed out/));
    if (mac) expect(isAlive(child)).toBe(false);
    await sleep(3_000);
    expect(existsSync(file("after"))).toBe(false);
  }, 60_000);

  it("PM-34 K5 두 번 fork 해 떨어져 나간 데몬이 남아도 결과는 온다", async () => {
    const r = run(
      `perl -MPOSIX -e 'fork and exit; setsid; fork and exit; open F, ">pid"; print F "$$\\n"; close F; exec "sleep", "20"'; sleep 20`,
    );
    await pid("pid");
    r.abort();
    const error: unknown = await soon(r.result.then(() => undefined, (e: unknown) => e));
    const stopped = error instanceof Error && "stopped" in error ? error.stopped : error;
    expect(stopped).toMatchObject({ name: "AbortError" });
  }, 60_000);

  it("PM-34 K6 셸을 닫으면 배경이 함께 끝난다", async () => {
    const server = await startServer("server");
    await soon(shell().dispose());
    if (mac) expect(isAlive(server)).toBe(false);
    await staysStill("server");
  }, 60_000);

  it("PM-34 K6 셸이 스스로 끝난 뒤 닫아도 남은 배경이 끝난다", async () => {
    const own = shell();
    const server = await startServer("server");
    await expect(own.execute("exit 0", LONG_MS, never)).rejects.toThrow(/shell exited/);
    await soon(own.dispose());
    if (mac) expect(isAlive(server)).toBe(false);
    await staysStill("server");
  }, 60_000);

  it("PM-34 K6 명령이 도는 중에 모두 닫으면 배경도 끝나고 그 명령은 거부된다", async () => {
    const server = await startServer("server");
    const r = run("echo $$ > pid; sleep 20");
    await pid("pid");
    await soon(mgr.disposeAll());
    await soon(expect(r.result).rejects.toThrow("PersistentShell disposed"));
    if (mac) expect(isAlive(server)).toBe(false);
    await staysStill("server");
  }, 60_000);

  it("PM-34 K8 셸이 스스로 끝나면 닫지 않아도 결과가 온 때 배경이 끝나 있다", async () => {
    const own = shell();
    const server = await startServer("server");
    await soon(expect(own.execute("exit 0", LONG_MS, never)).rejects.toThrow(/shell exited/));
    if (mac) expect(isAlive(server)).toBe(false);
    await staysStill("server");
  }, 60_000);

  it("PM-34 K9 쉬는 중에 끝난 셸의 배경도 닫지 않아도 끝난다", async () => {
    const own = shell();
    const server = await startServer("server");
    const out = await own.execute("( sleep 1; kill -9 $$ ) &", LONG_MS, never);
    expect(out.exitCode).toBe(0);
    expect(await eventually(() => !own.alive, 10_000)).toBe(true);
    if (mac) expect(await eventually(() => !isAlive(server), SOON_MS)).toBe(true);
    else await sleep(1_000);
    await staysStill("server");
  }, 60_000);

  it("PM-34 K10 신호를 무시하는 배경도 셸이 스스로 끝나면 남지 않는다", async () => {
    const own = shell();
    await own.execute(
      `( trap '' INT TERM HUP; for i in $(seq 100); do echo x >> beat; sleep 0.2; done ) & echo $! > beat.pid`,
      LONG_MS,
      never,
    );
    const beat = await pid("beat.pid");
    expect(await eventually(() => size("beat") > 2, 10_000)).toBe(true);
    await soon(expect(own.execute("exit 0", LONG_MS, never)).rejects.toThrow(/shell exited/));
    if (mac) expect(isAlive(beat)).toBe(false);
    await staysStill("beat");
  }, 60_000);

  it("PM-34 K11 떨어져 나간 데몬이 남아도 스스로 끝난 셸의 결과는 온다", async () => {
    const own = shell();
    await own.execute(
      `perl -MPOSIX -e 'fork and exit; setsid; fork and exit; open F, ">pid"; print F "$$\\n"; close F; exec "sleep", "20"'`,
      LONG_MS,
      never,
    );
    await pid("pid");
    const error: unknown = await soon(own.execute("exit 0", LONG_MS, never).then(() => undefined, (e: unknown) => e));
    const stopped = error instanceof Error && "stopped" in error ? error.stopped : error;
    expect(stopped).toMatchObject({ message: expect.stringMatching(/^shell exited/) as string });
  }, 60_000);

  it("PM-34 K7 멈춘 뒤 다음 명령은 새 셸에서 바로 된다", async () => {
    const r = run(STEPS);
    await pid("pid");
    r.abort();
    await expect(r.result).rejects.toMatchObject({ name: "AbortError" });
    const out = await shell().execute("echo ok", LONG_MS, never);
    expect(out).toMatchObject({ stdout: "ok\n", exitCode: 0 });
  }, 60_000);
});
