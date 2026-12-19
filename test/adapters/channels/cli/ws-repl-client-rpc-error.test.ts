/**
 * T-475 — an RPC error answer to `models.list` / `model.set` is not silent: no empty picker, and a warning in the
 * display language; the gateway's English detail goes to the log only.
 */
import { describe, expect, it, vi } from "vitest";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";
import { ErrorCodes } from "../../../../src/contracts/gateway/frames.js";
import { WsReplClient, type WsReplClientCallbacks } from "../../../../src/adapters/channels/cli/ws-repl-client.js";

const ERROR = { code: "INVALID_PARAMS", message: "ZZ_INTERNAL_DETAIL" };

type Inner = {
  callbacks: Partial<WsReplClientCallbacks>;
  sendFrame: (f: unknown) => unknown;
  handleFrame: (frame: Record<string, unknown>, cb: unknown) => void;
  logger: unknown;
};

function run(call: (c: WsReplClient) => void, frame: Record<string, unknown>) {
  const onNotice = vi.fn();
  const onModelsReceived = vi.fn();
  const onModelSet = vi.fn();
  const warn = vi.fn();
  const client = new WsReplClient({ locale: "ko" });
  const inner = client as unknown as Inner;
  inner.callbacks = { onNotice, onModelsReceived, onModelSet } as unknown as Partial<WsReplClientCallbacks>;
  inner.logger = { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const sent: { id: string }[] = [];
  inner.sendFrame = (f) => sent.push(f as { id: string });
  call(client);
  inner.handleFrame.call(client, { type: "res", id: sent[0]!.id, ...frame }, {});
  return { onNotice, onModelsReceived, onModelSet, warn };
}

describe("WsReplClient — RPC error answers (T-475)", () => {
  it("models.list 오류면 빈 선택창을 열지 않고 설정 언어 경고를 한 번 낸다", () => {
    const r = run((c) => c.fetchModels(), { ok: false, error: ERROR });
    expect(r.onModelsReceived).not.toHaveBeenCalled();
    expect(r.onNotice).toHaveBeenCalledTimes(1);
    const [kind, shown, opts] = r.onNotice.mock.calls[0] as [string, string, { severity: string }];
    expect(kind).toBe("models-list-failed");
    expect(shown).toBe(cliText("ko").connection.modelsListFailed);
    expect(shown).not.toContain("ZZ_INTERNAL_DETAIL");
    expect(opts.severity).toBe("warning");
    expect(r.warn).toHaveBeenCalledWith("cli.rpc_error", { method: "models.list", code: ERROR.code, message: ERROR.message });
  });

  it("model.set 오류면 바뀌지 않았다는 경고를 내고 onModelSet 은 부르지 않는다", () => {
    const r = run((c) => c.setModel("p1"), { ok: false, error: ERROR });
    expect(r.onModelSet).not.toHaveBeenCalled();
    const [kind, shown] = r.onNotice.mock.calls[0] as [string, string];
    expect(kind).toBe("model-set-failed");
    expect(shown).toBe(cliText("ko").connection.modelSetFailed);
    expect(shown).not.toContain("ZZ_INTERNAL_DETAIL");
    expect(r.warn).toHaveBeenCalledWith("cli.rpc_error", { method: "model.set", code: ERROR.code, message: ERROR.message });
  });

  it("T-1729 C1 model.set 이 CONFIG_WRITE_REFUSED 면 Gateway 의 사유 문장을 그대로 경고로 보이고 로그도 남긴다", () => {
    const refused = { code: ErrorCodes.CONFIG_WRITE_REFUSED, message: "더 새 sponge 가 쓴 설정 파일이라 저장하지 않았습니다 (ZZ)" };
    const r = run((c) => c.setModel("p1"), { ok: false, error: refused });
    expect(r.onModelSet).not.toHaveBeenCalled();
    expect(r.onNotice).toHaveBeenCalledTimes(1);
    const [kind, shown, opts] = r.onNotice.mock.calls[0] as [string, string, { severity: string }];
    expect(kind).toBe("model-set-failed");
    expect(shown).toBe(refused.message);
    expect(shown).not.toBe(cliText("ko").connection.modelSetFailed);
    expect(opts.severity).toBe("warning");
    expect(r.warn).toHaveBeenCalledWith("cli.rpc_error", { method: "model.set", ...refused });
  });

  it.each([
    ["C2 UNAVAILABLE(옛 Gateway)", ErrorCodes.UNAVAILABLE],
    ["C5 모르는 코드(옛 CLI 가 받는 새 코드 모사)", "FUTURE_CODE"],
  ])("T-1729 %s 면 model.set 은 일반 문구만 보이고 서버 문장은 로그에만", (_label, code) => {
    const error = { code, message: "ZZ_INTERNAL_DETAIL" };
    const r = run((c) => c.setModel("p1"), { ok: false, error });
    const [, shown] = r.onNotice.mock.calls[0] as [string, string];
    expect(shown).toBe(cliText("ko").connection.modelSetFailed);
    expect(shown).not.toContain("ZZ_INTERNAL_DETAIL");
    expect(r.warn).toHaveBeenCalledWith("cli.rpc_error", { method: "model.set", ...error });
  });

  it("T-1729 C3 models.list 는 CONFIG_WRITE_REFUSED 코드여도 일반 문구 — 사유 문장 분기는 model.set 에만 있다", () => {
    const r = run((c) => c.fetchModels(), { ok: false, error: { code: ErrorCodes.CONFIG_WRITE_REFUSED, message: "ZZ_INTERNAL_DETAIL" } });
    const [, shown] = r.onNotice.mock.calls[0] as [string, string];
    expect(shown).toBe(cliText("ko").connection.modelsListFailed);
    expect(shown).not.toContain("ZZ_INTERNAL_DETAIL");
  });

  it("정상 응답에는 경고가 없다", () => {
    const models = [{ profileId: "m", provider: "ollama", model: "m", isDefault: false }];
    const a = run((c) => c.fetchModels(), { ok: true, payload: { models } });
    expect(a.onModelsReceived).toHaveBeenCalledWith(models, true);
    expect(a.onNotice).not.toHaveBeenCalled();
    const b = run((c) => c.setModel("m"), { ok: true, payload: { profileId: "m", model: "x" } });
    expect(b.onModelSet).toHaveBeenCalledWith("m", "x");
    expect(b.onNotice).not.toHaveBeenCalled();
  });
});
