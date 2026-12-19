/**
 * Gateway 기동 — 첫 접속 한도(T-1314)가 실제 조립에 걸려 있는지.
 *
 * 한도 타이머는 대역(`firstClientTimer`)으로 받아 테스트가 직접 발화한다 — 실제 60초를 기다리지 않는다.
 * 본다: 조립이 끝난 뒤 한도 값으로 한 번 걸린다 · 아무도 안 붙으면 발화 때 `first-client-timeout` 으로 종료 절차가 돈다 ·
 * 클라이언트가 붙어 있으면 종료하지 않는다 · 조립을 거두는 dispose 가 타이머를 푼다.
 */
import { describe, expect, it } from "vitest";
import { boot, connectClient, type Booted } from "../helpers/gateway-boot.js";
import { GATEWAY_FIRST_CLIENT_LIMIT_MS, GATEWAY_FIRST_CLIENT_RECHECK_MS } from "../../src/core/gateway/first-client-limit.js";
import type { FirstClientTimer } from "../../src/entrypoints/gateway/keep-alive.js";

/** 걸린 타이머를 붙잡는 대역. */
function captureTimer() {
  const armed: Array<{ fire: () => void; ms: number; cancelled: boolean }> = [];
  const timer: FirstClientTimer = (onLimit, ms) => {
    const entry = { fire: onLimit, ms, cancelled: false };
    armed.push(entry);
    return () => { entry.cancelled = true; };
  };
  return { timer, armed };
}

