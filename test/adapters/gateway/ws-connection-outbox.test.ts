import { describe, expect, it } from "vitest";
import { InMemoryWsConnection } from "../../../src/adapters/gateway/ws-connection.js";
import { createAgentGateway } from "../../helpers/create-app.js";

// 연결의 프레임 출구는 하나다 — onPush 가 있으면 그리로만, 없을 때만 outbox (T-539).
describe("InMemoryWsConnection — 프레임 출구 (T-539)", () => {
  it("onPush 연결은 push 한 프레임을 순서대로 onPush 로만 보낸다", () => {
    const { gateway } = createAgentGateway();
    const sent: unknown[] = [];
    const conn = new InMemoryWsConnection(gateway, { onPush: (frame) => sent.push(frame) });
    sent.length = 0; // connect.challenge
    conn.push({ n: 1 });
    conn.push({ n: 2 });
    conn.push({ n: 3 });
    expect(sent).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
  });

  it("onPush 연결은 1000 프레임을 보내도 outbox 에 남기지 않는다", () => {
    const { gateway } = createAgentGateway();
    const conn = new InMemoryWsConnection(gateway, { onPush: () => {} });
    for (let i = 0; i < 1000; i += 1) conn.push({ type: "event", event: "agent", payload: { i } });
    expect(conn.drainOutbox()).toEqual([]);
  });

  it("onPush 없는 연결은 outbox 에 모아 drainOutbox 로 한 번만 꺼낸다", () => {
    const { gateway } = createAgentGateway();
    const conn = gateway.openConnection();
    conn.drainOutbox(); // connect.challenge
    conn.push({ n: 1 });
    conn.push({ n: 2 });
    expect(conn.drainOutbox()).toEqual([{ n: 1 }, { n: 2 }]);
    expect(conn.drainOutbox()).toEqual([]);
  });
});
