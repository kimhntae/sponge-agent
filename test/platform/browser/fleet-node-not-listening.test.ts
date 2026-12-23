/**
 * T-2189 — `discoverChrome` 은 한도가 지나면 fleet 이 다시 물을지 가르는 `ChromeNotListeningError` 로 끝난다. 문구와 15초는 그대로다.
 */
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { ChromeNotListeningError } from "../../../src/platform/browser/fleet.js";
import { discoverChrome } from "../../../src/platform/browser/fleet-node.js";
import type { AwakeTimer } from "../../../src/platform/clock/wake-signal.js";

let server: Server | undefined;

async function serve(answer: (res: ServerResponse, port: number) => void): Promise<{ port: number; asked: Promise<void> }> {
  let seen!: () => void;
  const asked = new Promise<void>((resolve) => {
    seen = resolve;
  });
  let port = 0;
  const created = createServer((_req, res) => {
    seen();
    answer(res, port);
  });
  server = created;
  await new Promise<void>((resolve) => created.listen(0, "127.0.0.1", resolve));
  port = (created.address() as AddressInfo).port;
  return { port, asked };
}

function fakeTimer(): { timer: AwakeTimer; armed: Array<{ ms: number; fire: () => void }> } {
  const armed: Array<{ ms: number; fire: () => void }> = [];
  return { armed, timer: { awakeTimeout: (ms, fire) => (armed.push({ ms, fire }), () => undefined) } };
}

afterEach(async () => {
  const closing = server;
  server = undefined;
  closing?.closeAllConnections();
  await new Promise<void>((resolve) => (closing ? closing.close(() => resolve()) : resolve()));
});

describe("T-2189 조종 포트 조회의 끝", () => {
  it("T-2189 C11 한도가 지나면 ChromeNotListeningError — 문구와 15초는 그대로", async () => {
    const { timer, armed } = fakeTimer();
    const { port, asked } = await serve((res) => {
      res.writeHead(503);
      res.end();
    });
    const pending = discoverChrome(port, { timer }).catch((error: unknown) => error);
    await asked;
    armed[0]!.fire();
    const error = await pending;
    expect(error).toBeInstanceOf(ChromeNotListeningError);
    expect(error).toHaveProperty("message", `Chrome did not open its control port ${String(port)}`);
    expect(armed[0]!.ms).toBe(15_000);
  });

  it("T-2189 C12 다른 곳을 가리키는 주소는 다시 묻지 않을 오류다", async () => {
    const { timer } = fakeTimer();
    const { port } = await serve((res, own) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ Browser: "Chrome/130", webSocketDebuggerUrl: `ws://10.0.0.1:${String(own)}/devtools/browser/abc` }));
    });
    const error = await discoverChrome(port, { timer }).catch((caught: unknown) => caught);
    expect(error).toHaveProperty("message", "control endpoint points elsewhere");
    expect(error).not.toBeInstanceOf(ChromeNotListeningError);
  });
});
