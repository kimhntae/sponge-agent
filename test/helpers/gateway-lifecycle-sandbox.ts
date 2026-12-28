/**
 * 실제 진입점(`bin/sponge.js`)으로 실제 Gateway 를 띄우는 e2e 의 샌드박스·실행·판정 헬퍼.
 * `gateway-session-lifecycle`(왕복·정리 누수)과 `gateway-concurrent-start`(동시 기동 경쟁)가 같이 쓴다 — 명령 한도·그룹 끊기·
 * reaper 넘김 규칙은 한 지식이라 사본을 두지 않는다(한쪽만 고치면 누수가 다른 쪽에서 재발한다).
 *
 * 격리: 홈(서비스 정의가 홈에서 나와 상시 모드로 읽히지 않게)·데이터 폴더·빈 포트, 키·토큰·서비스 표지를 지운 env.
 * 키가 없어 provider 가 등록되지 않으므로 Gateway 는 모델·`claude` 를 부르지 않는다.
 *
 * 포트를 잡은 프로세스는 `lsof` 가 아니라 `status` RPC 응답의 pid 로 읽는다 — 포트에 답한 프로세스가 스스로 낸 값이고,
 * 외부 도구가 없는 CI 이미지에서도 같은 기대값을 본다. 이 조회는 probe 연결이라 끊겨도 Gateway 의 idle 판정을 부르지 않는다.
 */
import { afterEach, expect, vi } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { errorMessage } from "../../src/contracts/errors.js";
import { GATEWAY_LAUNCHED_UP_TIMEOUT_MS } from "../../src/core/gateway/ensure-policy.js";
import { GATEWAY_STOP_TIMEOUT_MS, queryGatewayStatus } from "../../src/entrypoints/sponge/commands/gateway.js";
import { CLEARED_ENV } from "./cleared-env.js";
import { canConnect, findFreePort } from "./gateway-boot.js";
import { startSandboxReaper, type SandboxReaper } from "./sandbox-reaper.js";
import { makeTempDir } from "./temp-dir.js";
import { resolveBin } from "./git-env.js";
import { openTerminal, type Terminal } from "../launchd/terminal.js";

const bin = path.resolve(import.meta.dirname, "../../bin/sponge.js");

/**
 * 명령 하나가 돌 수 있는 시간 — CLI 의 가장 긴 대기(이전 Gateway 종료 + 띄운 Gateway 응답 대기)에 여유를 더한다.
 * 이보다 일찍 끊으면 CLI 가 자기가 띄운 것을 거두는 경로가 돌지 않는다. T-1312 의 누수가 그것이었다 — 부하로 `start` 가
 * 40초 한도를 넘겨 래퍼만 죽었고, 고아가 된 CLI 가 `afterEach` 가 지나간 뒤 Gateway 를 띄웠다.
 */
export const COMMAND_TIMEOUT_MS = GATEWAY_STOP_TIMEOUT_MS + GATEWAY_LAUNCHED_UP_TIMEOUT_MS + 30_000;
/** `afterEach` 는 도는 명령을 먼저 기다리고, 그다음 reaper 를 기다린다. */
export const AFTER_EACH_TIMEOUT_MS = COMMAND_TIMEOUT_MS + 30_000;
/** 명령을 끊은 뒤 reaper 가 pid 파일을 더 지켜보는 시간 — 고아 CLI 가 늦게 띄운 Gateway 를 잡는다. */
export const REAPER_GRACE_MS = COMMAND_TIMEOUT_MS;
/** 래퍼가 끝난 뒤 그 그룹의 마지막 구성원이 사라지기를 기다리는 상한. */
const GROUP_EMPTY_TIMEOUT_MS = 30_000;
/** Slack for the checks that run inside a test body (pid checks, port checks) beyond the commands themselves. */
export const BODY_CHECK_MARGIN_MS = 30_000;

export interface Sandbox {
  readonly home: string;
  readonly dataDir: string;
  readonly port: number;
  readonly pidFile: string;
  readonly reaper: SandboxReaper;
  /** 아직 도는 명령 — 정리가 pid 파일을 읽기 전에 기다린다. */
  readonly running: Set<Promise<CommandResult>>;
  /** 연 터미널(`openSpongeTerminal`)을 닫는 일 — 정리가 pid 파일을 읽기 전에 부른다. */
  readonly terminals: Array<() => Promise<void>>;
  /** 끊긴 명령이 있다(한도 초과·`cutWhen`·끝나기 전에 닫은 터미널) — 그 CLI 는 자기가 띄운 것을 거두지 못했다. */
  cut: boolean;
}

