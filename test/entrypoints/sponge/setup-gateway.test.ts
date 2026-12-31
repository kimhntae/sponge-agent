import { describe, it, expect } from "vitest";
import {
  applyRunMode,
  createSetupGatewayPort,
  probeSetupEnvironment,
} from "../../../src/entrypoints/sponge/commands/setup-gateway.js";
import { runSetupCommand } from "../../../src/entrypoints/sponge/commands/setup.js";
import {
  GATEWAY_STOP_TIMEOUT_MS,
  formatEnsureFailure,
  handleGatewayCommand,
  resolveRunMode,
  type GatewayCommandDeps,
  type GatewayCommandManager,
  type GatewayStatusQuery,
} from "../../../src/entrypoints/sponge/commands/gateway.js";
import { GATEWAY_LAUNCHED_UP_TIMEOUT_MS, GATEWAY_UP_TIMEOUT_MS } from "../../../src/core/gateway/ensure-policy.js";
import type { KeepAliveReason } from "../../../src/contracts/gateway/payloads.js";
import type { RunModeChoice, ServiceAvailability } from "../../../src/core/setup/run-mode.js";
import { spongeText } from "../../../src/entrypoints/sponge/sponge-text.js";

const DEFINITION = "/home/u/Library/LaunchAgents/com.sponge.gateway.plist";
const LOG = "/data/gateway.log";
const OLD_PID = 41;
const NEW_PID = 200;

interface World {
  installed: boolean;
  pid: number | undefined;
  diesOnStop: boolean;
  /** 띄운 뒤 포트가 열리는가. */
  comesUp: boolean;
  /** `status` RPC 응답 — 호출 순서대로 쓰고, 마지막 것을 반복한다. `"live"`는 지금 pid로 정상 응답. */
  rpc: Array<GatewayStatusQuery | "live">;
  service: ServiceAvailability;
  /** install이 정의 파일을 쓰는가 / 성공하는가. */
  install: "ok" | "fail-before-write" | "fail-after-write";
  uninstall: "ok" | "fail";
  /** 가짜 시계(ms). */
  clock: number;
  /** waitUntilUp 한 번이 쓰는 시간. */
  waitCost: number;
  keepAlive: KeepAliveReason[];
}

function harness(initial: Partial<World> = {}, manager: Partial<GatewayCommandManager> = {}) {
  const world: World = {
    installed: false,
    pid: undefined,
    diesOnStop: true,
    comesUp: true,
    rpc: ["live"],
    service: { available: true },
    install: "ok",
    uninstall: "ok",
    clock: 0,
    waitCost: 0,
    keepAlive: [],
    ...initial,
  };
  const calls: string[] = [];
  const out: string[] = [];
  let launched = false;
  let rpcIndex = 0;
  const fullManager: GatewayCommandManager = {
    install: async () => {
      calls.push("install");
      if (world.install === "fail-before-write") return { ok: false, error: "쓰기 실패" };
      world.installed = true;
      if (world.install === "fail-after-write") return { ok: false, error: "bootstrap 실패" };
      launched = true;
      return { ok: true, value: { status: "installed", definitionPath: DEFINITION } };
    },
    uninstall: async () => {
      calls.push("uninstall");
      if (world.uninstall === "fail") return { ok: false, error: "bootout 실패" };
      world.installed = false;
      world.pid = undefined;
      return { ok: true, value: { status: "removed", definitionPath: DEFINITION } };
    },
    status: async () => {
      calls.push("read");
      return {
        ok: true,
        value: { status: "ok", installed: world.installed, running: world.pid !== undefined, definitionPath: DEFINITION },
      };
    },
    start: async () => {
      calls.push("service-start");
      return { ok: true, value: { status: "started", definitionPath: DEFINITION } };
    },
    availability: async () => world.service,
    definitionFreshness: () => "current",
    ...manager,
  };
  const deps: GatewayCommandDeps = {
    text: spongeText("ko"),
    manager: fullManager,
    platform: "darwin",
    env: { PATH: "/p", PORT: "3555", SPONGE_DATA_DIR: "/data" },
    homeDir: "/home/u",
    nodePath: "/usr/local/bin/node",
    spongeBinPath: "/opt/sponge/bin/sponge.js",
    gatewayLogPath: LOG,
    readProcess: () => (world.pid !== undefined ? { running: true, pid: world.pid } : { running: false }),
    // 4단계에서 생긴 의존성 — setup의 적용 경로는 쓰지 않는다.
    isPortOpen: async () => world.pid !== undefined,
    bootLogPath: "/data/gateway-boot.log",
    readBootLogTail: () => [],
    gatewayLogSize: () => 0,
    loadAverage: () => undefined,
    stopProcess: () => {
      if (world.pid === undefined) return { ok: false, reason: "not-running" };
      const pid = world.pid;
      calls.push(`sigterm:${String(pid)}`);
      if (world.diesOnStop) world.pid = undefined;
      return { ok: true, pid };
    },
    queryStatus: async () => {
      calls.push("rpc");
      const next = world.rpc[Math.min(rpcIndex, world.rpc.length - 1)] ?? "live";
      rpcIndex += 1;
      if (next !== "live") return next;
      return world.pid === undefined
        ? { kind: "unreachable" }
        : { kind: "ok", status: { uptime: 1, activeSessions: 0, pid: world.pid, keepAlive: world.keepAlive } };
    },
    spawnDetached: () => {
      calls.push("spawn");
      launched = true;
    },
    waitUntilUp: async () => {
      calls.push("wait-up");
      world.clock += world.waitCost;
      if (launched && world.comesUp) world.pid = NEW_PID;
      return world.comesUp;
    },
    waitUntilStopped: async (pid, timeoutMs) => {
      calls.push(`wait-stopped:${String(pid)}:${String(timeoutMs)}`);
      return world.diesOnStop;
    },
    corruptConfigNotice: async () => undefined,
    stdout: (t) => out.push(t),
    screen: {},
    stderr: (t) => out.push(t),
    now: () => world.clock,
    sleep: async (ms) => {
      world.clock += ms;
    },
  };
  return { deps, world, calls, out };
}

const STOP = [`sigterm:${String(OLD_PID)}`, `wait-stopped:${String(OLD_PID)}:${String(GATEWAY_STOP_TIMEOUT_MS)}`];
/** 변경을 일으키는 호출만 남긴다. */
const changes = (calls: string[]) => calls.filter((c) => c !== "read" && c !== "rpc");

