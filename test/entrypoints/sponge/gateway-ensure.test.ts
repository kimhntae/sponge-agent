import { describe, it, expect } from "vitest";
import {
  ensureCompatibleGateway,
  ensureGatewayRunning,
  formatEnsureFailure,
  replaceIncompatibleGateway,
  observeGateway,
  observeSettledGateway,
  queryGatewayStatus,
  restartGateway,
  GATEWAY_STOP_TIMEOUT_MS,
  STATUS_RPC_TIMEOUT_MS,
  type EnsureGatewayResult,
  type GatewayCommandManager,
} from "../../../src/entrypoints/sponge/commands/gateway.js";
import { GATEWAY_LAUNCHED_UP_TIMEOUT_MS, GATEWAY_POLL_INTERVAL_MS, GATEWAY_UP_TIMEOUT_MS } from "../../../src/core/gateway/ensure-policy.js";
import type { SpawnedGateway } from "../../../src/entrypoints/sponge/commands/gateway-process.js";
import { BOOT_LOG, LOG, harness, okQuery, sideEffects, type World } from "./gateway-world.js";
import { GatewayProtocolMismatchError } from "../../../src/adapters/channels/cli/gateway-rpc.js";
import { spongeText } from "../../../src/entrypoints/sponge/sponge-text.js";

const P = 4101;
const R = 4202;
const NEW = 200;

/** 여섯 상태를 만드는 세계. */
const WORLDS: Array<[string, Partial<World>]> = [
  ["running", { pid: P }],
  ["incompatible", { pid: P, query: { kind: "incompatible" } }],
  ["unresponsive", { pid: P, silent: true }],
  ["foreign", { responderPid: R }],
  ["port-taken", { portTaken: true }],
  ["off", {}],
];

/** `at` ms가 되면 세계를 바꾼다. */
const at = (ms: number, change: (world: World) => void): World["tick"] => (clock, world) => {
  if (clock >= ms) change(world);
};

describe("observeGateway — 관측을 모아 판정한다 (D1)", () => {
  it.each(WORLDS)("T-53 %s 세계는 %s로 읽힌다", async (state, world) => {
    expect((await observeGateway(harness(world).deps)).state).toBe(state);
  });

  it("T-54 관측은 아무것도 바꾸지 않고, 두 번 불러도 같은 답이다", async () => {
    for (const [, world] of WORLDS) {
      const h = harness(world);
      const first = await observeGateway(h.deps);
      expect(await observeGateway(h.deps)).toEqual(first);
      expect(h.calls).toEqual([]);
      expect(h.world.pid).toBe(world.pid);
    }
  });

  it("T-55 D7 포트가 열려 있을 때만 status RPC를 한 번 보낸다", async () => {
    const running = harness({ pid: P });
    await observeGateway(running.deps);
    expect(running.reads).toEqual(["rpc-status"]);
    const off = harness();
    await observeGateway(off.deps);
    expect(off.reads).toEqual([]);
  });

  it.each([
    ["연결 거부", new Error("ECONNREFUSED")],
    ["시간 초과", new Error("gateway RPC 타임아웃: status")],
    ["연결 후 끊김", new Error("socket hang up")],
  ])("T-56 RPC가 %s면 응답 없음이다", async (_name, error) => {
    const result = await queryGatewayStatus("ws://localhost:3555", async () => {
      throw error;
    });
    expect(result).toEqual({ kind: "unreachable" });
  });

  // T-131 D3: 해석 불가 응답은 다른 빌드(incompatible, 재료 없음)다 — legacy 종류는 없다.
  it.each([0, -3, "12"])("T-56·C5-1 응답의 pid가 계약 위반(%j)이면 해석 불가 — incompatible(재료 없음)이다", async (pid) => {
    const result = await queryGatewayStatus("ws://localhost:3555", async () => ({ ok: true, uptime: 1, activeSessions: 0, pid, keepAlive: [] }));
    expect(result).toEqual({ kind: "incompatible" });
  });

  it("C5-2 핸드셰이크가 프로토콜 불일치로 거절되면 incompatible — 번호와(있으면) 활동을 싣는다", async () => {
    const old = await queryGatewayStatus("ws://localhost:3555", async () => {
      throw new GatewayProtocolMismatchError(2, undefined);
    });
    expect(old).toEqual({ kind: "incompatible", gatewayProtocol: 2 });
    const reporting = await queryGatewayStatus("ws://localhost:3555", async () => {
      throw new GatewayProtocolMismatchError(2, { activeRuns: 1, clients: 0 });
    });
    expect(reporting).toEqual({ kind: "incompatible", gatewayProtocol: 2, activity: { activeRuns: 1, clients: 0 } });
  });

  it("T-57 W10 RPC에는 상한 시간이 걸린다 — 답이 없어도 무한히 기다리지 않는다", async () => {
    let seen: unknown;
    await queryGatewayStatus("ws://localhost:3555", async (_url, _method, _params, options) => {
      seen = options;
      throw new Error("timeout");
    });
    expect(seen).toEqual({ timeoutMs: STATUS_RPC_TIMEOUT_MS, probe: true });
  });
});

