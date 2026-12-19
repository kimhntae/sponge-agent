/**
 * T-1173 — 이 창이 보낸 run 이 저장한 스킬 초안 이름을 그 run 이 끝날 때 한 번 넘긴다.
 * 남의 창·좌석 run 의 초안, 연결이 끊긴 run 의 초안은 넘기지 않는다.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import type { AddressInfo } from "node:net";
import { WsReplClient, type WsReplClientCallbacks } from "../../../../src/adapters/channels/cli/ws-repl-client.js";
import { pendingOf } from "./ws-repl-client-harness.js";

type Frame = Record<string, unknown>;

const COMPLETED = { phase: "complete", attempt: 1, model: "m", sessionTotalInput: 1, sessionTotalOutput: 1 };

function callbacks() {
  const order: string[] = [];
  return {
    order,
    cbs: {
      onConnected: vi.fn(),
      onRunStart: vi.fn(),
      onForeignRunStart: vi.fn(),
      onChunk: vi.fn(),
      onToolStart: vi.fn(),
      onToolDone: vi.fn(),
      onRunEnd: vi.fn(() => order.push("runEnd")),
      onPermissionChallenge: vi.fn(),
      onNotice: vi.fn(),
      onConnectionLost: vi.fn(),
      onOwnRunSkillDrafts: vi.fn((names: readonly string[]) => order.push(`drafts:${names.join(",")}`)),
      onError: vi.fn(),
      onClose: vi.fn(),
    },
  };
}

function harness(client: WsReplClient, cbs: ReturnType<typeof callbacks>["cbs"], sent: Frame[]) {
  const handle = (frame: Frame) =>
    (client as unknown as { handleFrame: (f: Frame, cb: unknown) => void }).handleFrame.call(client, frame, cbs);
  const agent = (runId: string, stream: string, data?: unknown) =>
    handle({ type: "event", event: "agent", payload: { stream, runId, data } });
  const draftNotice = (runId: string, name: string) =>
    agent(runId, "notice", { kind: "skill.draft", message: `📝 ${name}`, severity: "info", skillDraft: { name } });
  const sendAndAccept = (runId: string) => {
    client.sendMessage("내 말", "project:p1:cli:main");
    const req = sent.filter((f) => f["method"] === "chat.send").at(-1)!;
    pendingOf(client).get(req["id"] as string)!({ runId, status: "accepted" });
  };
  return { agent, draftNotice, sendAndAccept };
}

function setup() {
  const client = new WsReplClient({ locale: "ko" });
  const sent: Frame[] = [];
  (client as unknown as { sendFrame: (f: unknown) => boolean }).sendFrame = (f) => {
    sent.push(f as Frame);
    return true;
  };
  const { cbs, order } = callbacks();
  (client as unknown as { callbacks: Partial<WsReplClientCallbacks> }).callbacks = cbs;
  return { client, cbs, order, ...harness(client, cbs, sent) };
}

describe("WsReplClient — 자기 run 의 초안 이름 넘기기 (T-1173)", () => {
  it("다른 창 run 의 초안 알림은 글만 전달되고 onOwnRunSkillDrafts 는 불리지 않는다", () => {
    const { cbs, agent, draftNotice } = setup();
    agent("r2", "run.started", { phase: "started", input: "남의 말" });
    draftNotice("r2", "a");
    agent("r2", "run.completed", COMPLETED);

    expect(cbs.onNotice).toHaveBeenCalledWith("skill.draft", "📝 a", expect.objectContaining({ severity: "info" }));
    expect(cbs.onOwnRunSkillDrafts).not.toHaveBeenCalled();
  });

  it.each([
    ["completed", COMPLETED],
    ["failed", { phase: "failed", message: "x" }],
    ["aborted", { phase: "aborted" }],
  ])("run.%s 끝에 이름을 한 번, onRunEnd 다음에 넘긴다", (status, data) => {
    const { cbs, order, agent, draftNotice, sendAndAccept } = setup();
    sendAndAccept("r1");
    agent("r1", "run.started", { phase: "started", input: "내 말" });
    draftNotice("r1", "a");
    agent("r1", `run.${status}`, data);

    expect(cbs.onOwnRunSkillDrafts).toHaveBeenCalledTimes(1);
    expect(cbs.onOwnRunSkillDrafts).toHaveBeenCalledWith(["a"]);
    expect(order).toEqual(["runEnd", "drafts:a"]);
  });

  it("같은 이름은 한 번, 저장 순서대로 넘긴다", () => {
    const { cbs, agent, draftNotice, sendAndAccept } = setup();
    sendAndAccept("r1");
    agent("r1", "run.started", { phase: "started", input: "내 말" });
    draftNotice("r1", "b");
    draftNotice("r1", "a");
    draftNotice("r1", "b");
    agent("r1", "run.completed", COMPLETED);

    expect(cbs.onOwnRunSkillDrafts).toHaveBeenCalledWith(["b", "a"]);
  });

  it("끝난 run 의 이름이 다음 run 에 섞이지 않는다 — 초안 없는 run 끝에는 부르지 않는다", () => {
    const { cbs, agent, draftNotice, sendAndAccept } = setup();
    sendAndAccept("r1");
    agent("r1", "run.started", { phase: "started", input: "내 말" });
    draftNotice("r1", "a");
    agent("r1", "run.completed", COMPLETED);
    sendAndAccept("r2");
    agent("r2", "run.started", { phase: "started", input: "내 말" });
    agent("r2", "run.completed", COMPLETED);

    expect(cbs.onOwnRunSkillDrafts).toHaveBeenCalledTimes(1);
    expect(cbs.onOwnRunSkillDrafts).toHaveBeenCalledWith(["a"]);
  });
});

describe("WsReplClient — 연결이 끊긴 run 의 초안 (T-1173)", () => {
  let wss: WebSocketServer | undefined;
  let client: WsReplClient | undefined;
  afterEach(async () => {
    client?.close();
    if (wss) {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((resolve) => wss!.close(() => resolve()));
    }
    client = undefined;
    wss = undefined;
  });

  it("연결이 끊긴 run 의 초안은 그 run 의 끝이 뒤늦게 와도 넘기지 않는다", async () => {
    wss = await new Promise<WebSocketServer>((resolve) => {
      const server: WebSocketServer = new WebSocketServer({ port: 0, host: "127.0.0.1" }, () => resolve(server));
      server.on("connection", (socket: WebSocket) => {
        socket.on("message", (raw) => {
          const frame = JSON.parse(raw.toString()) as { id: string; method: string };
          if (frame.method === "connect") socket.send(JSON.stringify({ type: "res", id: frame.id, ok: true, payload: {} }));
        });
      });
    });
    const port = (wss.address() as AddressInfo).port;
    client = new WsReplClient({ locale: "ko" });
    const { cbs } = callbacks();
    await client.connect({ url: `ws://127.0.0.1:${port}`, callbacks: cbs as unknown as WsReplClientCallbacks });
    const sent: Frame[] = [];
    const realSend = (client as unknown as { sendFrame: (f: unknown) => boolean }).sendFrame.bind(client);
    (client as unknown as { sendFrame: (f: unknown) => boolean }).sendFrame = (f) => {
      sent.push(f as Frame);
      return realSend(f);
    };
    const { agent, draftNotice, sendAndAccept } = harness(client, cbs, sent);

    sendAndAccept("r1");
    agent("r1", "run.started", { phase: "started", input: "내 말" });
    draftNotice("r1", "a");
    for (const c of wss.clients) c.terminate();
    await vi.waitFor(() => expect(cbs.onConnectionLost).toHaveBeenCalled());

    // The rest of the closed run arriving later (after a reconnect) is dropped, its drafts included.
    agent("r1", "run.completed", COMPLETED);

    expect(cbs.onOwnRunSkillDrafts).not.toHaveBeenCalled();
  });
});
