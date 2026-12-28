/**
 * Chrome 과 짧은 OS 명령, 서비스 관리 명령이 받는 환경과 작업 폴더 (T-2315, 명세 PM-35).
 *
 * 띄울 자리에 가짜 실행 파일을 두고 그것이 실제로 받은 환경·폴더·인자를 파일로 남기게 한다 — 어느 띄우기 함수를 쓰는지에 기대지
 * 않는다. `spawn-launch.test.ts` 는 `env`·`cwd` 를 적었는지만 보고 값은 보지 않는다. 키 값은 전부 가짜다.
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { launchChrome, nodeProcessCheck } from "../../../src/platform/browser/fleet-node.js";
import { SPONGE_SECRET_ENV_NAMES } from "../../../src/platform/config/env.js";
import { defaultRunCommand, installDaemon, launchdPlistPath } from "../../../src/platform/daemon/service-manager.js";
import { readProcessCommand } from "../../../src/platform/gateway/control.js";
import { readOsLocaleTag } from "../../../src/platform/locale/os-locale.js";
import { KernelPipeError, makeKernelPipe } from "../../../src/platform/process/kernel-pipe.js";
import { endProcessTree } from "../../../src/platform/process/process-tree.js";
import { LOADER_PIN_ENV_NAMES } from "../../../src/platform/process/ts-launch.js";
import { probeBwrap } from "../../../src/platform/sandbox/availability.js";
import { eventually, isGone, readPid, reap } from "../../helpers/process-liveness.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

/** What a shell script finds in its environment without anyone having passed it. */
const SHELL_OWN = new Set(["PWD", "SHLVL", "_", "OLDPWD", "__CF_USER_TEXT_ENCODING"]);

let root: string;
let bin: string;
const started: number[] = [];

beforeEach(() => {
  root = makeTempDir("os-command-spawn-");
  bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  vi.stubEnv("SPONGE_TEST_LEAK", "leak-sentinel");
  vi.stubEnv("GOOGLE_API_KEY", "fake-google-key-sentinel");
  vi.stubEnv("PATH", `${bin}:/usr/bin:/bin`);
});
afterEach(() => {
  vi.unstubAllEnvs();
  reap(started.splice(0));
  cleanupDir(root);
});

interface Fake {
  readonly file: string;
  readonly done: () => boolean;
  /** Names it was given, without the shell's own. */
  readonly names: () => string[];
  readonly env: () => Record<string, string>;
  readonly cwd: () => string;
  readonly args: () => string[];
}

function fake(name: string, options: { readonly prints?: string; readonly complains?: string; readonly exit?: number } = {}): Fake {
  const file = path.join(bin, name);
  const at = (what: string): string => path.join(root, `${name}.${what}`);
  const lines = [
    "#!/bin/sh",
    `/usr/bin/env > '${at("env")}'`,
    `/bin/pwd > '${at("cwd")}'`,
    `printf '%s\\n' "$@" > '${at("args")}'`,
    `: > '${at("done")}'`,
    ...(options.prints === undefined ? [] : [`printf '%s\\n' '${options.prints}'`]),
    ...(options.complains === undefined ? [] : [`printf '%s\\n' '${options.complains}' >&2`]),
    `exit ${String(options.exit ?? 0)}`,
  ];
  fs.writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o755 });
  // macOS checks a new file the first time it runs; the commands under test have limits of a second or two.
  try {
    execFileSync(file, ["warm-up"], { stdio: "ignore" });
  } catch (error) {
    if ((options.exit ?? 0) === 0) throw error;
  }
  for (const what of ["env", "cwd", "args", "done"]) fs.rmSync(at(what));
  const read = (what: string): string[] => fs.readFileSync(at(what), "utf8").trimEnd().split("\n");
  const env = (): Record<string, string> =>
    Object.fromEntries(
      read("env")
        .filter((line) => line.includes("="))
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const),
    );
  return {
    file,
    done: () => fs.existsSync(at("done")),
    env,
    names: () => Object.keys(env()).filter((key) => !SHELL_OWN.has(key)).sort(),
    cwd: () => read("cwd")[0] ?? "",
    args: () => read("args"),
  };
}

/** A shell that leads its own group, with a `sleep` in it. */
async function startGroup(): Promise<{ readonly root: number; readonly child: number }> {
  const pidFile = path.join(root, "child.pid");
  const shell = spawn("/bin/sh", ["-c", `sleep 60 & echo $! > '${pidFile}'; wait`], { detached: true, stdio: "ignore" });
  const pid = shell.pid!;
  started.push(pid);
  const child = await readPid(pidFile);
  started.push(child);
  return { root: pid, child };
}

