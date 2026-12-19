import { describe, it, expect, vi } from "vitest";
import { PERMISSION_CHALLENGE_METHOD } from "../../../src/contracts/gateway/payloads.js";
import { normalizeStoreSessionKey, type StoreSessionKey } from "../../../src/core/routing/session-key.js";
import type { ApprovalRequest } from "../../../src/contracts/security/approval.js";
import { createAgentGateway } from "../../helpers/create-app.js";

/**
 * T-950 — run 이벤트는 그 run 의 대화를 지금 가리키는 자리의 창에도 간다(연결이 내지 않은 run 포함).
 * 자리 포인터(`agentService.getSession(key).sessionId`)는 spy 로 세운다 — 판정은 이벤트마다 그 포인터를 다시 읽는다.
 */
const TG = normalizeStoreSessionKey("project:p1:telegram:dm:1");
const CLI_A = normalizeStoreSessionKey("project:p1:cli:a");
const CLI_B = normalizeStoreSessionKey("project:p1:cli:b");
const OTHER_PROJECT = normalizeStoreSessionKey("project:p2:cli:main");

type Handle = ReturnType<typeof createAgentGateway>;
type Gateway = Handle["gateway"];

const bashRequest: ApprovalRequest = {
  kind: "bash",
  toolName: "bash",
  mode: "write",
  accesses: [],
  command: "rm -rf /tmp/x",
  scopes: ["once"],
};

/** Points each listed seat at a conversation; seats left out have no session. Mutable for mid-run switches. */
function pointSeats(handle: Handle, pointers: Map<string, string>) {
  vi.spyOn(handle.agentService, "getSession").mockImplementation((key) => {
    const sessionId = pointers.get(key);
    if (sessionId === undefined) return null;
    return { sessionId, key, createdAt: "", updatedAt: "", lastRunId: null, usage: {} as never };
  });
}

function open(gateway: Gateway, sessionKey?: StoreSessionKey) {
  const conn = gateway.openConnection();
  conn.connected = true;
  if (sessionKey) conn.attachSession(sessionKey);
  conn.drainOutbox();
  return conn;
}

const push = (gateway: Gateway, runId: string, stream: string, sessionKey: string, sessionId: string) =>
  gateway.pushRunEvent(runId, sessionKey, sessionId, "agent", { runId, sessionKey, sessionId, stream });
const streamsOf = (conn: ReturnType<typeof open>) =>
  conn.drainOutbox().map((f) => (f as { payload: { stream: string } }).payload.stream);
const challenges = (conn: ReturnType<typeof open>) =>
  conn.drainOutbox().filter((f) => (f as { method?: string }).method === PERMISSION_CHALLENGE_METHOD);

