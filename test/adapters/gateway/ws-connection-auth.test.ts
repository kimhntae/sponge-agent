import { describe, it, expect } from "vitest";
import { DEFAULT_PROTOCOL_VERSION } from "../../../src/contracts/gateway/frames.js";
import os from "node:os";
import path from "node:path";
import { InMemoryWsConnection } from "../../../src/adapters/gateway/ws-connection.js";
import { ErrorCodes } from "../../../src/contracts/gateway/frames.js";
import { createAgentGateway } from "../../helpers/create-app.js";
import { CommandLaneRegistry, summarizeLanes } from "../../../src/core/concurrency/command-lane.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import type { IdleTrigger } from "../../../src/adapters/gateway/in-memory-ws-gateway.js";

/**
 * ISSUE-S1 인증 게이트: 비-loopback 연결은 gateway authToken을 제시해야만
 * system.ping 외의 RPC를 호출할 수 있다. loopback은 항상 신뢰(D16).
 */

type Frame = Record<string, unknown>;

function makeConnection(opts?: { remoteTrusted?: boolean; authToken?: string }): InMemoryWsConnection {
  const { gateway } = createAgentGateway(
    opts?.authToken !== undefined ? { gatewayOptions: { authToken: opts.authToken } } : {},
  );
  const conn = new InMemoryWsConnection(
    gateway,
    opts?.remoteTrusted !== undefined ? { remoteTrusted: opts.remoteTrusted } : undefined,
  );
  return conn;
}

/** connect handshake 프레임을 보내 연결을 완료한다. */
function handshake(conn: InMemoryWsConnection, providedToken?: string): void {
  conn.receive({
    type: "req",
    id: "connect-1",
    method: "connect",
    params: {
      minProtocol: DEFAULT_PROTOCOL_VERSION,
      maxProtocol: DEFAULT_PROTOCOL_VERSION,
      client: { id: "test", version: "1.0.0", platform: "test", mode: "cli" },
      ...(providedToken !== undefined ? { authToken: providedToken } : {}),
    },
  });
  conn.drainOutbox(); // connect.challenge + hello 프레임 제거
}

/**
 * 메서드를 호출하고 첫 응답 프레임을 반환한다. 게이트 거부·미등록 메서드는
 * 동기 응답이지만 정상 핸들러(system.ping)는 Promise 체인으로 응답하므로
 * 마이크로태스크·타이머를 flush한 뒤 outbox를 읽는다.
 */
async function call(conn: InMemoryWsConnection, method: string, params: Frame = {}): Promise<Frame> {
  conn.receive({ type: "req", id: `req-${method}`, method, params });
  await new Promise((res) => setTimeout(res, 0));
  const frames = conn.drainOutbox();
  return frames[0] as Frame;
}

function errorCode(frame: Frame): string | undefined {
  if (frame["ok"] !== false) return undefined;
  return (frame["error"] as Frame | undefined)?.["code"] as string | undefined;
}

describe("InMemoryWsConnection — 인증 게이트 (ISSUE-S1)", () => {
  it("loopback 연결은 토큰 없이도 privileged 메서드 게이트를 통과한다", async () => {
    const conn = makeConnection({ remoteTrusted: true });
    handshake(conn);
    // 미등록 메서드 → 게이트 통과 후 'unknown method'(INVALID_REQUEST). FORBIDDEN 아님.
    const res = await call(conn, "some.privileged.method");
    expect(errorCode(res)).toBe(ErrorCodes.INVALID_REQUEST);
    expect(errorCode(res)).not.toBe(ErrorCodes.FORBIDDEN);
  });

  it("비-loopback + 토큰 미설정: system.ping은 허용, privileged는 FORBIDDEN", async () => {
    const conn = makeConnection({ remoteTrusted: false });
    handshake(conn);

    const ping = await call(conn, "system.ping");
    expect(ping["ok"]).toBe(true);
    expect((ping["payload"] as Frame)["pong"]).toBe(true);

    const forbidden = await call(conn, "config.get");
    expect(errorCode(forbidden)).toBe(ErrorCodes.FORBIDDEN);
  });

  it("비-loopback + 올바른 토큰 제시: privileged 게이트 통과", async () => {
    const conn = makeConnection({ remoteTrusted: false, authToken: "s3cret-token" });
    handshake(conn, "s3cret-token");
    const res = await call(conn, "some.privileged.method");
    expect(errorCode(res)).not.toBe(ErrorCodes.FORBIDDEN);
    expect(errorCode(res)).toBe(ErrorCodes.INVALID_REQUEST);
  });

  it("비-loopback + 잘못된 토큰: FORBIDDEN", async () => {
    const conn = makeConnection({ remoteTrusted: false, authToken: "s3cret-token" });
    handshake(conn, "wrong-token");
    const res = await call(conn, "config.get");
    expect(errorCode(res)).toBe(ErrorCodes.FORBIDDEN);
  });

  it("비-loopback + 토큰 설정됐으나 미제시: FORBIDDEN", async () => {
    const conn = makeConnection({ remoteTrusted: false, authToken: "s3cret-token" });
    handshake(conn);
    const res = await call(conn, "config.get");
    expect(errorCode(res)).toBe(ErrorCodes.FORBIDDEN);
  });
});

