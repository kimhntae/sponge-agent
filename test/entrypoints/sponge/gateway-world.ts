/**
 * `sponge gateway …`·`sponge chat` 테스트가 함께 쓰는 가짜 세계 — pid 파일·포트·`status` 응답·서비스 매니저·시계.
 * 띄운 Gateway는 `upDelayMs` 뒤에 pid 파일을 쓰고 응답하기 시작한다(실제 Gateway와 같은 순서).
 */
import type {
  LoadSample,
  GatewayCommandDeps,
  GatewayCommandManager,
  GatewayStatusQuery,
} from "../../../src/entrypoints/sponge/commands/gateway.js";
import type { DaemonSpec } from "../../../src/core/daemon/service-definition.js";
import type { KeepAliveReason } from "../../../src/contracts/gateway/payloads.js";
import { spongeText } from "../../../src/entrypoints/sponge/sponge-text.js";

export const DEFINITION = "/home/u/Library/LaunchAgents/com.sponge.gateway.plist";
export const LOG = "/home/u/.sponge/gateway.log";
export const BOOT_LOG = "/home/u/.sponge/gateway-boot.log";

export interface World {
  /** 서비스 정의 파일이 있는가 (상시 모드). */
  installed: boolean;
  /** 실행 중인 Gateway의 pid. undefined면 꺼져 있다. */
  pid: number | undefined;
  query: GatewayStatusQuery;
  /** 띄운 뒤 붙는 pid. */
  nextPid: number;
  /** stop 뒤 프로세스가 실제로 사라지는가. */
  diesOnStop: boolean;
  comesUp: boolean;
  /** 설정 파일이 파손됐을 때의 안내 한 줄. undefined면 정상이다. */
  corruptConfigNotice: string | undefined;
  /** `status`에 답하는 pid. 기본은 pid 파일의 pid(같은 Gateway) — 다르게 두면 남의 Gateway가 답한다. */
  responderPid: number | undefined;
  /** Gateway가 아닌 프로그램이 포트를 쓰고 있는가. */
  portTaken: boolean;
  /** 띄운 뒤 응답하기까지 걸리는 시간(가짜 시계). */
  upDelayMs: number;
  /** 띄운 래퍼가 끝나는 시각(띄운 때부터). undefined면 끝나지 않는다. */
  childExitsAfterMs: number | undefined;
  /** 부트 로그의 마지막 줄들. */
  bootLogTail: string[];
  /** pid 파일의 프로세스는 살아 있는데 `status`에 답하지 않는다. */
  silent: boolean;
  /** 가짜 시계가 나아갈 때마다 불린다 — 시간에 따라 세계를 바꾼다. */
  tick: ((clock: number, world: World) => void) | undefined;
  /** spawn 자체가 던진다(실행 파일 없음). */
  spawnThrows: boolean;
  /** 띄운 Gateway가 응답하기 시작할 때 `query`를 이것으로 바꾼다 — 다른 빌드를 지금 빌드로 바꿔 띄우는 세계. */
  queryAfterLaunch: GatewayStatusQuery | undefined;
  /** 띄우기 전 gateway.log 크기(바이트). */
  gatewayLogSize: number;
  /** 띄운 Gateway가 gateway.log 에 쓰는가 — 기본은 쓴다(실제 Gateway는 첫 이벤트를 바로 쓴다). false면 조용한 시작. */
  writesLog: boolean;
  /** 지금 부하. undefined면 OS가 알려주지 않는다(Windows). */
  load: LoadSample | undefined;
  /**
   * 서비스 `start()` 가 돌아오는 가짜 시계 시각 — 실제 `launchctl kickstart` 처럼 launchd 가 붙잡은 동안
   * 돌아오지 않는다(T-1889). 그때까지 시계가 흐르고, 서비스는 돌아온 시각에 뜨기 시작한다. undefined 면 즉시.
   */
  serviceStartReturnsAt: number | undefined;
  /** 서비스 관리자가 말하는 서비스의 주 프로세스 pid(래퍼, 옛 정의면 Gateway 자신). undefined 면 돌고 있지 않다. */
  servicePid: number | undefined;
}

export interface Harness {
  deps: GatewayCommandDeps;
  world: World;
  /** 상태를 바꾸는 호출과 종료 대기 — 읽기(`status` RPC·포트 점검)는 `reads`에 따로 적는다. */
  calls: string[];
  reads: string[];
  /** 가짜 시계의 현재 시각(ms). */
  elapsed: () => number;
  specs: DaemonSpec[];
  out: string[];
  err: string[];
}

export const okQuery = (keepAlive: KeepAliveReason[], pid = 99): GatewayStatusQuery => ({
  kind: "ok",
  status: { uptime: 5, activeSessions: 0, pid, keepAlive },
});

