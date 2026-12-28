/**
 * 실제 launchd 로 실제 sponge 를 돌리는 시험의 실행·관찰 도우미.
 *
 * 이 모듈을 읽는 순간 막음(`disposable-runner.ts`)이 선다 — 어느 vitest 설정으로 부르든 launchctl·sponge 를 부르기 전에 멈춘다.
 * 홈은 바꾸지 않는다: launchd 는 실제 홈의 `~/Library/LaunchAgents` 로 서비스를 올린다. 격리되는 것은 데이터 폴더와 포트다.
 */
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { LAUNCHD_LABEL } from "../../src/core/daemon/service-definition.js";
import { launchdPlistPath } from "../../src/platform/daemon/service-manager.js";
import { gatewayOneShotRequest } from "../../src/adapters/channels/cli/gateway-rpc.js";
import { CLEARED_ENV } from "../helpers/cleared-env.js";
import { BIN } from "../helpers/git-env.js";
import { assertDisposableRunner } from "./disposable-runner.js";
import { openTerminal, type Terminal } from "./terminal.js";

assertDisposableRunner();

export const REPO = path.resolve(import.meta.dirname, "../..");
const SPONGE_BIN = path.join(REPO, "bin/sponge.js");
/** 가장 긴 명령은 launchd 의 60초 간격을 기다린 뒤 부팅까지 보는 start·restart 다. */
const COMMAND_TIMEOUT_MS = 120_000;
const DOMAIN = `gui/${String(os.userInfo().uid)}`;
const TARGET = `${DOMAIN}/${LAUNCHD_LABEL}`;
export const PLIST = launchdPlistPath(os.homedir());
export const PORT = 3917;

export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  /** stdout + stderr — 문구가 어느 쪽으로 나가는지는 기대값이 아니다. */
  readonly text: string;
}

function run(file: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { cwd: REPO, env, encoding: "utf-8", timeout: COMMAND_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error === null ? 0 : error.code;
      // 종료 코드가 없는 실패(실행 못 함·시간 초과로 끊김)는 결과가 아니다.
      if (typeof code !== "number") reject(error as Error);
      else resolve({ code, stdout, stderr, text: stdout + stderr });
    });
  });
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** `read` 가 값을 낼 때까지 묻는다. 한도를 넘기면 무엇을 기다렸는지 말하고 던진다. */
export async function until<T>(what: string, limitMs: number, read: () => Promise<T | undefined> | T | undefined): Promise<T> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(`${String(limitMs / 1000)}초 안에 되지 않았다: ${what}`);
    await sleep(500);
  }
}

// ── launchd ────────────────────────────────────────────────────────────────

export interface ServiceView {
  readonly state: string | undefined;
  readonly pid: number | undefined;
  readonly runs: number | undefined;
  readonly lastExitCode: string | undefined;
  /** `launchctl print` 의 글 전체 — 환경 변수 줄(`PORT => 3917`)을 여기서 본다. */
  readonly raw: string;
}

/** launchd 가 아는 서비스. 올라와 있지 않으면 undefined. */
export async function service(): Promise<ServiceView | undefined> {
  const printed = await run("/bin/launchctl", ["print", TARGET]);
  if (printed.code !== 0) return undefined;
  const field = (name: string): string | undefined => new RegExp(`^\\t${name} = (.+)$`, "m").exec(printed.stdout)?.[1]?.trim();
  const count = (name: string): number | undefined => {
    const value = field(name);
    return value === undefined ? undefined : Number.parseInt(value, 10);
  };
  return { state: field("state"), pid: count("pid"), runs: count("runs"), lastExitCode: field("last exit code"), raw: printed.stdout };
}

export const bootout = (): Promise<CommandResult> => run("/bin/launchctl", ["bootout", TARGET]);
export const bootstrap = (): Promise<CommandResult> => run("/bin/launchctl", ["bootstrap", DOMAIN, PLIST]);

/** `launchctl list` 에서 이 라벨의 줄 수. */
export async function labelCount(): Promise<number> {
  const listed = await run("/bin/launchctl", ["list"]);
  return listed.stdout.split("\n").filter((line) => line.split("\t").at(-1) === LAUNCHD_LABEL).length;
}

export const plistInstalled = (): boolean => fs.existsSync(PLIST);
export const plistHash = (): string => crypto.createHash("sha256").update(fs.readFileSync(PLIST)).digest("hex");
export const launchAgents = (): string[] => (fs.existsSync(path.dirname(PLIST)) ? fs.readdirSync(path.dirname(PLIST)).sort() : []);

