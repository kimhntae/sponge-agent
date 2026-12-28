/**
 * T-2346 — bubblewrap 시작이 여는 파이프의 오류가 처리되지 않은 예외로 새지 않는다 (journal 20261226_sandbox-pipe-errors, design §5 K1~K9).
 *
 * 가짜 bwrap·slirp4netns 를 `spawnFn` 으로 넣어 macOS 에서도 돈다. 오류는 스트림에 직접 낸다 — 듣는 이가 없으면 `emit` 이 던진다.
 * 진짜 소켓의 ECONNRESET 은 `spawn-sandboxed.test.ts` 의 리눅스 묶음(L1~L4)이 본다.
 *
 * T-2352 — 파일 한도에 걸려 파이프 없이 온 자식도 시작 실패로 끝난다 (journal 20261226_sandbox-spawn-emfile, design §5 E1~E3).
 */
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SandboxStartError,
  spawnSandboxed,
  type SandboxStarted,
} from "../../../src/platform/sandbox/spawn-sandboxed.js";
import type { AwakeTimer } from "../../../src/platform/clock/wake-signal.js";
import { FakeChild } from "../../helpers/fake-child.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";
import { makeLogger } from "../../helpers/logger.js";
import { PipelessChild } from "../../helpers/pipeless-child.js";

const tick = (ms = 30): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const STREAMS = [
  ["bwrap", 0, "bwrap stdin"],
  ["bwrap", 1, "bwrap stdout"],
  ["bwrap", 2, "bwrap stderr"],
  ["bwrap", 3, "bwrap info-fd"],
  ["bwrap", 4, "bwrap block-fd"],
  ["bwrap", -1, "bwrap started-fd"],
  ["slirp4netns", 2, "slirp4netns stderr"],
  ["slirp4netns", 3, "slirp4netns ready-fd"],
  ["slirp4netns", 4, "slirp4netns exit-fd"],
] as const;