describe("ensureGatewayRunning — 이미 떠 있거나 뜨는 중 (D3·D8)", () => {
  it("T-58 running이면 already이고 아무것도 하지 않는다", async () => {
    const h = harness({ pid: P });
    expect(await ensureGatewayRunning(h.deps)).toEqual({ status: "already", pid: P });
    expect(h.calls).toEqual([]);
    expect(h.elapsed()).toBe(0);
  });

  // T-131 D4: 버전이 다른 Gateway 에는 붙지 않는다(전에는 already(legacy) 로 붙었다).
  it("T-59 버전이 다른 Gateway 면 incompatible 과 판정을 돌려주고 아무것도 하지 않는다", async () => {
    const h = harness({ pid: P, query: { kind: "incompatible" } });
    expect(await ensureGatewayRunning(h.deps)).toEqual({
      status: "incompatible",
      verdict: { action: "inform", why: "unknown-activity" },
    });
    expect(h.calls).toEqual([]);
  });

  it.each([GATEWAY_POLL_INTERVAL_MS, 7_000, 14_900])("T-60 D3 응답 없는 Gateway가 %dms에 답하면 joined — 띄우지도 내리지도 않는다", async (ms) => {
    const h = harness({ pid: P, silent: true, tick: at(ms, (w) => (w.silent = false)) });
    expect(await ensureGatewayRunning(h.deps)).toEqual({ status: "joined", pid: P });
    expect(h.calls).toEqual([]);
    expect(h.world.pid).toBe(P);
  });

  it("T-61 D3·W10 상한 정각(15000ms)의 응답은 인정하고, 그 뒤는 실패다", async () => {
    const onTime = harness({ pid: P, silent: true, tick: at(GATEWAY_UP_TIMEOUT_MS, (w) => (w.silent = false)) });
    expect(await ensureGatewayRunning(onTime.deps)).toEqual({ status: "joined", pid: P });

    const late = harness({ pid: P, silent: true, tick: at(GATEWAY_UP_TIMEOUT_MS + 100, (w) => (w.silent = false)) });
    expect(await ensureGatewayRunning(late.deps)).toEqual({ status: "failed", failure: { kind: "unresponsive", pid: P } });
    for (const h of [onTime, late]) {
      expect(h.calls).toEqual([]);
      expect(h.elapsed()).toBeLessThanOrEqual(GATEWAY_UP_TIMEOUT_MS + GATEWAY_POLL_INTERVAL_MS);
    }
  });

  it("T-62 D11-3 기다리는 동안 버전이 다른 응답이 오면 incompatible 이다 (T-131 — 붙지 않는다)", async () => {
    const h = harness({ pid: P, silent: true, tick: at(3_000, (w) => Object.assign(w, { silent: false, query: { kind: "incompatible" } })) });
    expect(await ensureGatewayRunning(h.deps)).toEqual({ status: "incompatible", verdict: { action: "inform", why: "unknown-activity" } });
    expect(h.calls).toEqual([]);
  });

  it("T-62 D11-3 기다리는 동안 남의 Gateway가 답하기 시작하면 blocked다", async () => {
    const h = harness({ pid: P, silent: true, tick: at(3_000, (w) => (w.responderPid = R)) });
    expect(await ensureGatewayRunning(h.deps)).toEqual({ status: "blocked", reason: "foreign", pid: R });
    expect(h.calls).toEqual([]);
  });

  it("T-62 D11-3 기다리던 Gateway가 죽으면 기동을 한 번만 시도한다", async () => {
    const h = harness({ pid: P, silent: true, tick: at(3_000, (w) => {
      if (w.pid === P) Object.assign(w, { pid: undefined, silent: false });
    }) });
    expect(await ensureGatewayRunning(h.deps)).toEqual({ status: "started", mode: "session", pid: NEW });
    expect(h.calls).toEqual(["spawn"]);
    expect(h.elapsed()).toBeLessThanOrEqual(GATEWAY_UP_TIMEOUT_MS + GATEWAY_POLL_INTERVAL_MS);
  });
});

describe("ensureGatewayRunning — 남이 포트를 쓰고 있다 (D2)", () => {
  it("T-63 D2 pid 파일과 다른 pid가 답하면 기다리지 않고 blocked다", async () => {
    const h = harness({ pid: P, responderPid: R });
    expect(await ensureGatewayRunning(h.deps)).toEqual({ status: "blocked", reason: "foreign", pid: R });
    expect(h.calls).toEqual([]);
    expect(h.elapsed()).toBe(0);
  });

  it("T-63 D11-2 pid 파일 없이 답하는 Gateway는 한 번 더 본 뒤 blocked다", async () => {
    const h = harness({ responderPid: R });
    expect(await ensureGatewayRunning(h.deps)).toEqual({ status: "blocked", reason: "foreign", pid: R });
    expect(h.calls).toEqual([]);
    expect(h.elapsed()).toBe(GATEWAY_POLL_INTERVAL_MS);
  });

  it("T-63 D11-2 끄는 중이던 Gateway(pid 파일 먼저 삭제)가 사라지면 남의 것으로 읽지 않고 띄운다", async () => {
    const h = harness({ responderPid: R, tick: at(GATEWAY_POLL_INTERVAL_MS, (w) => (w.responderPid = undefined)) });
    expect(await ensureGatewayRunning(h.deps)).toEqual({ status: "started", mode: "session", pid: NEW });
    expect(h.calls).toEqual(["spawn"]);
  });

  it("T-64 F1 Gateway가 아닌 프로그램이 포트를 쓰면 blocked다 — 띄우지 않는다", async () => {
    const h = harness({ portTaken: true });
    expect(await ensureGatewayRunning(h.deps)).toEqual({ status: "blocked", reason: "port-taken" });
    expect(h.calls).toEqual([]);
    expect(h.elapsed()).toBe(0);
  });
});

