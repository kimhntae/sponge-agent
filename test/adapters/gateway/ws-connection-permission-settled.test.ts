import { describe, it, expect } from "vitest";
import { InMemoryWsConnection } from "../../../src/adapters/gateway/ws-connection.js";
import { PERMISSION_SETTLED_EVENT } from "../../../src/contracts/gateway/session-switched.js";
import { createAgentGateway } from "../../helpers/create-app.js";
import type { ApprovalRequest } from "../../../src/contracts/security/approval.js";

/** T-234 — 다른 창이 답한 승인의 대기를 끝내고, 늦은 답을 오류 없이 삼키고, 닫힌 창의 대기를 푼다. */
const request: ApprovalRequest = {
  kind: "bash",
  toolName: "bash",
  mode: "write",
  accesses: [],
  command: "ls /",
  scopes: ["once"],
};

function connected() {
  const { gateway, logger } = createAgentGateway();
  const conn = new InMemoryWsConnection(gateway);
  conn.connected = true;
  conn.drainOutbox();
  return { conn, logger };
}

describe("InMemoryWsConnection — 다른 창에서 끝난 승인 (T-234)", () => {
  it("W1 settlePermission 은 대기를 unavailable 로 끝내고 permissionSettled 를 보내며, 늦은 res 는 프레임 0·오류 로그 0", async () => {
    const { conn, logger } = connected();
    const wait = conn.pushPermissionChallenge("req-1", request);
    conn.drainOutbox();

    conn.settlePermission("req-1", "answered");
    await expect(wait).resolves.toBe("unavailable");
    expect(conn.drainOutbox()).toEqual([
      { type: "event", event: PERMISSION_SETTLED_EVENT, payload: { requestId: "req-1", reason: "answered" } },
    ]);

    conn.receive({ type: "res", id: "req-1", ok: true, payload: { allowed: true, scope: "once" } });
    expect(conn.drainOutbox()).toEqual([]);
    const logged = logger.snapshot() as Array<Record<string, unknown>>;
    expect(logged.filter((e) => e["level"] === "error" || e["level"] === "warn")).toEqual([]);
  });

  it("W1b 기다리지 않는 requestId 에 settlePermission 은 아무것도 보내지 않는다", () => {
    const { conn } = connected();
    conn.settlePermission("nope", "answered");
    expect(conn.drainOutbox()).toEqual([]);
  });

  it("W2 대기 2건 중 연결이 닫히면 두 대기 모두 unavailable 로 풀린다", async () => {
    const { conn } = connected();
    const first = conn.pushPermissionChallenge("req-1", request);
    const second = conn.pushPermissionChallenge("req-2", request);

    conn.close(1000, "window closed");

    await expect(first).resolves.toBe("unavailable");
    await expect(second).resolves.toBe("unavailable");
  });
});
