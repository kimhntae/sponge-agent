/**
 * T-578 — CLI 클라이언트가 RPC 답을 contracts 리더로 읽는다. 판정 의미는 단언하던 때와 같고, 틀린 모양의 필드는
 * 안으로 흘러가지 않는다.
 */
import { describe, expect, it, vi } from "vitest";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";
import { WsReplClient, type WsReplClientCallbacks } from "../../../../src/adapters/channels/cli/ws-repl-client.js";
import { pendingOf } from "./ws-repl-client-harness.js";

type Inner = {
  callbacks: Partial<WsReplClientCallbacks>;
  sendFrame: (f: unknown) => unknown;
};

const VALID = { profileId: "p1", provider: "anthropic", model: "m1", isDefault: true };
const KEY = "project:a:cli:main";

function setup() {
  const cbs = {
    onModelsReceived: vi.fn(),
    onModelSet: vi.fn(),
    onNotice: vi.fn(),
    onCompacted: vi.fn(),
    onCompactSkipped: vi.fn(),
    onCompactFailed: vi.fn(),
    onSessionResetFailed: vi.fn(),
  };
  const client = new WsReplClient({ locale: "ko" });
  const inner = client as unknown as Inner;
  inner.callbacks = cbs as unknown as Partial<WsReplClientCallbacks>;
  const sent: { id: string }[] = [];
  inner.sendFrame = (f) => sent.push(f as { id: string });
  const answer = (payload: unknown) => pendingOf(client).get(sent.at(-1)!.id)?.(payload);
  return { client, cbs, answer };
}

describe("WsReplClient — RPC 답을 리더로 읽는다 (T-578)", () => {
  it("T578-A01 models.list 의 깨진 항목은 선택창에 가지 않고 경고도 없다", () => {
    const { client, cbs, answer } = setup();
    client.fetchModels();
    answer({ models: [VALID, { profileId: 1 }] });
    expect(cbs.onModelsReceived).toHaveBeenCalledWith([VALID], true);
    expect(cbs.onNotice).not.toHaveBeenCalled();
  });

  it("T578-A02 models.list 답이 null 이면 빈 목록", () => {
    const { client, cbs, answer } = setup();
    client.fetchModels(false);
    expect(() => answer(null)).not.toThrow();
    expect(cbs.onModelsReceived).toHaveBeenCalledWith([], false);
  });

  it("T578-A03 model.set 은 두 필드가 문자열일 때만 onModelSet", () => {
    const ok = setup();
    ok.client.setModel("p");
    ok.answer({ profileId: "p", model: "m" });
    expect(ok.cbs.onModelSet).toHaveBeenCalledTimes(1);
    expect(ok.cbs.onModelSet).toHaveBeenCalledWith("p", "m");

    const bad = setup();
    bad.client.setModel("p");
    bad.answer({ profileId: "p", model: 3 });
    expect(bad.cbs.onModelSet).not.toHaveBeenCalled();
  });

  it("T578-A04 session.init ok:false 는 reject — 문자열 아닌 reason 은 기본 문구", async () => {
    const cases: [unknown, string][] = [
      [{ ok: false, reason: "denied" }, "denied"],
      [{ ok: false }, "session.init failed"],
      [{ ok: false, reason: 9 }, "session.init failed"],
    ];
    for (const [payload, message] of cases) {
      const { client, answer } = setup();
      const pending = client.sessionInit("/tmp", KEY);
      answer(payload);
      await expect(pending).rejects.toThrow(message);
    }
  });

  it("T578-A05 ok 가 false 가 아니면 session.init 은 reject 하지 않는다", async () => {
    for (const payload of [{}, { ok: true }, { ok: "false" }]) {
      const { client, answer } = setup();
      const pending = client.sessionInit("/tmp", KEY);
      answer(payload);
      await expect(pending).resolves.toMatchObject({ sessionKey: KEY });
    }
  });

  it("T578-A06 session.compact 3갈래는 섞이지 않는다", () => {
    const compacted = setup();
    compacted.client.compact("k");
    compacted.answer({ ok: true, compacted: true, summary: "요약" });
    expect(compacted.cbs.onCompacted).toHaveBeenCalledWith("요약");
    expect(compacted.cbs.onCompactSkipped).not.toHaveBeenCalled();
    expect(compacted.cbs.onCompactFailed).not.toHaveBeenCalled();

    const skipped = setup();
    skipped.client.compact("k");
    skipped.answer({ ok: true, compacted: false });
    expect(skipped.cbs.onCompactSkipped).toHaveBeenCalledWith(cliText("ko").connection.compactNotNeeded);
    expect(skipped.cbs.onCompacted).not.toHaveBeenCalled();
    expect(skipped.cbs.onCompactFailed).not.toHaveBeenCalled();

    const failed = setup();
    failed.client.compact("k");
    failed.answer({ ok: false, reason: "err" });
    expect(failed.cbs.onCompactFailed).toHaveBeenCalledWith("err");
    expect(failed.cbs.onCompacted).not.toHaveBeenCalled();
    expect(failed.cbs.onCompactSkipped).not.toHaveBeenCalled();
  });

  it("T578-A07 sessions.reset 은 ok:true 만 성공", () => {
    const ok = setup();
    ok.client.resetSession("k");
    ok.answer({ ok: true });
    expect(ok.cbs.onSessionResetFailed).not.toHaveBeenCalled();

    const cases: [unknown, string | undefined][] = [
      [{ ok: false, reason: "r" }, "r"],
      [{}, undefined],
      [{ ok: "true" }, undefined],
    ];
    for (const [payload, reason] of cases) {
      const { client, cbs, answer } = setup();
      client.resetSession("k");
      answer(payload);
      expect(cbs.onSessionResetFailed).toHaveBeenCalledTimes(1);
      expect(cbs.onSessionResetFailed).toHaveBeenCalledWith(reason);
    }
  });
});

