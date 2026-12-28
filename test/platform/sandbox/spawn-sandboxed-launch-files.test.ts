/**
 * T-2367 — 리눅스 셸 격리가 시작할 때 읽는 파일은 조립이 준 자리에만 생기고, 임시 구역에는 아무것도 생기지 않는다(명세 PM-35).
 * 가짜 bwrap·slirp4netns 라 macOS 에서도 돈다. 실제 마운트는 `spawn-sandboxed.test.ts` 의 K1·K2 가 본다.
 */
import type { ChildProcess, spawn } from "node:child_process";
import { existsSync, fstatSync, mkdirSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildUnixSocketDenyFilter } from "../../../src/core/security/seccomp-unix.js";
import type { SandboxSpec } from "../../../src/contracts/security/sandbox.js";
import { BWRAP_START_ATTEMPTS, SandboxRefusedError, SandboxStartError, spawnSandboxed } from "../../../src/platform/sandbox/spawn-sandboxed.js";
import { FakeChild } from "../../helpers/fake-child.js";
import { makeLogger } from "../../helpers/logger.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

/** 어떤 커널도 쓰지 않는 큰 번호 — 실패한 시작이 이 번호를 끝내려 해도 없는 프로세스다. */
const NO_SUCH_PID = 2 ** 30;

