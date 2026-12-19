import { describe, it, expect, vi, afterEach } from "vitest";
import { PERMISSION_CHALLENGE_METHOD } from "../../../src/contracts/gateway/payloads.js";
import { PERMISSION_SETTLED_EVENT } from "../../../src/contracts/gateway/session-switched.js";
import { createApprovalRouter } from "../../../src/app/security/approval-router.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import type { ApprovalRequest } from "../../../src/contracts/security/approval.js";
import { createAgentGateway } from "../../helpers/create-app.js";

/**
 * T-234 — 승인 요청은 run 의 세션 창 모두(∪ 낸 창)에 같은 requestId 로 뜨고, 먼저 답한 창의 답을 쓴다.
 */
const K = normalizeStoreSessionKey("project:p1:cli:main");
const K2 = normalizeStoreSessionKey("project:p2:cli:main");

type Gateway = ReturnType<typeof createAgentGateway>["gateway"];

const bashRequest: ApprovalRequest = {
  kind: "bash",
  toolName: "bash",
  mode: "write",
  accesses: [],
  command: "rm -rf /tmp/x",
  scopes: ["once"],
};

function open(gateway: Gateway, sessionKey?: typeof K) {
  const conn = gateway.openConnection();
  conn.connected = true;
  if (sessionKey) conn.attachSession(sessionKey);
  conn.drainOutbox();
  return conn;
}

const challenges = (conn: ReturnType<typeof open>) =>
  conn.drainOutbox().filter((f) => (f as { method?: string }).method === PERMISSION_CHALLENGE_METHOD) as Array<{ id: string }>;
const settledEvents = (frames: unknown[]) =>
  frames.filter((f) => (f as { event?: string }).event === PERMISSION_SETTLED_EVENT) as Array<{ payload: { requestId: string; reason?: string } }>;

afterEach(() => {
  vi.useRealTimers();
});

