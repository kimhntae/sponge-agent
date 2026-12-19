/**
 * TC-DAEMON-32·33 을 옮긴 테스트(T-1513) — `sponge setup` 의 실행 방식 적용을 **실제 자식 프로세스와 실제 소켓**에 대고 돌린다.
 *
 * deps 는 `sponge gateway`·`sponge setup` 이 쓰는 `createRealGatewayDeps` 그대로다 — pid 파일 읽기와 명령줄 식별(ps·/proc),
 * SIGTERM, 포트 확인, `status` RPC 가 실제로 돈다. 바꿔 끼우는 것은 넷뿐이다:
 * - `manager` — 실제 것은 이 기계의 launchd/systemd 를 읽어 기계마다 결과가 갈린다. 여기서는 "서비스 미등록".
 * - `spawnDetached` — 새 Gateway 를 실제로 띄우지 않는다(띄우면 먹통 리스너와 포트를 다투는 경합이 생긴다).
 * - `waitUntilStopped`·`now`·`sleep` 의 시계 — 15초·12초 마감을 실제로 기다리지 않는다. 프로세스 확인 자체는 실제다.
 *
 * 화면 문구·종료 코드 1·저장 뒤 적용 순서는 `setup-screens`·`setup-command`·`setup-confirm` 테스트가 본다.
 */
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyRunMode, probeSetupEnvironment } from "../../../../src/entrypoints/sponge/commands/setup-gateway.js";
import { createRealGatewayDeps, type GatewayCommandDeps, type GatewayCommandManager } from "../../../../src/entrypoints/sponge/commands/gateway.js";
import { waitForProcessExit } from "../../../../src/entrypoints/sponge/commands/gateway-process.js";
import { getDefaultConfigPath, getDefaultGatewayPidPath } from "../../../../src/platform/config/default-paths.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";

const CASE_TIMEOUT = 10_000;

const children: ChildProcess[] = [];
const servers: net.Server[] = [];
const sockets: net.Socket[] = [];
let root: string;
let port: number;

beforeEach(async () => {
  root = makeTempDir("sponge-setup-real-");
  port = await freePort();
  vi.stubEnv("SPONGE_DATA_DIR", path.join(root, "data"));
  vi.stubEnv("PORT", String(port));
});

afterEach(async () => {
  const pids = children.splice(0).map((child) => {
    child.kill("SIGKILL");
    return child.pid!;
  });
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  // P-4: nothing this file started outlives the case.
  for (const pid of pids) await vi.waitFor(() => expect(alive(pid)).toBe(false));
  expect(await portOpen(port)).toBe(false);
  vi.unstubAllEnvs();
  cleanupDir(root);
});

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port: free } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return free;
}

function portOpen(target: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(target, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

/**
 * Starts a child whose command line does (`asGateway`) or does not carry the Gateway entry marker, and writes its pid
 * to the pid file. `ignoreSigterm` makes it the Gateway that will not go down. Resolves once its signal handler is set.
 */
async function startStub(options: { asGateway: boolean; ignoreSigterm: boolean }): Promise<number> {
  const dir = options.asGateway ? path.join(root, "stub", "entrypoints", "gateway") : path.join(root, "stub", "other");
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(dir, options.asGateway ? "index.mjs" : "worker.mjs");
  fs.writeFileSync(
    script,
    [
      options.ignoreSigterm ? "process.on('SIGTERM', () => {});" : "",
      "setInterval(() => {}, 1000);",
      "process.stdout.write('ready\\n');",
    ].join("\n"),
  );
  const child = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "ignore"] });
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("ready")) resolve();
    });
    child.once("exit", (code) => reject(new Error(`stub exited early (${String(code)})`)));
  });
  fs.mkdirSync(path.dirname(getDefaultGatewayPidPath()), { recursive: true });
  fs.writeFileSync(getDefaultGatewayPidPath(), String(child.pid));
  return child.pid!;
}

/** A real TCP listener that accepts and never says a word. */
async function startMuteListener(): Promise<void> {
  const server = net.createServer((socket) => void sockets.push(socket));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
}

/** Clock that jumps `stepMs` on every read, so a deadline passes after a few checks without waiting. */
function steppingClock(stepMs: number) {
  let t = 0;
  return { now: () => (t += stepMs), sleep: async () => {} };
}

/** Like `steppingClock`, but each sleep also waits `realMs` of real time. */
function slowSteppingClock(stepMs: number, realMs: number) {
  let t = 0;
  return { now: () => (t += stepMs), sleep: () => new Promise<void>((resolve) => setTimeout(resolve, realMs)) };
}

const notInstalled: GatewayCommandManager = {
  install: async () => ({ ok: false, error: "not used in this test" }),
  uninstall: async () => ({ ok: false, error: "not used in this test" }),
  status: async () => ({ ok: true, value: { status: "ok", installed: false, running: false, definitionPath: "/none" } }),
  start: async () => ({ ok: false, error: "not used in this test" }),
  availability: async () => ({ available: true }),
  definitionFreshness: () => "current",
};