// ── T-672 — chat.send 답과 error 레코드도 리더로 읽는다. 로그 code·사용자 폴백 문구는 지금 값 그대로. ──

function setupChat() {
  const base = setup();
  const cbs = { ...base.cbs, onDefaultModelMismatchBlocked: vi.fn() };
  const inner = base.client as unknown as Inner & { logger: unknown };
  inner.callbacks = cbs as unknown as Partial<WsReplClientCallbacks>;
  const warn = vi.fn();
  inner.logger = { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const onRejected = vi.fn();
  const send = () => base.client.sendMessage("hello", KEY, undefined, undefined, onRejected);
  return { ...base, cbs, warn, onRejected, send };
}

const MISMATCH = { ok: false, reason: "default-model-mismatch", savedProfileId: "s", fallbackProfileId: "f" };

describe("WsReplClient — chat.send 답과 error 레코드 리더 (T-672)", () => {
  it("T672-C01 mismatch 의 깨진 profile 은 빠지고 onRejected 가 이어진다", () => {
    const r = setupChat();
    r.send();
    r.answer({ ...MISMATCH, profiles: [VALID, { profileId: 1 }] });
    expect(r.cbs.onDefaultModelMismatchBlocked).toHaveBeenCalledWith({
      savedProfileId: "s",
      fallbackProfileId: "f",
      profiles: [VALID],
      originalMessage: "hello",
    });
    expect(r.onRejected).toHaveBeenCalledWith("default-model-mismatch");
  });

  it("T672-C02 mismatch 의 문자열 아닌 ID 는 빈 문자열", () => {
    const r = setupChat();
    r.send();
    r.answer({ ...MISMATCH, savedProfileId: 5, profiles: [] });
    expect(r.cbs.onDefaultModelMismatchBlocked).toHaveBeenCalledWith(expect.objectContaining({ savedProfileId: "" }));
  });

  it("T672-C03 project-deleted 에 text 가 없으면 아무 알림도 없다", () => {
    const r = setupChat();
    r.send();
    expect(() => r.answer({ ok: false, reason: "project-deleted" })).not.toThrow();
    expect(r.cbs.onNotice).not.toHaveBeenCalled();
    expect(r.cbs.onDefaultModelMismatchBlocked).not.toHaveBeenCalled();
    expect(r.onRejected).not.toHaveBeenCalled();
  });

  it("T-2233 N8 다른 응답에는 꺼짐 알림이 없다", () => {
    for (const payload of [{ runId: "r1", status: "accepted" }, { ok: false, reason: "project-deleted", text: "삭제됨" }, { ...MISMATCH, profiles: [] }]) {
      const r = setupChat();
      r.send();
      r.answer(payload);
      expect(r.cbs.onNotice).not.toHaveBeenCalledWith("skill-turned-off", expect.anything(), expect.anything());
      expect(r.onRejected).not.toHaveBeenCalledWith("skill-turned-off");
    }
  });

  it("T672-C04 error 키가 undefined 여도 rpc-error 갈래다 (키 존재 판정)", () => {
    const r = setupChat();
    r.send();
    r.answer({ error: undefined });
    expect(r.onRejected).toHaveBeenCalledTimes(1);
    expect(r.onRejected).toHaveBeenCalledWith("rpc-error");
    expect(r.cbs.onNotice).toHaveBeenCalledTimes(1);
    expect(r.cbs.onNotice).toHaveBeenCalledWith("chat-send-failed", expect.any(String), { severity: "warning" });
  });

  it("T672-C05 답이 null 이면 어떤 갈래도 타지 않는다", () => {
    const r = setupChat();
    r.send();
    expect(() => r.answer(null)).not.toThrow();
    expect(r.onRejected).not.toHaveBeenCalled();
    expect(r.cbs.onNotice).not.toHaveBeenCalled();
    expect(r.cbs.onDefaultModelMismatchBlocked).not.toHaveBeenCalled();
  });

  it('T672-C06 chat.send 빈 오류의 로그는 code·message 가 "undefined"', () => {
    const r = setupChat();
    r.send();
    r.answer({ error: {} });
    expect(r.warn).toHaveBeenCalledWith("cli.chat_send.rpc_error", { code: "undefined", message: "undefined" });
  });

  it("T672-C07 models.list 오류 로그는 code 를 String() 으로 찍고 선택창을 열지 않는다", () => {
    const r = setupChat();
    r.client.fetchModels();
    r.answer({ error: { code: 42, message: "m" } });
    expect(r.warn).toHaveBeenCalledWith("cli.rpc_error", { method: "models.list", code: "42", message: "m" });
    expect(r.cbs.onModelsReceived).not.toHaveBeenCalled();
  });

  it('T672-C08 projectRequest 오류에 message 가 없으면 "project request failed"', async () => {
    const r = setupChat();
    const pending = r.client.projectRequest("skill.list");
    r.answer({ error: {} });
    await expect(pending).rejects.toThrow(new Error("project request failed"));
  });

  it("T672-C09 projectRequest 오류 message 는 그대로", async () => {
    const r = setupChat();
    const pending = r.client.projectRequest("skill.list");
    r.answer({ error: { message: "nope" } });
    await expect(pending).rejects.toThrow(new Error("nope"));
  });

  it('T672-C10 resumeSession 오류에 message 가 없으면 "sessions.resume failed"', async () => {
    const r = setupChat();
    const pending = r.client.resumeSession(KEY, "sid");
    r.answer({ error: { code: "X" } });
    await expect(pending).rejects.toThrow(new Error("sessions.resume failed"));
  });

  it("T672-C11 projectRequest 정상 답은 받은 객체 그대로", async () => {
    const r = setupChat();
    const pending = r.client.projectRequest("skill.list");
    r.answer({ ok: true, items: [1] });
    await expect(pending).resolves.toEqual({ ok: true, items: [1] });
  });

  it("T672-C12 projectRequest null 답은 빈 객체", async () => {
    const r = setupChat();
    const pending = r.client.projectRequest("skill.list");
    r.answer(null);
    await expect(pending).resolves.toEqual({});
  });

  it("T672-C13 resumeSession null 답은 invalid_response 로 resolve (main 실측과 같다)", async () => {
    const r = setupChat();
    const pending = r.client.resumeSession(KEY, "sid");
    r.answer(null);
    await expect(pending).resolves.toEqual({ ok: false, reason: "invalid_response" });
  });
});