/**
 * T-034: 관문을 메서드 이름 몇 개가 아니라 **조립된 메서드 표 전부**로 고정한다.
 * 표는 광고 목록 테스트(in-memory-ws-gateway-advertised-methods A1)와 같은 방식으로 의존 그룹을 모두 켜서 만든다 —
 * 새 메서드는 테스트를 고치지 않아도 이 순회에 들어온다. 무인증으로 통과해도 되는 것은 system.ping 하나뿐이다.
 */
describe("InMemoryWsConnection — 인증 게이트는 등록된 모든 메서드를 막는다 (T-034)", () => {
  const SECRET = "t034-gate-secret-token";

  function fullGateway(opts?: { authToken?: string; sendSpy?: { calls: number }; lanes?: CommandLaneRegistry }) {
    const spy = opts?.sendSpy;
    const lanes = opts?.lanes ?? new CommandLaneRegistry();
    const telegram = {
      sendText: async () => {
        if (spy) spy.calls += 1;
      },
    };
    return createAgentGateway({
      gatewayOptions: {
        configPath: path.join(os.tmpdir(), "sponge-t034-gate-test.json"),
        sessionStore: { getDiagnostics: () => ({ sessionCount: 0 }) } as never,
        skillLoader: {} as never,
        skillDraftService: {} as never,
        ownerCommands: { available: { grants: true, bypass: true, structure: true, project: true } } as never,
        channels: new Map([["telegram", telegram as never]]),
        getLaneHealth: () => summarizeLanes(lanes.snapshot()),
        ...(opts?.authToken !== undefined ? { authToken: opts.authToken } : {}),
      },
    }).gateway;
  }

  function open(
    gateway: ReturnType<typeof fullGateway>,
    remoteTrusted: boolean,
    providedToken?: string,
  ): InMemoryWsConnection {
    const conn = new InMemoryWsConnection(gateway, { remoteTrusted });
    handshake(conn, providedToken);
    return conn;
  }

  async function callWith(conn: InMemoryWsConnection, method: string, params: Frame): Promise<Frame> {
    conn.receive({ type: "req", id: `req-${method}`, method, params });
    await new Promise((res) => setTimeout(res, 0));
    return conn.drainOutbox()[0] as Frame;
  }

  /** 거부되어야 하는 메서드 중 FORBIDDEN 이 아닌 응답을 받은 것을 모은다. */
  async function leaks(conn: InMemoryWsConnection, methods: string[]): Promise<string[]> {
    const leaked: string[] = [];
    for (const method of methods) {
      if (method === "system.ping") continue;
      const res = await call(conn, method);
      if (res["ok"] !== false || errorCode(res) !== ErrorCodes.FORBIDDEN) leaked.push(method);
    }
    return leaked;
  }

  it("G3 순회할 표는 의존 그룹이 모두 켜진 조립 결과다 — 필수 메서드가 있고 중복이 없다", () => {
    const gateway = fullGateway();
    const methods = [...gateway.methodHandlers.keys()];
    for (const name of [
      "health", "status", "send", "chat.inject", "config.get", "system.ping",
      "grants.list", "bypass.set", "skill.trash", "structure.apply",
      // C-38 (T-021) the /resume methods sit behind the same connection gate.
      "sessions.history", "sessions.resume",
    ]) {
      expect(methods, name).toContain(name);
    }
    expect(new Set(methods).size).toBe(methods.length);
    // 광고 목록(connect 제외)과 같은 집합 — 광고 테스트 A1 의 기준선과 어긋나지 않는다.
    expect(new Set(gateway.methods.filter((m) => m !== "connect"))).toEqual(new Set(methods));
  });

  it("G1 비-loopback + 토큰 미설정: 표의 모든 메서드 중 system.ping 만 통과하고 나머지는 전부 FORBIDDEN", async () => {
    const gateway = fullGateway();
    const conn = open(gateway, false);
    const methods = [...gateway.methodHandlers.keys()];

    const ping = await call(conn, "system.ping");
    expect(ping["ok"]).toBe(true);
    expect(await leaks(conn, methods)).toEqual([]);
  });

  it("G4 토큰이 설정된 Gateway — 잘못된 토큰·미제시 연결 모두 표 전부 FORBIDDEN (system.ping 제외)", async () => {
    const gateway = fullGateway({ authToken: SECRET });
    const methods = [...gateway.methodHandlers.keys()];

    expect(await leaks(open(gateway, false, "wrong-token"), methods)).toEqual([]);
    expect(await leaks(open(gateway, false), methods)).toEqual([]);
  });

  it("G2 health·status·send 를 이름으로 — 무인증이면 FORBIDDEN 이고, 유효한 send 파라미터여도 채널로 보내지 않는다", async () => {
    const sendSpy = { calls: 0 };
    const gateway = fullGateway({ sendSpy });
    const conn = open(gateway, false);

    for (const method of ["health", "status", "send"]) {
      expect(errorCode(await call(conn, method)), method).toBe(ErrorCodes.FORBIDDEN);
    }
    const send = await callWith(conn, "send", {
      to: "12345",
      message: "hello",
      channel: "telegram",
      idempotencyKey: "t034-gate-send",
    });
    expect(errorCode(send)).toBe(ErrorCodes.FORBIDDEN);
    expect(sendSpy.calls).toBe(0);
  });

  it("G5 대조군: loopback 연결은 health·status 를 받는다 (관문이 전부 거부로 퇴화하지 않았다)", async () => {
    const gateway = fullGateway({ authToken: SECRET });
    const conn = open(gateway, true);

    for (const method of ["health", "status"]) {
      const res = await call(conn, method);
      expect(res["ok"], method).toBe(true);
      expect(errorCode(res), method).toBeUndefined();
    }
  });

  it("G6 health 응답은 가동 정보 범위의 키만 담는다 — 세션 키·토큰·대화 내용 필드 없음", async () => {
    const gateway = fullGateway({ authToken: SECRET });
    const res = await call(open(gateway, true), "health");
    const payload = res["payload"] as Frame;

    expect(Object.keys(payload).sort()).toEqual(
      ["activeSessions", "lanes", "memoryMb", "nodeVersion", "registeredProviders", "uptime"].sort(),
    );
    expect(JSON.stringify(payload)).not.toContain(SECRET);
  });

  it("G6-b health 의 lanes 는 수만 담는다 — 실행 중 레인의 세션 키가 응답에 없다", async () => {
    const lanes = new CommandLaneRegistry();
    let release!: () => void;
    const busy = lanes.enqueue("telegram:dm:123456789", () => new Promise<void>((res) => { release = res; }));
    await new Promise((res) => setTimeout(res, 0));
    try {
      const gateway = fullGateway({ authToken: SECRET, lanes });
      const res = await call(open(gateway, true), "health");
      const payload = res["payload"] as Frame;
      const text = JSON.stringify(payload);

      for (const fragment of ["telegram", "123456789", "dm:"]) expect(text).not.toContain(fragment);
      const laneFields = payload["lanes"] as Frame;
      expect(Object.keys(laneFields).sort()).toEqual(["maxQueued", "queued", "running"]);
      for (const value of Object.values(laneFields)) expect(typeof value).toBe("number");
      expect(laneFields["running"]).toBe(1);
    } finally {
      release();
      await busy;
    }
  });

  it("G7 status 응답 어디에도 설정한 authToken 값이 없다", async () => {
    const gateway = fullGateway({ authToken: SECRET });
    const res = await call(open(gateway, true), "status");

    expect(res["ok"]).toBe(true);
    expect(JSON.stringify(res["payload"])).not.toContain(SECRET);
  });
});