describe("InMemoryWsGateway.pushApprovalToRun — 세션의 창 모두에, 먼저 답한 쪽 (T-234)", () => {
  it("G1 세션 A 의 두 창이 같은 requestId 로 승인 요청을 받고, 세션 B 의 창은 0 개다", () => {
    const { gateway } = createAgentGateway();
    const a1 = open(gateway, K);
    const a2 = open(gateway, K);
    const b = open(gateway, K2);
    gateway.registerRun("r1", a1.connId);

    void gateway.pushApprovalToRun("r1", "req-1", bashRequest, K);

    expect(challenges(a1).map((f) => f.id)).toEqual(["req-1"]);
    expect(challenges(a2).map((f) => f.id)).toEqual(["req-1"]);
    expect(challenges(b)).toHaveLength(0);
  });

  it("G2 낸 창이 다른 세션으로 옮겼어도 낸 창과 세션 A 의 창이 창마다 한 번씩 받는다", () => {
    const { gateway } = createAgentGateway();
    const submitter = open(gateway, K);
    const other = open(gateway, K);
    gateway.registerRun("r1", submitter.connId);
    submitter.attachSession(K2);

    void gateway.pushApprovalToRun("r1", "req-1", bashRequest, K);

    expect(challenges(submitter)).toHaveLength(1);
    expect(challenges(other)).toHaveLength(1);
  });

  it("G3 창1 allow 뒤 창2 deny — 결과는 allow 하나, 창2 에만 permissionSettled 1회", async () => {
    const { gateway } = createAgentGateway();
    const a1 = open(gateway, K);
    const a2 = open(gateway, K);
    gateway.registerRun("r1", a1.connId);
    const answer = gateway.pushApprovalToRun("r1", "req-1", bashRequest, K);
    a1.drainOutbox();
    a2.drainOutbox();

    a1.handlePermissionResponse("req-1", true, "once");
    await expect(answer).resolves.toBe("once");

    const a2Frames = a2.drainOutbox();
    expect(settledEvents(a2Frames).map((f) => f.payload.requestId)).toEqual(["req-1"]);
    expect(settledEvents(a2Frames).map((f) => f.payload.reason)).toEqual(["answered"]);
    expect(settledEvents(a1.drainOutbox())).toHaveLength(0);

    // 늦은 답은 삼켜진다 — 처리됐다고 답하고(일반 요청으로 넘기지 않음) 결과는 그대로.
    expect(a2.handlePermissionResponse("req-1", false)).toBe(true);
    await expect(answer).resolves.toBe("once");
  });

  it("G4 창1 이 닫혀(unavailable) 도 첫 답으로 치지 않고, 창2 의 deny 가 결과다", async () => {
    const { gateway } = createAgentGateway();
    const a1 = open(gateway, K);
    const a2 = open(gateway, K);
    gateway.registerRun("r1", a1.connId);
    const answer = gateway.pushApprovalToRun("r1", "req-1", bashRequest, K);

    a1.close(1000, "window closed");
    a2.handlePermissionResponse("req-1", false);

    await expect(answer).resolves.toBe("deny");
  });

  it("G5 창 둘 다 닫히면 Promise 는 pending 이고, 라우터의 시간 초과가 거부한다", async () => {
    vi.useFakeTimers();
    const { gateway } = createAgentGateway();
    const a1 = open(gateway, K);
    const a2 = open(gateway, K);
    gateway.registerRun("r1", a1.connId);
    const router = createApprovalRouter({
      timeoutMs: 1_000,
      surfaces: [(request, ctx) => gateway.pushApprovalToRun(ctx.runId!, "req-1", request, ctx.sessionKey)],
    });
    let settled = false;
    const decision = router.request(bashRequest, { sessionKey: K, channelType: "cli", runId: "r1" }).then((v) => {
      settled = true;
      return v;
    });

    a1.close(1000, "closed");
    a2.close(1000, "closed");
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(decision).resolves.toBe("unanswered");
  });

  it("G6 낸 창이 닫혔고 같은 세션의 다른 창도 없으면 지금처럼 undefined", () => {
    const { gateway } = createAgentGateway();
    const a1 = open(gateway, K);
    gateway.registerRun("r1", a1.connId);
    a1.close(1000, "closed");

    expect(gateway.pushApprovalToRun("r1", "req-1", bashRequest, K)).toBeUndefined();
  });

  it("G6b 낸 창이 닫혀도 같은 세션의 다른 창이 있으면 그 창이 받는다", async () => {
    const { gateway } = createAgentGateway();
    const a1 = open(gateway, K);
    const a2 = open(gateway, K);
    gateway.registerRun("r1", a1.connId);
    a1.close(1000, "closed");

    const answer = gateway.pushApprovalToRun("r1", "req-1", bashRequest, K);
    expect(answer).toBeDefined();
    expect(challenges(a2)).toHaveLength(1);
    a2.handlePermissionResponse("req-1", true, "once");
    await expect(answer).resolves.toBe("once");
  });

  it("G6c 세션 키 없이 부르면 낸 창 하나에만 간다(지금 동작)", () => {
    const { gateway } = createAgentGateway();
    const a1 = open(gateway, K);
    const a2 = open(gateway, K);
    gateway.registerRun("r1", a1.connId);

    void gateway.pushApprovalToRun("r1", "req-1", bashRequest);

    expect(challenges(a1)).toHaveLength(1);
    expect(challenges(a2)).toHaveLength(0);
  });

  it("G6d 연결이 내지 않은 run 은 같은 키의 창이 있어도 undefined (fail-closed)", () => {
    const { gateway } = createAgentGateway();
    open(gateway, K);
    expect(gateway.pushApprovalToRun("cron-run", "req-1", bashRequest, K)).toBeUndefined();
  });
});