describe("probeSetupEnvironment (D8)", () => {
  it.each([
    [true, OLD_PID],
    [true, undefined],
    [false, OLD_PID],
    [false, undefined],
  ] as const)("S-41·S-45 등록=%s pid=%s 가 그대로 반영되고 resolveRunMode와 일치한다", async (installed, pid) => {
    const h = harness({ installed, pid, keepAlive: [{ kind: "service" }] });
    const env = await probeSetupEnvironment(h.deps);
    expect(env.installed).toBe(installed);
    expect(env.gatewayRunning).toBe(pid !== undefined);
    expect(env.service).toEqual({ available: true });
    expect((await resolveRunMode(h.deps)).mode === "service").toBe(env.installed);
  });

  it("S-42 probe는 읽기뿐이다", async () => {
    const h = harness({ installed: true, pid: OLD_PID });
    await probeSetupEnvironment(h.deps);
    expect(changes(h.calls)).toEqual([]);
  });

  it("S-43 status RPC 실패·availability 예외를 견딘다", async () => {
    const h = harness(
      { installed: true, pid: OLD_PID, rpc: [{ kind: "unreachable" }] },
      {
        availability: async () => {
          throw new Error("boom");
        },
      },
    );
    const env = await probeSetupEnvironment(h.deps);
    expect(env).toEqual({
      installed: true,
      gatewayRunning: true,
      service: { available: false, reason: "systemd-unreachable" },
    });
  });


  it("S-44 꺼져 있으면 RPC를 보내지 않는다", async () => {
    const h = harness({ installed: true });
    await probeSetupEnvironment(h.deps);
    expect(h.calls).not.toContain("rpc");
  });
});

describe("applyRunMode — 계획 실행 순서 (D4)", () => {
  it("S-46 행1 실행 중 — 읽기 → 내림 → 종료 확인 → 등록 → 대기 → RPC → 읽기", async () => {
    const h = harness({ pid: OLD_PID });
    const outcome = await applyRunMode(h.deps, { mode: "service" });
    expect(h.calls).toEqual(["read", ...STOP, "install", "wait-up", "rpc", "read"]);
    expect(outcome.mode).toBe("service");
    expect(outcome.gateway).toEqual({ state: "verified", pid: NEW_PID });
  });

  it("S-47 행1 꺼짐 — 내리지 않는다", async () => {
    const h = harness();
    await applyRunMode(h.deps, { mode: "service" });
    expect(h.calls).toEqual(["read", "install", "wait-up", "rpc", "read"]);
  });

  it("S-48 행2 등록·꺼짐 — 시작이 아니라 다시 등록한다", async () => {
    const h = harness({ installed: true });
    await applyRunMode(h.deps, { mode: "service" });
    expect(h.calls).toEqual(["read", "install", "wait-up", "rpc", "read"]);
    expect(h.calls).not.toContain("service-start");
  });

  it("S-49 행3 재시작 — 내리고 다시 등록한다", async () => {
    const h = harness({ installed: true, pid: OLD_PID });
    await applyRunMode(h.deps, { mode: "service", restart: "restart" });
    expect(h.calls).toEqual(["read", ...STOP, "install", "wait-up", "rpc", "read"]);
    expect(h.calls).not.toContain("service-start");
  });

  it.each([{ restart: "keep" as const }, {}])("S-50 W1 행3 %j — 변경 호출 0회", async (answer) => {
    const h = harness({ installed: true, pid: OLD_PID });
    const outcome = await applyRunMode(h.deps, { mode: "service", ...answer });
    expect(h.calls).toEqual(["read", "read"]);
    expect(outcome.gateway).toEqual({ state: "kept", pid: OLD_PID });
    expect(outcome.failure).toBeUndefined();
  });

  it("S-51 W2 행4 실행 중 — 해제하고 사라지기를 기다린다 (신호는 보내지 않는다)", async () => {
    const h = harness({ installed: true, pid: OLD_PID });
    const outcome = await applyRunMode(h.deps, { mode: "session" });
    expect(h.calls).toEqual(["read", "uninstall", `wait-stopped:${String(OLD_PID)}:${String(GATEWAY_STOP_TIMEOUT_MS)}`, "read"]);
    expect(outcome).toMatchObject({ mode: "session", gateway: { state: "off" } });
    expect(outcome).not.toHaveProperty("dashboardUrl");
    expect(outcome.daemonLogPath).toBeUndefined();
  });

  it("S-51 행4 꺼짐 — 해제뿐", async () => {
    const h = harness({ installed: true });
    await applyRunMode(h.deps, { mode: "session", restart: "restart" });
    expect(h.calls).toEqual(["read", "uninstall", "read"]);
  });

  it("S-52 W10 행5 — 띄우지 않는다", async () => {
    const h = harness();
    const outcome = await applyRunMode(h.deps, { mode: "session" });
    expect(h.calls).toEqual(["read", "read"]);
    expect(outcome).toEqual({ mode: "session", gateway: { state: "off" }, gatewayLogPath: LOG });
  });

  it("S-53 행6 재시작 — 내리고 세션 모드로 띄운다", async () => {
    const h = harness({ pid: OLD_PID });
    const outcome = await applyRunMode(h.deps, { mode: "session", restart: "restart" });
    expect(h.calls).toEqual(["read", ...STOP, "spawn", "wait-up", "rpc", "read"]);
    expect(outcome.gateway).toEqual({ state: "verified", pid: NEW_PID });
    expect(outcome.mode).toBe("session");
  });

  it.each([{ restart: "keep" as const }, {}])("S-54 W1 행6 %j — 변경 호출 0회", async (answer) => {
    const h = harness({ pid: OLD_PID });
    await applyRunMode(h.deps, { mode: "session", ...answer });
    expect(h.calls).toEqual(["read", "read"]);
  });

  it.each([
    ["service", true],
    ["session", false],
  ] as const)("S-55 W1 위자드 도중에 뜬 Gateway(%s)는 묻지 않고 내리지 않는다", async (mode, installed) => {
    // probe 때는 꺼져 있어 질문을 받지 않았다(restart 없음). 적용 시점에는 떠 있다.
    const h = harness({ installed, pid: OLD_PID });
    const outcome = await applyRunMode(h.deps, { mode });
    expect(changes(h.calls)).toEqual([]);
    expect(outcome.gateway).toEqual({ state: "kept", pid: OLD_PID });
  });

  it("S-86 R3 setup의 내림→등록은 `gateway install`과 같은 동작이다", async () => {
    const viaSetup = harness({ pid: OLD_PID });
    await applyRunMode(viaSetup.deps, { mode: "service" });
    const viaCommand = harness({ pid: OLD_PID });
    await handleGatewayCommand(["install"], viaCommand.deps);
    const upToInstall = (calls: string[]) => changes(calls).slice(0, changes(calls).indexOf("install") + 1);
    expect(upToInstall(viaSetup.calls)).toEqual(upToInstall(viaCommand.calls));
  });
});

