/**
 * `WsReplClient.resumeSession` (T-021 D9) — `sessions.resume` 왕복.
 * 확정된 되돌리기만 `resetGeneration` 을 올려(`/clear` 처럼) 그 전에 보낸 압축의 늦은 응답을 버린다.
 */
import { describe, expect, it, vi } from "vitest";
import { WsReplClient, type WsReplClientCallbacks } from "../../../../src/adapters/channels/cli/ws-repl-client.js";
import { pendingOf } from "./ws-repl-client-harness.js";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";


function internals(client: WsReplClient) {
  return client as unknown as {
    callbacks: Partial<WsReplClientCallbacks>;
    sendFrame: (f: unknown) => void;
  };
}

function compactCallbacks() {
  return {
    onCompacted: vi.fn(),
    onCompactFailed: vi.fn(),
    onCompactSkipped: vi.fn(),
    onCompactUnresolved: vi.fn(),
    onSessionResetFailed: vi.fn(),
    onNotice: vi.fn(),
  };
}

/** A client whose frames are captured instead of sent (an open connection). */
function setup() {
  const cbs = compactCallbacks();
  const client = new WsReplClient({ locale: "ko" });
  const inner = internals(client);
  inner.callbacks = cbs;
  const sent: Array<{ id: string; method?: string; params?: unknown }> = [];
  inner.sendFrame = (f) => sent.push(f as { id: string; method?: string; params?: unknown });
  const respond = (i: number, payload: unknown) => pendingOf(client).get(sent[i]!.id)?.(payload);
  return { client, cbs, sent, respond };
}

describe("WsReplClient.resumeSession", () => {
  it("sessions.resume 를 sessionKey·sessionId 로 보내고, ok 면 기록 줄을 돌려준다(모양이 틀린 줄은 버림)", async () => {
    const { client, sent, respond } = setup();
    const pending = client.resumeSession("k", "s-a");
    expect(sent[0]).toMatchObject({ method: "sessions.resume", params: { sessionKey: "k", sessionId: "s-a" } });
    respond(0, {
      ok: true,
      messages: [
        { role: "user", text: "q", runId: "r" },
        { role: "tool", toolName: "bash", runId: "r" },
        { role: "nobody", text: 1 },
      ],
    });
    await expect(pending).resolves.toEqual({
      ok: true,
      messages: [
        { role: "user", text: "q", runId: "r" },
        { role: "tool", toolName: "bash", runId: "r" },
      ],
      newerLines: 0,
    });
  });

  it.each(["busy", "not_found"])("ok:false(%s) 는 오류가 아니라 답이다", async (reason) => {
    const { client, respond } = setup();
    const pending = client.resumeSession("k", "s-a");
    respond(0, { ok: false, reason });
    await expect(pending).resolves.toEqual({ ok: false, reason });
  });

  it("C-64 RPC 오류 응답은 reject 한다", async () => {
    const { client, respond } = setup();
    const pending = client.resumeSession("k", "s-a");
    respond(0, { error: { message: "INVALID_REQUEST" } });
    await expect(pending).rejects.toThrow("INVALID_REQUEST");
  });

  it("C-64 연결이 없으면 기다리지 않고 '연결 안 됨' 으로 reject 한다", async () => {
    const client = new WsReplClient({ locale: "ko" });
    internals(client).callbacks = compactCallbacks();
    await expect(client.resumeSession("k", "s-a")).rejects.toThrow(cliText("ko").connection.notConnected);
    expect(pendingOf(client).size).toBe(0);
  });

  it("C-65 성공한 되돌리기 전에 보낸 압축의 늦은 응답은 아무것도 알리지 않는다(CT-7 과 같은 모양)", async () => {
    const { client, cbs, respond } = setup();
    client.compact("k");
    const pending = client.resumeSession("k", "s-a");
    respond(1, { ok: true, messages: [] });
    await pending;
    respond(0, { ok: true, compacted: true, summary: "옛 대화 요약" });
    expect(cbs.onCompacted).not.toHaveBeenCalled();
    expect(cbs.onCompactFailed).not.toHaveBeenCalled();
    expect(cbs.onCompactSkipped).not.toHaveBeenCalled();
    client.close();
  });

  it("C-63 거부된 되돌리기는 대화를 바꾸지 않으므로 압축 응답이 그대로 전달된다", async () => {
    const { client, cbs, respond } = setup();
    client.compact("k");
    const pending = client.resumeSession("k", "s-a");
    respond(1, { ok: false, reason: "busy" });
    await pending;
    respond(0, { ok: true, compacted: true, summary: "요약" });
    expect(cbs.onCompacted).toHaveBeenCalledWith("요약");
    client.close();
  });
});
