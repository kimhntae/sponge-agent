/**
 * T-1639 — Chrome 제어 포트 조회의 두 제한(요청 2 s·전체 15 s)은 주입된 AwakeTimer 로 잰다
 * (journal 20261127_t1639-awake-sandbox-chrome, design §5 C1~C6).
 *
 * 가짜 타이머는 테스트가 `fire()` 를 불러야만 시간 초과가 난다. 로컬 http 서버가 `/json/version` 을 흉내 낸다.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { discoverChrome } from "../../../src/platform/browser/fleet-node.js";
import type { AwakeTimer } from "../../../src/platform/clock/wake-signal.js";

type Armed = { ms: number; fire: () => void; cancelled: number };

function fakeTimer(): { timer: AwakeTimer; armed: Armed[] } {
  const armed: Armed[] = [];
  const timer: AwakeTimer = {
    awakeTimeout(ms, fire) {
      const entry: Armed = { ms, fire, cancelled: 0 };
      armed.push(entry);
      return () => {
        entry.cancelled += 1;
      };
    },
  };
  return { timer, armed };
}

type Handler = (req: IncomingMessage, res: ServerResponse, n: number) => void;

let server: Server | undefined;
async function serve(handler: Handler): Promise<{ port: number; requests: () => number }> {
  let n = 0;
  server = createServer((req, res) => handler(req, res, ++n));
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, requests: () => n };
}

const answer = (res: ServerResponse, port: number, host = "127.0.0.1"): void => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ Browser: "Chrome/130", webSocketDebuggerUrl: `ws://${host}:${String(port)}/devtools/browser/abc` }));
};
const notYet = (res: ServerResponse): void => {
  res.writeHead(503);
  res.end();
};

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(check()).toBe(true);
}

afterEach(async () => {
  vi.restoreAllMocks();
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

describe("T-1639 Chrome 제어 포트 조회는 깨어 있는 시간", () => {
  it("T-1639 C1 성공하면 주소를 돌려주고, 걸린 타이머(전체 15 s 하나 + 요청마다 2 s)는 모두 한 번씩 cancel", async () => {
    const { timer, armed } = fakeTimer();
    const { port } = await serve((_req, res, n) => (n < 3 ? notYet(res) : answer(res, port)));
    const url = await discoverChrome(port, { timer });
    expect(url).toBe(`ws://127.0.0.1:${String(port)}/devtools/browser/abc`);
    expect(armed[0]!.ms).toBe(15_000);
    expect(armed.slice(1).map((a) => a.ms)).toEqual([2_000, 2_000, 2_000]);
    expect(armed.every((a) => a.cancelled === 1)).toBe(true);
  });

  it("T-1639 C2 벽시계가 기한을 넘겨도 fire 가 없으면 실패하지 않는다", async () => {
    const { timer, armed } = fakeTimer();
    const realNow = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(realNow + 3_600_000);
    const { port } = await serve((_req, res, n) => (n < 4 ? notYet(res) : answer(res, port)));
    await expect(discoverChrome(port, { timer })).resolves.toContain(`127.0.0.1:${String(port)}`);
    expect(armed[0]!.cancelled).toBe(1);
  });

  it("T-1639 C3 전체 기한이 울리면 기존 문구로 실패하고 더 묻지 않는다", async () => {
    const { timer, armed } = fakeTimer();
    const { port, requests } = await serve((_req, res) => notYet(res));
    const pending = discoverChrome(port, { timer });
    await until(() => requests() >= 1);
    armed[0]!.fire();
    await expect(pending).rejects.toThrow(`Chrome did not open its control port ${String(port)}`);
    const after = requests();
    await new Promise((r) => setTimeout(r, 200));
    expect(requests()).toBe(after);
    expect(armed.every((a) => a.cancelled === 1)).toBe(true);
  });

  it("T-1639 C4 요청 제한이 울리면 그 요청만 끊고 다시 묻는다", async () => {
    const { timer, armed } = fakeTimer();
    // The first request hangs; the second one answers.
    const { port, requests } = await serve((_req, res, n) => (n === 1 ? undefined : answer(res, port)));
    const pending = discoverChrome(port, { timer });
    // Fire only once the first request is really hanging at the server.
    await until(() => requests() >= 1);
    expect(armed).toHaveLength(2);
    armed[1]!.fire();
    await expect(pending).resolves.toContain(`127.0.0.1:${String(port)}`);
    expect(armed.length).toBeGreaterThanOrEqual(3);
    expect(armed.every((a) => a.cancelled === 1)).toBe(true);
  });

  it("T-1639 C5 다른 곳을 가리키는 주소는 시간 초과가 아니라 기존 오류로 바로 끝난다", async () => {
    const { timer, armed } = fakeTimer();
    const { port } = await serve((_req, res) => answer(res, port, "10.0.0.1"));
    await expect(discoverChrome(port, { timer })).rejects.toThrow("control endpoint points elsewhere");
    expect(armed[0]!.cancelled).toBe(1);
    expect(armed.every((a) => a.cancelled === 1)).toBe(true);
  });

  it("T-1639 C6 timeoutMs 옵션이 전체 기한이 된다", async () => {
    const { timer, armed } = fakeTimer();
    const { port } = await serve((_req, res) => answer(res, port));
    await discoverChrome(port, { timer, timeoutMs: 777 });
    expect(armed[0]!.ms).toBe(777);
  });
});