describe("applyRunMode — 응답 확인 (D5·W3)", () => {
  it("S-56 포트가 열리고 status가 답하면 확인됨이다 — 대시보드 주소는 싣지 않는다 (T-2091)", async () => {
    const outcome = await applyRunMode(harness().deps, { mode: "service" });
    expect(outcome.gateway).toEqual({ state: "verified", pid: NEW_PID });
    expect(outcome).not.toHaveProperty("dashboardUrl");
    expect(outcome.daemonLogPath).toBe("/data/logs/daemon.log");
  });

  it.each([
    ["연결 거부·무응답", { kind: "unreachable" }],
    ["해석 불가·다른 빌드", { kind: "incompatible" }],
  ] as Array<[string, GatewayStatusQuery]>)("S-57 W3 포트만 열림(%s) — 확인됨이 아니다", async (_name, query) => {
    const h = harness({ rpc: [query] });
    const outcome = await applyRunMode(h.deps, { mode: "service" });
    expect(outcome.gateway).toEqual({ state: "failed" });
    expect(outcome.failure?.kind).toBe("no-response");
    expect(outcome).not.toHaveProperty("dashboardUrl");
    // 상한까지 다시 물었다.
    expect(h.calls.filter((c) => c === "rpc").length).toBeGreaterThan(1);
    expect(h.world.clock).toBeGreaterThanOrEqual(GATEWAY_UP_TIMEOUT_MS);
  });

  it("S-58 15초 경계 — 14.9초에 답하면 확인됨", async () => {
    const h = harness({ waitCost: GATEWAY_UP_TIMEOUT_MS - 100 });
    expect((await applyRunMode(h.deps, { mode: "service" })).gateway.state).toBe("verified");
  });

  describe("응답 없음 실패의 보호 폴더 안내", () => {
    const PROTECTED = {
      homeDir: "/Users/u",
      spongeBinPath: "/Users/u/Desktop/sponge/bin/sponge.js",
    };
    const NO_RESPONSE = "Gateway가 15초 안에 응답하지 않았습니다";

    it("C18 세션 모드의 응답 없음에는 보호 폴더 안내가 붙지 않는다", async () => {
      const h = harness({ pid: OLD_PID, rpc: [{ kind: "unreachable" }] });
      const outcome = await applyRunMode({ ...h.deps, ...PROTECTED }, { mode: "session", restart: "restart" });
      // T-1618: a session start's failure carries its boot log path line — still no protected-folder hint.
      expect(outcome.failure).toEqual({ kind: "no-response", detail: `${NO_RESPONSE}\n  부트 로그: /data/gateway-boot.log` });
    });

    it("C19 상시 모드·macOS·보호 폴더 아래·응답 없음이면 기존 한 줄 뒤에 안내가 붙는다", async () => {
      const h = harness({ comesUp: false });
      const outcome = await applyRunMode({ ...h.deps, ...PROTECTED }, { mode: "service" });
      expect(outcome.failure?.kind).toBe("no-response");
      const [first, ...rest] = (outcome.failure?.detail ?? "").split("\n");
      expect(first).toBe(NO_RESPONSE);
      expect(rest.join("\n")).toContain("macOS 보호 폴더(/Users/u/Desktop)");
    });

    it("C19 Linux 이거나 응답하면 안내가 없다", async () => {
      const linux = harness({ comesUp: false });
      const onLinux = await applyRunMode({ ...linux.deps, ...PROTECTED, platform: "linux" }, { mode: "service" });
      expect(onLinux.failure?.detail).toBe(NO_RESPONSE);
      const up = harness();
      const outcome = await applyRunMode({ ...up.deps, ...PROTECTED }, { mode: "service" });
      expect(outcome.gateway.state).toBe("verified");
      expect(outcome.failure).toBeUndefined();
    });
  });

  it("S-58 15초 경계 — 포트가 끝내 안 열리면 실패", async () => {
    const h = harness({ comesUp: false });
    const outcome = await applyRunMode(h.deps, { mode: "service" });
    expect(outcome.failure).toEqual({ kind: "no-response", detail: "Gateway가 15초 안에 응답하지 않았습니다" });
  });

  it("S-58 RPC가 한두 번 실패한 뒤 답하면 확인됨", async () => {
    const h = harness({ rpc: [{ kind: "unreachable" }, { kind: "unreachable" }, "live"] });
    const outcome = await applyRunMode(h.deps, { mode: "service" });
    expect(outcome.gateway.state).toBe("verified");
    expect(h.calls.filter((c) => c === "rpc")).toHaveLength(3);
  });

  it("S-59 W3 방금 내린 pid가 답하면 확인됨이 아니다", async () => {
    const stale: GatewayStatusQuery = { kind: "ok", status: { uptime: 9, activeSessions: 0, pid: OLD_PID, keepAlive: [] } };
    const h = harness({ pid: OLD_PID, rpc: [stale] });
    const outcome = await applyRunMode(h.deps, { mode: "session", restart: "restart" });
    expect(outcome.gateway.state).toBe("failed");
    expect(outcome.failure?.kind).toBe("no-response");
  });

  it("S-69 D4 상시 모드로 재시작하면 서비스 정의를 다시 등록한다", async () => {
    const h = harness({ installed: true, pid: OLD_PID, keepAlive: [{ kind: "cron", jobs: 1 }] });
    await applyRunMode(h.deps, { mode: "service", restart: "restart" });
    expect(h.calls).toContain("install");
  });
});

