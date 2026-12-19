/**
 * T-1418 — launchd `ThrottleInterval`(60초) 안의 서비스 기동: restart·start·chat 이 남은 지연만큼 기다려 응답하면 성공하고,
 * 지연 중의 stop 은 대기 중인 서비스를 내린다. 시계·파일 시각은 전부 가짜다(gateway-world).
 */
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ensureGatewayRunning,
  handleGatewayCommand,
  latestMtimeMs,
  type GatewayCommandManager,
} from "../../../src/entrypoints/sponge/commands/gateway.js";
import { runChatFlow } from "../../../src/entrypoints/sponge/commands/chat.js";
import { spongeText } from "../../../src/entrypoints/sponge/sponge-text.js";
import { DEFINITION, harness, sideEffects } from "./gateway-world.js";

const KO = spongeText("ko");
const EN = spongeText("en");
/** 가짜 시계 0 기준 35초 전에 떴다 — 남은 지연 25초, 상한 40초. */
const STARTED_35S_AGO = -35_000;
const delayLine = KO.gateway.start.serviceDelayed(25);

describe("서비스 기동이 launchd 지연에 걸리면 기다린다 — ensure (T-1418)", () => {
  it("T1418-E1 15초를 넘겨 응답해도 지연 안이면 started, 안내 콜백은 정확히 한 번", async () => {
    const h = harness({ installed: true, upDelayMs: 27_000 }, { lastGatewayStartMs: () => STARTED_35S_AGO });
    const delays: number[] = [];
    const result = await ensureGatewayRunning(h.deps, { onServiceDelay: (ms) => delays.push(ms) });
    expect(result).toMatchObject({ status: "started", mode: "service", pid: 200 });
    expect(delays).toEqual([25_000]);
  });

  it("T1418-E2 끝까지 무응답이면 지연 + 15초(40초) 뒤 timeout — 서비스는 정리하지 않는다", async () => {
    const h = harness({ installed: true, comesUp: false }, { lastGatewayStartMs: () => STARTED_35S_AGO });
    const delays: number[] = [];
    const result = await ensureGatewayRunning(h.deps, { onServiceDelay: (ms) => delays.push(ms) });
    expect(result).toEqual({ status: "failed", failure: { kind: "timeout", mode: "service" } });
    expect(h.elapsed()).toBeGreaterThanOrEqual(40_000);
    expect(h.elapsed()).toBeLessThan(41_000);
    expect(delays).toEqual([25_000]);
    expect(sideEffects(h.calls)).toEqual(["service-start"]);
  });

  it("T1418-E3 직전 기동 흔적이 없으면 안내 없이 15초 상한", async () => {
    const h = harness({ installed: true, comesUp: false }, { lastGatewayStartMs: () => undefined });
    const delays: number[] = [];
    await ensureGatewayRunning(h.deps, { onServiceDelay: (ms) => delays.push(ms) });
    expect(delays).toEqual([]);
    expect(h.elapsed()).toBeLessThan(16_000);
  });

  it("T1418-E4 세션 모드 기동에는 지연이 없다", async () => {
    const h = harness({ installed: false, comesUp: false }, { lastGatewayStartMs: () => -10_000 });
    const delays: number[] = [];
    await ensureGatewayRunning(h.deps, { onServiceDelay: (ms) => delays.push(ms) });
    expect(delays).toEqual([]);
    expect(h.calls).toContain("spawn");
  });

  it("T1418-E5 launchd 가 아니면(systemd) 지연이 없다", async () => {
    const h = harness({ installed: true, comesUp: false }, { platform: "linux", lastGatewayStartMs: () => -10_000 });
    const delays: number[] = [];
    await ensureGatewayRunning(h.deps, { onServiceDelay: (ms) => delays.push(ms) });
    expect(delays).toEqual([]);
    expect(h.elapsed()).toBeLessThan(16_000);
  });
});