describe("ensureGatewayRunning — 띄운다 (D9)", () => {
  it("T-65 꺼져 있으면 한 번 띄우고, 응답 pid가 pid 파일과 같아진 순간 started다 — pid는 Gateway의 것", async () => {
    const h = harness({ upDelayMs: 600 });
    expect(await ensureGatewayRunning(h.deps)).toEqual({ status: "started", mode: "session", pid: NEW });
    expect(h.calls).toEqual(["spawn"]);
    expect(h.elapsed()).toBe(600);
  });

  it("T-66 pid 파일 없이 답하는 것은 성공이 아니다 — 상한까지 기다리고 실패한다", async () => {
    const h = harness({ comesUp: false, tick: at(GATEWAY_POLL_INTERVAL_MS, (w) => (w.responderPid = R)) });
    const result = await ensureGatewayRunning(h.deps);
    expect(result).toMatchObject({ status: "failed", failure: { kind: "timeout", mode: "session" } });
    expect(h.calls).toEqual(["spawn", "kill"]);
  });

  it("T-66 응답 pid가 pid 파일과 다르면 성공이 아니고, 같아지는 순간 started다", async () => {
    const mismatch = harness({ tick: (clock, w) => (w.responderPid = clock < 3_000 ? R : undefined) });
    expect(await ensureGatewayRunning(mismatch.deps)).toEqual({ status: "started", mode: "session", pid: NEW });
    expect(mismatch.elapsed()).toBe(3_000);

    const never = harness({ tick: (_clock, w) => (w.responderPid = R) });
    expect(await ensureGatewayRunning(never.deps)).toMatchObject({ status: "failed", failure: { kind: "timeout" } });
  });

  it("T-67 띄운 것이 곧바로 끝나면 15초를 기다리지 않고 실패한다", async () => {
    const h = harness({ comesUp: false, childExitsAfterMs: 0, bootLogTail: ["[sponge] Gateway를 시작할 수 없습니다: 깨진 설정"] });
    expect(await ensureGatewayRunning(h.deps)).toEqual({
      status: "failed",
      failure: { kind: "exited", bootLog: { path: BOOT_LOG, tail: ["[sponge] Gateway를 시작할 수 없습니다: 깨진 설정"] } },
    });
    expect(h.elapsed()).toBeLessThanOrEqual(GATEWAY_POLL_INTERVAL_MS);
    expect(h.calls).toEqual(["spawn"]);
    expect(h.reads.filter((r) => r === "boot-log-tail")).toHaveLength(1);
  });

  it.each([1_000, 3_000, 14_000])("T-68 띄운 것이 %dms에 끝나면 그 직후 실패한다", async (ms) => {
    const h = harness({ comesUp: false, childExitsAfterMs: ms });
    expect(await ensureGatewayRunning(h.deps)).toMatchObject({ status: "failed", failure: { kind: "exited" } });
    expect(h.elapsed()).toBeLessThanOrEqual(ms + GATEWAY_POLL_INTERVAL_MS);
    expect(h.calls).toEqual(["spawn"]);
  });

  it("T-69 응답을 확인한 뒤의 래퍼 종료는 실패가 아니다", async () => {
    const h = harness({ upDelayMs: 300, childExitsAfterMs: 600 });
    expect(await ensureGatewayRunning(h.deps)).toEqual({ status: "started", mode: "session", pid: NEW });
  });

  it("T-69 D11-2 래퍼 종료와 응답이 같은 회에 보여도 실패가 아니다(joined)", async () => {
    const h = harness({ upDelayMs: 300, childExitsAfterMs: 300 });
    expect(await ensureGatewayRunning(h.deps)).toEqual({ status: "joined", pid: NEW });
    expect(h.calls).toEqual(["spawn"]);
  });

  it("T-70 14.9초에 답하면 started이고, 상한까지 없으면 띄운 것을 한 번 내리고 실패한다", async () => {
    const slow = harness({ upDelayMs: 14_900 });
    expect(await ensureGatewayRunning(slow.deps)).toEqual({ status: "started", mode: "session", pid: NEW });
    expect(slow.calls).toEqual(["spawn"]);

    const silent = harness({ comesUp: false });
    expect(await ensureGatewayRunning(silent.deps)).toEqual({
      status: "failed",
      failure: { kind: "timeout", mode: "session", bootLog: { path: BOOT_LOG, tail: [] } },
    });
    expect(silent.calls).toEqual(["spawn", "kill"]);
  });

  it("T-70 D11-15 상한까지 응답이 없는데 pid 파일의 프로세스가 남았으면 그것도 내린다", async () => {
    const h = harness({ tick: (_clock, w) => (w.silent = true) });
    expect(await ensureGatewayRunning(h.deps)).toMatchObject({ status: "failed", failure: { kind: "timeout", mode: "session" } });
    expect(h.calls).toEqual(["spawn", "kill", `sigterm:${String(NEW)}`]);
  });

  it("T-71 D8 상시 모드면 서비스를 시작하고 직접 띄우지 않으며, 응답이 없어도 끄지 않는다", async () => {
    const ok = harness({ installed: true, upDelayMs: 900 });
    expect(await ensureGatewayRunning(ok.deps)).toEqual({ status: "started", mode: "service", pid: NEW });
    expect(ok.calls).toEqual(["service-start"]);

    const silent = harness({ installed: true, comesUp: false });
    expect(await ensureGatewayRunning(silent.deps)).toEqual({ status: "failed", failure: { kind: "timeout", mode: "service" } });
    expect(silent.calls).toEqual(["service-start"]);
  });

  it("T-72 상시 모드에서 서비스 시작이 실패하면 기다리지 않는다", async () => {
    const start: GatewayCommandManager["start"] = async () => ({ ok: false, error: "launchctl kickstart 실패: boom" });
    const h = harness({ installed: true }, {}, { start });
    expect(await ensureGatewayRunning(h.deps)).toEqual({
      status: "failed",
      failure: { kind: "service-start", error: "launchctl kickstart 실패: boom" },
    });
    expect(h.elapsed()).toBe(0);
  });

  it("T-73 상시 모드에서도 응답 없는 Gateway는 기다리고, 남이 쓰는 포트에는 서비스를 시작하지 않는다", async () => {
    const waiting = harness({ installed: true, pid: P, silent: true, tick: at(1_200, (w) => (w.silent = false)) });
    expect(await ensureGatewayRunning(waiting.deps)).toEqual({ status: "joined", pid: P });
    const foreign = harness({ installed: true, pid: P, responderPid: R });
    expect((await ensureGatewayRunning(foreign.deps)).status).toBe("blocked");
    const taken = harness({ installed: true, portTaken: true });
    expect((await ensureGatewayRunning(taken.deps)).status).toBe("blocked");
    for (const h of [waiting, foreign, taken]) expect(h.calls).toEqual([]);
  });

  it("T-74 spawn이 던지면 예외 없이 실패다", async () => {
    const h = harness({ spawnThrows: true });
    expect(await ensureGatewayRunning(h.deps)).toEqual({ status: "failed", failure: { kind: "spawn-error", error: "spawn node ENOENT" } });
    expect(h.calls).toEqual(["spawn"]);
  });

  it("T-75 W7 부트 로그를 남기지 못한 기동이 실패하면 tail 없이 사유를 싣는다", async () => {
    const noLog: SpawnedGateway = { hasExited: () => true, kill: () => undefined, bootLog: { unavailable: "EACCES: permission denied" } };
    const h = harness({ comesUp: false }, { spawnDetached: () => noLog });
    expect(await ensureGatewayRunning(h.deps)).toEqual({
      status: "failed",
      failure: { kind: "exited", bootLog: { unavailable: "EACCES: permission denied", tail: [] } },
    });
    expect(h.reads).not.toContain("boot-log-tail");
  });

  it("T-75 W7 부트 로그 없이 띄운 Gateway도 뜨면 started다", async () => {
    const h = harness();
    const original = h.deps.spawnDetached;
    const deps = { ...h.deps, spawnDetached: (): SpawnedGateway => ({ ...(original() as SpawnedGateway), bootLog: { unavailable: "EACCES" } }) };
    // 기동은 되고, 로그를 남기지 못했다는 사실이 결과에 실린다 — 호출자가 한 줄로 알린다(D11-9).
    expect(await ensureGatewayRunning(deps)).toEqual({ status: "started", mode: "session", pid: NEW, bootLogUnavailable: "EACCES" });
  });

  it("손잡이를 돌려주지 않는 spawn(옛 주입)도 뜰 때까지 기다린다", async () => {
    const h = harness();
    const original = h.deps.spawnDetached;
    const deps = { ...h.deps, spawnDetached: (): void => void original() };
    expect(await ensureGatewayRunning(deps)).toEqual({ status: "started", mode: "session", pid: NEW });
  });
});

