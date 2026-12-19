import { afterEach, describe, expect, it } from "vitest";
import net from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { waitForPort, waitForProcessExit } from "../../../../src/entrypoints/sponge/commands/gateway-process.js";

// The wait loops take a `now`/`sleep` clock (the same shape as ClockDeps in gateway.ts), so the deadline branch
// is asserted without waiting. Only throwaway local servers and a child this test spawns are touched.

const servers: net.Server[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
});

function listen(port = 0): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    servers.push(server);
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

async function freePort(): Promise<number> {
  const server = await listen();
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  servers.splice(servers.indexOf(server), 1);
  return port;
}

function steppingClock(stepMs: number) {
  let t = 0;
  const sleeps: number[] = [];
  return {
    sleeps,
    clock: { now: () => (t += stepMs), sleep: async (ms: number) => void sleeps.push(ms) },
  };
}

describe("waitForPort — 주입한 시계 (T-139)", () => {
  it("마감이 지나도 포트가 안 열리면 false 이고 대기 횟수는 유한하다", async () => {
    const port = await freePort();
    const { clock, sleeps } = steppingClock(1_000);

    expect(await waitForPort(port, 3_000, clock)).toBe(false);
    expect(sleeps.length).toBeGreaterThan(0);
    expect(sleeps.length).toBeLessThan(10);
  });

  it("마감 전에 포트가 열리면 true", async () => {
    const port = await freePort();
    let opened = false;
    const clock = {
      now: () => 0,
      sleep: async () => {
        if (!opened) {
          opened = true;
          await listen(port);
        }
      },
    };

    expect(await waitForPort(port, 60_000, clock)).toBe(true);
  });

  it("첫 확인에서 열려 있으면 기다리지 않는다", async () => {
    const server = await listen();
    const { clock, sleeps } = steppingClock(1_000);

    expect(await waitForPort((server.address() as net.AddressInfo).port, 3_000, clock)).toBe(true);
    expect(sleeps).toEqual([]);
  });

  it("시계를 주지 않으면 실제 시계로 동작한다", async () => {
    const server = await listen();
    expect(await waitForPort((server.address() as net.AddressInfo).port, 1_000)).toBe(true);
  });
});

describe("waitForProcessExit — 주입한 시계 (T-139)", () => {
  it("마감이 지나도 프로세스가 살아 있으면 false", async () => {
    const { clock } = steppingClock(1_000);
    expect(await waitForProcessExit(process.pid, 3_000, clock)).toBe(false);
  });

  it("마감 전에 프로세스가 끝나면 true", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    children.push(child);
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const clock = {
      now: () => 0,
      sleep: async () => {
        child.kill("SIGKILL");
        await exited;
      },
    };

    expect(await waitForProcessExit(child.pid as number, 60_000, clock)).toBe(true);
  });
});