export type CommandResult = { status: number; stdout: string; stderr: string; cut: boolean; pgid: number };

export interface SandboxOptions {
  readonly graceMs?: number;
  readonly ownerPid?: number;
  readonly pollMs?: number;
}

async function makeSandbox(options: SandboxOptions): Promise<Sandbox> {
  const home = makeTempDir("sponge-lifecycle-home-");
  const dataDir = makeTempDir("sponge-lifecycle-data-");
  const pidFile = path.join(dataDir, "run", "gateway.pid");
  const reaper = startSandboxReaper({
    pidFile,
    dirs: [home, dataDir],
    graceMs: options.graceMs ?? REAPER_GRACE_MS,
    ...(options.ownerPid !== undefined ? { ownerPid: options.ownerPid } : {}),
    ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
  });
  return { home, dataDir, port: await findFreePort(), pidFile, reaper, running: new Set(), terminals: [], cut: false };
}

/**
 * Registers, in the calling test file, an `afterEach` that cleans up the sandbox the last test made, and returns the way to make one.
 * Cleanup is registered here, at the call site, rather than when the module is imported, and the current sandbox lives in this closure
 * instead of module state.
 *
 * 단계가 중간에 실패해도 Gateway 를 남기지 않는다. 도는 명령을 먼저 기다린다 — `start` 가 아직 Gateway 를 기다리는
 * 동안 pid 파일을 읽은 것이 T-1312 의 누수였다. pid 파일에 적힌 프로세스를 끄고 폴더를 지우는 일은 reaper 가 한다.
 * 끊긴 명령이 있으면 유예 동안 지켜보게 넘기고(고아 Gateway 가 늦게 이름을 적을 수 있다), 워커가 여기 오기 전에
 * 죽으면 reaper 가 스스로 시작한다.
 */
export function useLifecycleSandbox(): {
  /** A fresh sandbox, cleaned up after the test unless `forget` is called first. */
  make(options?: SandboxOptions): Promise<Sandbox>;
  /** The test cleans up the current sandbox itself; the `afterEach` leaves it alone. */
  forget(): void;
} {
  let current: Sandbox | undefined;
  afterEach(async () => {
    const box = current;
    current = undefined;
    if (box) await cleanupSandbox(box);
  }, AFTER_EACH_TIMEOUT_MS);
  return {
    async make(options = {}) {
      current = await makeSandbox(options);
      return current;
    },
    forget() {
      current = undefined;
    },
  };
}

export async function cleanupSandbox(box: Sandbox): Promise<void> {
  try {
    await Promise.allSettled(box.terminals.map((close) => close()));
    await Promise.allSettled([...box.running]);
    if (box.cut) {
      box.reaper.handOff();
      return;
    }
    const report = await box.reaper.release();
    for (const pid of report.killed) expect(isAlive(pid), `pid ${String(pid)}`).toBe(false);
    expect(fs.existsSync(box.dataDir)).toBe(false);
  } finally {
    box.reaper.removeTrace();
  }
}

function childEnv(box: Sandbox, extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: box.home,
    LC_ALL: "ko_KR.UTF-8",
    SPONGE_DATA_DIR: box.dataDir,
    PORT: String(box.port),
    ...extra,
  };
  for (const name of CLEARED_ENV) delete env[name];
  return env;
}

export function sponge(box: Sandbox, ...args: string[]): Promise<CommandResult> {
  return spongeWith(box, {}, ...args);
}

export interface CommandOptions {
  readonly timeoutMs?: number;
  /** 명령이 도는 동안 그 명령의 프로세스 그룹 id 로 확인한다 — 참이 되면 한도 초과처럼 끊는다. */
  readonly cutWhen?: (pgid: number) => boolean;
  /** Variables laid over the sandbox env — e.g. a `PATH` that puts a fake `launchctl` first. */
  readonly env?: Readonly<Record<string, string>>;
  /** stdout·stderr 조각이 나오는 대로 — 명령이 끝나기 전에 실패를 설명할 때 쓴다. */
  readonly onOutput?: (chunk: string) => void;
  /** 끊는 신호를 보내기 직전, 그 명령의 프로세스 그룹 id 로 한 번 — 끊은 뒤에는 무엇이 돌고 있었는지 볼 수 없다. */
  readonly beforeCut?: (pgid: number) => void;
}