describe("ensureGatewayRunning — 동시에 뜨는 경쟁 (D11-2)", () => {
  it("T-77 내가 띄운 것이 포트를 못 잡고 끝났는데 다른 터미널의 Gateway가 답하면 joined다", async () => {
    const h = harness({ comesUp: false, childExitsAfterMs: 0, tick: at(GATEWAY_POLL_INTERVAL_MS, (w) => (w.pid = 777)) });
    expect(await ensureGatewayRunning(h.deps)).toEqual({ status: "joined", pid: 777 });
    expect(h.calls).toEqual(["spawn"]);
  });

  it("T-77 이긴 쪽이 아직 뜨는 중이면 기다렸다가 붙고, 그 Gateway를 내리지 않는다", async () => {
    const h = harness({
      comesUp: false,
      childExitsAfterMs: 0,
      tick: (clock, w) => Object.assign(w, { pid: 777, silent: clock < 1_500 }),
    });
    expect(await ensureGatewayRunning(h.deps)).toEqual({ status: "joined", pid: 777 });
    expect(h.calls).toEqual(["spawn"]);
  });

  it("T-77 이긴 쪽이 끝내 답하지 않으면 그것을 건드리지 않고 unresponsive로 실패한다", async () => {
    const h = harness({ comesUp: false, childExitsAfterMs: 0, tick: (_clock, w) => Object.assign(w, { pid: 777, silent: true }) });
    expect(await ensureGatewayRunning(h.deps)).toEqual({ status: "failed", failure: { kind: "unresponsive", pid: 777 } });
    expect(h.calls).toEqual(["spawn"]);
    expect(h.world.pid).toBe(777);
  });

  it("T-78 두 곳에서 동시에 불러도 둘 다 붙고 Gateway는 하나다", async () => {
    const h = harness();
    let spawned = 0;
    const deps = {
      ...h.deps,
      spawnDetached: (): SpawnedGateway => {
        spawned += 1;
        // 포트는 하나다 — 먼저 띄운 쪽만 뜨고, 나머지는 포트를 못 잡고 끝난다.
        if (spawned === 1) return h.deps.spawnDetached() as SpawnedGateway;
        return { hasExited: () => true, kill: () => undefined, bootLog: { path: BOOT_LOG } };
      },
    };
    const results = await Promise.all([ensureGatewayRunning(deps), ensureGatewayRunning(deps)]);
    expect(results.map((r) => r.status).sort()).toEqual(["joined", "started"]);
    expect(results.every((r) => "pid" in r && r.pid === NEW)).toBe(true);
    expect(h.world.pid).toBe(NEW);
  });

  it("T-79 꺼진 것을 보고 띄우는 사이 남의 Gateway가 포트를 잡으면 기동 실패가 아니라 blocked다", async () => {
    const h = harness({ comesUp: false, childExitsAfterMs: 0, tick: at(GATEWAY_POLL_INTERVAL_MS, (w) => (w.responderPid = R)) });
    expect(await ensureGatewayRunning(h.deps)).toEqual({ status: "blocked", reason: "foreign", pid: R });
  });
});