describe("applyRunMode — 실패 (D6·W4)", () => {
  it("S-60 ① 안 내려감 — 등록·기동 0회", async () => {
    const h = harness({ pid: OLD_PID, diesOnStop: false });
    const outcome = await applyRunMode(h.deps, { mode: "service" });
    expect(changes(h.calls)).toEqual(STOP);
    expect(outcome.failure).toMatchObject({ kind: "stop", pid: OLD_PID });
    expect(outcome.gateway).toEqual({ state: "failed" });
    expect(outcome.mode).toBe("session");
  });

  it("S-61 ② 등록 실패 (파일 쓰기 전) — 실행 방식은 세션으로 읽힌다", async () => {
    const h = harness({ install: "fail-before-write" });
    const outcome = await applyRunMode(h.deps, { mode: "service" });
    expect(h.calls).not.toContain("wait-up");
    expect(outcome).toMatchObject({ mode: "session", failure: { kind: "install", detail: "쓰기 실패" } });
    expect(outcome.daemonLogPath).toBeUndefined();
  });

  it("S-61 ② 등록 실패 (파일을 쓴 뒤) — 실행 방식은 상시로 읽힌다", async () => {
    const h = harness({ install: "fail-after-write" });
    const outcome = await applyRunMode(h.deps, { mode: "service" });
    expect(outcome).toMatchObject({ mode: "service", failure: { kind: "install" }, daemonLogPath: "/data/logs/daemon.log" });
  });

  it("S-62 ③ 해제 실패 — 여전히 상시이고 Gateway는 다시 읽은 대로", async () => {
    const h = harness({ installed: true, pid: OLD_PID, uninstall: "fail" });
    const outcome = await applyRunMode(h.deps, { mode: "session" });
    expect(outcome).toMatchObject({
      mode: "service",
      failure: { kind: "uninstall", detail: "bootout 실패" },
      gateway: { state: "kept", pid: OLD_PID },
    });
  });

  it("S-63 ④ 응답 없음 — 등록은 됐으므로 상시", async () => {
    const h = harness({ comesUp: false });
    const outcome = await applyRunMode(h.deps, { mode: "service" });
    expect(outcome).toMatchObject({ mode: "service", gateway: { state: "failed" }, failure: { kind: "no-response" } });
  });

  it("D9-24 W10 직접 띄운 세션 Gateway가 답하지 않으면 남기지 않는다 (서비스는 건드리지 않는다)", async () => {
    // 포트는 다른 프로세스가 잡고 있어 열려 있지만, 띄운 Gateway는 pid 파일만 남기고 답하지 않는다.
    const session = harness({ pid: OLD_PID, rpc: [{ kind: "unreachable" }] });
    const outcome = await applyRunMode(session.deps, { mode: "session", restart: "restart" });
    expect(outcome.failure?.kind).toBe("no-response");
    expect(session.calls.filter((c) => c.startsWith("sigterm:"))).toEqual([`sigterm:${String(OLD_PID)}`, `sigterm:${String(NEW_PID)}`]);
    expect(outcome.gateway).toEqual({ state: "failed" });

    const service = harness({ rpc: [{ kind: "unreachable" }] });
    await applyRunMode(service.deps, { mode: "service" });
    expect(service.calls.filter((c) => c.startsWith("sigterm:"))).toEqual([]);
  });

  it("S-64 실패는 값으로 돌아오고 로그 경로를 갖는다. 성공에는 실패 필드가 없다", async () => {
    for (const world of [{ pid: OLD_PID, diesOnStop: false }, { install: "fail-after-write" }, { comesUp: false }] as Partial<World>[]) {
      const outcome = await applyRunMode(harness(world).deps, { mode: "service" });
      expect(outcome.failure?.detail).toBeTruthy();
      expect(outcome.gatewayLogPath).toBe(LOG);
    }
    expect("failure" in (await applyRunMode(harness().deps, { mode: "service" }))).toBe(false);
  });

  it("S-64 통로의 apply는 던지지 않는다 — 예상 못 한 오류도 실패 결과다", async () => {
    const h = harness({}, { status: async () => Promise.reject(new Error("launchctl 없음")) });
    const outcome = await createSetupGatewayPort(h.deps).apply({ mode: "service" });
    expect(outcome.failure).toEqual({ kind: "internal", detail: "launchctl 없음" });
  });

  it("S-65 D5 결과의 실행 방식은 고른 것이 아니라 읽은 사실이다", async () => {
    const unavailable: ServiceAvailability = { available: false, reason: "systemd-unreachable" };
    expect((await applyRunMode(harness({ service: unavailable }).deps, { mode: "service" })).mode).toBe("session");
    const stillInstalled = harness({ installed: true, uninstall: "fail" });
    expect((await applyRunMode(stillInstalled.deps, { mode: "session" })).mode).toBe("service");
  });

  it("S-68 결과에 키·토큰이 실리지 않는다", async () => {
    const h = harness({ comesUp: false });
    const deps = { ...h.deps, env: { ...h.deps.env, ANTHROPIC_API_KEY: "sk-ant-secret", TELEGRAM_BOT_TOKEN: "123:secret" } };
    const text = JSON.stringify([
      await applyRunMode(deps, { mode: "service" }),
      await applyRunMode(harness().deps, { mode: "service" }),
    ]);
    expect(text).not.toMatch(/secret|sk-ant/);
  });

  it("동작은 화면에 쓰지 않는다 (위자드가 화면을 쥐고 있다)", async () => {
    const h = harness({ pid: OLD_PID });
    await applyRunMode(h.deps, { mode: "service" });
    expect(h.out).toEqual([]);
  });
});