describe("T-2346 bubblewrap 시작의 파이프 오류", () => {
  let root: string | undefined;
  afterEach(() => {
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  function start(options: { logger?: ReturnType<typeof makeLogger> } = {}) {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "sponge-pipe-errors-")));
    const children: FakeChild[] = [];
    const timers: Array<{ fire: () => void; cancelled: number }> = [];
    const timer: AwakeTimer = {
      awakeTimeout(_ms, fire) {
        const entry = { fire, cancelled: 0 };
        timers.push(entry);
        return () => {
          entry.cancelled += 1;
        };
      },
    };
    const spawned = spawnSandboxed(
      {
        backend: "linux-bwrap",
        tools: { bwrap: "/usr/bin/bwrap", slirp4netns: "/usr/bin/slirp4netns" },
        launchFilesDir: tmpdir(),
        // 막을 포트가 있어야 네트워크를 slirp4netns 로 잇는다.
        spec: makeSandboxSpec({ writePaths: [root], denyOutboundPorts: [18789] }),
      },
      ["/bin/true"],
      {
        cwd: root,
        env: {},
        stdin: "pipe",
        arch: "x64",
        timer,
        ...(options.logger ? { logger: options.logger } : {}),
        spawnFn: ((command: string, _args: readonly string[], opts: { stdio: unknown[] }) => {
          const child = new FakeChild(path.basename(command), opts.stdio);
          children.push(child);
          return child as unknown as ChildProcess;
        }) as unknown as typeof import("node:child_process").spawn,
      },
    );
    if (!spawned.ok) throw spawned.error;
    let result: SandboxStarted | undefined;
    void spawned.process.started.then((value) => {
      result = value;
    });

    const latest = (command: string): FakeChild => {
      const child = children.filter((c) => c.command === command).at(-1);
      if (child === undefined) throw new Error(`${command} not spawned`);
      return child;
    };
    return {
      started: spawned.process.started,
      settled: () => result,
      timers,
      latest,
      count: (command: string) => children.filter((c) => c.command === command).length,
      /** bwrap 이 child-pid 를 알려 slirp4netns 가 뜬 데까지. 없는 PID 라 실패 때의 SIGKILL 은 아무것도 맞지 않는다. */
      wireNetwork: async () => {
        latest("bwrap").stdio[3]!.write('{"child-pid": 999999999}');
        await tick();
        expect(latest("slirp4netns").stdio).toHaveLength(5);
      },
      breakPipe: (command: string, index: number, name: string) => latest(command).stdio.at(index)!.emit("error", new Error(`boom-${name}`)),
      finishStart: async () => {
        latest("slirp4netns").stdio[3]!.write("1");
        await tick();
        latest("bwrap").stdio.at(-1)!.write("R");
        await tick();
      },
      failure: async (): Promise<SandboxStartError> => {
        const value = await spawned.process.started;
        if (value.ok) throw new Error("started");
        expect(value.error).toBeInstanceOf(SandboxStartError);
        return value.error as SandboxStartError;
      },
    };
  }

  const events = (logger: ReturnType<typeof makeLogger>, level: "warn" | "error", name: string): unknown[] =>
    logger[level].mock.calls.filter((c) => c[0] === name).map((c) => c[1] as unknown);

  it.each(STREAMS)("K1 시작 중 %s 의 %i 번 오류는 경고 1건이고 시작은 이어진다 (%s)", async (command, index, name) => {
    const logger = makeLogger();
    const run = start({ logger });
    await run.wireNetwork();
    run.breakPipe(command, index, name);
    await tick();
    expect(events(logger, "warn", "sandbox.pipe.error")).toEqual([{ backend: "linux-bwrap", pipe: name, message: `boom-${name}` }]);
    expect(run.settled()).toBeUndefined();
    await run.finishStart();
    expect(run.settled()?.ok).toBe(true);
  });

  it("K2 로거가 없어도 던지지 않는다", async () => {
    const run = start();
    await run.wireNetwork();
    for (const [command, index, name] of STREAMS) run.breakPipe(command, index, name);
    await run.finishStart();
    expect(run.settled()?.ok).toBe(true);
  });

  it("K3 시작 실패의 문구는 bwrap 이 적은 이유 뒤에 끊긴 파이프를 싣는다", async () => {
    const fail = async (broken: boolean) => {
      const logger = makeLogger();
      const run = start({ logger });
      await run.wireNetwork();
      if (broken) run.breakPipe("bwrap", 4, "bwrap block-fd");
      await tick();
      expect(run.settled()).toBeUndefined();
      expect(run.latest("bwrap").signalCode).toBeNull();
      run.latest("bwrap").stderr!.write("setup-x");
      await tick();
      run.latest("bwrap").end(1);
      const error = await run.failure();
      expect(events(logger, "error", "sandbox.spawn.failed")).toHaveLength(1);
      expect(run.timers.map((t) => t.cancelled)).toEqual([1]);
      return error;
    };
    const plain = await fail(false);
    const broken = await fail(true);
    expect(broken.message).toBe(`${plain.message} (bwrap block-fd: boom-bwrap block-fd)`);
    expect(broken.message).toContain("setup-x");
    expect(broken.stage).toBe(plain.stage);
  });

  it("K4 slirp4netns 의 파이프가 끊긴 뒤 그것이 끝나면 그 실패에 실린다", async () => {
    const run = start();
    await run.wireNetwork();
    run.breakPipe("slirp4netns", 3, "slirp4netns ready-fd");
    run.latest("slirp4netns").end(1);
    const error = await run.failure();
    expect(error.stage).toBe("network");
    expect(error.message).toMatch(/slirp4netns exited \(1\).*\(slirp4netns ready-fd: boom-slirp4netns ready-fd\)$/);
  });

  it("K5 상대가 살아 있으면 시간 제한이 이유와 함께 끝낸다", async () => {
    const run = start();
    await run.wireNetwork();
    run.breakPipe("bwrap", 3, "bwrap info-fd");
    run.timers[0]!.fire();
    expect((await run.failure()).message).toMatch(/not started after \d+ms \(bwrap info-fd: boom-bwrap info-fd\)$/);
  });

  it("K6 문구에는 첫 오류만, 로그에는 모두 남는다", async () => {
    const logger = makeLogger();
    const run = start({ logger });
    await run.wireNetwork();
    run.breakPipe("bwrap", 4, "bwrap block-fd");
    run.breakPipe("slirp4netns", 4, "slirp4netns exit-fd");
    run.latest("bwrap").end(1);
    const { message } = await run.failure();
    expect(message).toMatch(/\(bwrap block-fd: boom-bwrap block-fd\)$/);
    expect(message).not.toContain("exit-fd");
    expect(events(logger, "warn", "sandbox.pipe.error")).toHaveLength(2);
  });

  it("K7 재시도 횟수는 파이프 오류와 무관하고, 앞 시도의 오류는 다음 문구에 실리지 않는다", async () => {
    const attempts = async (broken: boolean) => {
      const run = start();
      for (let i = 0; run.settled() === undefined && i < 10; i++) {
        const bwrap = run.latest("bwrap");
        if (broken && i === 0) run.breakPipe("bwrap", 4, "bwrap block-fd");
        bwrap.stderr!.write("bwrap: x");
        await tick();
        bwrap.end(1);
        await tick();
      }
      expect(run.timers.every((t) => t.cancelled === 1)).toBe(true);
      return { count: run.count("bwrap"), message: (await run.failure()).message };
    };
    const plain = await attempts(false);
    const broken = await attempts(true);
    expect(plain.count).toBeGreaterThan(1);
    expect(broken).toEqual(plain);
  });

  it("K8 정상 시작·종료에는 경고가 없다", async () => {
    const logger = makeLogger();
    const run = start({ logger });
    await run.wireNetwork();
    await run.finishStart();
    expect(run.settled()?.ok).toBe(true);
    run.latest("bwrap").end(0);
    await tick();
    expect(events(logger, "warn", "sandbox.pipe.error")).toEqual([]);
  });

  it("K9 명령이 도는 중의 끊김은 로그만 남기고 명령을 끝내지 않는다", async () => {
    const logger = makeLogger();
    const run = start({ logger });
    await run.wireNetwork();
    await run.finishStart();
    const before = run.settled();
    expect(before?.ok).toBe(true);
    const live = STREAMS.filter(([command, index]) => command === "slirp4netns" || (index >= 0 && index <= 2));
    for (const [command, index, name] of live) run.breakPipe(command, index, name);
    await tick();
    expect(events(logger, "warn", "sandbox.pipe.error").map((c) => (c as { pipe: string }).pipe)).toEqual(live.map(([, , name]) => name));
    expect(events(logger, "error", "sandbox.spawn.failed")).toEqual([]);
    for (const command of ["bwrap", "slirp4netns"]) {
      expect(run.latest(command).exitCode).toBeNull();
      expect(run.latest(command).signalCode).toBeNull();
    }
    expect(await run.started).toBe(before);
  });
});