describe("spawnSandboxed — bubblewrap 의 보조 폴더", () => {
  let root: string;
  let home: string;
  let state: string;
  let files: string;
  let temp: string;
  let umask: number;

  beforeEach(() => {
    umask = process.umask(0o022);
    root = realpathSync.native(makeTempDir("sponge-launch-files-"));
    home = path.join(root, "home");
    state = path.join(root, "state");
    files = path.join(state, "sandbox-files");
    temp = path.join(root, "temp");
    for (const dir of [home, files, temp]) mkdirSync(dir, { recursive: true });
    vi.stubEnv("TMPDIR", temp);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    process.umask(umask);
    cleanupDir(root);
  });

  type Spawned = { readonly child: FakeChild; readonly args: readonly string[]; readonly stdio: readonly unknown[] };

  function start(
    options: {
      spec?: Partial<SandboxSpec>;
      outputKind?: "socket" | "pipe";
      mkfifo?: string;
      launchFilesDir?: string;
      arch?: string;
      onSpawn?: (spawned: Spawned) => void;
    } = {},
  ) {
    const spawns: Spawned[] = [];
    const logger = makeLogger();
    const spawnFn = (command: string, args: readonly string[], opts: { stdio: unknown[] }): ChildProcess => {
      // 자식을 띄우는 어느 순간에도 임시 구역은 비어 있다.
      expect(readdirSync(temp)).toEqual([]);
      const spawned = { child: new FakeChild(path.basename(command), opts.stdio), args, stdio: opts.stdio };
      spawns.push(spawned);
      options.onSpawn?.(spawned);
      return spawned.child as unknown as ChildProcess;
    };
    const result = spawnSandboxed(
      {
        backend: "linux-bwrap",
        tools: { bwrap: "/usr/bin/bwrap", slirp4netns: "/usr/bin/slirp4netns", ...(options.mkfifo ? { mkfifo: options.mkfifo } : {}) },
        launchFilesDir: options.launchFilesDir ?? files,
        spec: makeSandboxSpec({ writePaths: [home], denyReadPaths: [state], denyWritePaths: [state], denyOutboundNetwork: true, ...options.spec }),
      },
      ["/bin/true"],
      {
        cwd: home, env: {}, stdin: "ignore", arch: options.arch ?? "x64", logger, outputKind: options.outputKind ?? "socket",
        timer: { awakeTimeout: () => () => undefined }, spawnFn: spawnFn as unknown as typeof spawn,
      },
    );
    return { result, spawns, logger };
  }
  const processOf = ({ result }: ReturnType<typeof start>) => {
    if (!result.ok) throw result.error;
    return result.process;
  };
  /** 격리 안의 시작 프로그램처럼 "시작됨" 바이트를 보낸다 — 늘 마지막 자리다. */
  const reportStarted = (child: FakeChild): void => void child.stdio.at(-1)!.write("R");

  it("PM-35 S1 bwrap 을 띄우는 순간 필터는 준 자리의 소유자 전용 폴더에 있다", async () => {
    let seen: { names: string[]; dir: number; file: number } | undefined;
    const run = start({
      onSpawn: () => {
        const names = readdirSync(files);
        const dir = path.join(files, names[0]!);
        seen = { names, dir: statSync(dir).mode & 0o777, file: statSync(path.join(dir, "seccomp.bpf")).mode & 0o777 };
      },
    });
    expect(seen).toEqual({ names: [expect.stringMatching(/^sponge-bwrap-/)], dir: 0o700, file: 0o600 });
    reportStarted(run.spawns[0]!.child);
    expect((await processOf(run).started).ok).toBe(true);
    run.spawns[0]!.child.end(0);
    expect(readdirSync(files)).toEqual([]);
    expect(readdirSync(temp)).toEqual([]);
  });

  it("PM-35 S2 한 번 셸의 FIFO 이름도 준 자리에만 생긴다", async () => {
    const log = path.join(root, "fifos");
    const mkfifo = path.join(root, "mkfifo");
    writeFileSync(mkfifo, `#!/bin/sh\nfor a in "$@"; do last="$a"; done\necho "$last" >> '${log}'\nexec mkfifo "$@"\n`, { mode: 0o755 });
    const run = start({ outputKind: "pipe", mkfifo });
    const fifos = readFileSync(log, "utf8").trim().split("\n");
    expect(fifos.length).toBeGreaterThanOrEqual(1);
    for (const fifo of fifos) expect(fifo.startsWith(`${files}${path.sep}sponge-bwrap-`), fifo).toBe(true);
    reportStarted(run.spawns[0]!.child);
    expect((await processOf(run).started).ok).toBe(true);
    run.spawns[0]!.child.end(0);
    expect(readdirSync(files)).toEqual([]);
    expect(readdirSync(temp)).toEqual([]);
  });

  /** 네트워크를 잇는 셸을 slirp4netns 가 뜰 때까지 이끈다. */
  async function untilSlirp(run: ReturnType<typeof start>): Promise<FakeChild> {
    run.spawns[0]!.child.stdio[3]!.write(`{ "child-pid": ${String(NO_SUCH_PID)} }`);
    await vi.waitFor(() => expect(run.spawns).toHaveLength(2));
    return run.spawns[1]!.child;
  }

  it("PM-35 S3 네트워크를 잇는 셸도 임시 구역에 아무것도 두지 않는다", async () => {
    const run = start({ spec: { denyOutboundNetwork: false, denyOutboundPorts: [18789] } });
    (await untilSlirp(run)).stdio[3]!.write("1");
    reportStarted(run.spawns[0]!.child);
    expect((await processOf(run).started).ok).toBe(true);
    expect(readdirSync(files)).toHaveLength(1);
    run.spawns[0]!.child.end(0);
    expect(readdirSync(files)).toEqual([]);
    expect(readdirSync(temp)).toEqual([]);
  });

  it("PM-25 S4 bwrap 이 받는 fd 는 그 필터 파일이고 내용은 그 arch 의 필터다", () => {
    let checked = false;
    start({
      onSpawn: ({ args, stdio }) => {
        const fd = stdio[Number(args[args.indexOf("--seccomp") + 1])] as number;
        const file = statSync(path.join(files, readdirSync(files)[0]!, "seccomp.bpf"));
        const given = fstatSync(fd);
        expect([given.dev, given.ino]).toEqual([file.dev, file.ino]);
        const content = Buffer.alloc(given.size);
        readSync(fd, content, 0, given.size, 0);
        expect(content.length).toBeGreaterThan(0);
        expect(content).toEqual(buildUnixSocketDenyFilter("x64"));
        checked = true;
      },
    });
    expect(checked).toBe(true);
  });

  it("S5 자리가 링크를 거친 경로여도 셸의 인자에 그 이름이 나오지 않는다", () => {
    const link = path.join(root, "link");
    symlinkSync(state, link);
    const run = start({ launchFilesDir: path.join(link, "sandbox-files") });
    expect(run.spawns).toHaveLength(1);
    expect(run.spawns[0]!.args.filter((arg) => arg.includes("sandbox-files") || arg.includes(link))).toEqual([]);
  });

  it.each(["없으면", "파일이면"] as const)("PM-35 S6 자리가 %s 아무것도 띄우지 않고, 다른 자리로 가지 않는다", (shape) => {
    rmSync(files, { recursive: true });
    if (shape === "파일이면") writeFileSync(files, "not a folder");
    const { result, spawns, logger } = start();
    if (result.ok) throw new Error("started");
    expect(result.error).toBeInstanceOf(SandboxStartError);
    expect((result.error as SandboxStartError).stage).toBe("prepare");
    expect(spawns).toEqual([]);
    expect(logger.error.mock.calls.filter((call) => call[0] === "sandbox.spawn.failed")).toHaveLength(1);
    expect(existsSync(files)).toBe(shape === "파일이면");
    expect(readdirSync(temp)).toEqual([]);
  });

  describe("S7 끝나면 준 자리는 비고 폴더 자신은 남는다", () => {
    afterEach(() => expect(readdirSync(files)).toEqual([]));

    it("bwrap 이 재시도를 다 쓰고 실패", async () => {
      const run = start({
        onSpawn: ({ child }) => {
          setImmediate(() => {
            child.stderr!.write("bwrap: transient");
            setImmediate(() => child.end(1));
          });
        },
      });
      expect((await processOf(run).started).ok).toBe(false);
      expect(run.spawns).toHaveLength(BWRAP_START_ATTEMPTS);
    });

    it("slirp4netns 실패", async () => {
      const run = start({ spec: { denyOutboundNetwork: false, denyOutboundPorts: [18789] } });
      const ended = new Promise((resolve) => run.spawns[0]!.child.once("close", resolve));
      (await untilSlirp(run)).end(1);
      expect((await processOf(run).started).ok).toBe(false);
      await ended;
    });

    it("계획이 거절됨", () => {
      const { result, spawns } = start({ arch: "riscv64" });
      expect(result.ok ? undefined : result.error).toBeInstanceOf(SandboxRefusedError);
      expect(spawns).toEqual([]);
    });
  });

  it("S8 셸 하나가 끝나도 다른 셸의 필터는 그대로다", () => {
    const first = start();
    const [firstDir] = readdirSync(files);
    const second = start();
    const secondDir = readdirSync(files).find((name) => name !== firstDir)!;
    first.spawns[0]!.child.end(0);
    expect(readdirSync(files)).toEqual([secondDir]);
    expect(readFileSync(path.join(files, secondDir, "seccomp.bpf"))).toEqual(buildUnixSocketDenyFilter("x64"));
    second.spawns[0]!.child.end(0);
    expect(readdirSync(files)).toEqual([]);
  });
});
