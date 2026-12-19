import { describe, it, expect } from "vitest";
import { InMemoryWsConnection } from "../../../src/adapters/gateway/ws-connection.js";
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

function makeConnectedConnection(): InMemoryWsConnection {
  const { gateway } = createAgentGateway();
  const conn = new InMemoryWsConnection(gateway);
  conn.connected = true;
  conn.drainOutbox(); // connect.challenge 초기 프레임 제거
  return conn;
}

describe("InMemoryWsConnection — 권한 인증", () => {
  // TC-GW-01: pushPermissionChallenge → type:req method:confirm 프레임 push
  it("pushPermissionChallenge가 command·toolName을 포함한 confirm req 프레임 push", async () => {
    const conn = makeConnectedConnection();
    const promise = conn.pushPermissionChallenge("req-1", bashRequest("rm -rf /tmp"));

    const frames = conn.drainOutbox();
    expect(frames).toHaveLength(1);
    const frame = frames[0] as Record<string, unknown>;
    expect(frame["type"]).toBe("req");
    expect(frame["method"]).toBe(PERMISSION_CHALLENGE_METHOD);
    expect(frame["id"]).toBe("req-1");
    expect((frame["params"] as Record<string, unknown>)["command"]).toBe("rm -rf /tmp");
    expect((frame["params"] as Record<string, unknown>)["toolName"]).toBe("bash");

    // promise가 hang하지 않도록 응답으로 해소
    conn.handlePermissionResponse("req-1", true);
    await expect(promise).resolves.toBe("once");
  });

  // TC-GW-02: permission res 수신 → handlePermissionResponse resolve, 일반 req 처리 건너뜀
  it("permission res로 receive() 시 대기 중인 promise 처리, 일반 req로 라우팅 안 함", async () => {
    const conn = makeConnectedConnection();
    const promise = conn.pushPermissionChallenge("req-2", bashRequest("ls"));
    conn.drainOutbox();

    // 클라이언트가 permission response 전송
    conn.receive({ type: "res", id: "req-2", ok: true, payload: { allowed: true } });

    await expect(promise).resolves.toBe("once");

    // permission res 처리 후 일반 res 핸들러가 실행되지 않았는지 확인
    // (outbox에 오류 응답 없음 — 알 수 없는 res를 처리하면 에러 push 없이 무시됨)
    const frames = conn.drainOutbox();
    expect(frames).toHaveLength(0);
  });

  // TC-GW-03: connected=false 상태에서 pushPermissionChallenge → 즉시 false 반환
  it("연결 안 된 상태에서 pushPermissionChallenge 즉시 false 반환", async () => {
    const { gateway } = createAgentGateway();
    const conn = new InMemoryWsConnection(gateway);
    // connected 기본값: false

    const result = await conn.pushPermissionChallenge("req-3", bashRequest("ls"));
    expect(result).toBe("unavailable");
  });

  // TC-GW-04: 알 수 없는 id의 permission res → false 반환 후 일반 req 처리로 fall-through
  it("알 수 없는 id → handlePermissionResponse false 반환, receive()가 handleRequest로 fall-through", () => {
    const conn = makeConnectedConnection();

    // pendingPermissions에 등록되지 않은 id → false 반환 (permission으로 소비 안 됨)
    const handled = conn.handlePermissionResponse("unknown-id", true);
    expect(handled).toBe(false);

    // receive()에서 unknown id res는 permission 처리를 건너뛰고 handleRequest로 fall-through.
    // handleRequest는 type:res 프레임을 유효하지 않은 요청으로 판단하고 에러 응답을 push.
    conn.receive({ type: "res", id: "unknown-id", ok: true, payload: {} });
    const frames = conn.drainOutbox();
    const errorFrame = frames[0] as Record<string, unknown>;
    expect(errorFrame["type"]).toBe("res");
    expect(errorFrame["ok"]).toBe(false);
  });

  // Phase B D-B8 — 범위 응답과 구 클라이언트 호환
  it("T-B70 scope 응답은 그 범위로, scope 없는 allowed:true는 once로, 모르는 scope는 deny로 읽는다", async () => {
    const conn = makeConnectedConnection();
    const p1 = conn.pushPermissionChallenge("s-1", bashRequest("ls"));
    conn.receive({ type: "res", id: "s-1", ok: true, payload: { allowed: true, scope: "session" } });
    await expect(p1).resolves.toBe("session");
    const p2 = conn.pushPermissionChallenge("s-2", bashRequest("ls"));
    conn.receive({ type: "res", id: "s-2", ok: true, payload: { allowed: true, scope: "forever" } });
    await expect(p2).resolves.toBe("deny");
    const p3 = conn.pushPermissionChallenge("s-3", bashRequest("ls"));
    conn.receive({ type: "res", id: "s-3", ok: true, payload: { allowed: false, scope: "persistent" } });
    await expect(p3).resolves.toBe("deny");
  });

  // T-1547 — 응답 프레임 해석은 contracts(parsePermissionResponse). 연결은 그 결과만 쓴다.
  it("C1 대기 중인 id 의 payload 가 record 가 아니면 deny 로 풀리고 일반 처리로 가지 않는다", async () => {
    const conn = makeConnectedConnection();
    const promise = conn.pushPermissionChallenge("c-1", bashRequest("ls"));
    conn.drainOutbox();
    conn.receive({ type: "res", id: "c-1", ok: true, payload: "x" });
    await expect(promise).resolves.toBe("deny");
    expect(conn.drainOutbox()).toHaveLength(0);
  });

  it("C2 대기 없는 id 의 res 는 지금처럼 일반 처리로 fall-through", () => {
    const conn = makeConnectedConnection();
    conn.receive({ type: "res", id: "zzz", ok: true, payload: { allowed: true } });
    const frames = conn.drainOutbox() as Record<string, unknown>[];
    expect(frames[0]?.["type"]).toBe("res");
    expect(frames[0]?.["ok"]).toBe(false);
  });

  it("C3 id 가 문자열이 아닌 res 는 권한 응답이 아니다 — 대기는 그대로", async () => {
    const conn = makeConnectedConnection();
    const promise = conn.pushPermissionChallenge("7", bashRequest("ls"));
    conn.drainOutbox();
    conn.receive({ type: "res", id: 7, ok: true, payload: { allowed: true } });
    expect(conn.handlePermissionResponse("7", true, "session")).toBe(true);
    await expect(promise).resolves.toBe("session");
  });

  it("T-B71 경로 승인 프레임은 구 CLI용 command 요약과 새 필드(mode·paths·scopes)를 함께 싣는다", () => {
    const conn = makeConnectedConnection();
    void conn.pushPermissionChallenge("p-1", {
      kind: "path",
      toolName: "read_file",
      mode: "read",
      accesses: [{ path: "/outside/a.txt", mode: "read" }],
      scopes: ["once", "session"],
    });
    const params = (conn.drainOutbox()[0] as Record<string, Record<string, unknown>>)["params"]!;
    expect(params["command"]).toContain("/outside/a.txt");
    expect(params["paths"]).toEqual([{ path: "/outside/a.txt", mode: "read" }]);
    expect(params["scopes"]).toEqual(["once", "session"]);
    conn.handlePermissionResponse("p-1", false);
  });
});