describe("판정 순서와 재확인 — 동시에 뜬 자기 Gateway를 남의 것으로 읽지 않는다", () => {
  it("응답을 받은 뒤에 pid 파일을 읽는다 — 조회하는 사이에 pid 파일이 생겨도 running이다", async () => {
    // 조회 직전에는 pid 파일이 없고, Gateway가 답할 때는 이미 썼다(실제 Gateway의 순서).
    const h = harness({ responderPid: NEW });
    const query = h.deps.queryStatus;
    const deps = {
      ...h.deps,
      queryStatus: async () => {
        const answer = await query();
        h.world.pid = NEW;
        return answer;
      },
    };
    expect(await observeGateway(deps)).toEqual({ state: "running", pid: NEW });
  });

  it("띄운 것이 끝난 뒤 pid 파일 없이 답하는 Gateway는 한 번 더 보고 정한다 — 그사이 pid 파일이 생기면 붙는다", async () => {
    const h = harness({
      comesUp: false,
      childExitsAfterMs: 0,
      tick: (clock, w) => {
        // 이긴 쪽 Gateway: 300ms에는 답하지만 pid 파일이 아직 안 보이고, 600ms에는 보인다.
        if (clock >= 300) w.responderPid = 777;
        if (clock >= 600) w.pid = 777;
      },
    });
    expect(await ensureGatewayRunning(h.deps)).toEqual({ status: "joined", pid: 777 });
    expect(h.calls).toEqual(["spawn"]);
  });

  it("상한은 첫 판정부터 센다", async () => {
    const h = harness({ pid: P, silent: true });
    let observed = 0;
    const deps = {
      ...h.deps,
      // 응답 없는 상대에게는 조회 한 번이 3초 걸린다.
      queryStatus: async () => {
        observed += 1;
        await h.deps.sleep!(3_000);
        return { kind: "unreachable" as const };
      },
    };
    expect((await ensureGatewayRunning(deps)).status).toBe("failed");
    expect(h.elapsed()).toBeLessThanOrEqual(GATEWAY_UP_TIMEOUT_MS + 3_000 + GATEWAY_POLL_INTERVAL_MS);
    expect(observed).toBeLessThanOrEqual(6);
  });
});