describe("T-2352 파일 한도에 걸려 파이프 없이 온 자식", () => {
  let root: string | undefined;
  afterEach(() => {
    vi.unstubAllEnvs();
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  /** `pipeless` 로 적은 프로그램만 파이프 없이 온다. `TMPDIR` 과 `launchFilesDir` 은 같은 빈 폴더라 시작이 만든 폴더만 보인다. */
  function start(pipeless: "bwrap" | "slirp4netns", outputKind: "socket" | "pipe" = "socket") {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "sponge-emfile-")));
    const home = path.join(root, "home");
    const temp = path.join(root, "tmp");
    mkdirSync(home);
    mkdirSync(temp);
    vi.stubEnv("TMPDIR", temp);
    const logger = makeLogger();
    const spawnedCommands: string[] = [];
    const tempAtSpawn: string[][] = [];
    const timers: Array<{ cancelled: number }> = [];
    const failed: PipelessChild[] = [];
    const running: FakeChild[] = [];
    const spawned = spawnSandboxed(
      {
        backend: "linux-bwrap",
        tools: { bwrap: "/usr/bin/bwrap", slirp4netns: "/usr/bin/slirp4netns", mkfifo: "/usr/bin/mkfifo" },
        launchFilesDir: temp,
        spec: makeSandboxSpec({ writePaths: [home], denyOutboundPorts: [18789] }),
      },
      ["/bin/true"],
      {
        cwd: home,
        env: {},
        stdin: "ignore",
        arch: "x64",
        outputKind,
        logger,
        timer: {
          awakeTimeout() {
            const entry = { cancelled: 0 };
            timers.push(entry);
            return () => {
              entry.cancelled += 1;
            };
          },
        },
        spawnFn: ((command: string, _args: readonly string[], opts: { stdio: unknown[] }) => {
          const name = path.basename(command);
          spawnedCommands.push(name);
          tempAtSpawn.push(readdirSync(temp));
          if (name === pipeless) {
            const child = new PipelessChild(command);
            failed.push(child);
            return child as unknown as ChildProcess;
          }
          const child = new FakeChild(name, opts.stdio);
          running.push(child);
          return child as unknown as ChildProcess;
        }) as unknown as typeof import("node:child_process").spawn,
      },
    );
    if (!spawned.ok) throw spawned.error;
    return {
      process: spawned.process,
      temp,
      tempAtSpawn,
      spawnedCommands,
      failed,
      running,
      timers,
      failureLogs: () => logger.error.mock.calls.filter((c) => c[0] === "sandbox.spawn.failed"),
      failure: async (): Promise<SandboxStartError> => {
        const value = await spawned.process.started;
        // `error` 뒤에 오는 `close` 와 끝낸 bwrap 의 `exit` 까지 지나게 한다.
        await tick();
        if (value.ok) throw new Error("started");
        expect(value.error).toBeInstanceOf(SandboxStartError);
        return value.error as SandboxStartError;
      },
    };
  }

  it("E1 T-2352 bwrap 이 파이프 없이 오면 start 단계의 시작 실패다", async () => {
    const run = start("bwrap");
    const error = await run.failure();
    expect(error.stage).toBe("start");
    expect(error.message).toContain("EMFILE");
    expect(run.spawnedCommands).toEqual(["bwrap"]);
    expect(run.failed.map((c) => c.kills)).toEqual([0]);
    expect(run.failureLogs()).toHaveLength(1);
    expect(run.timers.every((t) => t.cancelled === 1)).toBe(true);
  });

  it("E2 T-2352 bwrap 시작 실패는 임시 폴더를 남기지 않는다", async () => {
    const run = start("bwrap", "pipe");
    expect((await run.failure()).message).toContain("EMFILE");
    expect(run.tempAtSpawn[0]!.length).toBeGreaterThan(0);
    expect(readdirSync(run.temp)).toEqual([]);
  });

  it("E3 T-2352 slirp4netns 가 파이프 없이 오면 network 단계의 시작 실패이고 bwrap 을 끝낸다", async () => {
    const run = start("slirp4netns");
    run.running[0]!.stdio[3]!.write('{"child-pid": 999999999}');
    const error = await run.failure();
    expect(error.stage).toBe("network");
    expect(error.message).toContain("EMFILE");
    expect(run.running[0]!.signalCode).not.toBeNull();
    expect(run.failed.map((c) => c.kills)).toEqual([0]);
    expect(run.process.helperPids()).toEqual([]);
    expect(run.spawnedCommands).toEqual(["bwrap", "slirp4netns"]);
    expect(run.failureLogs()).toHaveLength(1);
    expect(run.timers.map((t) => t.cancelled)).toEqual([1]);
    expect(readdirSync(run.temp)).toEqual([]);
  });
});