describe("T-204 — setup 이 띄운 세션 Gateway 가 살아 있으면 60초까지 기다린다", () => {
  /** 손잡이를 돌려주는 spawn 과, `upAt` 에 포트가 열리는 대기로 바꾼 setup 세계. */
  const launched = (options: { upAt: number; exitAt?: number }) => {
    // A running session Gateway is restarted: stop, then spawn-session, then the check.
    const h = harness({ pid: OLD_PID });
    let stops = 0;
    const deps = {
      ...h.deps,
      spawnDetached: () => {
        h.deps.spawnDetached();
        return {
          hasExited: () => options.exitAt !== undefined && h.world.clock >= options.exitAt,
          kill: () => void h.calls.push("kill"),
          bootLog: { path: "/data/gateway-boot.log" },
        };
      },
      waitUntilUp: async (timeoutMs: number) => {
        h.calls.push("wait-up");
        if (h.world.clock >= options.upAt) {
          h.world.pid = NEW_PID;
          return true;
        }
        h.world.clock += timeoutMs;
        return false;
      },
      stopProcess: () => {
        stops += 1;
        return h.deps.stopProcess();
      },
    };
    return { h, deps, stops: () => stops };
  };

  it("W204-S1 자식이 살아 있으면 40초에 답해도 확인됨 — 내리지 않는다", async () => {
    const { h, deps, stops } = launched({ upAt: 40_000 });
    const outcome = await applyRunMode(deps, { mode: "session", restart: "restart" });
    expect(outcome.gateway.state).toBe("verified");
    expect(outcome.failure).toBeUndefined();
    expect(stops()).toBe(1); // only the old Gateway, stopped before the start
    expect(h.calls).not.toContain("kill");
  });

  it("W204-S2 자식이 살아 있고 끝내 답하지 않으면 60초 뒤 실패 — 자식과 pid 파일 프로세스를 내리고 문구는 60초", async () => {
    const { h, deps, stops } = launched({ upAt: Number.POSITIVE_INFINITY });
    const outcome = await applyRunMode(deps, { mode: "session", restart: "restart" });
    expect(outcome.failure).toEqual({
      kind: "no-response",
      detail: "Gateway가 60초 안에 응답하지 않았습니다\n  부트 로그: /data/gateway-boot.log", // T-1618 path line
    });
    expect(h.world.clock).toBeGreaterThanOrEqual(GATEWAY_LAUNCHED_UP_TIMEOUT_MS);
    expect(stops()).toBe(2); // the old Gateway, then the silent new one
    expect(h.calls.filter((c) => c === "kill")).toHaveLength(1);
  });

  it("W204-S3 상시 모드 등록 뒤 무응답은 15초 경계 그대로 — 문구는 15초, 아무것도 내리지 않는다", async () => {
    const h = harness({ comesUp: false });
    const outcome = await applyRunMode(h.deps, { mode: "service" });
    expect(outcome.failure).toEqual({ kind: "no-response", detail: "Gateway가 15초 안에 응답하지 않았습니다" });
    expect(h.calls.filter((c) => c.startsWith("sigterm:") || c === "kill")).toEqual([]);
  });

  it("W204-S4 자식이 10초에 끝나면 60초를 기다리지 않는다 — 15초 경계 안에 실패", async () => {
    const { h, deps } = launched({ upAt: Number.POSITIVE_INFINITY, exitAt: 10_000 });
    const outcome = await applyRunMode(deps, { mode: "session", restart: "restart" });
    expect(outcome.failure).toEqual({
      kind: "no-response",
      detail: "Gateway가 15초 안에 응답하지 않았습니다\n  부트 로그: /data/gateway-boot.log", // T-1618 path line
    });
    expect(h.world.clock).toBeLessThanOrEqual(GATEWAY_UP_TIMEOUT_MS + 300);
  });
});