describe("InMemoryWsGateway.pushToSession (T-234)", () => {
  it("G7 except 창을 뺀 같은 키의 창 모두에, 다른 키에는 0", () => {
    const { gateway } = createAgentGateway();
    const a1 = open(gateway, K);
    const a2 = open(gateway, K);
    const a3 = open(gateway, K);
    const b = open(gateway, K2);

    const delivered = gateway.pushToSession("project:p1:cli:main", "ev", { x: 1 }, a1.connId);

    expect(delivered).toBe(2);
    expect(a1.drainOutbox()).toHaveLength(0);
    expect(a2.drainOutbox()).toEqual([{ type: "event", event: "ev", payload: { x: 1 } }]);
    expect(a3.drainOutbox()).toHaveLength(1);
    expect(b.drainOutbox()).toHaveLength(0);
  });
});

describe("InMemoryWsGateway.pushApprovalToRun — 라우터 마감 signal 로 창을 닫는다 (T-298)", () => {
  it("G-T1 T-298 끊기면 열린 두 창 모두 settled 1회, 결과 deny, 다른 세션 창은 0", async () => {
    const { gateway } = createAgentGateway();
    const a1 = open(gateway, K);
    const a2 = open(gateway, K);
    const b = open(gateway, K2);
    gateway.registerRun("r1", a1.connId);
    const deadline = new AbortController();

    const answer = gateway.pushApprovalToRun("r1", "req-1", bashRequest, K, deadline.signal);
    a1.drainOutbox();
    a2.drainOutbox();
    deadline.abort();

    await expect(answer).resolves.toBe("deny");
    for (const conn of [a1, a2]) {
      const settled = settledEvents(conn.drainOutbox());
      expect(settled.map((e) => e.payload.requestId)).toEqual(["req-1"]);
      expect(settled.map((e) => e.payload.reason)).toEqual(["timeout"]);
    }
    expect(settledEvents(b.drainOutbox())).toHaveLength(0);
  });

  it("G-T2 T-298 이미 끊긴 signal 이면 바로 deny 로 닫는다", async () => {
    const { gateway } = createAgentGateway();
    const a1 = open(gateway, K);
    gateway.registerRun("r1", a1.connId);

    const answer = gateway.pushApprovalToRun("r1", "req-1", bashRequest, K, AbortSignal.abort());

    await expect(answer).resolves.toBe("deny");
    expect(settledEvents(a1.drainOutbox())).toHaveLength(1);
  });

  it("G-T3 T-298 답한 뒤 끊겨도 두 번 settle 하지 않고, 답한 창에는 settled 가 가지 않는다", async () => {
    const { gateway } = createAgentGateway();
    const a1 = open(gateway, K);
    const a2 = open(gateway, K);
    gateway.registerRun("r1", a1.connId);
    const deadline = new AbortController();

    const answer = gateway.pushApprovalToRun("r1", "req-1", bashRequest, K, deadline.signal);
    a1.handlePermissionResponse("req-1", true, "once");
    await expect(answer).resolves.toBe("once");
    deadline.abort();

    expect(settledEvents(a1.drainOutbox())).toHaveLength(0);
    expect(settledEvents(a2.drainOutbox())).toHaveLength(1);
  });

  it("G-T4 T-298 signal 없이 부르면 아무도 안 답할 때 promise 는 열려 있다(지금 동작)", async () => {
    const { gateway } = createAgentGateway();
    const a1 = open(gateway, K);
    gateway.registerRun("r1", a1.connId);
    let settled = false;
    void gateway.pushApprovalToRun("r1", "req-1", bashRequest, K)!.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(settledEvents(a1.drainOutbox())).toHaveLength(0);
  });

  it("G-T5 T-298 창 하나가 닫힌 상태에서 끊기면 남은 창만 settled, 결과 deny", async () => {
    const { gateway } = createAgentGateway();
    const a1 = open(gateway, K);
    const a2 = open(gateway, K);
    gateway.registerRun("r1", a1.connId);
    const deadline = new AbortController();

    const answer = gateway.pushApprovalToRun("r1", "req-1", bashRequest, K, deadline.signal);
    a1.close(1000, "closed");
    a2.drainOutbox();
    deadline.abort();

    await expect(answer).resolves.toBe("deny");
    expect(settledEvents(a2.drainOutbox())).toHaveLength(1);
  });
});