/**
 * T-1215: 미인증 연결은 system.ping 용으로만 열려 있다 — Gateway 가 미는 이벤트도 받지 않고,
 * Gateway 를 붙잡아 두지 않으며, 프로토콜 불일치 응답에서 활동 스냅샷을 보지 못한다.
 */
describe("InMemoryWsConnection — 미인증 연결은 아무 push 도 받지 않는다 (T-1215)", () => {
  const SECRET = "t1215-secret-token";
  const KEY = normalizeStoreSessionKey("project:p1215:cli:main");

  function assemble(extra?: { onIdle?: (trigger: IdleTrigger) => void; activeRuns?: number }) {
    const { gateway } = createAgentGateway({
      gatewayOptions: {
        authToken: SECRET,
        ...(extra?.onIdle ? { onIdle: extra.onIdle } : {}),
        getKeepAliveReasons: () =>
          extra?.activeRuns ? [{ kind: "run", runs: extra.activeRuns } as never] : [],
      },
    });
    (gateway as unknown as { connections: Set<unknown> }).connections.clear();
    return gateway;
  }

  type Gw = ReturnType<typeof assemble>;

  function openAndConnect(gateway: Gw, remoteTrusted: boolean, providedToken?: string): InMemoryWsConnection {
    const conn = gateway.openConnection({ remoteTrusted });
    handshake(conn, providedToken);
    return conn;
  }

  /** 세 연결: loopback · 원격+맞는 토큰 · 원격+틀린 토큰. */
  function trio(gateway: Gw) {
    return {
      local: openAndConnect(gateway, true),
      remoteOk: openAndConnect(gateway, false, SECRET),
      remoteBad: openAndConnect(gateway, false, "wrong-token"),
    };
  }

  it("C1·C2 인증 판정이 연결에 읽기 전용으로 열린다 — 틀린 토큰 연결은 유지되지만 클라이언트가 아니다", () => {
    const { local, remoteOk, remoteBad } = trio(assemble());
    expect(local.isAuthenticated).toBe(true);
    expect(remoteOk.isAuthenticated).toBe(true);
    expect(remoteBad.isAuthenticated).toBe(false);
    expect(remoteBad.connected).toBe(true);
    expect(remoteBad.isClient).toBe(false);
    expect(remoteOk.isClient).toBe(true);
  });

  it("C10·C6 미인증 연결은 broadcast 프레임을 받지 않는다 — 인증된 연결은 받고, 미인증 연결의 system.ping 은 그대로 응답한다", async () => {
    const gateway = assemble();
    const { local, remoteOk, remoteBad } = trio(gateway);

    gateway.broadcast("cronActivity", { jobName: "secret-job", projectId: "p1215" });

    expect(remoteBad.drainOutbox()).toEqual([]);
    for (const conn of [local, remoteOk]) {
      expect(conn.drainOutbox()).toEqual([
        { type: "event", event: "cronActivity", payload: { jobName: "secret-job", projectId: "p1215" } },
      ]);
    }
    const ping = await call(remoteBad, "system.ping");
    expect(ping["ok"]).toBe(true);
  });

  it("C11·C7 세션 창 전달(pushToSession·run 이벤트)은 미인증 연결이 같은 세션 키를 가져도 건너뛴다", () => {
    const gateway = assemble();
    const { remoteOk, remoteBad } = trio(gateway);
    remoteOk.attachSession(KEY);
    remoteBad.attachSession(KEY);

    expect(gateway.pushToSession(KEY, "sessionSwitched", { x: 1 })).toBe(1);
    gateway.pushRunEvent("run-1215", KEY, undefined, "agent", { stream: "run.started" });

    expect(remoteBad.drainOutbox()).toEqual([]);
    expect(remoteOk.drainOutbox().map((f) => (f as Frame)["event"])).toEqual(["sessionSwitched", "agent"]);
  });

  it("C12·C8 열린 창 목록(windowProject·openProjects)에 미인증 연결이 들지 않는다", () => {
    const gateway = assemble();
    const { remoteBad } = trio(gateway);
    remoteBad.attachSession(KEY);
    remoteBad.attachWindow("w-1215");

    expect(gateway.openProjects().has("p1215")).toBe(false);
    expect(gateway.windowProject("w-1215")).toBeUndefined();

    const ok = openAndConnect(gateway, false, SECRET);
    ok.attachSession(KEY);
    ok.attachWindow("w-ok");
    expect(gateway.openProjects().has("p1215")).toBe(true);
    expect(gateway.windowProject("w-ok")).toBe("p1215");
  });

  it("C13·C8 pushToProject 는 미인증 연결에 보내지 않고 센 수에도 넣지 않는다", () => {
    const gateway = assemble();
    const { remoteOk, remoteBad } = trio(gateway);
    remoteOk.attachSession(KEY);
    remoteBad.attachSession(KEY);

    expect(gateway.pushToProject("p1215", "projectNotice", { n: 1 })).toBe(1);
    expect(remoteBad.drainOutbox()).toEqual([]);
    expect(remoteOk.drainOutbox()).toHaveLength(1);
  });

  it("C3 미인증 연결은 클라이언트로 세지 않는다 — 스냅샷 clients 에서 빠지고, 남아 있어도 유휴 판정을 막지 않는다", () => {
    const idle: IdleTrigger[] = [];
    const gateway = assemble({ onIdle: (trigger) => void idle.push(trigger) });
    const ok = openAndConnect(gateway, false, SECRET);
    const bad = openAndConnect(gateway, false, "wrong-token");

    expect(gateway.activitySnapshot()).toEqual({ activeRuns: 0, clients: 1 });

    ok.close(1000, "bye");
    expect(idle).toEqual(["disconnect"]);

    // 미인증 연결이 닫혀도 클라이언트가 떠난 것이 아니다.
    bad.close(1000, "bye");
    expect(idle).toEqual(["disconnect"]);
  });

  function mismatchDetails(gateway: Gw, remoteTrusted: boolean, providedToken?: string): Frame {
    const conn = gateway.openConnection({ remoteTrusted });
    conn.receive({
      type: "req",
      id: "connect-mismatch",
      method: "connect",
      params: {
        minProtocol: DEFAULT_PROTOCOL_VERSION + 100,
        maxProtocol: DEFAULT_PROTOCOL_VERSION + 100,
        client: { id: "test", version: "1.0.0", platform: "test", mode: "cli" },
        ...(providedToken !== undefined ? { authToken: providedToken } : {}),
      },
    });
    const res = conn.drainOutbox().find((f) => (f as Frame)["type"] === "res") as Frame;
    expect(res["ok"]).toBe(false);
    expect(conn.closed).toBe(true);
    return (res["error"] as Frame)["details"] as Frame;
  }

  it("C4·C5 프로토콜 불일치 응답의 활동 스냅샷은 인증된 연결에만 붙는다", () => {
    const gateway = assemble({ activeRuns: 2 });

    expect(mismatchDetails(gateway, true)).toEqual({
      expectedProtocol: DEFAULT_PROTOCOL_VERSION,
      activity: { activeRuns: 2, clients: 0 },
    });
    expect(mismatchDetails(gateway, false, SECRET)["activity"]).toEqual({ activeRuns: 2, clients: 0 });
    expect(mismatchDetails(gateway, false, "wrong-token")).toEqual({ expectedProtocol: DEFAULT_PROTOCOL_VERSION });
    expect(mismatchDetails(gateway, false)).toEqual({ expectedProtocol: DEFAULT_PROTOCOL_VERSION });
  });
});

describe("skill.setEnabled 도 같은 게이트를 지난다 (T-2233)", () => {
  it("T-2233 A9 비-loopback·토큰 없음이면 FORBIDDEN 이고 loopback 은 게이트를 지난다", async () => {
    const remote = makeConnection({ remoteTrusted: false });
    handshake(remote);
    const params = { name: "weather", enabled: false };
    expect(errorCode(await call(remote, "skill.setEnabled", params))).toBe(ErrorCodes.FORBIDDEN);
    const local = makeConnection({ remoteTrusted: true });
    handshake(local);
    expect(errorCode(await call(local, "skill.setEnabled", params))).not.toBe(ErrorCodes.FORBIDDEN);
  });
});
