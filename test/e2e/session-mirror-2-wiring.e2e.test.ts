/**
 * 같은 세션의 CLI 창끼리 승인·대화 전환·새 창 공유 — 실제 Gateway 조립 e2e (T-234 §5 E2E-1, S3·S4).
 *
 * 창 1·2 는 같은 세션 키로 session.init 한 실제 WS 연결이다. 모델은 `fetch` 대역이 대본대로 도구를 부른다 —
 * 프로젝트 밖에 쓰게 해 승인 창을 띄운다. 단위 테스트는 "승인 라우터가 세션 키를 넘기는가"·"session.init 이
 * 새 필드를 펼치는가" 같은 조립을 못 본다 — 이 파일이 그것을 본다.
 */
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PERMISSION_CHALLENGE_METHOD } from "../../src/contracts/gateway/payloads.js";
import { PERMISSION_SETTLED_EVENT, SESSION_SWITCHED_EVENT } from "../../src/contracts/gateway/session-switched.js";
import { connectClient, failureOf, type Frame } from "../helpers/gateway-boot.js";
import { OWNER_KEY, useScriptedGateway, type ScriptedClient } from "../helpers/scripted-gateway.js";

const scripted = useScriptedGateway();

const payloadOf = (frame: Frame): Frame => (frame["payload"] as Frame | undefined) ?? {};
const confirmFrames = (client: ScriptedClient): Frame[] =>
  client.frames.filter((frame) => frame["method"] === PERMISSION_CHALLENGE_METHOD);
const eventFrames = (client: ScriptedClient, event: string): Frame[] =>
  client.frames.filter((frame) => frame["type"] === "event" && frame["event"] === event);

async function waitFor<T>(what: string, probe: () => T | undefined): Promise<T> {
  for (let i = 0; i < 400; i += 1) {
    const value = probe();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function twoWindows() {
  const { app, client: first } = await scripted.launch();
  expect((await first.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
  const second = await connectClient(app.port);
  scripted.cleanups.push(() => second.close());
  expect((await second.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
  return { app, first, second };
}

describe("같은 세션의 CLI 창끼리 승인·대화 전환·새 창 (T-234) — 실제 조립", () => {
  it("E2E-1a 창 1 의 run 승인이 두 창에 같은 requestId 로 뜨고, 창 2 의 답으로 run 이 끝나며 창 1 에는 permissionSettled 가 온다", async () => {
    const { first, second } = await twoWindows();
    const target = path.join(os.tmpdir(), `sponge-t234-${String(process.pid)}-${String(Date.now())}.txt`);
    scripted.cleanups.push(async () => {
      const { rmSync } = await import("node:fs");
      rmSync(target, { force: true });
    });

    const pending = scripted.run(first, OWNER_KEY, [{ name: "write_file", input: { path: target, content: "x" } }]);
    const inFirst = await waitFor("창 1 승인 창", () => confirmFrames(first)[0]);
    const inSecond = await waitFor("창 2 승인 창", () => confirmFrames(second)[0]);
    expect(inSecond["id"]).toBe(inFirst["id"]);

    second.respond(String(inSecond["id"]), { allowed: false });
    await pending;

    const settled = await waitFor("창 1 permissionSettled", () => eventFrames(first, PERMISSION_SETTLED_EVENT)[0]);
    expect(payloadOf(settled)).toEqual({ requestId: inFirst["id"], reason: "answered" });
    expect(eventFrames(second, PERMISSION_SETTLED_EVENT)).toEqual([]);
  });

  it("E2E-1b 창 1 의 sessions.reset 뒤 창 2 에 cleared 가 오고, 창 1 에는 오지 않는다", async () => {
    const { first, second } = await twoWindows();

    expect(failureOf(await first.request("sessions.reset", { sessionKey: OWNER_KEY }))).toBeUndefined();

    const switched = await waitFor("창 2 sessionSwitched", () => eventFrames(second, SESSION_SWITCHED_EVENT)[0]);
    expect(payloadOf(switched)).toEqual({ sessionKey: OWNER_KEY, kind: "cleared" });
    expect(eventFrames(first, SESSION_SWITCHED_EVENT)).toEqual([]);
  });

  it("E2E-1c 대화가 있는 세션에 새 창 3 이 wantsRecent 로 붙으면 recent 를 받고, wantsRecent 없는 창은 받지 않는다(S4)", async () => {
    const { app, first } = await twoWindows();
    await scripted.run(first, OWNER_KEY, []);

    const third = await connectClient(app.port);
    scripted.cleanups.push(() => third.close());
    const joined = await third.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp", wantsRecent: true });
    expect(joined["ok"]).toBe(true);
    const recent = payloadOf(joined)["recent"] as Array<Record<string, unknown>>;
    expect(recent.some((line) => line["role"] === "user" && line["text"] === "hi")).toBe(true);
    // 진행 중 run 이 없으니 따라갈 run 도 없다.
    expect(payloadOf(joined)).not.toHaveProperty("activeRunId");

    const plain = await third.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" });
    expect(payloadOf(plain)).not.toHaveProperty("recent");
    expect(payloadOf(plain)).not.toHaveProperty("activeRunId");
  });

  it("S3 잘못된 wantsRecent 로 거부된 응답에는 recent·activeRunId 가 없다", async () => {
    const { first } = await twoWindows();
    const rejected = await first.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp", wantsRecent: "yes" });
    expect(payloadOf(rejected)["ok"]).toBe(false);
    expect(payloadOf(rejected)).not.toHaveProperty("recent");
    expect(payloadOf(rejected)).not.toHaveProperty("activeRunId");
  });
});
