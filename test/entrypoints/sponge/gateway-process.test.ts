import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  readBootLogTail,
  sessionGatewayEnv,
  spawnDetachedGateway,
  type BootLogReadFs,
  type SpawnGatewayIo,
} from "../../../src/entrypoints/sponge/commands/gateway-process.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-boot-log-test-"));
let seq = 0;
const freshDir = (): string => {
  const dir = path.join(tmp, `case-${String((seq += 1))}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

interface SpawnCall {
  command: string;
  args: readonly string[];
  options: { stdio: unknown[]; detached: boolean; env: Record<string, string | undefined> };
}

function fakeIo(overrides: Partial<SpawnGatewayIo> = {}, env: Record<string, string | undefined> = { PATH: "/p", PORT: "3555", SPONGE_DATA_DIR: "/data" }) {
  const spawns: SpawnCall[] = [];
  const signals: string[] = [];
  let unrefs = 0;
  const child = Object.assign(new EventEmitter(), {
    unref: () => void (unrefs += 1),
    kill: (signal?: string) => {
      signals.push(signal ?? "SIGTERM");
      return true;
    },
  });
  const io: SpawnGatewayIo = {
    spawn: ((command: string, args: readonly string[], options: SpawnCall["options"]) => {
      spawns.push({ command, args, options });
      return child;
    }) as unknown as SpawnGatewayIo["spawn"],
    fs,
    env,
    cwd: "/work",
    execPath: "/usr/bin/node",
    ...overrides,
  };
  return { io, spawns, signals, child, unrefs: () => unrefs };
}

describe("spawnDetachedGateway — 세션 기동과 부트 로그 (D4)", () => {
  it("T-41 떼어 띄우고 stdout·stderr를 같은 부트 로그로 보내며, 서비스 표지를 물려주지 않는다", () => {
    const log = path.join(freshDir(), "gateway-boot.log");
    const h = fakeIo({}, { PATH: "/p", PORT: "3555", SPONGE_DATA_DIR: "/data", SPONGE_GATEWAY_SERVICE: "1" });
    const spawned = spawnDetachedGateway(log, h.io);
    expect(h.spawns).toHaveLength(1);
    const { options } = h.spawns[0]!;
    expect(options.detached).toBe(true);
    expect(h.unrefs()).toBe(1);
    expect(options.stdio[0]).toBe("ignore");
    expect(typeof options.stdio[1]).toBe("number");
    expect(options.stdio[2]).toBe(options.stdio[1]);
    expect("SPONGE_GATEWAY_SERVICE" in options.env).toBe(false);
    expect(options.env).toMatchObject({ PORT: "3555", SPONGE_DATA_DIR: "/data", SPONGE_WORKING_DIR: "/work" });
    expect(spawned.bootLog).toEqual({ path: log });
  });

  it("T-42 기동마다 새로 쓴다 — 이전 기동의 내용이 남지 않는다", () => {
    const log = path.join(freshDir(), "gateway-boot.log");
    fs.writeFileSync(log, "이전 기동의 오류\n", "utf-8");
    spawnDetachedGateway(log, fakeIo().io);
    expect(fs.readFileSync(log, "utf-8")).toBe("");
  });

  it.each(["새로 만든다", "0644로 이미 있다"])("T-43 W8 부트 로그는 0600이다 — %s", (kind) => {
    const log = path.join(freshDir(), "gateway-boot.log");
    if (kind !== "새로 만든다") fs.writeFileSync(log, "x", { mode: 0o644 });
    spawnDetachedGateway(log, fakeIo().io);
    expect(fs.statSync(log).mode & 0o777).toBe(0o600);
  });

  it("T-44 hasExited는 종료·spawn 오류 뒤에 참이고, error가 프로세스를 죽이지 않는다", () => {
    const before = fakeIo();
    const alive = spawnDetachedGateway(path.join(freshDir(), "b.log"), before.io);
    expect(alive.hasExited()).toBe(false);
    before.child.emit("exit", 1, null);
    expect(alive.hasExited()).toBe(true);

    const failing = fakeIo();
    const broken = spawnDetachedGateway(path.join(freshDir(), "b.log"), failing.io);
    expect(() => failing.child.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }))).not.toThrow();
    expect(broken.hasExited()).toBe(true);
  });

  it("T-45 kill은 살아 있으면 SIGTERM 한 번, 이미 끝났으면 아무것도 하지 않는다", () => {
    const live = fakeIo();
    spawnDetachedGateway(path.join(freshDir(), "b.log"), live.io).kill();
    expect(live.signals).toEqual(["SIGTERM"]);

    const gone = fakeIo();
    const spawned = spawnDetachedGateway(path.join(freshDir(), "b.log"), gone.io);
    gone.child.emit("exit", 0, null);
    expect(() => spawned.kill()).not.toThrow();
    expect(gone.signals).toEqual([]);
  });

  it.each(["EACCES", "ENOSPC"])("T-46 W7 부트 로그를 못 열어도(%s) 로그 없이 그대로 띄운다", (code) => {
    const failingFs: SpawnGatewayIo["fs"] = {
      ...fs,
      openSync: () => {
        throw Object.assign(new Error(`${code}: open failed`), { code });
      },
    };
    const h = fakeIo({ fs: failingFs });
    const spawned = spawnDetachedGateway(path.join(freshDir(), "b.log"), h.io);
    expect(h.spawns).toHaveLength(1);
    expect(h.spawns[0]!.options.stdio).toEqual(["ignore", "ignore", "ignore"]);
    expect(spawned.bootLog).toEqual({ unavailable: expect.stringContaining(code) });
  });

  it("T-1967 부트 로그 폴더를 만들다 EPERM(봉인)이면 sealed 로 표시하고 EACCES 는 표시하지 않는다", () => {
    const failing = (code: string): SpawnGatewayIo["fs"] => ({
      ...fs,
      mkdirSync: () => {
        throw Object.assign(new Error(`${code}: mkdir failed`), { code });
      },
    });
    const sealed = spawnDetachedGateway(path.join(freshDir(), "b.log"), fakeIo({ fs: failing("EPERM") }).io);
    expect(sealed.bootLog).toEqual({ unavailable: expect.stringContaining("EPERM"), sealed: true });
    const plain = spawnDetachedGateway(path.join(freshDir(), "b.log"), fakeIo({ fs: failing("EACCES") }).io);
    expect("sealed" in plain.bootLog).toBe(false);
  });

  it("T-46 W7 부트 로그 자리가 디렉토리여도 그대로 띄운다", () => {
    const asDir = path.join(freshDir(), "gateway-boot.log");
    fs.mkdirSync(asDir);
    const h = fakeIo();
    const spawned = spawnDetachedGateway(asDir, h.io);
    expect(h.spawns).toHaveLength(1);
    expect("unavailable" in spawned.bootLog).toBe(true);
  });

  it("T-46 데이터 디렉토리가 아직 없으면 만들고 정상 기동한다", () => {
    const log = path.join(freshDir(), "not-yet", "gateway-boot.log");
    const h = fakeIo();
    const spawned = spawnDetachedGateway(log, h.io);
    expect(spawned.bootLog).toEqual({ path: log });
    expect(fs.existsSync(log)).toBe(true);
    expect(h.spawns).toHaveLength(1);
  });

  it("T-47 W7 부트 로그 경로가 심볼릭 링크면 따라가 쓰지 않는다", () => {
    const dir = freshDir();
    const target = path.join(dir, "victim.txt");
    fs.writeFileSync(target, "건드리면 안 되는 내용", { mode: 0o644 });
    const link = path.join(dir, "gateway-boot.log");
    fs.symlinkSync(target, link);
    const h = fakeIo();
    const spawned = spawnDetachedGateway(link, h.io);
    expect(fs.readFileSync(target, "utf-8")).toBe("건드리면 안 되는 내용");
    expect(fs.statSync(target).mode & 0o777).toBe(0o644);
    expect("unavailable" in spawned.bootLog).toBe(true);
    expect(h.spawns).toHaveLength(1);
  });

  it("T-52 W8 키는 env로만 흐른다 — argv·부트 로그 경로·결과에 실리지 않는다", () => {
    const log = path.join(freshDir(), "gateway-boot.log");
    const h = fakeIo({}, { PATH: "/p", ANTHROPIC_API_KEY: "sk-canary-1", TELEGRAM_BOT_TOKEN: "canary-2" });
    const spawned = spawnDetachedGateway(log, h.io);
    const visible = JSON.stringify([h.spawns[0]!.command, h.spawns[0]!.args, spawned.bootLog]);
    expect(visible).not.toContain("canary");
    expect(fs.readFileSync(log, "utf-8")).toBe("");
  });
});

describe("readBootLogTail — 부트 로그의 마지막 줄들 (D4·D11-10)", () => {
  const write = (content: string): string => {
    const file = path.join(freshDir(), "gateway-boot.log");
    fs.writeFileSync(file, content, "utf-8");
    return file;
  };
  const numbered = (count: number): string => Array.from({ length: count }, (_, i) => `줄 ${String(i + 1)}`).join("\n");

  it.each([
    ["빈 파일", "", []],
    ["3줄", "a\nb\nc\n", ["a", "b", "c"]],
    ["정확히 5줄", `${numbered(5)}\n`, ["줄 1", "줄 2", "줄 3", "줄 4", "줄 5"]],
    ["1000줄", `${numbered(1000)}\n`, ["줄 996", "줄 997", "줄 998", "줄 999", "줄 1000"]],
    ["마지막 줄에 개행 없음", "a\nb", ["a", "b"]],
    ["끝에 빈 줄들", `${numbered(7)}\n\n\n  \n`, ["줄 3", "줄 4", "줄 5", "줄 6", "줄 7"]],
  ] as Array<[string, string, string[]]>)("T-48 %s", (_name, content, expected) => {
    expect(readBootLogTail(write(content))).toEqual(expected);
  });

  it("T-48 파일이 없으면 예외 없이 빈 결과다", () => {
    expect(readBootLogTail(path.join(freshDir(), "missing.log"))).toEqual([]);
  });

  it("T-49 매우 긴 로그는 끝 64KB만 읽는다", () => {
    const file = write(`${"x".repeat(200)}\n`.repeat(5000) + "마지막 줄\n");
    const lengths: number[] = [];
    const counting: BootLogReadFs = {
      ...fs,
      readSync: ((fd: number, buffer: Buffer, offset: number, length: number, position: number) => {
        lengths.push(length);
        return fs.readSync(fd, buffer, offset, length, position);
      }) as BootLogReadFs["readSync"],
    };
    const tail = readBootLogTail(file, 5, counting);
    expect(lengths).toHaveLength(1);
    expect(lengths[0]).toBeLessThanOrEqual(64 * 1024);
    expect(tail.at(-1)).toBe("마지막 줄");
    expect(tail).toHaveLength(5);
  });

  it("T-49 한 줄이 매우 길면 300자에서 자르고 잘렸음을 표시한다", () => {
    const [line] = readBootLogTail(write(`${"y".repeat(1024 * 1024)}\n`));
    expect(line).toHaveLength(301);
    expect(line!.endsWith("…")).toBe(true);
  });

  it("T-50 읽는 도중 오류가 나면 예외 없이 빈 결과다", () => {
    const file = write("a\n");
    const failing: BootLogReadFs = {
      ...fs,
      readSync: (() => {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      }) as BootLogReadFs["readSync"],
    };
    expect(readBootLogTail(file, 5, failing)).toEqual([]);
  });

  it("T-51 ANSI 이스케이프·CR·제어 문자를 걷어낸다", () => {
    const tail = readBootLogTail(write("\u001b[31mError:\u001b[0m 포트 사용 중\r\n\u001b]0;제목\u0007본문\u0000\u0008끝\n"));
    expect(tail).toEqual(["Error: 포트 사용 중", "본문끝"]);
  });
});

describe("세션 Gateway 의 로더 고정 (T-2283)", () => {
  it.each([
    ["없다", {}],
    ["틀렸다", { TSX_DISABLE_CACHE: "", TSX_TSCONFIG_PATH: "/elsewhere/tsconfig.json" }],
  ])("PM-35 TL-03 부모 환경에 고정값이 %s — 띄우는 자리가 직접 넣고, 래퍼 없이 로더로 띄운다", (_name, inherited) => {
    const h = fakeIo({}, { PATH: "/p", ...inherited });
    spawnDetachedGateway(path.join(freshDir(), "b.log"), h.io);
    const { args, options } = h.spawns[0]!;
    expect(args).toEqual(["--import", expect.stringMatching(/^file:.*\/tsx\//), expect.stringContaining("entrypoints/gateway/index.")]);
    expect(args.join(" ")).not.toMatch(/dist\/cli\.mjs|tsx\/cli/);
    expect(options.env["TSX_DISABLE_CACHE"]).toBe("1");
    expect(options.env["TSX_TSCONFIG_PATH"]).toBe(path.resolve(import.meta.dirname, "../../../tsconfig.json"));
  });
});

describe("세션 Gateway 에 띄운 프로세스 pid 를 넘긴다 (T-2083)", () => {
  it("T-2083 C6 셋째 인자를 주면 서비스 표지는 빼고 작업 폴더는 두며 launcher pid 를 넣는다", () => {
    const env = sessionGatewayEnv({ PATH: "/p", SPONGE_GATEWAY_SERVICE: "1" }, "/work", 777);
    expect(env).toEqual({ PATH: "/p", SPONGE_WORKING_DIR: "/work", SPONGE_GATEWAY_LAUNCHER_PID: "777" });
  });

  it("T-2083 C7 셸에서 물려받은 launcher 값은 이번 pid 로 덮인다", () => {
    const env = sessionGatewayEnv({ PATH: "/p", SPONGE_GATEWAY_LAUNCHER_PID: "1" }, "/work", 777);
    expect(env["SPONGE_GATEWAY_LAUNCHER_PID"]).toBe("777");
  });

  it("T-2083 C8 spawn 의 env 에 주입한 pid, 주입하지 않으면 이 프로세스의 pid", () => {
    const injected = fakeIo({ pid: 4321 });
    spawnDetachedGateway(path.join(freshDir(), "b.log"), injected.io);
    expect(injected.spawns[0]!.options.env["SPONGE_GATEWAY_LAUNCHER_PID"]).toBe("4321");
    const plain = fakeIo();
    spawnDetachedGateway(path.join(freshDir(), "b.log"), plain.io);
    expect(plain.spawns[0]!.options.env["SPONGE_GATEWAY_LAUNCHER_PID"]).toBe(String(process.pid));
  });
});

describe("데이터 폴더를 처음 만드는 자리 — 부팅 로그 (T-2337)", () => {
  const mode = (p: string) => (fs.statSync(p).mode & 0o777).toString(8);
  let umask: number;
  beforeEach(() => {
    umask = process.umask();
  });
  afterEach(() => {
    process.umask(umask);
  });

  it.each([0o022, 0o002])("SA-14·SA-15 umask %o — 만든 폴더는 700, 있던 폴더는 그대로", (mask) => {
    process.umask(mask);
    const dir = freshDir();
    fs.chmodSync(dir, 0o755);
    spawnDetachedGateway(path.join(dir, "data", "logs", "gateway-boot.log"), fakeIo().io);
    expect([dir, path.join(dir, "data"), path.join(dir, "data", "logs")].map(mode)).toEqual(["755", "700", "700"]);
  });
});