describe.skipIf(process.platform === "win32")("sponge 가 띄우는 명령이 받는 환경과 폴더 (T-2315)", () => {
  it("PM-35 S1 Chrome 은 sponge 의 비밀과 로더 고정값만 빼고 받고, / 에서 뜬다", async () => {
    for (const name of [...SPONGE_SECRET_ENV_NAMES, ...LOADER_PIN_ENV_NAMES]) vi.stubEnv(name, "fake-sentinel");
    vi.stubEnv("DISPLAY", ":99");
    const chrome = fake("chrome");
    const child = launchChrome(chrome.file, ["--x"]);
    await child.exited;
    expect(chrome.done()).toBe(true);
    expect(SPONGE_SECRET_ENV_NAMES).toContain("GOOGLE_API_KEY");
    expect([...SPONGE_SECRET_ENV_NAMES, ...LOADER_PIN_ENV_NAMES].filter((name) => name in chrome.env())).toEqual([]);
    expect(chrome.env()).toMatchObject({ DISPLAY: ":99", SPONGE_TEST_LEAK: "leak-sentinel" });
    expect(chrome.cwd()).toBe("/");
    expect(chrome.args()).toEqual(["--x"]);
  });

  // Linux 는 /proc 를 먼저 읽는다 — 없는 pid 를 물으면 `ps` 로 온다.
  it("PM-35 S3 명령줄을 읽는 ps 는 LC_ALL=en_US.UTF-8 하나만 받고, / 에서 뜬다", () => {
    vi.stubEnv("LANG", "ko_KR.UTF-8");
    vi.stubEnv("LC_ALL", "C");
    vi.stubEnv("LC_CTYPE", "C");
    const ps = fake("ps", { prints: "/x/프로필 --flag" });
    const onUnreadable = vi.fn();
    expect(readProcessCommand(2 ** 30, onUnreadable)).toBe("/x/프로필 --flag");
    expect(ps.names()).toEqual(["LC_ALL"]);
    expect(ps.env()["LC_ALL"]).toBe("en_US.UTF-8");
    expect(ps.cwd()).toBe("/");
    expect(onUnreadable).not.toHaveBeenCalled();
  });

  it("T-2335 ps 가 실패하면 이유를 알려 준다 — 남은 Chrome 판정의 배선도 같다", () => {
    fake("ps", { exit: 1 });
    for (const read of [readProcessCommand, nodeProcessCheck.command]) {
      const onUnreadable = vi.fn();
      expect(read(2 ** 30, onUnreadable)).toBeUndefined();
      expect(onUnreadable).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Command failed"));
    }
    expect(readProcessCommand(2 ** 30)).toBeUndefined();
  });

  it("PM-35 S4 프로세스 표를 읽는 ps 는 아무 변수도 받지 않고, / 에서 뜬다", async () => {
    const group = await startGroup();
    const ps = fake("ps");
    await endProcessTree({ pid: group.root, ended: false }, { tableTimeoutMs: 20_000 });
    expect(ps.done()).toBe(true);
    expect(ps.names()).toEqual([]);
    expect(ps.cwd()).toBe("/");
    expect(await isGone(group.root)).toBe(true);
  });

  it("PM-35 S5 defaults 는 아무 변수도 받지 않고, / 에서 뜬다", async () => {
    const defaults = fake("defaults", { prints: "ko_KR" });
    expect(await readOsLocaleTag({ env: {}, platform: "darwin" })).toBe("ko_KR");
    expect(defaults.names()).toEqual([]);
    expect(defaults.cwd()).toBe("/");
  });

  it("PM-35 S6·F1 mkfifo 는 PATH 만 받고 / 에서 뜨며, 상대 폴더를 줘도 FIFO 경로는 절대 경로다", () => {
    const mkfifo = fake("mkfifo", { exit: 1 });
    const dir = path.join(root, "fifos");
    fs.mkdirSync(dir);
    for (const given of [dir, path.relative(process.cwd(), dir)]) {
      expect(() => makeKernelPipe(mkfifo.file, given, "stdout")).toThrow(KernelPipeError);
      expect(mkfifo.names()).toEqual(["PATH"]);
      expect(mkfifo.env()["PATH"]).toBe(process.env["PATH"]);
      expect(mkfifo.cwd()).toBe("/");
      expect(mkfifo.args().at(-1)).toBe(path.join(dir, "stdout.fifo"));
    }
  });

  it("PM-35 S7 bwrap 시험은 PATH 만 받고, / 에서 뜬다", () => {
    const bwrap = fake("bwrap");
    expect(probeBwrap(bwrap.file)).toEqual({ ok: true });
    expect(bwrap.names()).toEqual(["PATH"]);
    expect(bwrap.env()["PATH"]).toBe(process.env["PATH"]);
    expect(bwrap.cwd()).toBe("/");
  });

  // 진짜 launchctl·systemctl 이 뜨지 않게, 아래 S8~S10 의 PATH 에는 가짜가 있는 폴더만 둔다.
  it.each(["launchctl", "systemctl"])("PM-35 S8 %s 은 사용자 systemd 에 닿는 두 변수만 받고, / 에서 뜬다", async (name) => {
    const tool = fake(name);
    vi.stubEnv("PATH", bin);
    vi.stubEnv("LANG", "ko_KR.UTF-8");
    vi.stubEnv("LC_ALL", "ko_KR.UTF-8");
    for (const secret of SPONGE_SECRET_ENV_NAMES) vi.stubEnv(secret, "fake-sentinel");
    vi.stubEnv("XDG_RUNTIME_DIR", "/run/user/4242");
    vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/user/4242/bus");
    expect((await defaultRunCommand(name, ["--user", "is-active", "x y"])).code).toBe(0);
    expect(tool.names()).toEqual(["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"]);
    expect(tool.env()).toMatchObject({ XDG_RUNTIME_DIR: "/run/user/4242", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/4242/bus" });
    expect(tool.cwd()).toBe("/");
    expect(tool.args()).toEqual(["--user", "is-active", "x y"]);

    vi.stubEnv("XDG_RUNTIME_DIR", undefined);
    vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", undefined);
    await defaultRunCommand(name, []);
    expect(tool.names()).toEqual([]);
  });

  it("PM-35 S9 서비스 관리 명령은 PATH 의 상대 항목에서 찾지 않는다", async () => {
    const planted = path.join(root, "planted");
    const marker = path.join(root, "planted.ran");
    fs.mkdirSync(planted);
    fs.writeFileSync(path.join(planted, "launchctl"), `#!/bin/sh\n: > '${marker}'\n`, { mode: 0o755 });
    const launchctl = fake("launchctl");
    vi.stubEnv("PATH", `${path.relative(process.cwd(), planted)}:${bin}`);
    await defaultRunCommand("launchctl", ["print"]);
    expect(launchctl.done()).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("PM-35 S10 서비스 관리 명령의 종료 코드와 출력을 그대로 돌려준다", async () => {
    fake("systemctl", { prints: "inactive", complains: "no such unit", exit: 5 });
    vi.stubEnv("PATH", bin);
    expect(await defaultRunCommand("systemctl", ["--user", "is-active"])).toEqual({ code: 5, stdout: "inactive\n", stderr: "no such unit\n" });
  });

  it("PM-35 S11 홈이 상대 경로여도 launchctl 에 주는 정의 파일은 절대 경로다", async () => {
    const homeDir = path.relative(process.cwd(), root);
    const plist = path.join(root, "Library/LaunchAgents/com.sponge.gateway.plist");
    expect(launchdPlistPath(homeDir)).toBe(plist);
    const calls: (readonly string[])[] = [];
    const installed = await installDaemon(
      {
        platform: "darwin",
        homeDir,
        uid: 4242,
        runCommand: (_cmd, args) => {
          calls.push(args);
          return Promise.resolve({ code: args[0] === "print" ? 113 : 0, stdout: "", stderr: "" });
        },
      },
      { label: "com.sponge.gateway", nodePath: "/n/node", entryPath: "/s/sponge.js", workingDir: root, env: {}, logPath: path.join(root, "daemon.log") },
    );
    expect(installed.ok).toBe(true);
    expect(calls.at(-1)).toEqual(["bootstrap", "gui/4242", plist]);
    expect(fs.existsSync(plist)).toBe(true);
  });

  // 읽기만 한다: 없는 라벨을 묻는다. 등록·해제는 실제 launchd 로 시험하지 않는다.
  it.skipIf(process.platform !== "darwin")("P3 실제 launchctl 이 그 환경에서 launchd 에 닿는다", async () => {
    vi.stubEnv("PATH", "/bin");
    const answer = await defaultRunCommand("launchctl", ["print", "system/com.sponge.test-no-such-label"]);
    expect(answer.code).toBe(113);
    expect(answer.stderr).toContain("Could not find service");
  });

  it.skipIf(process.platform !== "darwin")("P1 실제 ps 가 한글 경로를 그대로 준다 — 남은 Chrome 을 프로필 경로로 알아본다", async () => {
    vi.stubEnv("LANG", "ko_KR.UTF-8");
    vi.stubEnv("LC_ALL", undefined);
    vi.stubEnv("LC_CTYPE", undefined);
    const profile = path.join(root, "프로필");
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", profile], { stdio: "ignore" });
    started.push(child.pid!);
    expect(await eventually(() => readProcessCommand(child.pid!)?.includes("setTimeout") === true, 20_000)).toBe(true);
    expect(readProcessCommand(child.pid!)).toContain(profile);
  });

  it("P2 실제 ps 로 그룹과 그 자식을 끝낸다", async () => {
    const group = await startGroup();
    await endProcessTree({ pid: group.root, ended: false }, { tableTimeoutMs: 20_000 });
    expect(await isGone(group.root)).toBe(true);
    expect(await isGone(group.child)).toBe(true);
  });
});