describe("T-1596 setup 의 기동 안내 — 위자드가 끝난 뒤 쓰도록 결과에 담는다", () => {
  const NOTICE = "설정 파일을 읽지 못해 무시했습니다 (/c: JSON 문법 오류)";
  const CORRUPT = `[sponge] ⚠ ${NOTICE}\n`;
  const NO_BOOT_LOG = "[sponge] 부트 로그를 남기지 못했습니다 (EACCES) — Gateway는 정상적으로 시작됩니다.\n";
  const FAIL_LINE = "  부트 로그를 남기지 못했습니다: EACCES";
  const SILENT_15 = "Gateway가 15초 안에 응답하지 않았습니다";
  const SILENT_60 = "Gateway가 60초 안에 응답하지 않았습니다";
  const BOOT_LOG_LINE = "  부트 로그: /data/gateway-boot.log";
  const SESSION = { mode: "session", restart: "restart" } as const;

  const corrupt = (deps: GatewayCommandDeps): GatewayCommandDeps => ({ ...deps, corruptConfigNotice: async () => NOTICE });

  /** 실행 중인 세션 Gateway 를 다시 띄우는 세계 — 손잡이를 돌려주고 `upAt` 에 포트가 열린다. */
  function session(options: { upAt?: number; exitAt?: number; bootLogUnavailable?: boolean } = {}) {
    const h = harness({ pid: OLD_PID });
    const upAt = options.upAt ?? 0;
    const deps: GatewayCommandDeps = {
      ...h.deps,
      spawnDetached: () => {
        h.deps.spawnDetached();
        return {
          hasExited: () => options.exitAt !== undefined && h.world.clock >= options.exitAt,
          kill: () => void h.calls.push("kill"),
          bootLog: options.bootLogUnavailable ? { unavailable: "EACCES" } : { path: "/data/gateway-boot.log" },
        };
      },
      waitUntilUp: async (timeoutMs) => {
        h.calls.push("wait-up");
        if (h.world.clock >= upAt) {
          h.world.pid = NEW_PID;
          return true;
        }
        h.world.clock += timeoutMs;
        return false;
      },
    };
    return { h, deps };
  }

  const NEVER = Number.POSITIVE_INFINITY;

  it("T-1596 N1 세션 기동 성공 — 파손 줄 뒤에 부트 로그 줄", async () => {
    const { h, deps } = session({ bootLogUnavailable: true });
    const outcome = await applyRunMode(corrupt(deps), SESSION);
    expect(outcome.gateway.state).toBe("verified");
    expect(outcome.failure).toBeUndefined();
    expect(outcome.notices).toEqual([CORRUPT, NO_BOOT_LOG]);
    expect(h.out).toEqual([]);
  });

  it("T-1596 N2 안내할 것이 없으면 notices 가 없다", async () => {
    const { deps } = session();
    expect((await applyRunMode(deps, SESSION)).notices).toBeUndefined();
  });

  it("T-1596 N3 살아 있는 세션 Gateway 가 무응답 — 실패 상세에 부트 로그 사유, 성공 안내는 없다", async () => {
    const { h, deps } = session({ upAt: NEVER, bootLogUnavailable: true });
    let stops = 0;
    const counted: GatewayCommandDeps = {
      ...corrupt(deps),
      stopProcess: () => {
        stops += 1;
        return h.deps.stopProcess();
      },
    };
    const outcome = await applyRunMode(counted, SESSION);
    expect(outcome.notices).toEqual([CORRUPT]);
    expect(outcome.failure?.kind).toBe("no-response");
    expect(outcome.failure?.detail.split("\n").filter((line) => line !== "")).toEqual([SILENT_60, FAIL_LINE]);
    expect(JSON.stringify(outcome)).not.toContain("정상적으로 시작됩니다");
    expect(h.calls.filter((c) => c === "kill")).toHaveLength(1);
    expect(stops).toBe(2); // 이전 Gateway, 그다음 응답 없는 새 Gateway
    expect(h.out).toEqual([]);
  });

  it("T-1596 N4 세션 Gateway 가 먼저 끝나도 부트 로그 사유를 붙인다", async () => {
    const { h, deps } = session({ upAt: NEVER, exitAt: 10_000, bootLogUnavailable: true });
    const outcome = await applyRunMode(deps, SESSION);
    expect(outcome.failure?.detail.split("\n")).toEqual([SILENT_15, FAIL_LINE]);
    expect(h.out).toEqual([]);
  });

  it("T-1596 N5 부트 로그를 연 무응답은 실패 상세에 부트 로그 경로 줄이 붙는다 (T-1618)", async () => {
    const { h, deps } = session({ upAt: NEVER });
    const outcome = await applyRunMode(corrupt(deps), SESSION);
    expect(outcome.failure?.detail).toBe([SILENT_60, BOOT_LOG_LINE].join("\n"));
    expect(outcome.notices).toEqual([CORRUPT]);
    expect(h.out).toEqual([]);
  });

  const unopenable = () => ({ hasExited: () => false, kill: () => undefined, bootLog: { unavailable: "EACCES" } });

  it("T-1596 N6 상시 성공 — 파손 줄만, 세션 기동 없음", async () => {
    const h = harness();
    const outcome = await applyRunMode({ ...corrupt(h.deps), spawnDetached: unopenable }, { mode: "service" });
    expect(outcome.notices).toEqual([CORRUPT]);
    expect(h.calls).not.toContain("spawn");
    expect(h.out).toEqual([]);
  });

  it("T-1596 N7 상시 무응답 — 파손 줄만, 실패 상세는 그대로", async () => {
    const h = harness({ comesUp: false });
    const outcome = await applyRunMode({ ...corrupt(h.deps), spawnDetached: unopenable }, { mode: "service" });
    expect(outcome.notices).toEqual([CORRUPT]);
    expect(outcome.failure?.detail).toBe(SILENT_15);
    expect(JSON.stringify(outcome)).not.toContain("부트 로그를 남기지");
    expect(h.out).toEqual([]);
  });

  it.each([
    ["fail-before-write", "쓰기 실패"],
    ["fail-after-write", "bootstrap 실패"],
  ] as const)("T-1596 N8 등록 실패(%s)에도 파손 줄이 담긴다", async (install, detail) => {
    const h = harness({ install });
    const outcome = await applyRunMode(corrupt(h.deps), { mode: "service" });
    expect(outcome.notices).toEqual([CORRUPT]);
    expect(outcome.failure).toEqual({ kind: "install", detail });
    expect(h.out).toEqual([]);
  });

  it.each<[string, Partial<World>, RunModeChoice, Partial<GatewayCommandDeps>]>([
    ["꺼짐·세션", {}, { mode: "session" }, {}],
    ["해제 성공", { installed: true, pid: OLD_PID }, { mode: "session" }, {}],
    ["해제 실패", { installed: true, pid: OLD_PID, uninstall: "fail" }, { mode: "session" }, {}],
    ["세션 유지", { pid: OLD_PID }, { mode: "session", restart: "keep" }, {}],
    ["상시 유지", { installed: true, pid: OLD_PID }, { mode: "service", restart: "keep" }, {}],
    ["안 내려감(상시)", { pid: OLD_PID, diesOnStop: false }, { mode: "service" }, {}],
    ["안 내려감(세션 재시작)", { pid: OLD_PID, diesOnStop: false }, SESSION, {}],
    ["지원하지 않는 플랫폼", {}, { mode: "service" }, { platform: "win32" }],
  ])("T-1596 N9 기동을 시도하지 않으면(%s) 안내가 없다", async (_name, world, choice, overrides) => {
    const h = harness(world);
    const outcome = await applyRunMode({ ...corrupt(h.deps), ...overrides }, choice);
    expect(outcome.notices).toBeUndefined();
    expect(h.calls).not.toContain("spawn");
    expect(h.out).toEqual([]);
  });

  it("T-1596 N9 기동 전에 상태를 못 읽어도 안내가 없다", async () => {
    const h = harness({}, { status: async () => Promise.reject(new Error("상태 조회 실패")) });
    const outcome = await createSetupGatewayPort(corrupt(h.deps)).apply({ mode: "service" });
    expect(outcome.notices).toBeUndefined();
    expect(h.calls).not.toContain("spawn");
  });

  /** 세션 재시작에서 띄우기 자체가 던지는 세계. */
  function spawnThrows() {
    const h = harness({ pid: OLD_PID });
    const deps: GatewayCommandDeps = {
      ...h.deps,
      spawnDetached: () => {
        throw new Error("spawn node ENOENT");
      },
    };
    return { h, deps };
  }

  it("T-1596 N10 띄우기가 던지면 지금처럼 internal 실패이고 파손 줄이 담긴다", async () => {
    const { h, deps } = spawnThrows();
    const outcome = await createSetupGatewayPort(corrupt(deps)).apply(SESSION);
    expect(outcome.failure).toEqual({ kind: "internal", detail: "spawn node ENOENT" });
    expect(outcome.notices).toEqual([CORRUPT]);
    expect(h.calls).not.toContain("wait-up");
    expect(h.calls).not.toContain("kill");
    expect(h.calls.filter((c) => c.startsWith("sigterm:"))).toEqual([`sigterm:${String(OLD_PID)}`]);
    expect(h.out).toEqual([]);
  });

  /** `sponge setup` 을 실제 통로로 돌린다 — 가짜 위자드는 적용만 부른다. */
  async function setupCommand(deps: GatewayCommandDeps) {
    const stderr: string[] = [];
    const code = await runSetupCommand({
      gateway: createSetupGatewayPort(deps),
      runWizard: async ({ gateway }) => ({ outcome: await gateway.apply(SESSION) }),
      stderr: (text) => void stderr.push(text),
      blockedByConfig: async () => undefined,
      blockedBySecrets: () => undefined,
      text: spongeText("ko").setup,
      gatewayText: spongeText("ko").gateway,
    });
    return { code, stderr: stderr.join("") };
  }

  it("T-1596 N11 sponge setup 은 담긴 안내를 자기 stderr 에 쓴다", async () => {
    const { h, deps } = session({ bootLogUnavailable: true });
    expect(await setupCommand(corrupt(deps))).toEqual({ code: 0, stderr: CORRUPT + NO_BOOT_LOG });
    expect(h.out).toEqual([]);
  });

  it("T-1596 N12 띄우기가 던졌는데 설정이 정상이면 안내가 없다", async () => {
    const { deps } = spawnThrows();
    const outcome = await createSetupGatewayPort(deps).apply(SESSION);
    expect(outcome.failure).toEqual({ kind: "internal", detail: "spawn node ENOENT" });
    expect(outcome.notices).toBeUndefined();
  });

  it("T-1596 N12 띄우기가 던지고 설정이 파손됐으면 sponge setup 이 파손 줄을 내고 1로 끝난다", async () => {
    const { h, deps } = spawnThrows();
    expect(await setupCommand(corrupt(deps))).toEqual({ code: 1, stderr: CORRUPT });
    expect(h.out).toEqual([]);
  });
});