describe("InMemoryWsGateway.pushRunEvent — 대화를 보는 창에 (T-950)", () => {
  it("E1 같은 대화를 가리키는 CLI 창이 Telegram 모양 run 의 이벤트를 낸 순서대로 받는다", () => {
    const handle = createAgentGateway();
    pointSeats(handle, new Map([[TG, "C"], [CLI_A, "C"]]));
    const a = open(handle.gateway, CLI_A);

    for (const stream of ["run.started", "chunk", "run.completed"]) push(handle.gateway, "tg-run", stream, TG, "C");

    expect(streamsOf(a)).toEqual(["run.started", "chunk", "run.completed"]);
  });

  it("E2 다른 대화를 가리키는 창·다른 프로젝트 창은 받지 않는다", () => {
    const handle = createAgentGateway();
    pointSeats(handle, new Map([[TG, "C"], [CLI_A, "C"], [CLI_B, "D"], [OTHER_PROJECT, "Z"]]));
    const a = open(handle.gateway, CLI_A);
    const b = open(handle.gateway, CLI_B);
    const z = open(handle.gateway, OTHER_PROJECT);

    push(handle.gateway, "tg-run", "chunk", TG, "C");

    expect(streamsOf(a)).toEqual(["chunk"]);
    expect(b.drainOutbox()).toHaveLength(0);
    expect(z.drainOutbox()).toHaveLength(0);
  });

  it("E3 그룹·cron·하위 에이전트 대화의 run 은 본인 대화를 가리키는 CLI 창 어디에도 가지 않는다", () => {
    const handle = createAgentGateway();
    const group = normalizeStoreSessionKey("project:p1:telegram:group:-100");
    const cron = normalizeStoreSessionKey("cron:p1:job");
    const sub = normalizeStoreSessionKey("project:p1:subagent:x");
    pointSeats(handle, new Map([[group, "G"], [cron, "CR"], [sub, "S"], [CLI_A, "C"], [CLI_B, "D"]]));
    const a = open(handle.gateway, CLI_A);
    const b = open(handle.gateway, CLI_B);

    push(handle.gateway, "g-run", "chunk", group, "G");
    push(handle.gateway, "cron-run", "chunk", cron, "CR");
    push(handle.gateway, "sub-run", "chunk", sub, "S");

    expect(a.drainOutbox()).toHaveLength(0);
    expect(b.drainOutbox()).toHaveLength(0);
  });

  it("E4 자리 포인터가 없는 창·세션을 기록하지 않은 창은 받지 않고 예외도 없다", () => {
    const handle = createAgentGateway();
    pointSeats(handle, new Map([[TG, "C"]]));
    const noPointer = open(handle.gateway, CLI_A);
    const unattached = open(handle.gateway);

    expect(() => push(handle.gateway, "tg-run", "chunk", TG, "C")).not.toThrow();

    expect(noPointer.drainOutbox()).toHaveLength(0);
    expect(unattached.drainOutbox()).toHaveLength(0);
  });

  it("E5 낸 창·같은 자리·같은 대화가 겹쳐도 이벤트당 창마다 정확히 한 프레임", () => {
    const handle = createAgentGateway();
    pointSeats(handle, new Map([[CLI_A, "C"]]));
    const submitter = open(handle.gateway, CLI_A);
    const sameSeat = open(handle.gateway, CLI_A);
    handle.gateway.registerRun("r1", submitter.connId);

    push(handle.gateway, "r1", "chunk", CLI_A, "C");

    expect(submitter.drainOutbox()).toHaveLength(1);
    expect(sameSeat.drainOutbox()).toHaveLength(1);
  });

  it("E6 /clear 로 자리 포인터가 옮겨도 같은 자리 다른 창은 그 자리 run 의 run.aborted 를 받는다", () => {
    const handle = createAgentGateway();
    const pointers = new Map([[CLI_A, "C"]]);
    pointSeats(handle, pointers);
    const a1 = open(handle.gateway, CLI_A);
    const a2 = open(handle.gateway, CLI_A);
    handle.gateway.registerRun("r1", a1.connId);
    push(handle.gateway, "r1", "run.started", CLI_A, "C");

    pointers.set(CLI_A, "NEW");
    push(handle.gateway, "r1", "run.aborted", CLI_A, "C");

    expect(streamsOf(a2)).toEqual(["run.started", "run.aborted"]);
  });

  it("E7 run 도중 창의 자리 포인터가 다른 대화로 바뀌면 그 뒤 이벤트는 받지 않는다", () => {
    const handle = createAgentGateway();
    const pointers = new Map([[TG, "C"], [CLI_A, "C"]]);
    pointSeats(handle, pointers);
    const a = open(handle.gateway, CLI_A);
    push(handle.gateway, "tg-run", "run.started", TG, "C");

    pointers.set(CLI_A, "D");
    push(handle.gateway, "tg-run", "chunk", TG, "C");

    expect(streamsOf(a)).toEqual(["run.started"]);
  });

  it("E8 run 도중 창의 자리 포인터가 그 대화로 바뀌면 바뀐 뒤 이벤트만 받는다", () => {
    const handle = createAgentGateway();
    const pointers = new Map([[TG, "C"], [CLI_A, "D"]]);
    pointSeats(handle, pointers);
    const a = open(handle.gateway, CLI_A);
    push(handle.gateway, "tg-run", "run.started", TG, "C");

    pointers.set(CLI_A, "C");
    push(handle.gateway, "tg-run", "chunk", TG, "C");

    expect(streamsOf(a)).toEqual(["chunk"]);
  });

  it("E9 승인 창과 대화 전환 알림은 대화가 아니라 자리를 따른다", () => {
    const handle = createAgentGateway();
    pointSeats(handle, new Map([[TG, "C"], [CLI_A, "C"], [CLI_B, "C"]]));
    const a = open(handle.gateway, CLI_A);
    const b = open(handle.gateway, CLI_B);

    // (a) Telegram 모양 run — CLI 창 어디에도 승인 창이 뜨지 않는다
    expect(handle.gateway.pushApprovalToRun("tg-run", "req-tg", bashRequest, TG)).toBeUndefined();
    expect(challenges(a)).toHaveLength(0);
    expect(challenges(b)).toHaveLength(0);

    // (b) cli:a 가 낸 run — 같은 대화를 가리키는 cli:b 창에는 뜨지 않는다
    handle.gateway.registerRun("r-a", a.connId);
    void handle.gateway.pushApprovalToRun("r-a", "req-a", bashRequest, CLI_A);
    expect(challenges(a)).toHaveLength(1);
    expect(challenges(b)).toHaveLength(0);

    // pushToSession 도 자리 기준 그대로
    expect(handle.gateway.pushToSession(CLI_A, "sessionSwitched", {})).toBe(1);
    expect(b.drainOutbox()).toHaveLength(0);
  });

  it("E10 받는 창이 0 인 run 이벤트는 gateway.push.no_conn debug 로그 한 번만 남긴다", () => {
    const handle = createAgentGateway();
    pointSeats(handle, new Map([[TG, "C"]]));
    open(handle.gateway, CLI_A);

    expect(() => push(handle.gateway, "tg-run", "chunk", TG, "C")).not.toThrow();

    const logged = handle.logger.snapshot() as Array<Record<string, unknown>>;
    const noConn = logged.filter((e) => e["event"] === "gateway.push.no_conn");
    expect(noConn).toHaveLength(1);
    expect(noConn[0]).toMatchObject({ level: "debug", runId: "tg-run" });
  });

  it("끝 이벤트가 나간 run 의 늦은 이벤트는 대화를 보는 창에도 가지 않는다 (D8)", () => {
    const handle = createAgentGateway();
    pointSeats(handle, new Map([[TG, "C"], [CLI_A, "C"]]));
    const a = open(handle.gateway, CLI_A);
    push(handle.gateway, "tg-run", "run.completed", TG, "C");
    handle.gateway.unregisterRun("tg-run");

    push(handle.gateway, "tg-run", "chunk", TG, "C");

    expect(streamsOf(a)).toEqual(["run.completed"]);
  });
});