describe("직전 기동 시각 = pid 파일·부트 로그 mtime 중 늦은 값 (T-1418)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("T1418-E6 있는 파일의 가장 늦은 mtime, 없으면 undefined", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-t1418-"));
    dirs.push(dir);
    const pid = path.join(dir, "gateway.pid");
    const log = path.join(dir, "daemon.log");
    expect(latestMtimeMs([pid, log])).toBeUndefined();
    fs.writeFileSync(pid, "1");
    fs.utimesSync(pid, 1_000, 1_000);
    expect(latestMtimeMs([pid, log])).toBe(1_000_000);
    fs.writeFileSync(log, "x");
    fs.utimesSync(log, 2_000, 2_000);
    expect(latestMtimeMs([pid, log])).toBe(2_000_000);
    fs.rmSync(pid);
    expect(latestMtimeMs([pid, log])).toBe(2_000_000);
  });

  it.skipIf(process.getuid?.() === 0)("T-1955 M1·M2 stat 이 거부된 파일은 모르는 것으로 건너뛴다", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-t1955-"));
    dirs.push(dir);
    const locked = path.join(dir, "run");
    fs.mkdirSync(locked);
    const pid = path.join(locked, "gateway.pid");
    const log = path.join(dir, "daemon.log");
    fs.writeFileSync(pid, "1");
    fs.writeFileSync(log, "x");
    fs.utimesSync(log, 2_000, 2_000);
    fs.chmodSync(locked, 0o000);
    try {
      expect(latestMtimeMs([pid, log])).toBe(2_000_000);
      expect(latestMtimeMs([log, pid])).toBe(2_000_000);
      expect(latestMtimeMs([pid])).toBeUndefined();
    } finally {
      fs.chmodSync(locked, 0o700);
    }
  });

  it("T-1955 M3 거부가 아닌 stat 오류는 던진다", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-t1955-"));
    dirs.push(dir);
    const loop = path.join(dir, "loop");
    fs.symlinkSync(loop, loop);
    expect(() => latestMtimeMs([loop])).toThrow(expect.objectContaining({ code: "ELOOP" }));
  });
});

describe("gateway restart·start 가 지연을 기다린다 (T-1418)", () => {
  it("T1418-C1 restart — 지연 안에 응답하면 exit 0, 안내 한 줄, 실패 문구 없음", async () => {
    const h = harness({ installed: true, pid: 99, upDelayMs: 27_000 }, { lastGatewayStartMs: () => STARTED_35S_AGO });
    expect(await handleGatewayCommand(["restart"], h.deps)).toBe(0);
    const out = h.out.join("");
    expect(out.split(delayLine)).toHaveLength(2);
    expect(out).toContain("25초");
    expect(h.err.join("")).not.toContain("시작에 실패");
  });

  it("T1418-C2 restart — 지연 뒤에도 무응답이면 exit 1, 실패 문구와 안내 한 줄", async () => {
    const h = harness({ installed: true, pid: 99, comesUp: false }, { lastGatewayStartMs: () => STARTED_35S_AGO });
    expect(await handleGatewayCommand(["restart"], h.deps)).toBe(1);
    expect(h.out.join("").split(delayLine)).toHaveLength(2);
    expect(h.err.join("")).toContain("시작에 실패");
    expect(h.calls).not.toContain("kill");
  });

  it("T1418-C3 restart 는 stop 전에 직전 기동 시각을 읽는다 — stop 뒤 pid 파일이 사라져도 지연을 안다", async () => {
    const h = harness({ installed: true, pid: 99, upDelayMs: 27_000 });
    h.deps = {
      ...h.deps,
      // Like the real pid file: only there while the old Gateway runs.
      lastGatewayStartMs: () => {
        h.calls.push("last-start");
        return h.world.pid === 99 ? STARTED_35S_AGO : undefined;
      },
    };
    expect(await handleGatewayCommand(["restart"], h.deps)).toBe(0);
    expect(h.calls.indexOf("last-start")).toBeLessThan(h.calls.indexOf("sigterm:99"));
    expect(h.out.join("")).toContain(delayLine);
  });

  it("T1418-C8 start — 서비스 기동이 늦춰지면 안내 한 줄 뒤 시작 문구, exit 0", async () => {
    const h = harness({ installed: true, upDelayMs: 20_000 }, { lastGatewayStartMs: () => STARTED_35S_AGO });
    expect(await handleGatewayCommand(["start"], h.deps)).toBe(0);
    const out = h.out.join("");
    expect(out.indexOf(delayLine)).toBeGreaterThanOrEqual(0);
    expect(out.indexOf(delayLine)).toBeLessThan(out.indexOf("서비스를 시작했습니다"));
  });
});

/**
 * T-1889 — 실제 `launchctl kickstart` 는 launchd 가 붙잡은 동안 돌아오지 않는다(11-19·12-06 실측). 가짜 서비스 관리자의
 * `start()` 가 그 시각까지 시계를 흘리고 돌아오는 세계(`serviceStartReturnsAt`)에서, 안내는 기다리기 전에 실제 남은
 * 지연으로 한 번 나오고 기다린 뒤 성공한다. T-1418 의 위 케이스(즉시 반환)는 그대로 둔다.
 */