/**
 * 실제 진입점을 자기 프로세스 그룹으로 띄운다. 끊을 때(한도 초과·`cutWhen`)는 **그룹 전체** — bin 래퍼와 그것이 띄운
 * CLI — 에 신호를 보낸다. 래퍼 하나만 끄면 CLI 가 고아로 남는다(`bin/sponge.js` 는 신호를 넘기지 않는다). CLI 가 띄운
 * Gateway 는 detached 라 다른 그룹이고, 그것은 reaper 가 거둔다.
 * 일부러 비동기다 — spawnSync 는 워커의 이벤트 루프를 막아 vitest RPC 가 시간 초과된다.
 */
export function spongeWith(box: Sandbox, options: CommandOptions, ...args: string[]): Promise<CommandResult> {
  const result = new Promise<CommandResult>((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], { env: childEnv(box, options.env), detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const pgid = child.pid;
    if (pgid === undefined) {
      child.once("error", reject);
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf-8").on("data", (chunk: string) => {
      stdout += chunk;
      options.onOutput?.(chunk);
    });
    child.stderr.setEncoding("utf-8").on("data", (chunk: string) => {
      stderr += chunk;
      options.onOutput?.(chunk);
    });
    let cut = false;
    let killTimer: NodeJS.Timeout | undefined;
    const cutGroup = (): void => {
      if (cut) return;
      cut = true;
      box.cut = true;
      options.beforeCut?.(pgid);
      signalGroup(pgid, "SIGTERM");
      killTimer = setTimeout(() => signalGroup(pgid, "SIGKILL"), 5_000);
    };
    const timeout = setTimeout(cutGroup, options.timeoutMs ?? COMMAND_TIMEOUT_MS);
    const poll = options.cutWhen ? setInterval(() => options.cutWhen?.(pgid) && cutGroup(), 20) : undefined;
    child.once("error", reject);
    child.once("close", (code) => {
      clearTimeout(timeout);
      clearInterval(poll);
      // The wrapper exiting does not empty its group: wait until no member is left.
      void vi
        .waitFor(() => expect(groupAlive(pgid)).toBe(false), { timeout: GROUP_EMPTY_TIMEOUT_MS, interval: 50 })
        .then(() => resolve({ status: code ?? -1, stdout, stderr, cut, pgid }), reject)
        .finally(() => clearTimeout(killTimer));
    });
  });
  box.running.add(result);
  void result.then(
    () => box.running.delete(result),
    () => box.running.delete(result),
  );
  return result;
}

/**
 * 같은 격리로 명령 하나를 진짜 터미널(tmux)에서 돌린다 — 화면을 읽고 키를 누른다. 정리가 터미널을 닫는다. 끝나기 전에 닫힌 터미널의
 * CLI 는 끊긴 명령과 같다: 띄우던 Gateway 를 거두지 못했을 수 있어 reaper 가 유예 동안 지켜본다.
 */
export async function openSpongeTerminal(box: Sandbox, env: Readonly<Record<string, string>>, ...args: string[]): Promise<Terminal> {
  // 경로가 줄을 넘기지 않는 폭 — 임시 폴더 이름은 길다.
  const terminal = await openTerminal({ command: [process.execPath, bin, ...args], env: childEnv(box, env), columns: 220 });
  let ended = false;
  box.terminals.push(async () => {
    if (!ended) box.cut = true;
    await terminal.close();
  });
  return {
    ...terminal,
    async exit(limitMs) {
      const code = await terminal.exit(limitMs);
      ended = true;
      return code;
    },
  };
}

function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch (error) {
    // The group already emptied.
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

export function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * 그룹 `pgid` 의 구성원이 낳은 자식 중 자기 프로세스 그룹(pgid = 자기 pid)을 가진 것이 있다 — CLI 가 detached 로 띄운
 * Gateway 가 따로 섰다는 뜻이다. 그 뒤로는 `pgid` 에 보낸 신호가 그것에 닿지 않는다. boot log 는 spawn 전에 열리므로
 * 이 사실의 대용이 되지 못한다(T-1457). pid·그룹으로만 찾는다(이름 패턴 아님) — 다른 워커의 Gateway 를 세지 않는다.
 */
export function detachedChildOf(pgid: number): boolean {
  const rows = execFileSync(resolveBin("ps"), ["-A", "-o", "pid=,ppid=,pgid="], { encoding: "utf-8" })
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number));
  const members = new Set(rows.filter(([, , group]) => group === pgid).map(([pid]) => pid));
  return rows.some(([pid, ppid, group]) => group === pid && group !== pgid && members.has(ppid!));
}