// ── 프로세스와 포트 ────────────────────────────────────────────────────────

const pids = (text: string): number[] => text.split("\n").filter(Boolean).map(Number);

/** 그 포트에서 듣는 프로세스들. */
export async function listeners(port: number): Promise<number[]> {
  return pids((await run("/usr/sbin/lsof", ["-nP", "-t", `-iTCP:${String(port)}`, "-sTCP:LISTEN"])).stdout);
}

/** 이 기계의 Gateway 프로세스 전부. 러너에는 다른 sponge 가 없으므로 이름으로 센다. */
export async function gatewayProcesses(): Promise<number[]> {
  return pids((await run("/usr/bin/pgrep", ["-f", "entrypoints/gateway"])).stdout);
}

/**
 * 도는 서비스의 두 프로세스: launchd 가 띄운 주 프로세스(`bin/sponge.js gateway run`)와 그 자식 Gateway(T-2304). launchd 의 `pid` 는
 * 앞의 것이고, 포트·pid 파일·`status` 의 pid 는 뒤의 것이다. 둘 다 있지 않으면 undefined.
 */
export async function serviceProcesses(): Promise<{ readonly main: number; readonly gateway: number } | undefined> {
  const view = await service();
  if (view?.state !== "running" || view.pid === undefined) return undefined;
  const children = pids((await run("/usr/bin/pgrep", ["-P", String(view.pid), "-f", "entrypoints/gateway"])).stdout);
  return children.length === 1 ? { main: view.pid, gateway: children[0]! } : undefined;
}

/** 도는 서비스의 Gateway pid. 주 프로세스가 막 떠서 아직 Gateway 를 낳지 않았으면 기다린다. */
export async function serviceGateway(): Promise<number> {
  return (await until("서비스의 주 프로세스가 Gateway 를 띄웠다", 10_000, serviceProcesses)).gateway;
}

export async function parentOf(pid: number): Promise<number> {
  return Number((await run("/bin/ps", ["-o", "ppid=", "-p", String(pid)])).stdout.trim());
}