describe("서비스 start 가 launchd 지연 동안 막혀도 기다린 뒤 성공한다 (T-1889)", () => {
  /** 12-06 ① 모양: 직전 기동 20초 뒤 — 남은 지연 40초, kickstart 는 40초에 돌아오고 Gateway 는 3초 뒤 응답. */
  const STARTED_20S_AGO = -20_000;
  const blocked = { installed: true, serviceStartReturnsAt: 40_000, upDelayMs: 3_000 } as const;

  it("T1889-E-A·E-G·E-H 안내 \"약 40초\" 가 start 호출 전에 정확히 한 번, 43초쯤 started", async () => {
    const h = harness(blocked, { lastGatewayStartMs: () => STARTED_20S_AGO });
    const delays: number[] = [];
    const result = await ensureGatewayRunning(h.deps, {
      onServiceDelay: (ms) => {
        delays.push(ms);
        h.calls.push("delay-notice");
      },
    });
    expect(result).toMatchObject({ status: "started", mode: "service", pid: 200 });
    expect(delays).toEqual([40_000]);
    expect(h.calls.indexOf("delay-notice")).toBeGreaterThanOrEqual(0);
    expect(h.calls.indexOf("delay-notice")).toBeLessThan(h.calls.indexOf("service-start"));
    expect(h.elapsed()).toBeGreaterThanOrEqual(43_000);
    expect(h.elapsed()).toBeLessThan(44_000);
  });

  it("T1889-E-A start 명령 — 안내 한 줄 뒤 시작 문구, exit 0, 실패 문구 없음", async () => {
    const h = harness(blocked, { lastGatewayStartMs: () => STARTED_20S_AGO });
    expect(await handleGatewayCommand(["start"], h.deps)).toBe(0);
    const out = h.out.join("");
    const line = KO.gateway.start.serviceDelayed(40);
    expect(out.split(line)).toHaveLength(2);
    expect(out.indexOf(line)).toBeLessThan(out.indexOf("서비스를 시작했습니다"));
    expect(h.err.join("")).not.toContain("시작에 실패");
  });

  it("T1889-E-B restart — stop 전에 읽은 기동 시각으로 \"약 40초\", exit 0", async () => {
    const h = harness({ ...blocked, pid: 99 });
    h.deps = { ...h.deps, lastGatewayStartMs: () => (h.world.pid === 99 ? STARTED_20S_AGO : undefined) };
    expect(await handleGatewayCommand(["restart"], h.deps)).toBe(0);
    expect(h.out.join("").split(KO.gateway.start.serviceDelayed(40))).toHaveLength(2);
    expect(h.err.join("")).not.toContain("시작에 실패");
  });

  it("T1889-E-C 거부 직후 복구 → restart (TC-64 ⑤ 모양) — \"약 58초\" 한 번, exit 0", async () => {
    const h = harness(
      { installed: true, serviceStartReturnsAt: 58_000, upDelayMs: 3_000 },
      { lastGatewayStartMs: () => -2_000 },
    );
    expect(await handleGatewayCommand(["restart"], h.deps)).toBe(0);
    expect(h.out.join("").split(KO.gateway.start.serviceDelayed(58))).toHaveLength(2);
    expect(h.err.join("")).not.toContain("시작에 실패");
    expect(h.elapsed()).toBeGreaterThanOrEqual(61_000);
  });

  it("T1889-E-D 지연 흔적이 없어도(추정 0) start 가 40초 막혔으면 안내 없이 started", async () => {
    const h = harness(blocked, { lastGatewayStartMs: () => undefined });
    const delays: number[] = [];
    const result = await ensureGatewayRunning(h.deps, { onServiceDelay: (ms) => delays.push(ms) });
    expect(result).toMatchObject({ status: "started", mode: "service", pid: 200 });
    expect(delays).toEqual([]);
  });

  it("T1889-E-E 지연 0·즉시 반환·끝내 무응답이면 15초에 실패 — exit 1", async () => {
    const h = harness({ installed: true, comesUp: false }, { lastGatewayStartMs: () => undefined });
    expect(await handleGatewayCommand(["start"], h.deps)).toBe(1);
    expect(h.err.join("")).toContain("시작에 실패");
    expect(h.elapsed()).toBeGreaterThanOrEqual(15_000);
    expect(h.elapsed()).toBeLessThan(16_000);
  });

  // E-F(세션 모드)·E-F2(systemd) 는 위 T1418-E4·E5 가 그대로 본다 — 안내 0회.

  it("T1889-E-I 서비스 start 가 실패하면 안내 한 줄 뒤 그 실패를 알리고 exit 1", async () => {
    const h = harness(
      { installed: true },
      { lastGatewayStartMs: () => STARTED_20S_AGO },
      { start: async () => ({ ok: false, error: "launchctl kickstart failed: boom" }) },
    );
    expect(await handleGatewayCommand(["start"], h.deps)).toBe(1);
    expect(h.out.join("").split(KO.gateway.start.serviceDelayed(40))).toHaveLength(2);
    expect(h.err.join("")).toContain("boom");
  });
});