describe("T-1618 setup 세션 기동 실패의 부트 로그 — chat·gateway start 와 같은 꼬리·경로 줄", () => {
  const SILENT_15 = "Gateway가 15초 안에 응답하지 않았습니다";
  const SILENT_60 = "Gateway가 60초 안에 응답하지 않았습니다";
  const BOOT_PATH = "/data/gateway-boot.log";
  const failureText = spongeText("ko").gateway.failure;
  const SESSION = { mode: "session", restart: "restart" } as const;

  /** 살아 있는 세션 Gateway 를 다시 띄우는 세계 — 새 Gateway 는 끝내 응답하지 않는다. */
  function silentSession(options: { tail?: string[]; exitAt?: number; unavailable?: boolean } = {}) {
    const h = harness({ pid: OLD_PID });
    let tailReads = 0;
    const deps: GatewayCommandDeps = {
      ...h.deps,
      readBootLogTail: () => {
        tailReads += 1;
        h.calls.push("read-tail");
        return options.tail ?? [];
      },
      stopProcess: () => {
        h.calls.push("stop-process");
        return h.deps.stopProcess();
      },
      spawnDetached: () => {
        h.deps.spawnDetached();
        return {
          hasExited: () => options.exitAt !== undefined && h.world.clock >= options.exitAt,
          kill: () => void h.calls.push("kill"),
          bootLog: options.unavailable ? { unavailable: "EACCES" } : { path: BOOT_PATH },
        };
      },
      waitUntilUp: async (timeoutMs) => {
        h.calls.push("wait-up");
        h.world.clock += timeoutMs;
        return false;
      },
    };
    return { h, deps, tailReads: () => tailReads };
  }

  const detailLines = (detail: string | undefined) => (detail ?? "").split("\n").filter((line) => line !== "");

  it("T-1618 B1 부트 로그를 연 무응답 — 응답 없음 줄 뒤에 꼬리 줄과 경로 줄", async () => {
    const { deps } = silentSession({ tail: ["a", "b"] });
    const outcome = await applyRunMode(deps, SESSION);
    expect(outcome.failure?.kind).toBe("no-response");
    expect(detailLines(outcome.failure?.detail)).toEqual([SILENT_60, "  │ a", "  │ b", failureText.bootLog(BOOT_PATH)]);
  });

  it("T-1618 B2 자식이 먼저 끝나도 꼬리 줄과 경로 줄을 싣는다", async () => {
    const { deps } = silentSession({ tail: ["boom"], exitAt: 10_000 });
    const outcome = await applyRunMode(deps, SESSION);
    expect(detailLines(outcome.failure?.detail)).toEqual([SILENT_15, "  │ boom", failureText.bootLog(BOOT_PATH)]);
  });

  it("T-1618 B3 부트 로그를 못 열었으면 사유 줄 한 번뿐이고 꼬리는 읽지 않는다", async () => {
    const { deps, tailReads } = silentSession({ tail: ["x"], unavailable: true });
    const outcome = await applyRunMode(deps, SESSION);
    expect(detailLines(outcome.failure?.detail)).toEqual([SILENT_60, failureText.bootLogUnavailable("EACCES")]);
    expect(tailReads()).toBe(0);
  });

  it("T-1618 B4 상시 모드 무응답은 부트 로그 줄이 없고 꼬리를 읽지 않는다", async () => {
    const h = harness({ comesUp: false });
    let tailReads = 0;
    const readBootLogTail = () => {
      tailReads += 1;
      return ["x"];
    };
    const outcome = await applyRunMode({ ...h.deps, readBootLogTail }, { mode: "service" });
    expect(outcome.failure?.kind).toBe("no-response");
    expect(outcome.failure?.detail).not.toContain("│");
    expect(outcome.failure?.detail).not.toContain(failureText.bootLog(BOOT_PATH));
    expect(tailReads).toBe(0);
  });

  it("T-1618 B5 꼬리는 남은 프로세스를 정리한 뒤에 읽는다", async () => {
    const { h, deps } = silentSession({ tail: ["a"] });
    await applyRunMode(deps, SESSION);
    const read = h.calls.lastIndexOf("read-tail");
    expect(read).toBeGreaterThan(h.calls.lastIndexOf("kill"));
    expect(read).toBeGreaterThan(h.calls.lastIndexOf("stop-process"));
  });

  it("T-1618 B6 setup 의 꼬리·경로 줄은 chat·gateway start 실패 안내의 줄과 같다", async () => {
    const tail = ["a", "b"];
    const { deps } = silentSession({ tail });
    const outcome = await applyRunMode(deps, SESSION);
    const ensure = formatEnsureFailure(deps, {
      status: "failed",
      failure: { kind: "timeout", mode: "session", bootLog: { path: BOOT_PATH, tail } },
    });
    expect(detailLines(outcome.failure?.detail).slice(1)).toEqual(detailLines(ensure).slice(1));
  });

  it("T-1618 B7 꼬리가 비었으면 경로 줄만 붙는다", async () => {
    const { deps } = silentSession();
    const outcome = await applyRunMode(deps, SESSION);
    expect(detailLines(outcome.failure?.detail)).toEqual([SILENT_60, failureText.bootLog(BOOT_PATH)]);
  });
});