describe("ensureGatewayRunning — 시간과 출력 (W10·D8)", () => {
  it("T-80 가짜 시계로 돈다 — 15초 상한 케이스도 실제로는 기다리지 않는다", async () => {
    const started = performance.now();
    await ensureGatewayRunning(harness({ comesUp: false }).deps);
    await ensureGatewayRunning(harness({ pid: P, silent: true }).deps);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  // W204-E7: 세션 기동은 살아 있는 자식이 있어 60초 상한(T-204 사용자 결정), 남의 Gateway·상시 모드는 15초 그대로.
  it("T-81·W204-E7 총 대기는 상한 + 폴링 한 번을 넘지 않고, restart는 종료 확인과 시작을 따로 센다", async () => {
    const limits: Array<[Partial<World>, number]> = [
      [{ comesUp: false }, GATEWAY_LAUNCHED_UP_TIMEOUT_MS],
      [{ pid: P, silent: true }, GATEWAY_UP_TIMEOUT_MS],
      [{ installed: true, comesUp: false }, GATEWAY_UP_TIMEOUT_MS],
    ];
    for (const [world, limit] of limits) {
      const h = harness(world);
      await ensureGatewayRunning(h.deps);
      expect(h.elapsed()).toBeLessThanOrEqual(limit + GATEWAY_POLL_INTERVAL_MS);
    }
    const h = harness({ pid: P, comesUp: false });
    await restartGateway(h.deps);
    expect(h.calls[1]).toBe(`wait-stopped:${String(P)}:${String(GATEWAY_STOP_TIMEOUT_MS)}`);
    expect(h.elapsed()).toBeLessThanOrEqual(GATEWAY_LAUNCHED_UP_TIMEOUT_MS + GATEWAY_POLL_INTERVAL_MS);
  });

  it("T-82 다섯 결과가 모두 값으로 나오고 스스로 출력하지 않는다", async () => {
    const cases: Array<[EnsureGatewayResult["status"], Partial<World>]> = [
      ["already", { pid: P }],
      ["joined", { pid: P, silent: true, tick: at(600, (w) => (w.silent = false)) }],
      ["started", {}],
      ["blocked", { portTaken: true }],
      ["failed", { comesUp: false }],
    ];
    for (const [status, world] of cases) {
      const h = harness(world);
      expect((await ensureGatewayRunning(h.deps)).status).toBe(status);
      expect([...h.out, ...h.err]).toEqual([]);
    }
  });

  it("띄우기 직전에 onLaunch가 한 번 불린다 — 띄우지 않으면 불리지 않는다", async () => {
    const modes: string[] = [];
    await ensureGatewayRunning(harness().deps, { onLaunch: (mode) => void modes.push(mode) });
    await ensureGatewayRunning(harness({ installed: true }).deps, { onLaunch: (mode) => void modes.push(mode) });
    await ensureGatewayRunning(harness({ pid: P }).deps, { onLaunch: (mode) => void modes.push(mode) });
    await ensureGatewayRunning(harness({ portTaken: true }).deps, { onLaunch: (mode) => void modes.push(mode) });
    expect(modes).toEqual(["session", "service"]);
  });
});

describe("formatEnsureFailure — 붙지 못한 이유의 문구 (D2·D4)", () => {
  const deps = harness().deps;

  it("T-76 띄운 것이 끝남 — 원인 줄(부트 로그) + 부트 로그 경로 + gateway.log 경로", () => {
    const text = formatEnsureFailure(deps, {
      status: "failed",
      failure: { kind: "exited", bootLog: { path: BOOT_LOG, tail: ["포트 3555을 이미 다른 프로세스가 쓰고 있습니다 (EADDRINUSE)"] } },
    });
    expect(text).toContain("EADDRINUSE");
    expect(text).toContain(BOOT_LOG);
    expect(text).toContain(LOG);
    expect(text.endsWith("\n")).toBe(true);
  });

  it("T-76 세션 기동 시간 초과 — 부트 로그 줄은 5줄 이내로 그대로 실린다", () => {
    const tail = ["a", "b", "c", "d", "e"];
    const text = formatEnsureFailure(deps, { status: "failed", failure: { kind: "timeout", mode: "session", bootLog: { path: BOOT_LOG, tail } } });
    for (const line of tail) expect(text).toContain(`│ ${line}`);
    expect(text).toContain(BOOT_LOG);
    expect(text).toContain(LOG);
  });

  it("T-76 상시 모드 시간 초과 — daemon.log 경로 + gateway.log 경로", () => {
    const text = formatEnsureFailure(deps, { status: "failed", failure: { kind: "timeout", mode: "service" } });
    expect(text).toContain("/home/u/.sponge/logs/daemon.log");
    expect(text).toContain(LOG);
    expect(text).not.toContain(BOOT_LOG);
  });

  it("T-76 서비스 시작 실패 — 원인 한 줄", () => {
    expect(formatEnsureFailure(deps, { status: "failed", failure: { kind: "service-start", error: "boom" } })).toBe(
      "[sponge] 서비스 시작 실패: boom\n",
    );
  });

  it("T-75 부트 로그를 남기지 못했으면 그 사유를 말한다", () => {
    const text = formatEnsureFailure(deps, { status: "failed", failure: { kind: "exited", bootLog: { unavailable: "EACCES", tail: [] } } });
    expect(text).toContain("부트 로그를 남기지 못했습니다: EACCES");
    expect(text).toContain(LOG);
  });

  it("T-1967 봉인 셸에서 부트 로그를 못 남긴 실패는 쓰지 못한 로그를 보라 하지 않고 봉인 안에서는 못 띄운다고 말한다", () => {
    const bootLog = { unavailable: "EPERM: operation not permitted, mkdir 'logs'", sealed: true as const, tail: [] };
    const sealed = deps.text.gateway.failure.sealedStart(bootLog.unavailable);
    const exited = formatEnsureFailure(deps, { status: "failed", failure: { kind: "exited", bootLog } });
    const timeout = formatEnsureFailure(deps, { status: "failed", failure: { kind: "timeout", mode: "session", bootLog } });
    for (const text of [exited, timeout]) {
      expect(text).toBe(`${sealed}\n`);
      expect(text).toContain("봉인");
      expect(text).not.toContain(LOG);
      expect(text).not.toContain("부트 로그를 남기지 못했습니다");
    }
  });

  it("D2 남의 Gateway — 응답하는 pid · 이 데이터 디렉토리의 것이 아님 · kill · PORT", () => {
    const text = formatEnsureFailure(deps, { status: "blocked", reason: "foreign", pid: R });
    expect(text).toContain(`pid ${String(R)}`);
    expect(text).toContain("이 데이터 디렉토리의 Gateway가 아닙니다");
    expect(text).toContain(`kill ${String(R)}`);
    expect(text).toContain("PORT");
  });

  it("F1 Gateway가 아닌 프로그램 — 포트 번호 · 취지 · 대처", () => {
    const text = formatEnsureFailure(deps, { status: "blocked", reason: "port-taken" });
    expect(text).toContain("3000");
    expect(text).toContain("Gateway가 아닌 다른 프로그램");
    expect(text).toContain("PORT");
  });

  it("D3 응답 없는 Gateway — pid · restart 안내 · gateway.log 경로", () => {
    const text = formatEnsureFailure(deps, { status: "failed", failure: { kind: "unresponsive", pid: P } });
    expect(text).toContain(`pid ${String(P)}`);
    expect(text).toContain("sponge gateway restart");
    expect(text).toContain(LOG);
  });
});

describe("observeSettledGateway — 뜨는 중이면 기다린 판정 (D11-1)", () => {
  it("응답 없는 Gateway가 답하면 running, 끝내 없으면 unresponsive이고 띄우지 않는다", async () => {
    const answers = harness({ pid: P, silent: true, tick: at(900, (w) => (w.silent = false)) });
    expect(await observeSettledGateway(answers.deps)).toEqual({ state: "running", pid: P });
    const never = harness({ pid: P, silent: true });
    expect(await observeSettledGateway(never.deps)).toEqual({ state: "unresponsive", pid: P });
    expect(never.elapsed()).toBeLessThanOrEqual(GATEWAY_UP_TIMEOUT_MS + GATEWAY_POLL_INTERVAL_MS);
    for (const h of [answers, never]) expect(sideEffects(h.calls)).toEqual([]);
  });
});

describe("ensureCompatibleGateway — 버전이 다른 Gateway 는 유휴일 때만 바꾼다 (T-131 D4·D5)", () => {
  const idleOther = { kind: "incompatible" as const, gatewayProtocol: 2, activity: { activeRuns: 0, clients: 0 } };

  it("C5-3 pid 가 살아 있고 0/0 이면 한 번 재시작해 replaced — 새 Gateway 가 답한다", async () => {
    const h = harness({ pid: P, query: idleOther, queryAfterLaunch: okQuery([]), nextPid: NEW });
    const restarted: number[] = [];
    const result = await ensureCompatibleGateway(h.deps, { onRestart: (pid) => restarted.push(pid) });
    expect(result).toEqual({ status: "replaced", stoppedPid: P, result: { status: "started", mode: "session", pid: NEW } });
    expect(restarted).toEqual([P]);
    expect(sideEffects(h.calls)).toEqual([`sigterm:${String(P)}`, "spawn"]);
  });

  it("C5-4 다시 띄운 Gateway 도 버전이 다르면 재시작은 한 번뿐 — incompatible 로 끝난다", async () => {
    const h = harness({ pid: P, query: idleOther, nextPid: NEW });
    const result = await ensureCompatibleGateway(h.deps);
    expect(result).toMatchObject({ status: "incompatible", verdict: { action: "restart", pid: NEW } });
    expect(h.calls.filter((c) => c.startsWith("sigterm:"))).toHaveLength(1);
    expect(formatEnsureFailure(h.deps, result as Parameters<typeof formatEnsureFailure>[1])).toContain("여전히 버전이 다릅니다");
  });

  it("C5-5 종료되지 않으면 failed restart-stuck — 띄우지 않는다", async () => {
    const h = harness({ pid: P, query: idleOther, diesOnStop: false });
    const result = await ensureCompatibleGateway(h.deps);
    expect(result).toEqual({ status: "failed", failure: { kind: "restart-stuck", pid: P } });
    expect(sideEffects(h.calls)).toEqual([`sigterm:${String(P)}`]);
    expect(formatEnsureFailure(h.deps, result as Parameters<typeof formatEnsureFailure>[1])).toContain(String(P));
  });

  it.each([
    ["busy", { pid: P, query: { ...idleOther, activity: { activeRuns: 2, clients: 1 } } }, "busy"],
    ["unknown", { pid: P, query: { kind: "incompatible" as const, gatewayProtocol: 2 } }, "unknown-activity"],
    ["not-ours", { responderPid: R, query: idleOther }, "not-ours"],
  ] as Array<[string, Partial<World>, string]>)("C5-6 %s 이면 재시작하지 않고 incompatible(inform) 을 돌려준다", async (_name, world, why) => {
    const h = harness(world);
    const result = await ensureCompatibleGateway(h.deps);
    expect(result).toMatchObject({ status: "incompatible", verdict: { action: "inform", why } });
    expect(sideEffects(h.calls)).toEqual([]);
  });

  it("C5-6 바쁨 안내에는 run 수·연결 수와 `sponge gateway restart` 권유가 들어간다", async () => {
    const h = harness({ pid: P, query: { ...idleOther, activity: { activeRuns: 2, clients: 1 } } });
    const result = await ensureCompatibleGateway(h.deps);
    const text = formatEnsureFailure(h.deps, result as Parameters<typeof formatEnsureFailure>[1]);
    expect(text).toContain("실행 중인 작업 2건");
    expect(text).toContain("다른 연결 1개");
    expect(text).toContain("sponge gateway restart");
    expect(text).toContain("프로토콜 2");
  });

  it("C5-9 호환 Gateway·꺼진 Gateway 는 기존 결과 그대로 — 재시작 없음", async () => {
    const running = harness({ pid: P });
    expect(await ensureCompatibleGateway(running.deps)).toEqual({ status: "already", pid: P });
    const off = harness({ nextPid: NEW });
    expect(await ensureCompatibleGateway(off.deps)).toEqual({ status: "started", mode: "session", pid: NEW });
    expect(off.calls.some((c) => c.startsWith("sigterm:"))).toBe(false);
  });

  it("replaceIncompatibleGateway 는 다시 띄우다 실패하면 그 실패를 그대로 돌려준다", async () => {
    const h = harness({ pid: P, query: idleOther, comesUp: false });
    const result = await replaceIncompatibleGateway(h.deps, P);
    expect(result).toMatchObject({ status: "failed" });
  });
});

describe("T-204 — 살아 있는 내 Gateway 는 60초까지 기다린다", () => {
  it.each([30_000, 59_900])("W204-E1 띄운 자식이 살아 있으면 %dms 에 답해도 started — 내리지 않는다", async (ms) => {
    const h = harness({ upDelayMs: ms });
    expect(await ensureGatewayRunning(h.deps)).toEqual({ status: "started", mode: "session", pid: NEW });
    expect(h.calls).toEqual(["spawn"]);
  });

  it("W204-E2 끝내 답하지 않으면 60초를 넘긴 첫 판정에 래퍼를 내리고 pid 파일 프로세스도 내린다 — 15초엔 아무것도 내리지 않는다", async () => {
    let at15: string[] | undefined;
    const h = harness({
      tick: (clock, w) => {
        w.silent = true;
        if (clock >= GATEWAY_UP_TIMEOUT_MS && at15 === undefined) at15 = [...h.calls];
      },
    });
    const result = await ensureGatewayRunning(h.deps);
    expect(result).toMatchObject({ status: "failed", failure: { kind: "timeout", mode: "session" } });
    expect(at15).toEqual(["spawn"]);
    expect(h.calls).toEqual(["spawn", "kill", `sigterm:${String(NEW)}`]);
    expect(h.elapsed()).toBeGreaterThanOrEqual(GATEWAY_LAUNCHED_UP_TIMEOUT_MS);
    expect(h.elapsed()).toBeLessThanOrEqual(GATEWAY_LAUNCHED_UP_TIMEOUT_MS + GATEWAY_POLL_INTERVAL_MS);
    // The boot log is read after the stop.
    expect(h.reads.filter((r) => r === "boot-log-tail")).toHaveLength(1);
  });

  it("W204-E3 자식이 20초에 끝나면 그 직후 exited — 60초까지 가지 않는다", async () => {
    const h = harness({ comesUp: false, childExitsAfterMs: 20_000 });
    expect(await ensureGatewayRunning(h.deps)).toMatchObject({ status: "failed", failure: { kind: "exited" } });
    expect(h.elapsed()).toBeLessThanOrEqual(20_000 + GATEWAY_POLL_INTERVAL_MS);
    expect(h.calls).toEqual(["spawn"]);
  });

  it("W204-E4 남이 띄운 응답 없는 Gateway 는 15초에 unresponsive — 띄우지도 내리지도 않는다", async () => {
    const h = harness({ pid: P, silent: true });
    expect(await ensureGatewayRunning(h.deps)).toEqual({ status: "failed", failure: { kind: "unresponsive", pid: P } });
    expect(h.elapsed()).toBeLessThanOrEqual(GATEWAY_UP_TIMEOUT_MS + GATEWAY_POLL_INTERVAL_MS);
    expect(h.calls).toEqual([]);
  });

  it("W204-E5 상시 모드 서비스가 답하지 않으면 15초에 timeout — 서비스를 내리지 않는다", async () => {
    const h = harness({ installed: true, comesUp: false });
    expect(await ensureGatewayRunning(h.deps)).toEqual({ status: "failed", failure: { kind: "timeout", mode: "service" } });
    expect(h.elapsed()).toBeLessThanOrEqual(GATEWAY_UP_TIMEOUT_MS + GATEWAY_POLL_INTERVAL_MS);
    expect(h.calls).toEqual(["service-start"]);
  });

  it("W204-E6 손잡이를 돌려주지 않는 spawn 은 살아 있는지 몰라 15초에 실패한다", async () => {
    const h = harness({ comesUp: false });
    const original = h.deps.spawnDetached;
    const deps = { ...h.deps, spawnDetached: (): void => void original() };
    expect(await ensureGatewayRunning(deps)).toMatchObject({ status: "failed", failure: { kind: "timeout", mode: "session" } });
    expect(h.elapsed()).toBeLessThanOrEqual(GATEWAY_UP_TIMEOUT_MS + GATEWAY_POLL_INTERVAL_MS);
  });

  it("W204-E8 교체·restart 로 다시 띄운 Gateway 가 30초에 답해도 성공 — 교체 경로도 60초 상한", async () => {
    const idleOther = { kind: "incompatible" as const, gatewayProtocol: 2, activity: { activeRuns: 0, clients: 0 } };
    const h = harness({ pid: P, query: idleOther, queryAfterLaunch: okQuery([]), nextPid: NEW, upDelayMs: 30_000 });
    expect(await ensureCompatibleGateway(h.deps)).toEqual({
      status: "replaced",
      stoppedPid: P,
      result: { status: "started", mode: "session", pid: NEW },
    });
    const restarted = harness({ pid: P, nextPid: NEW, upDelayMs: 30_000 });
    expect(await restartGateway(restarted.deps)).toEqual({
      status: "ensured",
      stoppedPid: P,
      result: { status: "started", mode: "session", pid: NEW },
    });
  });

  it("W204-E9 project new 의 기다림(observeSettledGateway)은 15초 그대로 — 띄우지 않는다", async () => {
    const h = harness({ pid: P, silent: true });
    expect(await observeSettledGateway(h.deps)).toEqual({ state: "unresponsive", pid: P });
    expect(h.elapsed()).toBeLessThanOrEqual(GATEWAY_UP_TIMEOUT_MS + GATEWAY_POLL_INTERVAL_MS);
    expect(sideEffects(h.calls)).toEqual([]);
  });

  it("W204-E10 부하는 시간 초과를 판정한 그 순간의 값이고, 문구를 만들 때는 다시 읽지 않는다", async () => {
    const h = harness({
      comesUp: false,
      writesLog: false,
      load: { one: 1, five: 1, fifteen: 1, cpus: 4 },
      tick: (clock, w) => {
        w.load = { one: clock / 1000, five: 2, fifteen: 3, cpus: 4 };
      },
    });
    const result = await ensureGatewayRunning(h.deps);
    const sampled = h.elapsed() / 1000;
    expect(result).toEqual({
      status: "failed",
      failure: {
        kind: "timeout",
        mode: "session",
        bootLog: { path: BOOT_LOG, tail: [] },
        quietStart: { waitedMs: GATEWAY_LAUNCHED_UP_TIMEOUT_MS, load: { one: sampled, five: 2, fifteen: 3, cpus: 4 } },
      },
    });
    const loadReads = h.reads.filter((r) => r === "load").length;
    expect(loadReads).toBe(1);
    formatEnsureFailure(h.deps, result as Parameters<typeof formatEnsureFailure>[1]);
    expect(h.reads.filter((r) => r === "load").length).toBe(loadReads);
  });
});

describe("T-204 — 이번 시작이 로그를 남기지 않았으면 바쁨 안내와 부하를 보인다", () => {
  const quietTimeout = async (world: Partial<World>, locale: "ko" | "en" = "ko"): Promise<string> => {
    const h = harness({ comesUp: false, ...world }, { text: spongeText(locale) });
    const result = await ensureGatewayRunning(h.deps);
    return formatEnsureFailure(h.deps, result as Parameters<typeof formatEnsureFailure>[1]);
  };

  it("W204-F1 부트 로그가 비고 gateway.log 가 그대로면 경로 대신 60초·바쁨 안내·부하 줄 (ko·en)", async () => {
    const world: Partial<World> = { writesLog: false, gatewayLogSize: 4096, load: { one: 1.5, five: 2, fifteen: 3, cpus: 8 } };
    const ko = await quietTimeout(world, "ko");
    expect(ko).toContain("60초");
    expect(ko).toContain("바빠");
    expect(ko).toContain("1.50 · 2.00 · 3.00");
    expect(ko).toContain("CPU 8개");
    expect(ko).not.toContain(LOG);
    expect(ko).not.toContain(BOOT_LOG);
    expect(ko.endsWith("\n")).toBe(true);
    const en = await quietTimeout(world, "en");
    expect(en).toContain("60 seconds");
    expect(en).toContain("busy");
    expect(en).toContain("8 CPUs");
    expect(en).not.toMatch(/[가-힣]/);
    expect(en).not.toContain(LOG);
  });

  it("W204-F2 부트 로그에 한 줄이라도 있으면 지금 문구 — 바쁨 안내 없음", async () => {
    const text = await quietTimeout({ writesLog: false, bootLogTail: ["[sponge] import 중"] });
    expect(text).toContain("│ [sponge] import 중");
    expect(text).toContain(BOOT_LOG);
    expect(text).toContain(LOG);
    expect(text).not.toContain("바빠");
  });

  it("W204-F3 gateway.log 가 띄우기 전보다 커졌으면 지금 문구 — 바쁨 안내 없음", async () => {
    const text = await quietTimeout({ writesLog: true, gatewayLogSize: 4096 });
    expect(text).toContain(LOG);
    expect(text).toContain(BOOT_LOG);
    expect(text).not.toContain("바빠");
  });

  it("W204-F4 gateway.log 가 없고 부하를 모르면(Windows) 바쁨 안내만 — 부하 줄 없음", async () => {
    const text = await quietTimeout({ writesLog: false, gatewayLogSize: 0, load: undefined });
    expect(text).toContain("바빠");
    expect(text).not.toContain("load average");
    expect(text.trimEnd().split("\n")).toHaveLength(1);
  });

  it("W204-F5 띄운 것이 끝난 실패(exited)는 로그가 비어도 지금 문구 그대로", async () => {
    const text = await quietTimeout({ writesLog: false, childExitsAfterMs: 0 });
    expect(text).toContain(LOG);
    expect(text).toContain(BOOT_LOG);
    expect(text).not.toContain("바빠");
  });

  it("W204-F6 상시 모드 시간 초과는 지금 문구(daemon.log·gateway.log) 그대로", async () => {
    const text = await quietTimeout({ installed: true, writesLog: false });
    expect(text).toContain("/home/u/.sponge/logs/daemon.log");
    expect(text).toContain(LOG);
    expect(text).not.toContain("바빠");
  });
});