/** Linux only: a finished child nobody reaped (PID 1 that does not wait, as in some containers) is a zombie, i.e. dead. */
function isZombie(pid: number): boolean {
  if (process.platform !== "linux") return false;
  try {
    const stat = fs.readFileSync(`/proc/${String(pid)}/stat`, "utf-8");
    // Format: "pid (comm) S ..." — comm may contain spaces/parens, so take the state after the last ")".
    return stat.slice(stat.lastIndexOf(")") + 1).trim().startsWith("Z");
  } catch {
    return false;
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
  return !isZombie(pid);
}

export function readPid(box: Sandbox): number | undefined {
  if (!fs.existsSync(box.pidFile)) return undefined;
  const pid = Number.parseInt(fs.readFileSync(box.pidFile, "utf-8").trim(), 10);
  return Number.isFinite(pid) && pid > 0 ? pid : undefined;
}

/** The pid of the process answering on the port, as reported by its own `status` RPC. */
async function responderPid(box: Sandbox): Promise<number | undefined> {
  const query = await queryGatewayStatus(`ws://localhost:${String(box.port)}`);
  return query.kind === "ok" ? query.status.pid : undefined;
}

/** The pid file and the port responder name the same live process. */
export async function expectServing(box: Sandbox): Promise<number> {
  const pid = readPid(box);
  expect(pid, "pid 파일").toBeDefined();
  expect(isAlive(pid!)).toBe(true);
  expect(await responderPid(box)).toBe(pid);
  return pid!;
}

export function bootLogTail(box: Sandbox): string {
  const log = path.join(box.dataDir, "logs", "gateway-boot.log");
  return fs.existsSync(log) ? fs.readFileSync(log, "utf-8").split("\n").slice(-20).join("\n") : "(boot log 없음)";
}

/** 그룹 `pgid` 의 프로세스를 한 줄씩(pid·부모·상태·CPU·돈 시간·명령). 못 읽으면 그 이유 한 줄 — 던지지 않는다. */
export function groupProcesses(pgid: number): string {
  try {
    const [head = "", ...rows] = execFileSync(resolveBin("ps"), ["-A", "-o", "pid,ppid,pgid,stat,pcpu,etime,time,args"], { encoding: "utf-8", maxBuffer: 16 * 1024 * 1024 }).split("\n");
    const members = rows.filter((row) => Number(row.trim().split(/\s+/)[2]) === pgid);
    return members.length === 0 ? `(그룹 ${String(pgid)} 에 남은 프로세스 없음)` : [head, ...members].join("\n");
  } catch (error) {
    return `(프로세스 표를 읽지 못함: ${errorMessage(error)})`;
  }
}

/** 파일의 끝 줄들. 없거나 못 읽으면 그렇게 적는다. */
function tailOf(file: string): string {
  try {
    if (!fs.existsSync(file)) return "(없음)";
    return fs.readFileSync(file, "utf-8").trimEnd().split("\n").slice(-30).join("\n") || "(비어 있음)";
  } catch (error) {
    return `(읽지 못함: ${errorMessage(error)})`;
  }
}

/**
 * Gateway 가 뜨는 것을 못 봤을 때 무엇이 어디까지 갔는지 — 느린 것(프로세스가 돌며 CPU 를 쓴다)과 걸린 것(로그가 한 자리에서
 * 멈췄다)과 이미 끝난 것을 가를 재료 (T-2342). 원래 실패를 가리지 않도록 스스로는 던지지 않는다.
 */
export async function describeGatewayFailure(box: Sandbox, seen: { readonly output: string; readonly processes?: string }): Promise<string> {
  const { gatewayBootLogFile, gatewayLogFile } = dataLayout(box.dataDir);
  const answers = await canConnect(box.port).then(String, (error: unknown) => `확인 못 함: ${errorMessage(error)}`);
  return [
    `── 시각 ${new Date().toISOString()} · 1분 부하 ${os.loadavg()[0]!.toFixed(2)} (코어 ${String(os.cpus().length)})`,
    `── pid 파일: ${tailOf(box.pidFile)} · 포트 ${String(box.port)} 연결: ${answers}`,
    `── 끊기 직전 프로세스\n${seen.processes ?? "(찍지 못함 — 명령을 끊지 않았다)"}`,
    `── 명령 출력\n${seen.output.trimEnd() || "(없음)"}`,
    `── gateway-boot.log\n${tailOf(gatewayBootLogFile)}`,
    `── gateway.log\n${tailOf(gatewayLogFile)}`,
  ].join("\n");
}

/** Gateway(pid 파일 pid) — 끝난 뒤 없어야 하는 프로세스. */
export function gatewayPid(box: Sandbox): number {
  const gateway = readPid(box);
  expect(gateway, "pid 파일").toBeDefined();
  return gateway!;
}

export function expectGatewayGone(gateway: number): void {
  expect(isAlive(gateway), `Gateway ${String(gateway)}`).toBe(false);
}
