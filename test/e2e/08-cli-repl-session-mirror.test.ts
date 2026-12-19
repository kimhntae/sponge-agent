/**
 * E2E #8 — 같은 세션의 CLI 창끼리 run 이벤트 공유 (T-233)
 *
 * 창 1 은 InMemoryGatewayClient(WsReplClient 와 같은 프로토콜), 창 2 는 같은 Gateway 의 다른 연결이다.
 * 창 2 는 session.init 이 하듯 같은 세션 키를 연결에 기록한다.
 */
import { describe, it, expect } from "vitest";
import { createSpongeApp, type CreateSpongeAppOptions } from "../helpers/create-app.js";
import { normalizeStoreSessionKey } from "../../src/core/routing/session-key.js";

const SESSION = "project:main:cli";

function makeApp(executor: CreateSpongeAppOptions["attemptExecutor"]) {
  return createSpongeApp({ attemptExecutor: executor });
}

type Frame = { type?: string; event?: string; payload?: { stream?: string; runId?: string; data?: Record<string, unknown> } };

async function secondWindow(app: ReturnType<typeof makeApp>, attach: "session" | "other-session") {
  const second = app.gateway.openConnection();
  second.connected = true;
  if (attach === "session") second.attachSession(normalizeStoreSessionKey(SESSION));
  else second.attachSession(normalizeStoreSessionKey("project:main:cli:second"));
  second.drainOutbox();
  return second;
}

const agentFrames = (frames: unknown[]) =>
  (frames as Frame[]).filter((f) => f.type === "event" && f.event === "agent").map((f) => f.payload!);
const settle = () => new Promise((r) => setTimeout(r, 200));

describe("E2E: 같은 세션의 CLI 창끼리 run 이벤트 공유 (T-233)", () => {
  it("X1 창 1 이 보낸 run 을 같은 세션의 창 2 도 run.started(input) → chunk → run.completed 순서로 받는다", async () => {
    const app = makeApp(async (input) => {
      input.onChunk?.("hello");
      return { assistantText: "hello" };
    });
    await app.client.connect();
    const second = await secondWindow(app, "session");

    const final = await app.client.request("chat.send", { sessionKey: SESSION, message: "ping" }, { expectFinal: true });
    await settle();

    expect(final).toMatchObject({ status: "ok" });
    const received = agentFrames(second.drainOutbox());
    const streams = received.map((p) => p.stream);
    const at = (s: string) => streams.indexOf(s);
    expect(at("run.started")).toBeGreaterThan(-1);
    expect(at("run.started")).toBeLessThan(at("chunk"));
    expect(at("chunk")).toBeLessThan(at("run.completed"));
    expect(received.find((p) => p.stream === "run.started")!.data).toMatchObject({ phase: "started", input: "ping" });
    // 창 1 의 스트리밍은 지금 그대로이고, 창 2 는 창 1 과 같은 이벤트를 같은 순서로 받는다.
    const firstStreams = (app.client.takeEvents("agent") as Frame[]).map((e) => e.payload?.stream);
    expect(firstStreams).toEqual(expect.arrayContaining(["run.started", "chunk", "run.completed"]));
    // T-950 D2: 접수 직후의 lifecycle accepted 는 run 등록 전에 나가, 이제 같은 자리 창(창 2)에는 가고 자리를 기록하지 않은
    // 창 1 에는 가지 않는다 — run.started 부터는 같은 이벤트를 같은 순서로 받는다.
    const fromStart = (list: unknown[]) => list.slice(list.indexOf("run.started"));
    expect(fromStart(streams)).toEqual(fromStart(firstStreams));
  });

  it("X2 같은 프로젝트의 다른 세션을 연 창은 지금처럼 아무것도 받지 않는다", async () => {
    const app = makeApp(async (input) => {
      input.onChunk?.("only-for-window-1");
      return { assistantText: "only-for-window-1" };
    });
    await app.client.connect();
    const second = await secondWindow(app, "other-session");

    await app.client.request("chat.send", { sessionKey: SESSION, message: "ping" }, { expectFinal: true });
    await settle();

    expect(second.drainOutbox()).toEqual([]);
  });

  it("X3 연속 두 run 을 창 2 도 받고, 두 runId 는 다르며 각 run 의 이벤트가 서로의 시작~종료 사이에 끼지 않는다", async () => {
    const app = makeApp(async (input) => {
      input.onChunk?.(`echo:${input.turn}`);
      return { assistantText: `echo:${input.turn}` };
    });
    await app.client.connect();
    const second = await secondWindow(app, "session");

    await app.client.request("chat.send", { sessionKey: SESSION, message: "first" }, { expectFinal: true });
    await app.client.request("chat.send", { sessionKey: SESSION, message: "second" }, { expectFinal: true });
    await settle();

    const received = agentFrames(second.drainOutbox()).filter((p) => p.stream !== "lifecycle");
    const starts = received.filter((p) => p.stream === "run.started");
    expect(starts.map((p) => p.data?.["input"])).toEqual(["first", "second"]);
    expect(starts[0]!.runId).not.toBe(starts[1]!.runId);
    const order = received.map((p) => p.runId);
    const firstRun = starts[0]!.runId;
    const lastOfFirst = order.lastIndexOf(firstRun);
    const firstOfSecond = order.indexOf(starts[1]!.runId);
    expect(lastOfFirst).toBeLessThan(firstOfSecond);
  });
});