describe("InMemoryWsConnection — 폴더 전체 답 (PM-09, §5 F-45·F-46)", () => {
  const folderRequest = (): ApprovalRequest => ({
    kind: "path",
    toolName: "write_file",
    mode: "write",
    accesses: [{ path: "/o/w1.txt", mode: "write" }],
    scopes: ["once", "session", "session-folder"],
    folder: "/o",
  });

  it("F-45 프레임에 folder 가 실리고 session-folder 응답이 그대로 전달된다", async () => {
    const conn = makeConnectedConnection();
    const promise = conn.pushPermissionChallenge("f-1", folderRequest());
    const params = (conn.drainOutbox()[0] as { params: Record<string, unknown> }).params;
    expect(params["folder"]).toBe("/o");
    expect(params["scopes"]).toEqual(["once", "session", "session-folder"]);
    conn.handlePermissionResponse("f-1", true, "session-folder");
    await expect(promise).resolves.toBe("session-folder");
  });

  it("F-46 알 수 없는 응답 scope 는 deny 다", async () => {
    const conn = makeConnectedConnection();
    const promise = conn.pushPermissionChallenge("f-2", folderRequest());
    conn.drainOutbox();
    conn.handlePermissionResponse("f-2", true, "everything");
    await expect(promise).resolves.toBe("deny");
  });
});
