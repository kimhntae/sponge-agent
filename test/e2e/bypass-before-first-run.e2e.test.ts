/**
 * 첫 메시지 전의 `/bypass on` (PM-14).
 *
 * 세션의 채널 종류는 run 이 돌 때만 기록됐다 — CLI 가 연결만 한 세션은 채널을 "모름"으로 읽어 `bypass.set` 이
 * "CLI 세션에서만"으로 거부했다. 연결(`session.init`)이 채널 종류를 남기는지는 실제 조립을 띄워야 확인된다.
 */
import { afterEach, describe, expect, it } from "vitest";
import { boot, connectClient, failureOf, type Booted, type Frame } from "../helpers/gateway-boot.js";

let app: Booted | undefined;
let client: Awaited<ReturnType<typeof connectClient>> | undefined;
afterEach(async () => {
  client?.close();
  if (app) {
    await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    await app.running.dispose();
    app.cleanup();
  }
  app = undefined;
  client = undefined;
});

async function bootAndConnect() {
  app = await boot({});
  client = await connectClient(app.port);
  return client;
}

const payloadOf = (response: Frame): Frame => (response["payload"] ?? {}) as Frame;

describe("첫 메시지 전의 /bypass on", () => {
  it("PM-14 session.init 만 한 세션에서 bypass.set on 이 통과하고, 리셋 뒤에는 꺼졌다가 다시 켜진다", async () => {
    const c = await bootAndConnect();
    const sessionKey = String(payloadOf(await c.request("session.init", { cwd: "/tmp" }))["sessionKey"]);

    const turnedOn = await c.request("bypass.set", { sessionKey, on: true });
    expect(failureOf(turnedOn)).toBeUndefined();
    expect(payloadOf(turnedOn)["on"]).toBe(true);
    expect(payloadOf(await c.request("bypass.get", { sessionKey }))["on"]).toBe(true);

    expect(failureOf(await c.request("sessions.reset", { sessionKey }))).toBeUndefined();
    expect(payloadOf(await c.request("bypass.get", { sessionKey }))["on"]).toBe(false);
    const again = await c.request("bypass.set", { sessionKey, on: true });
    expect(failureOf(again)).toBeUndefined();
    expect(payloadOf(again)["on"]).toBe(true);
  });

  it("PM-14 Telegram 키 모양의 세션은 붙지 못하고 bypass 도 켜지지 않는다", async () => {
    const c = await bootAndConnect();
    const sessionKey = "project:main:tg:-1001234567890";

    const attached = await c.request("session.init", { cwd: "/tmp", sessionKey });
    expect(failureOf(attached) !== undefined || payloadOf(attached)["ok"] === false).toBe(true);

    expect(failureOf(await c.request("bypass.set", { sessionKey, on: true }))).toBeDefined();
    expect(payloadOf(await c.request("bypass.get", { sessionKey }))["on"]).toBe(false);
  });
});