/** 그 프로세스가 실제로 받은 환경 변수 하나. */
export async function processEnvOf(pid: number, name: string): Promise<string | undefined> {
  const listed = (await run("/bin/ps", ["eww", "-o", "command=", "-p", String(pid)])).stdout;
  return new RegExp(`(?:^|\\s)${name}=(\\S*)`).exec(listed)?.[1];
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

// ── 체크아웃 ───────────────────────────────────────────────────────────────

/** 이 체크아웃의 git. 작성자·훅은 이 명령에만 준다 — 저장소 설정을 바꾸지 않는다. */
export async function git(...args: string[]): Promise<string> {
  const done = await run(BIN.git, ["-c", "user.name=launchd-run", "-c", "user.email=launchd-run@example.com", "-c", "core.hooksPath=/dev/null", ...args]);
  if (done.code !== 0) throw new Error(`git ${args.join(" ")}: ${done.text}`);
  return done.stdout.trim();
}

// ── sponge ─────────────────────────────────────────────────────────────────

export interface Box {
  readonly dataDir: string;
  readonly configFile: string;
  readonly daemonLog: string;
  readonly gatewayLog: string;
  /** pid 파일의 pid. 없으면 undefined. */
  pidFile(): number | undefined;
  /** 실제 진입점으로 명령 하나. `env` 는 격리 환경 위에 덮는다. */
  sponge(args: readonly string[], env?: Readonly<Record<string, string>>): Promise<CommandResult>;
  /** 같은 명령을 진짜 터미널에서 — 화면을 읽고 키를 누른다. `cleanUp` 이 닫는다. */
  terminal(args: readonly string[], env?: Readonly<Record<string, string>>): Promise<Terminal>;
  /** 연 터미널들, 연 순서로. */
  readonly terminals: readonly Terminal[];
}

/** 켜지는 provider 도 Telegram 도 없는 설정 — 모델을 부르지 않고 자격증명이 필요 없다. */
export const CONFIG = `${JSON.stringify({ version: 1, providers: { anthropic: { enabled: false } }, channels: { cli: { enabled: true } } }, null, 2)}\n`;

/** `sponge chat` 이 위자드 없이 뜨는 설정. claudecode 는 키도 네트워크도 쓰지 않는다 — 글을 보내지 않는 한 `claude` 를 부르지 않는다. */
export const CHAT_CONFIG = `${JSON.stringify({ version: 1, language: "ko", providers: { claudecode: { enabled: true } }, defaultModel: "cc-haiku", channels: { cli: { enabled: true } } }, null, 2)}\n`;

/** 경로가 줄을 넘기지 않는 폭 — 러너의 임시 폴더 이름은 길다. */
const COLUMNS = 200;

export function makeBox(config = CONFIG): Box {
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sponge-launchd-")));
  const layout = dataLayout(dataDir);
  fs.mkdirSync(path.dirname(layout.configFile), { recursive: true });
  fs.writeFileSync(layout.configFile, config);
  const terminals: Terminal[] = [];
  const childEnv = (env: Readonly<Record<string, string>>): NodeJS.ProcessEnv => {
    const base: NodeJS.ProcessEnv = { ...process.env };
    for (const name of CLEARED_ENV) delete base[name];
    return { ...base, LC_ALL: "ko_KR.UTF-8", SPONGE_DATA_DIR: dataDir, PORT: String(PORT), ...env };
  };
  return {
    dataDir,
    configFile: layout.configFile,
    daemonLog: layout.daemonLogFile,
    gatewayLog: layout.gatewayLogFile,
    pidFile() {
      const file = layout.gatewayPidFile;
      return fs.existsSync(file) ? Number.parseInt(fs.readFileSync(file, "utf-8"), 10) : undefined;
    },
    sponge: (args, env = {}) => run(process.execPath, [SPONGE_BIN, ...args], childEnv(env)),
    terminals,
    async terminal(args, env = {}) {
      const terminal = await openTerminal({ command: [process.execPath, SPONGE_BIN, ...args], env: childEnv(env), columns: COLUMNS });
      terminals.push(terminal);
      return terminal;
    },
  };
}

/** 응답하는 Gateway 가 말하는 자기 빌드 식별. */
export async function reportedBuild(): Promise<unknown> {
  return (await gatewayOneShotRequest(`ws://127.0.0.1:${String(PORT)}`, "status", {}, { probe: true }))["build"];
}

/** 색 깊이별 글을 터미널이 그린 모양(색 포함) — 화면에 나온 그림과 견줄 정답이다. */
export async function drawn(rows: (depth: number) => readonly string[]): Promise<string[]> {
  const texts = Object.fromEntries([8, 24].map((depth) => [depth, rows(depth).join("\n")]));
  const script = `process.stdout.write(${JSON.stringify(texts)}[process.stdout.getColorDepth()] + "\\n")`;
  const terminal = await openTerminal({ command: [process.execPath, "-e", script], env: process.env, columns: COLUMNS });
  try {
    await terminal.exit();
    return (await terminal.transcript({ colors: true })).split("\n").slice(0, rows(8).length);
  } finally {
    await terminal.close();
  }
}

export const readLog = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "");

/** 실패한 시험의 단서 — 러너는 사라지므로 로그에 남기지 않으면 다시 볼 수 없다. */
export async function diagnostics(box: Box): Promise<string> {
  const view = await service();
  const tail = (file: string): string => readLog(file).split("\n").slice(-30).join("\n");
  const screens: string[] = [];
  for (const [index, terminal] of box.terminals.entries()) {
    const text = await terminal.transcript().catch((error: unknown) => `(읽지 못함: ${String(error)})`);
    screens.push(`화면 ${String(index + 1)}:\n${text.trimEnd().split("\n").slice(-60).join("\n")}`);
  }
  return [...screens, `launchctl print:\n${view?.raw ?? "(올라와 있지 않음)"}`, `daemon.log:\n${tail(box.daemonLog)}`, `gateway.log:\n${tail(box.gatewayLog)}`].join("\n\n");
}

/** 서비스·프로세스·데이터 폴더를 치운다. 다음 시험이 앞 시험의 상태에서 시작하지 않게 한다. */
export async function cleanUp(box: Box): Promise<void> {
  for (const terminal of box.terminals) await terminal.close();
  const removed = await box.sponge(["gateway", "uninstall", "--force"]);
  for (const pid of await gatewayProcesses()) process.kill(pid, "SIGKILL");
  fs.rmSync(box.dataDir, { recursive: true, force: true });
  if (removed.code !== 0 || (await service()) !== undefined || plistInstalled()) throw new Error(`서비스를 치우지 못했다: ${removed.text}`);
}