/** The real deps with only the four seams above replaced. */
function realDeps(): { deps: GatewayCommandDeps; spawnDetached: ReturnType<typeof vi.fn> } {
  const real = createRealGatewayDeps("ko");
  const clock = steppingClock(10_000);
  const spawnDetached = vi.fn(() => undefined);
  const deps: GatewayCommandDeps = {
    ...real,
    manager: notInstalled,
    spawnDetached,
    // Each check really sleeps a little so a process that does exit is seen gone; the deadline still passes in about 0.6 s.
    waitUntilStopped: (pid, timeoutMs) => waitForProcessExit(pid, timeoutMs, slowSteppingClock(1_000, 50)),
    now: clock.now,
    sleep: clock.sleep,
    stdout: () => {},
    stderr: () => {},
  };
  return { deps, spawnDetached };
}

function writeSavedConfig(): string {
  const configPath = getDefaultConfigPath();
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify({ version: 1, defaultModel: "cc-haiku-changed" }));
  return fs.readFileSync(configPath, "utf8");
}

describe("TC-DAEMON-32·33 실행 방식 적용 — 실제 자식 프로세스와 실제 소켓 (T-1513)", () => {
  it("P-1 TC-DAEMON-32 SIGTERM 을 무시하는 Gateway 가 pid 파일에 있으면 재시작은 failure.kind \"stop\" 으로 끝나고, 그 프로세스는 살아 있고, 새 Gateway 는 띄우지 않으며, 저장된 설정은 그대로다", { timeout: CASE_TIMEOUT }, async () => {
    const savedConfig = writeSavedConfig();
    const stub = await startStub({ asGateway: true, ignoreSigterm: true });
    const { deps, spawnDetached } = realDeps();

    // The real identification reads the stub as a running Gateway — otherwise the case does not hold.
    expect(await probeSetupEnvironment(deps)).toMatchObject({ gatewayRunning: true, installed: false });
    const outcome = await applyRunMode(deps, { mode: "session", restart: "restart" });

    expect(outcome.failure?.kind).toBe("stop");
    expect(outcome.gateway.state).toBe("failed");
    expect(outcome.gateway).not.toMatchObject({ state: "verified" });
    expect(outcome).not.toHaveProperty("dashboardUrl");
    expect(alive(stub)).toBe(true);
    expect(spawnDetached).not.toHaveBeenCalled();
    expect(fs.readFileSync(getDefaultConfigPath(), "utf8")).toBe(savedConfig);
  });

  it("P-2 TC-DAEMON-33 옛 Gateway 가 내려간 뒤 포트를 먹통 리스너가 쥐면 열린 포트만으로는 확인되지 않는다 — no-response 실패이고 대시보드 주소가 없다", { timeout: CASE_TIMEOUT }, async () => {
    const savedConfig = writeSavedConfig();
    const old = await startStub({ asGateway: true, ignoreSigterm: false });
    await startMuteListener();
    const { deps, spawnDetached } = realDeps();

    const outcome = await applyRunMode(deps, { mode: "session", restart: "restart" });

    expect(alive(old)).toBe(false);
    expect(spawnDetached).toHaveBeenCalledTimes(1);
    expect(await portOpen(port)).toBe(true);
    expect(outcome.failure?.kind).toBe("no-response");
    expect(outcome.failure?.detail).toContain("15");
    expect(outcome.gateway.state).toBe("failed");
    expect(outcome).not.toHaveProperty("dashboardUrl");
    expect(fs.readFileSync(getDefaultConfigPath(), "utf8")).toBe(savedConfig);
  });

  it("P-3 deps 의 pid 파일·로그·설정 경로는 이 테스트의 임시 데이터 폴더 아래다", () => {
    const { deps } = realDeps();
    const dataDir = path.join(root, "data");
    expect(getDefaultGatewayPidPath().startsWith(dataDir + path.sep)).toBe(true);
    expect(getDefaultConfigPath().startsWith(dataDir + path.sep)).toBe(true);
    expect(deps.gatewayLogPath.startsWith(dataDir + path.sep)).toBe(true);
    expect(deps.bootLogPath.startsWith(dataDir + path.sep)).toBe(true);
  });

  it("P-5 명령줄에 Gateway 표식이 없는 프로세스를 pid 파일이 가리키면 낡은 파일로 지우고 그 프로세스에는 신호를 보내지 않는다", { timeout: CASE_TIMEOUT }, async () => {
    const other = await startStub({ asGateway: false, ignoreSigterm: false });
    const { deps } = realDeps();

    expect(await probeSetupEnvironment(deps)).toMatchObject({ gatewayRunning: false });
    expect(fs.existsSync(getDefaultGatewayPidPath())).toBe(false);
    // Point the pid file at it again: the stop path identifies on its own, not on the probe's cleanup.
    fs.writeFileSync(getDefaultGatewayPidPath(), String(other));
    const stopped = deps.stopProcess();

    expect(stopped).toEqual({ ok: false, reason: "not-running" });
    // It would have died on SIGTERM — still alive means no signal reached it.
    expect(alive(other)).toBe(true);
  });
});