describe("owner 확인 동안 Gateway 내리기·다시 켜기 (T-1847)", () => {
  it("G1 T-1847 꺼져 있으면 not-running 이고, 이어진 resume 은 아무것도 켜지 않는다", async () => {
    const h = harness();
    const port = createSetupGatewayPort(h.deps);
    expect(await port.pauseForOwnerClaim()).toEqual({ status: "not-running" });
    await port.resumeAfterOwnerClaim();
    expect(changes(h.calls)).toEqual([]);
    expect(port.takeNotices()).toEqual([]);
  });

  it("G2 T-1847 세션 Gateway 를 내렸다가 세션으로 다시 켠다", async () => {
    const h = harness({ pid: OLD_PID });
    // The startup guarantee watches the pid file and the port, so the spawned Gateway comes up at once.
    const port = createSetupGatewayPort({
      ...h.deps,
      spawnDetached: () => {
        h.calls.push("spawn");
        h.world.pid = NEW_PID;
      },
    });
    expect(await port.pauseForOwnerClaim()).toEqual({ status: "stopped", pid: OLD_PID });
    expect(changes(h.calls)).toEqual(STOP);
    expect(h.world.pid).toBeUndefined();
    await port.resumeAfterOwnerClaim();
    expect(h.calls.filter((c) => c === "spawn")).toHaveLength(1);
    expect(h.calls).not.toContain("service-start");
    expect(h.world.pid).toBe(NEW_PID);
    expect(port.takeNotices()).toEqual([]);
  });

  it("G3 T-1847 등록된 서비스 Gateway 는 서비스로 다시 켠다", async () => {
    // start 는 불릴 때 h 를 읽는다 — harness 가 돌려준 뒤다.
    const h = harness(
      { installed: true, pid: OLD_PID },
      {
        start: async () => {
          h.calls.push("service-start");
          h.world.pid = NEW_PID;
          return { ok: true, value: { status: "started", definitionPath: DEFINITION } };
        },
      },
    );
    const port = createSetupGatewayPort(h.deps);
    expect(await port.pauseForOwnerClaim()).toEqual({ status: "stopped", pid: OLD_PID });
    await port.resumeAfterOwnerClaim();
    expect(h.calls.filter((c) => c === "service-start")).toHaveLength(1);
    expect(h.calls).not.toContain("spawn");
    expect(h.world.pid).toBe(NEW_PID);
  });

  it.each([
    ["래퍼가 끝난다", true],
    ["래퍼가 한도 안에 끝나지 않는다 — stuck 이 아니다", false],
  ])("G9 T-2304 서비스를 내릴 때는 그 래퍼까지 기다린 뒤에 돌려주고, 다시 켜기는 그다음이다 — %s", async (_name, wrapperEnds) => {
    const WRAPPER = 40;
    const h = harness(
      { installed: true, pid: OLD_PID },
      {
        status: async () => ({ ok: true, value: { status: "ok", installed: true, running: true, definitionPath: DEFINITION, pid: WRAPPER } }),
        start: async () => {
          h.calls.push("service-start");
          h.world.pid = NEW_PID;
          return { ok: true, value: { status: "started", definitionPath: DEFINITION } };
        },
      },
    );
    const port = createSetupGatewayPort({
      ...h.deps,
      waitUntilStopped: async (pid, ms) => (await h.deps.waitUntilStopped(pid, ms)) && (pid !== WRAPPER || wrapperEnds),
    });
    expect(await port.pauseForOwnerClaim()).toEqual({ status: "stopped", pid: OLD_PID });
    const paused = [...STOP, `wait-stopped:${String(WRAPPER)}:${String(GATEWAY_STOP_TIMEOUT_MS)}`];
    expect(h.calls).toEqual(paused);
    await port.resumeAfterOwnerClaim();
    expect(h.calls.slice(paused.length)).toContain("service-start");
  });

  it("G4 T-1847 pause 는 위자드를 연 때가 아니라 부른 때의 상태를 읽는다", async () => {
    const h = harness();
    const port = createSetupGatewayPort(h.deps);
    expect((await port.probe()).gatewayRunning).toBe(false);
    h.world.pid = OLD_PID;
    expect(await port.pauseForOwnerClaim()).toEqual({ status: "stopped", pid: OLD_PID });
  });

  it("G5 T-1847 다시 켜기가 응답 없이 실패해도 거부하지 않고 사유를 알림으로 남긴다", async () => {
    const h = harness({ pid: OLD_PID, comesUp: false });
    const port = createSetupGatewayPort(h.deps);
    await port.pauseForOwnerClaim();
    await expect(port.resumeAfterOwnerClaim()).resolves.toBeUndefined();
    expect(port.takeNotices().length).toBeGreaterThanOrEqual(1);
  });

  it("G5 T-1847 다시 켜기가 예외를 던져도 거부하지 않고 사유를 알림으로 남긴다", async () => {
    const h = harness({ pid: OLD_PID });
    const port = createSetupGatewayPort({
      ...h.deps,
      lastGatewayStartMs: () => {
        throw new Error("pid file boom");
      },
    });
    // 읽기 실패는 내리기 전에 난다 — 내리지 못한 것으로 보고 폴링하지 않는다.
    expect(await port.pauseForOwnerClaim()).toEqual({ status: "stuck", detail: "pid file boom" });
    const h2 = harness({ pid: OLD_PID });
    const port2 = createSetupGatewayPort({
      ...h2.deps,
      corruptConfigNotice: async () => {
        throw new Error("notice boom");
      },
    });
    await port2.pauseForOwnerClaim();
    await expect(port2.resumeAfterOwnerClaim()).resolves.toBeUndefined();
    expect(port2.takeNotices().join("")).toContain("notice boom");
  });

  it("G6 T-1847 멈추지 않으면 stuck 과 이유를 돌려주고, 이어진 resume 은 켜지 않는다", async () => {
    const h = harness({ pid: OLD_PID, diesOnStop: false });
    const port = createSetupGatewayPort(h.deps);
    expect(await port.pauseForOwnerClaim()).toEqual({
      status: "stuck",
      pid: OLD_PID,
      detail: spongeText("ko").setup.stuck(OLD_PID),
    });
    await port.resumeAfterOwnerClaim();
    expect(h.calls).not.toContain("spawn");
    expect(h.calls).not.toContain("service-start");
  });

  it("G7 T-1847 같은 포트에서 resume 을 두 번 불러도 한 번만 켠다", async () => {
    const h = harness({ pid: OLD_PID });
    const port = createSetupGatewayPort(h.deps);
    await port.pauseForOwnerClaim();
    await port.resumeAfterOwnerClaim();
    await port.resumeAfterOwnerClaim();
    expect(h.calls.filter((c) => c === "spawn")).toHaveLength(1);
  });

  it("G8 T-1847 takeNotices 는 꺼내면 비운다", async () => {
    const h = harness({ pid: OLD_PID, comesUp: false });
    const port = createSetupGatewayPort(h.deps);
    await port.pauseForOwnerClaim();
    await port.resumeAfterOwnerClaim();
    expect(port.takeNotices().length).toBeGreaterThan(0);
    expect(port.takeNotices()).toEqual([]);
  });
});