export function harness(
  initial: Partial<World> = {},
  overrides: Partial<GatewayCommandDeps> = {},
  manager: Partial<GatewayCommandManager> = {},
): Harness {
  const world: World = {
    installed: false,
    pid: undefined,
    query: okQuery([{ kind: "cron", jobs: 1 }]),
    nextPid: 200,
    diesOnStop: true,
    comesUp: true,
    corruptConfigNotice: undefined,
    responderPid: undefined,
    portTaken: false,
    upDelayMs: 0,
    childExitsAfterMs: undefined,
    bootLogTail: [],
    silent: false,
    tick: undefined,
    spawnThrows: false,
    queryAfterLaunch: undefined,
    gatewayLogSize: 0,
    writesLog: true,
    load: { one: 1.5, five: 2, fifteen: 3, cpus: 8 },
    serviceStartReturnsAt: undefined,
    servicePid: undefined,
    ...initial,
  };
  const calls: string[] = [];
  const reads: string[] = [];
  let clock = 0;
  let launchedAt: number | undefined;
  /** 띄운 Gateway는 `upDelayMs` 뒤에 pid 파일을 쓰고 응답하기 시작한다. */
  const settle = (): void => {
    if (launchedAt !== undefined && world.comesUp && world.pid === undefined && clock >= launchedAt + world.upDelayMs) {
      world.pid = world.nextPid;
      if (world.queryAfterLaunch !== undefined) world.query = world.queryAfterLaunch;
    }
  };
  const specs: DaemonSpec[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const fullManager: GatewayCommandManager = {
    install: async (spec) => {
      calls.push("install");
      specs.push(spec);
      // 등록은 서비스를 띄운다 — `comesUp` 이면 `upDelayMs` 뒤에 응답하기 시작한다.
      launchedAt = clock;
      return { ok: true, value: { status: "installed", definitionPath: DEFINITION } };
    },
    uninstall: async () => {
      calls.push("uninstall");
      return { ok: true, value: { status: "removed", definitionPath: "/p" } };
    },
    status: async () => ({
      ok: true,
      value: {
        status: "ok",
        installed: world.installed,
        running: world.pid !== undefined,
        ...(world.servicePid !== undefined ? { pid: world.servicePid } : {}),
        definitionPath: DEFINITION,
      },
    }),
    start: async () => {
      calls.push("service-start");
      if (world.serviceStartReturnsAt !== undefined && world.serviceStartReturnsAt > clock) {
        clock = world.serviceStartReturnsAt;
        world.tick?.(clock, world);
      }
      launchedAt = clock;
      return { ok: true, value: { status: "started", definitionPath: DEFINITION } };
    },
    availability: async () => ({ available: true }),
    definitionFreshness: () => "current",
    ...manager,
  };
  return {
    world,
    calls,
    reads,
    elapsed: () => clock,
    specs,
    out,
    err,
    deps: {
      text: spongeText("ko"),
      manager: fullManager,
      platform: "darwin",
      env: { PATH: "/p", HOME: "/home/u" },
      homeDir: "/home/u",
      nodePath: "/usr/local/bin/node",
      spongeBinPath: "/opt/sponge/bin/sponge.js",
      gatewayLogPath: LOG,
      bootLogPath: BOOT_LOG,
      readBootLogTail: () => {
        reads.push("boot-log-tail");
        return world.bootLogTail;
      },
      gatewayLogSize: () => {
        reads.push("log-size");
        return world.gatewayLogSize + (launchedAt !== undefined && world.writesLog ? 120 : 0);
      },
      loadAverage: () => {
        reads.push("load");
        return world.load;
      },
      readProcess: () => {
        settle();
        return world.pid !== undefined ? { running: true, pid: world.pid } : { running: false };
      },
      isPortOpen: async () => {
        settle();
        return world.pid !== undefined || world.responderPid !== undefined || world.portTaken;
      },
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        world.tick?.(clock, world);
      },
      stopProcess: () => {
        if (world.pid === undefined) return { ok: false, reason: "not-running" };
        const pid = world.pid;
        calls.push(`sigterm:${String(pid)}`);
        if (world.diesOnStop) world.pid = undefined;
        return { ok: true, pid };
      },
      queryStatus: async () => {
        reads.push("rpc-status");
        settle();
        const responder = world.responderPid ?? (world.silent ? undefined : world.pid);
        if (responder === undefined) return { kind: "unreachable" };
        // 같은 Gateway가 답한다 — 응답의 pid는 그 프로세스의 pid다.
        return world.query.kind === "ok" ? { kind: "ok", status: { ...world.query.status, pid: responder } } : world.query;
      },
      spawnDetached: () => {
        calls.push("spawn");
        if (world.spawnThrows) throw new Error("spawn node ENOENT");
        const at = clock;
        launchedAt = at;
        return {
          hasExited: () => world.childExitsAfterMs !== undefined && clock >= at + world.childExitsAfterMs,
          kill: () => void calls.push("kill"),
          bootLog: { path: BOOT_LOG },
        };
      },
      waitUntilUp: async (timeoutMs) => {
        calls.push(`wait-up:${String(timeoutMs)}`);
        settle();
        return world.pid !== undefined;
      },
      waitUntilStopped: async (pid, timeoutMs) => {
        calls.push(`wait-stopped:${String(pid)}:${String(timeoutMs)}`);
        return world.diesOnStop;
      },
      corruptConfigNotice: async () => world.corruptConfigNotice,
      stdout: (t) => out.push(t),
      screen: {},
      stderr: (t) => err.push(t),
      ...overrides,
    },
  };
}


/** 상태를 바꾸는 호출만 — 종료 대기(`wait-stopped`)는 뺀다. */
export const sideEffects = (calls: string[]): string[] => calls.filter((c) => !c.startsWith("wait-"));
