/**
 * T-1242 WR-8·WR-9 — 모르는 서버 요청에는 게이트웨이와 같은 오류로 답하고, 요청은 인스턴스의 sendFrame 으로 나간다.
 */
import { describe, expect, it, vi } from "vitest";
import { WsReplClient, type WsReplClientCallbacks } from "../../../../src/adapters/channels/cli/ws-repl-client.js";
import { ErrorCodes } from "../../../../src/contracts/gateway/frames.js";

type Inner = {
  callbacks: Partial<WsReplClientCallbacks>;
  sendFrame: (f: unknown) => boolean;
  logger: unknown;
  handleFrame: (f: Record<string, unknown>, cb: unknown) => void;
};

function setup() {
  const client = new WsReplClient({ locale: "ko" });
  const inner = client as unknown as Inner;
  const frames: unknown[] = [];
  const warn = vi.fn();
  const cbs = { onPermissionChallenge: vi.fn(), onNotice: vi.fn(), onRunStart: vi.fn() };
  inner.callbacks = cbs;
  inner.sendFrame = (f) => { frames.push(f); return true; };
  inner.logger = { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { client, inner, frames, warn, cbs };
}

describe("WsReplClient — 모르는 서버 요청 (T-1242)", () => {
  it("WR-8 모르는 method 의 req 에는 INVALID_REQUEST 오류로 답하고 method 만 로그", () => {
    const t = setup();
    t.inner.handleFrame.call(t.client, { type: "req", id: "x", method: "foo.bar", params: { secret: 1 } }, t.cbs);
    expect(t.frames).toEqual([
      { type: "res", id: "x", ok: false, error: { code: ErrorCodes.INVALID_REQUEST, message: "unknown method: foo.bar" } },
    ]);
    expect(t.warn).toHaveBeenCalledExactlyOnceWith("cli.ws.unknown_request", { method: "foo.bar" });
    expect(t.cbs.onPermissionChallenge).not.toHaveBeenCalled();
    expect(t.cbs.onNotice).not.toHaveBeenCalled();
  });

  it("WR-8b confirm 요청은 그대로 승인 콜백으로 간다", () => {
    const t = setup();
    t.inner.handleFrame.call(t.client, { type: "req", id: "c1", method: "confirm", params: {} }, t.cbs);
    expect(t.cbs.onPermissionChallenge).toHaveBeenCalledOnce();
    expect(t.frames).toEqual([]);
  });

  it("WR-9 인스턴스에서 바꾼 sendFrame 으로 요청이 나간다", () => {
    const t = setup();
    t.client.setModel("p1");
    expect(t.frames).toHaveLength(1);
    expect(t.frames[0]).toMatchObject({ type: "req", method: "model.set", params: { profileId: "p1" } });
  });
});