async function until(condition: () => boolean, label: string): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > 10_000) throw new Error(`기다림 초과: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const shutdownLogs = (app: Booted) => app.logs().filter((entry) => entry.event === "gateway.shutdown");

describe("첫 접속 한도 — 실제 조립 (T-1314)", () => {
  it("T-1314 조립이 한도 값으로 타이머를 한 번 걸고, 아무도 안 붙은 채 한도가 지나면 first-client-timeout 으로 끝난다", async () => {
    const { timer, armed } = captureTimer();
    const app = await boot({}, { firstClientTimer: timer });
    try {
      expect(armed.map((entry) => entry.ms)).toEqual([GATEWAY_FIRST_CLIENT_LIMIT_MS]);
      armed[0]!.fire();
      await until(() => app.exits.length > 0, "종료 절차").catch((error: unknown) => {
        const idle = app.logs().filter((entry) => String(entry.event).startsWith("gateway.idle") || entry.event === "gateway.shutdown");
        throw new Error(`${String(error)} — ${JSON.stringify(idle)}`);
      });
      expect(app.exits).toEqual([0]);
      // 기동 직후 시스템 작업이 돌고 있으면 한도 판정이 남기고, 그 작업이 끝날 때의 재판정이 끝낸다 — 어느 쪽이든 idle 종료다.
      const [shutdownLog] = shutdownLogs(app);
      expect(shutdownLogs(app)).toHaveLength(1);
      expect(shutdownLog).toMatchObject({ reason: "idle" });
      expect(["first-client-timeout", "maintenance-ended"]).toContain(shutdownLog?.["trigger"]);
      expect(app.logs().filter((entry) => entry.event === "gateway.idle" && entry["reason"] === "no-client-yet")).toHaveLength(1);
    } finally {
      await app.running.dispose();
      app.cleanup();
    }
  });

  it("T-1314 한도 안에 클라이언트가 붙어 있으면 한도가 지나도 끝나지 않는다", async () => {
    const { timer, armed } = captureTimer();
    const app = await boot({}, { firstClientTimer: timer });
    const client = await connectClient(app.port);
    try {
      armed[0]!.fire();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(app.exits).toEqual([]);
      expect(shutdownLogs(app)).toEqual([]);
    } finally {
      client.close();
      await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      await app.running.dispose();
      app.cleanup();
    }
  });

  it("T-1314 같은 프로세스에서 조립을 거두는 dispose 가 타이머를 푼다", async () => {
    const { timer, armed } = captureTimer();
    const app = await boot({}, { firstClientTimer: timer });
    try {
      await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      await app.running.dispose();
      expect(armed[0]!.cancelled).toBe(true);
    } finally {
      app.cleanup();
    }
  });
});

const deferredLogs = (app: Booted) => app.logs().filter((entry) => entry.event === "gateway.idle.deferred");
const noClientLogs = (app: Booted) => app.logs().filter((entry) => entry.event === "gateway.idle" && entry["reason"] === "no-client-yet");
const LAUNCHER = 4242;

describe("첫 접속 한도 — 띄운 프로세스가 살아 있으면 미룬다, 실제 조립 (T-2083)", () => {
  it("T-2083 C16 launcher 가 살아 있으면(실제 signal 0 — 이 테스트 프로세스) 한도가 지나도 끝나지 않고 재확인 간격으로 다시 걸며, 미룸 로그는 한 번이다", async () => {
    const { timer, armed } = captureTimer();
    const app = await boot({}, { firstClientTimer: timer, launcherPid: process.pid });
    try {
      expect(armed.map((entry) => entry.ms)).toEqual([GATEWAY_FIRST_CLIENT_LIMIT_MS]);
      armed[0]!.fire();
      armed[1]!.fire();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(armed.map((entry) => entry.ms)).toEqual([GATEWAY_FIRST_CLIENT_LIMIT_MS, GATEWAY_FIRST_CLIENT_RECHECK_MS, GATEWAY_FIRST_CLIENT_RECHECK_MS]);
      expect(app.exits).toEqual([]);
      expect(shutdownLogs(app)).toEqual([]);
      expect(noClientLogs(app)).toEqual([]);
      expect(deferredLogs(app)).toHaveLength(1);
      expect(deferredLogs(app)[0]).toMatchObject({ reason: "launcher-alive", launcherPid: process.pid });
    } finally {
      await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      await app.running.dispose();
      app.cleanup();
    }
  });

  it("T-2083 C17 미루는 동안 launcher 가 죽으면 다음 확인에서 no-client-yet 판정으로 끝난다 — 고아는 남지 않는다(T-1314 보존)", async () => {
    const { timer, armed } = captureTimer();
    let alive = true;
    const app = await boot({}, { firstClientTimer: timer, launcherPid: LAUNCHER, isLauncherAlive: (pid) => pid === LAUNCHER && alive });
    try {
      armed[0]!.fire();
      expect(app.exits).toEqual([]);
      alive = false;
      armed[1]!.fire();
      await until(() => app.exits.length > 0, "종료 절차");
      expect(app.exits).toEqual([0]);
      expect(shutdownLogs(app)).toHaveLength(1);
      expect(shutdownLogs(app)[0]).toMatchObject({ reason: "idle" });
      expect(["first-client-timeout", "maintenance-ended"]).toContain(shutdownLogs(app)[0]?.["trigger"]);
      expect(noClientLogs(app)).toHaveLength(1);
      expect(armed).toHaveLength(2);
    } finally {
      await app.running.dispose();
      app.cleanup();
    }
  });

  it("T-2083 C18 launcher 가 없으면(서비스·pnpm gateway — 진입점이 env 에서 못 읽음) 한도에서 바로 판정하고 미룸 로그가 없다", async () => {
    const { timer, armed } = captureTimer();
    let asked = 0;
    const app = await boot({}, { firstClientTimer: timer, isLauncherAlive: () => { asked += 1; return true; } });
    try {
      armed[0]!.fire();
      await until(() => app.exits.length > 0, "종료 절차");
      expect(app.exits).toEqual([0]);
      expect(asked).toBe(0);
      expect(deferredLogs(app)).toEqual([]);
      expect(noClientLogs(app)).toHaveLength(1);
    } finally {
      await app.running.dispose();
      app.cleanup();
    }
  });

  it("T-2083 C19 미루는 동안 클라이언트가 붙고 그 뒤 launcher 가 죽어도 끝나지 않는다", async () => {
    const { timer, armed } = captureTimer();
    let alive = true;
    const app = await boot({}, { firstClientTimer: timer, launcherPid: LAUNCHER, isLauncherAlive: () => alive });
    const pending: Array<{ close: () => void }> = [];
    try {
      armed[0]!.fire();
      pending.push(await connectClient(app.port));
      alive = false;
      armed[1]!.fire();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(app.exits).toEqual([]);
      expect(shutdownLogs(app)).toEqual([]);
      expect(noClientLogs(app)).toEqual([]);
    } finally {
      for (const client of pending) client.close();
      await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      await app.running.dispose();
      app.cleanup();
    }
  });
});