describe("지연 중의 stop 은 대기 중인 서비스를 내린다 (T-1418)", () => {
  const withPending = (outcome: Awaited<ReturnType<NonNullable<GatewayCommandManager["stopPending"]>>>) => {
    const calls: string[] = [];
    const manager: Partial<GatewayCommandManager> = {
      stopPending: async () => {
        calls.push("stop-pending");
        return outcome;
      },
    };
    return { manager, calls };
  };

  it("T1418-C4 Gateway 가 없고 서비스가 내려졌으면 그 안내 — '없습니다' 한 줄로 끝나지 않는다", async () => {
    const p = withPending({ ok: true, value: { status: "unloaded", definitionPath: DEFINITION } });
    const h = harness({ installed: true }, {}, p.manager);
    expect(await handleGatewayCommand(["stop"], h.deps)).toBe(0);
    expect(p.calls).toEqual(["stop-pending"]);
    const out = h.out.join("");
    for (const line of KO.gateway.stop.servicePendingStopped) expect(out).toContain(line);
    expect(out).not.toContain(KO.gateway.stop.notRunning);
  });

  it("T1418-C5 내릴 것이 없으면 지금 그대로 '실행 중인 Gateway가 없습니다'", async () => {
    const p = withPending({ ok: true, value: { status: "none" } });
    const h = harness({ installed: true }, {}, p.manager);
    expect(await handleGatewayCommand(["stop"], h.deps)).toBe(0);
    expect(h.out.join("")).toBe(`${KO.gateway.stop.notRunning}\n`);
  });

  it("T1418-C6 세션 모드면 서비스를 보지 않는다", async () => {
    const p = withPending({ ok: true, value: { status: "unloaded", definitionPath: DEFINITION } });
    const h = harness({ installed: false }, {}, p.manager);
    expect(await handleGatewayCommand(["stop"], h.deps)).toBe(0);
    expect(p.calls).toEqual([]);
    expect(h.out.join("")).toBe(`${KO.gateway.stop.notRunning}\n`);
  });

  it("T1418-C7 실행 중인 Gateway 를 멈췄으면 서비스를 보지 않고 기존 안내 그대로", async () => {
    const p = withPending({ ok: true, value: { status: "unloaded", definitionPath: DEFINITION } });
    const h = harness({ installed: true, pid: 99 }, {}, p.manager);
    expect(await handleGatewayCommand(["stop"], h.deps)).toBe(0);
    expect(p.calls).toEqual([]);
    expect(h.out.join("")).toContain("다음 로그인 때 다시 시작");
  });

  it("T1418-C9 서비스를 내리지 못하면 숨기지 않고 exit 1 — 이유를 함께", async () => {
    const p = withPending({ ok: false, error: "launchctl bootout failed: boom" });
    const h = harness({ installed: true }, {}, p.manager);
    expect(await handleGatewayCommand(["stop"], h.deps)).toBe(1);
    expect(h.err.join("")).toContain("boom");
  });
});

describe("chat 도 같은 안내를 낸다 (T-1418)", () => {
  it("T1418-H1 서비스 기동이 늦춰지면 chat 출력에 안내 한 줄, 세션 모드면 없다", async () => {
    const service = harness({ installed: true, upDelayMs: 20_000 }, { lastGatewayStartMs: () => STARTED_35S_AGO });
    const serviceErr: string[] = [];
    expect(await runChatFlow({ gateway: service.deps, runCli: async () => 0, stderr: (t) => serviceErr.push(t) })).toBe(0);
    expect(serviceErr.join("").split(delayLine)).toHaveLength(2);

    const session = harness({ installed: false }, { lastGatewayStartMs: () => STARTED_35S_AGO });
    const sessionErr: string[] = [];
    await runChatFlow({ gateway: session.deps, runCli: async () => 0, stderr: (t) => sessionErr.push(t) });
    expect(sessionErr.join("")).not.toContain(delayLine);
  });
});

describe("지연 안내 문구 (T-1418)", () => {
  it("T1418-X1 ko·en 둘 다 초 숫자를 쓰고, en 에는 한글이 없다", () => {
    expect(KO.gateway.start.serviceDelayed(25)).toContain("25초");
    const en = EN.gateway.start.serviceDelayed(25);
    expect(en).toContain("25");
    expect(en).not.toMatch(/[가-힣]/);
    for (const line of EN.gateway.stop.servicePendingStopped) expect(line).not.toMatch(/[가-힣]/);
  });
});
