import { describe, it, expect } from "vitest";
import { PERMISSION_CHALLENGE_METHOD } from "../../../src/contracts/gateway/payloads.js";
import { createAgentGateway } from "../../helpers/create-app.js";
import type { ApprovalRequest } from "../../../src/contracts/security/approval.js";

const bashRequest = (command: string): ApprovalRequest => ({
  kind: "bash",
  toolName: "bash",
  mode: "write",
  accesses: [],
  command,
  scopes: ["once"],
});

describe("InMemoryWsGateway.pushApprovalToRun", () => {
  it("등록된 runId → connId로 연결을 찾아 confirm req를 전달하고 응답을 기다린다", async () => {
    const { gateway } = createAgentGateway();
    const conn = gateway.openConnection();
    conn.connected = true;
    conn.drainOutbox(); // connect.challenge 초기 프레임 제거

    gateway.registerRun("run-1", conn.connId);
    const resultPromise = gateway.pushApprovalToRun("run-1", "req-1", bashRequest("rm -rf /tmp"));

    const frames = conn.drainOutbox();
    expect(frames).toHaveLength(1);
    const frame = frames[0] as Record<string, unknown>;
    expect(frame["type"]).toBe("req");
    expect(frame["method"]).toBe(PERMISSION_CHALLENGE_METHOD);
    expect(frame["id"]).toBe("req-1");

    conn.handlePermissionResponse("req-1", true);
    await expect(resultPromise).resolves.toBe("once");
  });

  it("거부 응답 시 deny로 resolve된다", async () => {
    const { gateway } = createAgentGateway();
    const conn = gateway.openConnection();
    conn.connected = true;
    conn.drainOutbox();

    gateway.registerRun("run-2", conn.connId);
    const resultPromise = gateway.pushApprovalToRun("run-2", "req-2", bashRequest("cat /etc/passwd"));
    conn.handlePermissionResponse("req-2", false);
    await expect(resultPromise).resolves.toBe("deny");
  });

  it("미등록 runId는 표면 없음(undefined) — 라우터가 거부한다 (fail-closed)", () => {
    const { gateway } = createAgentGateway();
    const result = gateway.pushApprovalToRun("no-such-run", "req-3", bashRequest("ls"));
    expect(result).toBeUndefined();
  });

  it("등록된 connId의 연결이 이미 닫혀 있으면 표면 없음(undefined)", () => {
    const { gateway } = createAgentGateway();
    const conn = gateway.openConnection();
    conn.connected = true;
    gateway.registerRun("run-3", conn.connId);
    conn.close(1000, "test close");

    const result = gateway.pushApprovalToRun("run-3", "req-4", bashRequest("ls"));
    expect(result).toBeUndefined();
  });

  it("T-1160 답한 창의 connId·종류·답·걸린 시간을 한 줄 남기고 경로·명령 원문은 남기지 않는다", async () => {
    const { gateway, logger } = createAgentGateway();
    const conn = gateway.openConnection();
    conn.connected = true;
    conn.drainOutbox();

    gateway.registerRun("run-log", conn.connId);
    const resultPromise = gateway.pushApprovalToRun("run-log", "req-log", bashRequest("cat /secret/token"));
    conn.handlePermissionResponse("req-log", true);
    await resultPromise;

    const lines = logger.snapshot().filter((entry) => entry.event === "gateway.approval.answered");
    expect(lines).toHaveLength(1);
    const line = lines[0] as unknown as Record<string, unknown>;
    expect(line["kind"]).toBe("bash");
    expect(line["answer"]).toBe("once");
    expect(line["connId"]).toBe(conn.connId);
    expect(typeof line["elapsedMs"]).toBe("number");
    expect(JSON.stringify(line)).not.toContain("/secret/token");
  });
});
